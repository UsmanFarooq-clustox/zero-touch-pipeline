const fs   = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const { createEmailProvider } = require('./email');

// ─────────────────────────────────────────────────────────────────────────────
// MailerService
//
// Sends QA report emails.  Provider is selected by EMAIL_PROVIDER env var
// (nodemailer | resend).  All email settings are read from the mailer config.
//
// Email is a best-effort notification system.  If configuration is missing or
// incomplete, every public method silently skips and returns a MailResult with
// { sent: false, skipped: true } rather than throwing or blocking the pipeline.
//
// Subject format:   QA Report — JIRA-KEY — PASS
//                   QA Report — JIRA-KEY — FAIL
//
// Email body:       bug-report.md rendered as styled HTML
// Attachments:      bug-report.md file
//                   initial-load.png    (inline CID + file attachment)
//                   after-interaction.png (inline CID + file attachment)
//
// Public API
//   isConfigured()
//     → { ok: boolean, reason?: string }
//   sendQAReport({ issueKey, deploymentUrl, qaReport, prUrl, testResult })
//     → MailResult
//   sendFailureAlert({ issueKey, stage, error })
//     → MailResult
//
// MailResult shape
//   { sent, skipped, messageId, attachmentCount, recipientCount, error }
//
// All methods NEVER throw.
// ─────────────────────────────────────────────────────────────────────────────

const CID_INITIAL     = 'screenshot-initial-load';
const CID_INTERACTION = 'screenshot-after-interaction';

// Returned by sendQAReport / sendFailureAlert when email is not configured.
const SKIPPED_RESULT = Object.freeze({
  sent:            false,
  skipped:         true,
  messageId:       null,
  attachmentCount: 0,
  recipientCount:  0,
  error:           null,
});

class MailerService {
  constructor(config) {
    // config: { host, port, user, pass, from, to }
    // EMAIL_PROVIDER env var selects the transport (default: nodemailer)
    this.config    = config;
    this._provider = null;
  }

  // ---------------------------------------------------------------------------
  // isConfigured — checks whether enough config is present to attempt a send.
  //
  // Returns { ok: true } when ready, or { ok: false, reason: string } when not.
  // Does NOT throw.
  // ---------------------------------------------------------------------------
  isConfigured() {
    if (!this.config.to) {
      return { ok: false, reason: 'REPORT_EMAIL_TO is not set' };
    }

    const provider = (process.env.EMAIL_PROVIDER || 'nodemailer').toLowerCase().trim();

    if (provider === 'resend') {
      const apiKey = this.config.apiKey || process.env.RESEND_API_KEY;
      if (!apiKey) return { ok: false, reason: 'RESEND_API_KEY is not set' };
      return { ok: true };
    }

    // nodemailer / default — requires SMTP credentials
    if (!this.config.host) return { ok: false, reason: 'SMTP_HOST is not set' };
    if (!this.config.user) return { ok: false, reason: 'SMTP_USER is not set' };
    if (!this.config.pass) return { ok: false, reason: 'SMTP_PASS is not set' };
    return { ok: true };
  }

  // isConfiguredVerbose — like isConfigured() but also logs the resolved values
  // so you can see exactly what the pipeline picked up from .env at startup.
  logConfiguration() {
    const provider = (process.env.EMAIL_PROVIDER || 'nodemailer').toLowerCase().trim();
    const to   = this.config.to   || '(not set)';
    const from = this.config.from || this.config.user || '(not set)';
    const host = this.config.host || '(not set)';

    logger.info(`[Mailer] Configuration:`);
    logger.info(`[Mailer]   provider  = ${provider}`);
    logger.info(`[Mailer]   SMTP host = ${host}:${this.config.port || 587}`);
    logger.info(`[Mailer]   SMTP user = ${this.config.user || '(not set)'}`);
    logger.info(`[Mailer]   from      = ${from}`);
    logger.info(`[Mailer]   to        = ${to}`);

    const cfg = this.isConfigured();
    if (cfg.ok) {
      logger.info(`[Mailer]   status    = ✓ ready`);
    } else {
      logger.warn(`[Mailer]   status    = ✗ incomplete — ${cfg.reason}`);
    }
    return cfg;
  }

