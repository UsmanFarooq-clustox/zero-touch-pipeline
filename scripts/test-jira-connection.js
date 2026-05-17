#!/usr/bin/env node
/**
 * Manual Jira connection test.
 *
 * Run:  node scripts/test-jira-connection.js
 *
 * What it checks:
 *   1. Credentials — can we reach the Jira instance at all?
 *   2. Project exists — does the configured project key resolve?
 *   3. Search — does the ai-ready JQL return results (or at least not error)?
 *   4. Attachment download — if any ai-ready issue has requirements.md, download it.
 *   5. Transitions — list available transitions for the first found issue.
 *   6. Comment (dry-run) — show the ADF payload without posting it.
 *
 * Nothing is written to Jira unless you uncomment the comment/transition calls at
 * the bottom.  Safe to run in production.
 */

require('dotenv').config();
const path = require('path');
const os = require('os');

const JiraService = require('../src/services/jira');

// ── Minimal colour helpers so the output is readable without extra deps ────────
const C = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
};

function ok(msg) {
  console.log(`${C.green}✓${C.reset} ${msg}`);
}
function fail(msg) {
  console.error(`${C.red}✗${C.reset} ${msg}`);
}
function warn(msg) {
  console.warn(`${C.yellow}⚠${C.reset}  ${msg}`);
}
function section(title) {
  console.log(`\n${C.bold}${C.cyan}── ${title} ──${C.reset}`);
}

// ── Validate env before doing anything ────────────────────────────────────────
section('Environment');

const required = {
  JIRA_HOST: process.env.JIRA_HOST,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
  JIRA_PROJECT_KEY: process.env.JIRA_PROJECT_KEY,
};

let envOk = true;
for (const [key, value] of Object.entries(required)) {
  if (!value) {
    fail(`${key} is not set`);
    envOk = false;
  } else {
    // Mask credentials — show only first 4 chars
    const display = key.includes('TOKEN') || key.includes('PASS')
      ? value.slice(0, 4) + '****'
      : value;
    ok(`${key} = ${display}`);
  }
}

if (!envOk) {
  console.error('\nAbort: set missing variables in .env and retry.\n');
  process.exit(1);
}

const jiraConfig = {
  host: process.env.JIRA_HOST,
  email: process.env.JIRA_EMAIL,
  apiToken: process.env.JIRA_API_TOKEN,
  project: process.env.JIRA_PROJECT_KEY,
  readyLabel: process.env.JIRA_READY_LABEL || 'ai-ready',
};

const jira = new JiraService(jiraConfig);
const workDir = os.tmpdir();

