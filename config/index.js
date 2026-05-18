require('dotenv').config();

const config = {
  jira: {
    host: process.env.JIRA_HOST,
    email: process.env.JIRA_EMAIL,
    apiToken: process.env.JIRA_API_TOKEN,
    project: process.env.JIRA_PROJECT_KEY,
    readyLabel: process.env.JIRA_READY_LABEL || 'ai-ready',
    inProgressStatus: process.env.JIRA_IN_PROGRESS_STATUS || 'In Progress',
    doneStatus: process.env.JIRA_DONE_STATUS || 'Done',
  },

  github: {
    token: process.env.GITHUB_TOKEN,
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    baseBranch: process.env.GITHUB_BASE_BRANCH || 'main',
  },

  vercel: {
    token: process.env.VERCEL_TOKEN,
    teamId: process.env.VERCEL_TEAM_ID,
    projectId: process.env.VERCEL_PROJECT_ID,
  },

  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6',
  },

  mailer: {
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    // EMAIL_FROM / EMAIL_TO are the canonical names; SMTP_FROM / REPORT_EMAIL_TO
    // are accepted as fallbacks for backward compatibility.
    from: process.env.EMAIL_FROM || process.env.SMTP_FROM,
    to:   process.env.EMAIL_TO   || process.env.REPORT_EMAIL_TO,
  },

  pipeline: {
    pollIntervalCron: process.env.POLL_CRON || '*/5 * * * *',
    workDir: process.env.WORK_DIR || '/tmp/zero-touch-pipeline',
    maxRetries: parseInt(process.env.MAX_RETRIES || '3', 10),
    retryDelayMs: parseInt(process.env.RETRY_DELAY_MS || '2000', 10),
  },
};

function validate() {
  const required = [
    ['jira.host', config.jira.host],
    ['jira.email', config.jira.email],
    ['jira.apiToken', config.jira.apiToken],
    ['github.token', config.github.token],
    ['github.owner', config.github.owner],
    ['github.repo', config.github.repo],
    ['vercel.token', config.vercel.token],
    ['anthropic.apiKey', config.anthropic.apiKey],
    // Email is optional — missing config skips the stage rather than aborting startup.
  ];

  const missing = required.filter(([, value]) => !value).map(([key]) => key);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

module.exports = { config, validate };