  // ---------------------------------------------------------------------------
  // sendQAReport
  // ---------------------------------------------------------------------------
  async sendQAReport({ issueKey, deploymentUrl, qaReport, prUrl, testResult }) {
    const cfg = this.isConfigured();
    if (!cfg.ok) {
      logger.warn(`[Mailer] Email stage skipped due to missing configuration: ${cfg.reason}`);
      return SKIPPED_RESULT;
    }

    logger.info(`[Mailer] Preparing QA report email for ${issueKey}...`);

    const passed     = !!(qaReport && qaReport.passed);
    const status     = passed ? 'PASS' : 'FAIL';
    const subject    = `QA Report — ${issueKey} — ${status}`;

    const attachments = this._buildAttachments(qaReport);
    const html        = this._buildHtml(issueKey, qaReport, deploymentUrl, prUrl, testResult);

    return this._send({ subject, html, attachments });
  }

  // ---------------------------------------------------------------------------
  // sendFailureAlert
  // ---------------------------------------------------------------------------
  async sendFailureAlert({ issueKey, stage, error }) {
    const cfg = this.isConfigured();
    if (!cfg.ok) {
      logger.warn(`[Mailer] Failure alert skipped due to missing configuration: ${cfg.reason}`);
      return SKIPPED_RESULT;
    }

    logger.info(`[Mailer] Preparing failure alert for ${issueKey} (stage: ${stage})...`);

    const subject = `Pipeline Alert — ${issueKey} — FAILED at "${stage}"`;
    const text = [
      'zero-touch-pipeline failure alert',
      '',
      `Issue  : ${issueKey}`,
      `Stage  : ${stage}`,
      `Error  : ${error}`,
      `Time   : ${new Date().toISOString()}`,
      '',
      'Check the pipeline logs for details.',
    ].join('\n');

    return this._send({ subject, text, attachments: [] });
  }

  // ===========================================================================
  // Internal — send
  // ===========================================================================

  async _send({ subject, html, text, attachments = [] }) {
    const recipients = this._parseRecipients(this.config.to);
    const from       = this.config.from || this.config.user;
    const provider   = (process.env.EMAIL_PROVIDER || 'nodemailer').toLowerCase().trim();

    // Belt-and-suspenders: catch empty recipient list even if isConfigured() passed.
    // This fires when EMAIL_TO is whitespace-only or otherwise unparseable.
    if (recipients.length === 0) {
      logger.warn(`[Mailer] ✗ Email skipped — recipient list is empty`);
      logger.warn(`[Mailer]   Set EMAIL_TO (or REPORT_EMAIL_TO) in .env`);
      return {
        sent: false, skipped: true,
        messageId: null, attachmentCount: attachments.length,
        recipientCount: 0, error: 'No recipient configured (EMAIL_TO is empty)',
      };
    }

    logger.info(`[Mailer] Email enabled — provider=${provider}  SMTP=${this.config.host}:${this.config.port || 587}`);
    logger.info(`[Mailer]   from = ${from}`);
    logger.info(`[Mailer]   to   = ${recipients.join(', ')}`);
    logger.info(`[Mailer] Sending: "${subject}"  attachments=${attachments.length}`);

    try {
      const result = await this._getProvider().send({
        from,
        to:   recipients.join(', '),
        subject,
        html,
        text,
        attachments,
      });

      logger.info(`[Mailer] ✓ Email sent — messageId=${result.messageId}  to=${(result.accepted || recipients).join(', ')}`);

      return {
        sent:            true,
        skipped:         false,
        messageId:       result.messageId,
        attachmentCount: attachments.length,
        recipientCount:  recipients.length,
        error:           null,
      };
    } catch (err) {
      logger.error(`[Mailer] ✗ Email failed — ${err.message}`);
      return {
        sent:            false,
        skipped:         false,
        messageId:       null,
        attachmentCount: attachments.length,
        recipientCount:  recipients.length,
        error:           err.message,
      };
    }
  }

  // ===========================================================================
  // Attachments
  // ===========================================================================

  _buildAttachments(qaReport) {
    const attachments = [];
    if (!qaReport) return attachments;

    // ── bug-report.md ─────────────────────────────────────────────────────────
    const mdPath = qaReport.bugReportPath;
    if (mdPath && fs.existsSync(mdPath)) {
      attachments.push({
        filename:    'bug-report.md',
        path:        mdPath,
        contentType: 'text/markdown; charset=utf-8',
      });
      logger.debug(`[Mailer] Attaching ${mdPath}`);
    }

    // ── Screenshots ───────────────────────────────────────────────────────────
    const shots = [
      {
        cid:  CID_INITIAL,
        file: qaReport.screenshotPaths?.initialLoad,
        name: 'initial-load.png',
      },
      {
        cid:  CID_INTERACTION,
        file: qaReport.screenshotPaths?.afterInteraction,
        name: 'after-interaction.png',
      },
    ];

    for (const s of shots) {
      if (s.file && fs.existsSync(s.file)) {
        attachments.push({
          filename:    s.name,
          path:        s.file,
          cid:         s.cid,           // enables src="cid:..." in HTML body
          contentType: 'image/png',
        });
        logger.debug(`[Mailer] Attaching ${s.file} (cid:${s.cid})`);
      }
    }

    return attachments;
  }

