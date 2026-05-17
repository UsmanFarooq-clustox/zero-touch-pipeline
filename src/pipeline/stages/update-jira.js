const logger = require('../../utils/logger');

// update-jira stage
//
// 1. Transitions the issue to the configured "done" status.
// 2. Posts a completion comment with deployment URL, PR link, and QA summary.
//
// Both steps are individually try/caught so a failed transition doesn't
// prevent the comment from being posted, and vice versa.
async function updateJira({ jiraService, issue, deploymentUrl, prUrl, qaReport, testResult, mailResult, config }) {
  logger.info(`[Stage: update-jira] Updating Jira issue ${issue.key}...`);

  // ── 1. Transition to "Done" ────────────────────────────────────────────────
  const targetStatus = config.jira.doneStatus;
  try {
    await jiraService.transitionIssue(issue.key, targetStatus);
    logger.info(`[Stage: update-jira] ✓ Transitioned ${issue.key} to "${targetStatus}"`);
  } catch (err) {
    logger.warn(
      `[Stage: update-jira] Could not transition ${issue.key} to "${targetStatus}": ` +
      err.message
    );
  }

  // ── 2. Post summary comment ────────────────────────────────────────────────
  const qaStatus = qaReport
    ? (qaReport.passed ? `✓ Passed (${qaReport.summary})` : `✗ Failed (${qaReport.summary})`)
    : 'Skipped';

  const testStatus = testResult
    ? (testResult.passed
        ? `✓ ${testResult.passedCount}/${testResult.totalCount} passed`
        : `✗ ${testResult.failedCount}/${testResult.totalCount} failed`)
    : 'Skipped';

  const commentLines = [
    '🤖 *zero-touch-pipeline* completed this issue automatically.',
    '',
    `*Deployment:* ${deploymentUrl || 'N/A'}`,
    `*Pull Request:* ${prUrl || 'N/A'}`,
    `*Unit Tests:* ${testStatus}`,
    `*QA:* ${qaStatus}`,
  ];

  if (qaReport && qaReport.bugReportPath) {
    commentLines.push(`*Bug Report:* ${qaReport.bugReportPath}`);
  }

  const sp = qaReport && qaReport.screenshotPaths;
  if (sp && sp.initialLoad) {
    commentLines.push(`*Screenshot:* ${sp.initialLoad}`);
  }

  if (mailResult) {
    let emailStatus;
    if (mailResult.skipped) {
      emailStatus = '⊘ Skipped (email not configured)';
    } else if (mailResult.sent) {
      emailStatus = `✓ Sent (${mailResult.attachmentCount} attachment(s))`;
    } else {
      emailStatus = `✗ Not sent — ${mailResult.error}`;
    }
    commentLines.push(`*Email Report:* ${emailStatus}`);
  }

  const comment = commentLines.join('\n');

  try {
    await jiraService.addComment(issue.key, comment);
    logger.info(`[Stage: update-jira] ✓ Comment added to ${issue.key}`);
  } catch (err) {
    logger.warn(`[Stage: update-jira] Could not add comment to ${issue.key}: ${err.message}`);
  }
}

module.exports = updateJira;
