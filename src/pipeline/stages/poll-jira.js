const logger = require('../../utils/logger');

async function pollJira({ jiraService }) {
  logger.info('[Stage: poll-jira] Querying Jira for ai-ready issues...');

  // searchForReadyIssues uses JQL:
  //   project = X AND labels = "ai-ready" AND status = "To Do"
  // Returns normalized array: [{ key, summary, status, labels, attachments }]
  const issues = await jiraService.searchForReadyIssues();

  logger.info(`[Stage: poll-jira] ${issues.length} issue(s) ready for processing.`);

  return issues;
}

module.exports = pollJira;