  // ===========================================================================
  // HTML body
  // ===========================================================================

  _buildHtml(issueKey, qaReport, deploymentUrl, prUrl, testResult) {
    const passed      = !!(qaReport && qaReport.passed);
    const headerColor = passed ? '#2e7d32' : '#c62828';
    const statusLabel = passed ? '✅ PASSED' : '❌ FAILED';
    const summary     = (qaReport && qaReport.summary) || 'No QA data available';

    // Render bug-report.md as the main body section (preferred)
    let mdHtml = '';
    const mdPath = qaReport && qaReport.bugReportPath;
    if (mdPath && fs.existsSync(mdPath)) {
      try {
        const raw = fs.readFileSync(mdPath, 'utf-8');
        mdHtml = this._markdownToHtml(raw);
      } catch (err) {
        logger.warn(`[Mailer] Could not read bug-report.md for HTML render: ${err.message}`);
      }
    }

    // If markdown render failed, fall back to the data-driven summary table
    if (!mdHtml) {
      mdHtml = this._fallbackSummaryHtml(qaReport, deploymentUrl, prUrl, testResult);
    }

    // Inline screenshots (shown if email client supports CID)
    const hasInitial     = !!(qaReport?.screenshotPaths?.initialLoad     && fs.existsSync(qaReport.screenshotPaths.initialLoad));
    const hasInteraction = !!(qaReport?.screenshotPaths?.afterInteraction && fs.existsSync(qaReport.screenshotPaths.afterInteraction));

    const screenshotSection = (hasInitial || hasInteraction) ? `
      <div style="margin-top:24px;">
        <h2 style="font-size:15px;color:#333;border-bottom:1px solid #eee;
                   padding-bottom:4px;margin-bottom:12px;">Screenshots</h2>
        <table style="width:100%;border-collapse:collapse;">
          <tr>
            ${hasInitial ? `
            <td style="padding:8px;vertical-align:top;width:50%;">
              <p style="margin:0 0 6px;font-size:12px;font-weight:bold;color:#555;">
                initial-load.png
              </p>
              <img src="cid:${CID_INITIAL}"
                   alt="Initial Load"
                   style="max-width:100%;border:1px solid #e0e0e0;border-radius:4px;">
            </td>` : '<td></td>'}
            ${hasInteraction ? `
            <td style="padding:8px;vertical-align:top;width:50%;">
              <p style="margin:0 0 6px;font-size:12px;font-weight:bold;color:#555;">
                after-interaction.png
              </p>
              <img src="cid:${CID_INTERACTION}"
                   alt="After Interaction"
                   style="max-width:100%;border:1px solid #e0e0e0;border-radius:4px;">
            </td>` : '<td></td>'}
          </tr>
        </table>
      </div>` : '';

    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:Arial,sans-serif;background:#f5f5f5;padding:24px;margin:0;">
  <div style="max-width:720px;margin:0 auto;background:#fff;border-radius:8px;
              overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.12);">

    <div style="background:${headerColor};color:#fff;padding:20px 24px;">
      <h1 style="margin:0;font-size:20px;font-weight:bold;">
        QA Report: ${this._esc(issueKey)}
      </h1>
      <p style="margin:8px 0 0;font-size:15px;opacity:.9;">
        ${statusLabel} &mdash; ${this._esc(summary)}
      </p>
    </div>