// ── Run checks sequentially; continue even if one step fails ──────────────────
(async () => {
  let firstIssue = null;

  // ── 1. Credentials / reachability ────────────────────────────────────────────
  section('1 · Credentials & reachability');
  try {
    // A lightweight call: fetch the current user's profile.
    const axios = require('axios');
    const creds = Buffer.from(`${jiraConfig.email}:${jiraConfig.apiToken}`).toString('base64');
    const res = await axios.get(`${jiraConfig.host}/rest/api/3/myself`, {
      headers: { Authorization: `Basic ${creds}`, Accept: 'application/json' },
    });
    ok(`Authenticated as: ${res.data.displayName} <${res.data.emailAddress}>`);
    ok(`Account id: ${res.data.accountId}`);
  } catch (err) {
    fail(`Authentication failed: ${err.message}`);
    warn('Check JIRA_HOST, JIRA_EMAIL, and JIRA_API_TOKEN.');
    // Cannot continue without valid credentials
    process.exit(1);
  }

  // ── 2. Project exists ─────────────────────────────────────────────────────────
  section('2 · Project lookup');
  try {
    const axios = require('axios');
    const creds = Buffer.from(`${jiraConfig.email}:${jiraConfig.apiToken}`).toString('base64');
    const res = await axios.get(
      `${jiraConfig.host}/rest/api/3/project/${jiraConfig.project}`,
      { headers: { Authorization: `Basic ${creds}`, Accept: 'application/json' } }
    );
    ok(`Project "${res.data.name}" (${res.data.key}) found — type: ${res.data.projectTypeKey}`);
  } catch (err) {
    fail(`Project "${jiraConfig.project}" not found: ${err.message}`);
    warn('Check JIRA_PROJECT_KEY.');
  }

  // ── 3. JQL search ────────────────────────────────────────────────────────────
  section(`3 · JQL search (label="${jiraConfig.readyLabel}", status="To Do")`);
  try {
    const issues = await jira.searchForReadyIssues();

    if (issues.length === 0) {
      warn(`No issues found. Create a ticket with label "${jiraConfig.readyLabel}" and status "To Do" to test the full flow.`);
    } else {
      ok(`Found ${issues.length} issue(s):`);
      for (const issue of issues) {
        console.log(
          `   ${C.cyan}${issue.key}${C.reset}  "${issue.summary}"` +
            `  [${issue.attachments.length} attachment(s)]`
        );
      }
      firstIssue = issues[0];
    }
  } catch (err) {
    fail(`JQL search failed: ${err.message}`);
  }

  // ── 4. Attachment download ────────────────────────────────────────────────────
  section('4 · Attachment download (requirements.md)');
  if (!firstIssue) {
    warn('Skipped — no issue found in step 3.');
  } else if (firstIssue.attachments.length === 0) {
    warn(`${firstIssue.key} has no attachments. Upload a requirements.md to test download.`);
  } else {
    const hasReq = firstIssue.attachments.some(
      (a) => a.filename.toLowerCase() === 'requirements.md'
    );
    if (!hasReq) {
      warn(
        `${firstIssue.key} has attachments but no "requirements.md". ` +
          `Found: ${firstIssue.attachments.map((a) => a.filename).join(', ')}`
      );
    } else {
      try {
        const { filePath, content } = await jira.downloadRequirementsAttachment(
          firstIssue.key,
          workDir
        );
        ok(`Downloaded requirements.md → ${filePath}`);
        ok(`Content length: ${content.length} chars`);
        console.log(`\n${C.cyan}── First 300 chars ──${C.reset}`);
        console.log(content.slice(0, 300));
        if (content.length > 300) console.log('...');
      } catch (err) {
        fail(`Download failed: ${err.message}`);
      }
    }
  }

  // ── 5. Available transitions ──────────────────────────────────────────────────
  section('5 · Transitions');
  if (!firstIssue) {
    warn('Skipped — no issue found in step 3.');
  } else {
    try {
      const axios = require('axios');
      const creds = Buffer.from(`${jiraConfig.email}:${jiraConfig.apiToken}`).toString('base64');
      const res = await axios.get(
        `${jiraConfig.host}/rest/api/3/issue/${firstIssue.key}/transitions`,
        { headers: { Authorization: `Basic ${creds}`, Accept: 'application/json' } }
      );
      const transitions = res.data.transitions || [];
      ok(`Available transitions for ${firstIssue.key}:`);
      for (const t of transitions) {
        console.log(`   id=${t.id}  "${t.name}"  →  "${t.to.name}"`);
      }

      // Warn if the configured target statuses are not reachable
      const names = transitions.map((t) => t.to.name.toLowerCase());
      const inProg = process.env.JIRA_IN_PROGRESS_STATUS || 'In Progress';
      const done = process.env.JIRA_DONE_STATUS || 'Done';

      if (!names.includes(inProg.toLowerCase())) {
        warn(`JIRA_IN_PROGRESS_STATUS="${inProg}" not found in available transitions.`);
      } else {
        ok(`JIRA_IN_PROGRESS_STATUS="${inProg}" is reachable.`);
      }
      if (!names.includes(done.toLowerCase())) {
        warn(`JIRA_DONE_STATUS="${done}" not found in available transitions.`);
      } else {
        ok(`JIRA_DONE_STATUS="${done}" is reachable.`);
      }
    } catch (err) {
      fail(`Transition fetch failed: ${err.message}`);
    }
  }

  // ── 6. Comment ADF shape (dry-run) ───────────────────────────────────────────
  section('6 · Comment payload (dry-run — not posted)');
  const sampleComment = `[zero-touch-pipeline] Test comment generated at ${new Date().toISOString()}`;
  const adf = {
    version: 1,
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: sampleComment }] }],
  };
  console.log('ADF body that would be sent:');
  console.log(JSON.stringify(adf, null, 2));
  ok('ADF shape looks valid (not posted — remove the dry-run guard in this script to post).');

  // Uncomment to actually post the comment:
  // if (firstIssue) {
  //   await jira.addComment(firstIssue.key, sampleComment);
  // }

  // ── Summary ──────────────────────────────────────────────────────────────────
  section('Done');
  console.log('All checks complete. Fix any ✗ / ⚠ items above before running the pipeline.\n');
})().catch((err) => {
  console.error(`\n${C.red}Unexpected error:${C.reset}`, err.message);
  process.exit(1);
});
