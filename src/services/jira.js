const axios = require('axios');
const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

class JiraService {
  constructor(config) {
    this.config = config;

    // Build the Base64 credential string once so every request reuses it.
    // Jira Cloud uses HTTP Basic auth: base64("email:apiToken").
    const credentials = Buffer.from(`${config.email}:${config.apiToken}`).toString('base64');

    this.client = axios.create({
      baseURL: config.host,
      headers: {
        Authorization: `Basic ${credentials}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      // Surface HTTP error bodies on non-2xx; Axios throws by default so this is explicit.
      validateStatus: (status) => status >= 200 && status < 300,
    });

    // Log every outgoing request URL at debug level (credentials are never logged).
    this.client.interceptors.request.use((req) => {
      logger.debug(`[JiraService] → ${req.method.toUpperCase()} ${req.baseURL}${req.url}`);
      return req;
    });

    // On error, extract the Jira error body and re-attach it to the thrown Error
    // so callers always have a human-readable message without parsing Axios internals.
    this.client.interceptors.response.use(
      (res) => {
        logger.debug(`[JiraService] ← ${res.status} ${res.config.url}`);
        return res;
      },
      (err) => {
        const enriched = this._enrichAxiosError(err);
        return Promise.reject(enriched);
      }
    );
  }

  // ---------------------------------------------------------------------------
  // searchForReadyIssues()
  //
  // Returns all issues in the configured project that carry the "ai-ready" label
  // and are still in "To Do" status.  Results are normalized to a flat shape that
  // the rest of the pipeline works with — we avoid leaking raw Jira response shapes
  // into downstream code.
  // ---------------------------------------------------------------------------
  async searchForReadyIssues() {
    const { project, readyLabel } = this.config;

    // ORDER BY created ASC ensures older issues are processed first (FIFO queue).
    const jql = `project = "${project}" AND labels = "${readyLabel}" AND status = "To Do" ORDER BY created ASC`;

    logger.info(`[JiraService] Searching for ready issues — JQL: ${jql}`);

    try {
      // POST /rest/api/3/search/jql replaces the deprecated GET /rest/api/3/search
      // (which was removed and now returns HTTP 410).  JQL and options go in the
      // request body; fields is an array, not a comma-separated string.
      const response = await this.client.post('/rest/api/3/search/jql', {
        jql,
        fields: ['summary', 'status', 'labels', 'attachment', 'description'],
        maxResults: 50,
      });

      const issues = response.data.issues || [];
      logger.info(`[JiraService] Found ${issues.length} ai-ready issue(s).`);

      // Normalize to a pipeline-friendly shape: { key, summary, status, labels, attachments }
      return issues.map((issue) => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status.name,
        labels: issue.fields.labels || [],
        // Each attachment has: { id, filename, size, mimeType, content (download URL) }
        attachments: issue.fields.attachment || [],
        description: issue.fields.description || null,
      }));
    } catch (err) {
      const status = err.status ? ` (HTTP ${err.status})` : '';
      throw new Error(`[JiraService] searchForReadyIssues failed${status}: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // downloadRequirementsAttachment(issueKey, workDir)
  //
  // Fetches fresh attachment metadata from Jira (don't trust cached issue data),
  // locates the file named exactly "requirements.md", downloads its binary content
  // using authenticated Axios, and writes it to {workDir}/{issueKey}/requirements.md.
  //
  // Returns { filePath, content } so callers can pass the text straight to codegen
  // without reading the file again.
  // ---------------------------------------------------------------------------
  async downloadRequirementsAttachment(issueKey, workDir) {
    logger.info(`[JiraService] Fetching attachment list for ${issueKey}...`);

    // Always re-fetch the issue so we have the latest attachment list, not a stale
    // snapshot that may have been captured during the initial poll.
    let attachments;
    try {
      const response = await this.client.get(`/rest/api/3/issue/${issueKey}`, {
        params: { fields: 'attachment' },
      });
      attachments = response.data.fields.attachment || [];
    } catch (err) {
      throw new Error(`[JiraService] Could not fetch issue ${issueKey}: ${err.message}`);
    }

    logger.info(
      `[JiraService] ${issueKey} has ${attachments.length} attachment(s): ` +
        (attachments.map((a) => a.filename).join(', ') || 'none')
    );

    // Case-insensitive match so "Requirements.md" and "REQUIREMENTS.MD" also work.
    const attachment = attachments.find(
      (a) => a.filename.toLowerCase() === 'requirements.md'
    );

    if (!attachment) {
      const found = attachments.map((a) => `"${a.filename}"`).join(', ') || 'none';
      throw new Error(
        `[JiraService] No "requirements.md" attachment on ${issueKey}. ` +
          `Attachments present: ${found}`
      );
    }

    logger.info(
      `[JiraService] Found requirements.md — id=${attachment.id}, ` +
        `size=${attachment.size} bytes, mime=${attachment.mimeType}`
    );

    // The attachment.content field is the absolute download URL supplied by Jira.
    // We must send Basic auth again — Jira attachment URLs are not pre-signed.
    let fileData;
    try {
      const credentials = Buffer.from(
        `${this.config.email}:${this.config.apiToken}`
      ).toString('base64');

      logger.debug(`[JiraService] Downloading attachment from ${attachment.content}`);

      const fileResponse = await axios.get(attachment.content, {
        headers: { Authorization: `Basic ${credentials}` },
        responseType: 'arraybuffer', // binary-safe; we convert to string afterwards
        timeout: 30_000,
      });

      fileData = fileResponse.data;
    } catch (err) {
      throw new Error(
        `[JiraService] Failed to download requirements.md content for ${issueKey}: ${err.message}`
      );
    }

    // Write to {workDir}/{issueKey}/requirements.md, creating all parent dirs.
    const issueDir = path.join(workDir, issueKey);
    const filePath = path.join(issueDir, 'requirements.md');

    try {
      fs.mkdirSync(issueDir, { recursive: true });
      fs.writeFileSync(filePath, fileData);
    } catch (err) {
      throw new Error(
        `[JiraService] Failed to write requirements.md to disk at ${filePath}: ${err.message}`
      );
    }

    const content = Buffer.from(fileData).toString('utf-8');

    logger.info(`[JiraService] requirements.md saved → ${filePath} (${content.length} chars)`);

    return { filePath, content };
  }

  // ---------------------------------------------------------------------------
  // transitionIssue(issueKey, targetStatusName)
  //
  // Jira transitions are referenced by ID, not by status name.  This method
  // looks up the available transitions for the issue first, then posts the
  // matching transition so callers can use friendly names like "In Progress".
  // ---------------------------------------------------------------------------
  async transitionIssue(issueKey, targetStatusName) {
    logger.info(`[JiraService] Transitioning ${issueKey} → "${targetStatusName}"...`);

    // GET available transitions so we can map name → id.
    let transitions;
    try {
      const res = await this.client.get(`/rest/api/3/issue/${issueKey}/transitions`);
      transitions = res.data.transitions || [];
    } catch (err) {
      throw new Error(
        `[JiraService] Could not fetch transitions for ${issueKey}: ${err.message}`
      );
    }

    logger.debug(
      `[JiraService] Available transitions for ${issueKey}: ` +
        transitions.map((t) => `"${t.to.name}" (id=${t.id})`).join(', ')
    );

    const transition = transitions.find(
      (t) => t.to.name.toLowerCase() === targetStatusName.toLowerCase()
    );

    if (!transition) {
      const available = transitions.map((t) => `"${t.to.name}"`).join(', ');
      throw new Error(
        `[JiraService] Transition to "${targetStatusName}" is not available on ${issueKey}. ` +
          `Available targets: ${available}`
      );
    }

    logger.info(
      `[JiraService] Using transition id=${transition.id} ("${transition.name}") for ${issueKey}`
    );

    try {
      await this.client.post(`/rest/api/3/issue/${issueKey}/transitions`, {
        transition: { id: transition.id },
      });
    } catch (err) {
      throw new Error(
        `[JiraService] Failed to post transition for ${issueKey}: ${err.message}`
      );
    }

    logger.info(`[JiraService] ${issueKey} → "${targetStatusName}" ✓`);
  }

  // ---------------------------------------------------------------------------
  // addComment(issueKey, plainText)
  //
  // Jira Cloud REST v3 requires comment bodies in Atlassian Document Format (ADF).
  // Plain strings are rejected with a 400.  We wrap the text in the minimal ADF
  // structure: doc → paragraph → text node.
  // ---------------------------------------------------------------------------
  async addComment(issueKey, plainText) {
    logger.info(`[JiraService] Adding comment to ${issueKey}...`);

    // ADF minimum viable structure for a single paragraph of plain text.
    const adfBody = {
      version: 1,
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: plainText,
            },
          ],
        },
      ],
    };

    try {
      const response = await this.client.post(`/rest/api/3/issue/${issueKey}/comment`, {
        body: adfBody,
      });

      logger.info(
        `[JiraService] Comment added to ${issueKey} — comment id=${response.data.id}`
      );

      return response.data.id;
    } catch (err) {
      throw new Error(`[JiraService] Failed to add comment to ${issueKey}: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  // Extract a human-readable message from an Axios error, preferring Jira's own
  // error body over the generic network error string.
  _enrichAxiosError(err) {
    if (!err.response) return err; // network-level error, no body to inspect

    const { status, data } = err.response;
    const messages = Array.isArray(data?.errorMessages) ? data.errorMessages.join('; ') : '';
    const errors = data?.errors ? JSON.stringify(data.errors) : '';
    const detail = messages || errors || err.message;

    const enriched = new Error(`HTTP ${status}: ${detail}`);
    enriched.status = status;
    enriched.jiraData = data;
    return enriched;
  }
}

module.exports = JiraService;