    <div style="padding:24px;">
      ${mdHtml}
      ${screenshotSection}
      <p style="margin-top:28px;padding-top:12px;border-top:1px solid #eee;
                font-size:11px;color:#aaa;text-align:center;">
        Generated by <strong>zero-touch-pipeline</strong>
        &middot; ${new Date().toISOString()}
        &middot; See attached <em>bug-report.md</em> for full details
      </p>
    </div>
  </div>
</body>
</html>`;
  }

  // ---------------------------------------------------------------------------
  // _fallbackSummaryHtml — used when bug-report.md is unavailable
  // ---------------------------------------------------------------------------
  _fallbackSummaryHtml(qaReport, deploymentUrl, prUrl, testResult) {
    const checks = (qaReport && qaReport.checks) || [];
    const testSummary = testResult
      ? (testResult.passed
          ? `✓ ${testResult.passedCount}/${testResult.totalCount} passed`
          : `✗ ${testResult.failedCount}/${testResult.totalCount} failed`)
      : 'N/A';

    const rows = checks.map((c, i) => {
      const status = c.passed
        ? '<span style="color:#2e7d32;font-weight:bold;">✅ Pass</span>'
        : '<span style="color:#c62828;font-weight:bold;">❌ Fail</span>';
      return `<tr>
        <td style="padding:6px 10px;border:1px solid #e0e0e0;">${i + 1}</td>
        <td style="padding:6px 10px;border:1px solid #e0e0e0;">${this._esc(c.name || '')}</td>
        <td style="padding:6px 10px;border:1px solid #e0e0e0;">${status}</td>
        <td style="padding:6px 10px;border:1px solid #e0e0e0;color:#555;">${this._esc(c.details || '')}</td>
      </tr>`;
    }).join('');

    return `
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        <tr><td style="padding:4px 0;font-weight:bold;width:120px;">Deployment</td>
            <td>${deploymentUrl ? `<a href="${deploymentUrl}">${this._esc(deploymentUrl)}</a>` : 'N/A'}</td></tr>
        <tr><td style="padding:4px 0;font-weight:bold;">Pull Request</td>
            <td>${prUrl ? `<a href="${prUrl}">${this._esc(prUrl)}</a>` : 'N/A'}</td></tr>
        <tr><td style="padding:4px 0;font-weight:bold;">Unit Tests</td>
            <td>${this._esc(testSummary)}</td></tr>
      </table>
      ${rows ? `
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead><tr style="background:#f5f5f5;">
          <th style="padding:6px 10px;text-align:left;border:1px solid #e0e0e0;">#</th>
          <th style="padding:6px 10px;text-align:left;border:1px solid #e0e0e0;">Check</th>
          <th style="padding:6px 10px;text-align:left;border:1px solid #e0e0e0;">Status</th>
          <th style="padding:6px 10px;text-align:left;border:1px solid #e0e0e0;">Details</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : ''}`;
  }

  // ===========================================================================
  // Markdown-to-HTML renderer
  //
  // Handles the exact format produced by PlaywrightQAService._buildMarkdown():
  //   # / ## / ### headings, GFM tables, --- HR, > blockquote,
  //   ``` code blocks, bullet lists with indented code lines,
  //   **bold**, `inline code`, [text](url)
  // ===========================================================================

