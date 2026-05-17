const logger = require('../../utils/logger');

// push-to-github stage
//
// Delegates entirely to GitHubService.pushAndCreatePR(), which:
//   1. Inits a git repo in appOutputDir (idempotent)
//   2. Creates the feature branch
//   3. Commits all generated files
//   4. Pushes to origin
//   5. Opens a PR via `gh pr create`
//
// Returns { prUrl, branchName } for downstream stages (report, Jira update).
// Throws on failure so the orchestrator's withRetry can handle transient errors.
async function pushToGitHub({ githubService, issue, appOutputDir }) {
  logger.info(
    `[Stage: push-to-github] Pushing generated app to GitHub for ${issue.key}...`
  );
  logger.info(`[Stage: push-to-github] Source directory: ${appOutputDir}`);

  const { prUrl, branchName } = await githubService.pushAndCreatePR(
    issue.key,
    issue.summary,
    appOutputDir
  );

  logger.info(`[Stage: push-to-github] ✓ Branch : ${branchName}`);
  logger.info(`[Stage: push-to-github] ✓ PR URL : ${prUrl}`);

  return { prUrl, branchName };
}

module.exports = pushToGitHub;