  _markdownToHtml(markdown) {
    if (!markdown) return '';

    const lines      = markdown.split('\n');
    const out        = [];
    let inCode       = false;
    let inTable      = false;
    let tableState   = 'header'; // 'header' | 'body'
    let inUl         = false;

    const closeList  = () => { if (inUl)  { out.push('</ul>');               inUl    = false; } };
    const closeTable = () => { if (inTable){ out.push('</tbody></table>');    inTable = false; tableState = 'header'; } };
    const closeAll   = () => { closeList(); closeTable(); };

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const t   = raw.trim();

      // ── code fence ──────────────────────────────────────────────────────────
      if (t.startsWith('```')) {
        if (inCode) {
          out.push('</code></pre>');
          inCode = false;
        } else {
          closeAll();
          out.push(
            '<pre style="background:#f8f8f8;padding:12px 16px;border-radius:4px;' +
            'overflow-x:auto;font-size:12px;line-height:1.5;margin:8px 0;">' +
            '<code>'
          );
          inCode = true;
        }
        continue;
      }
      if (inCode) { out.push(this._esc(raw)); continue; }

      // ── HR ──────────────────────────────────────────────────────────────────
      if (t === '---') {
        closeAll();
        out.push('<hr style="border:none;border-top:1px solid #e0e0e0;margin:20px 0;">');
        continue;
      }

      // ── Headings ─────────────────────────────────────────────────────────────
      const h1 = t.match(/^# (.+)/);
      const h2 = t.match(/^## (.+)/);
      const h3 = t.match(/^### (.+)/);
      if (h1) {
        closeAll();
        out.push(
          `<h1 style="font-size:20px;font-weight:bold;margin:0 0 16px;color:#1a237e;">` +
          `${this._inline(h1[1])}</h1>`
        );
        continue;
      }
      if (h2) {
        closeAll();
        out.push(
          `<h2 style="font-size:15px;font-weight:bold;margin:20px 0 8px;color:#333;` +
          `border-bottom:1px solid #eee;padding-bottom:4px;">${this._inline(h2[1])}</h2>`
        );
        continue;
      }
      if (h3) {
        closeAll();
        out.push(
          `<h3 style="font-size:13px;font-weight:bold;margin:14px 0 5px;color:#555;">` +
          `${this._inline(h3[1])}</h3>`
        );
        continue;
      }

      // ── GFM table ────────────────────────────────────────────────────────────
      if (t.startsWith('|')) {
        const isSeparator = /^\|[-| :]+\|$/.test(t);

        if (!inTable) {
          // First row is the header
          closeList();
          out.push(
            '<table style="width:100%;border-collapse:collapse;margin:8px 0 14px;font-size:13px;">'
          );
          out.push('<thead>');
          out.push(
            '<tr style="background:#f5f5f5;">' +
            this._tableCells(t, 'th') +
            '</tr>'
          );
          inTable    = true;
          tableState = 'header';
        } else if (tableState === 'header' && isSeparator) {
          out.push('</thead><tbody>');
          tableState = 'body';
        } else if (tableState === 'body') {
          out.push('<tr>' + this._tableCells(t, 'td') + '</tr>');
        }
        continue;
      }

      // Close table when we hit a non-table line
      if (inTable) closeTable();

      // ── Blockquote ───────────────────────────────────────────────────────────
      const bq = t.match(/^> (.+)/);
      if (bq) {
        closeList();
        out.push(
          `<blockquote style="border-left:3px solid #ccc;margin:6px 0;` +
          `padding:4px 12px;color:#666;font-style:italic;">` +
          `${this._inline(bq[1])}</blockquote>`
        );
        continue;
      }

      // ── Bullet list ──────────────────────────────────────────────────────────
      const bullet = t.match(/^[-*+] (.+)/);
      if (bullet) {
        if (!inUl) {
          out.push('<ul style="margin:6px 0;padding-left:20px;">');
          inUl = true;
        }
        const content  = bullet[1];
        const nextLine = lines[i + 1];
        // Indented backtick line directly below a bullet:  `  \`/some/path\``
        if (nextLine && /^\s{2,}`[^`]+`\s*$/.test(nextLine)) {
          const pathMatch = nextLine.match(/`([^`]+)`/);
          out.push(
            `<li style="margin:3px 0;">${this._inline(content)}` +
            (pathMatch
              ? `<br><code style="font-size:11px;color:#777;background:#f0f0f0;` +
                `padding:1px 4px;border-radius:2px;">${this._esc(pathMatch[1])}</code>`
              : '') +
            `</li>`
          );
          i++; // consume the path line
        } else {
          out.push(`<li style="margin:3px 0;">${this._inline(content)}</li>`);
        }
        continue;
      }

      // Non-bullet closes an open list
      closeList();

      // ── Empty line ───────────────────────────────────────────────────────────
      if (t === '') continue;

      // ── Paragraph ────────────────────────────────────────────────────────────
      out.push(`<p style="margin:6px 0;color:#444;font-size:14px;">${this._inline(t)}</p>`);
    }

    closeList();
    closeTable();
    if (inCode) out.push('</code></pre>');

    return out.join('\n');
  }

  // Render all cells from a `| a | b | c |` line as <th> or <td>
  _tableCells(line, tag) {
    const isHeader   = tag === 'th';
    const cellStyle  = isHeader
      ? 'padding:6px 10px;text-align:left;border:1px solid #e0e0e0;font-weight:bold;'
      : 'padding:6px 10px;border:1px solid #e0e0e0;';
    return line.trim().slice(1, -1)
      .split('|')
      .map((c) => `<${tag} style="${cellStyle}">${this._inline(c.trim())}</${tag}>`)
      .join('');
  }

  // Inline markdown: escapes HTML entities first, then applies span-level rules
  _inline(text) {
    if (!text) return '';
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      // **bold**
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      // *italic*
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      // `inline code`
      .replace(/`([^`]+)`/g,
        '<code style="background:#f0f0f0;padding:1px 4px;border-radius:2px;font-size:12px;">$1</code>')
      // [text](url)
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g,
        '<a href="$2" style="color:#1565c0;text-decoration:none;">$1</a>');
  }

  // HTML entity escape only (no markdown processing)
  _esc(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  _parseRecipients(to) {
    if (!to) return [];
    return String(to).split(',').map((s) => s.trim()).filter(Boolean);
  }

  _getProvider() {
    if (!this._provider) {
      this._provider = createEmailProvider(this.config);
    }
    return this._provider;
  }
}

module.exports = MailerService;
