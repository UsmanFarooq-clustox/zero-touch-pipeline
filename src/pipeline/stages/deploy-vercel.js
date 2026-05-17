const logger = require('../../utils/logger');

// deploy-vercel stage
//
// Delegates to VercelService.deploy(), which:
//   1. Writes vercel.json into appOutputDir
//   2. Runs the Vercel CLI (blocks until READY)
//   3. Polls the deployment URL for HTTP 200
//
// Returns the full DeployResult so downstream stages (report, Jira) have all
// context.  Never throws — VercelService.deploy() is itself non-throwing.
async function deployToVercel({ vercelService, issue, appOutputDir }) {
  logger.info(`[Stage: deploy-vercel] Deploying ${issue.key} to Vercel...`);
  logger.info(`[Stage: deploy-vercel] Source directory: ${appOutputDir}`);

  const deployResult = await vercelService.deploy(issue.key, appOutputDir);

  if (deployResult.deployed) {
    logger.info(`[Stage: deploy-vercel] ✓ Deployment live: ${deployResult.deploymentUrl}`);
  } else {
    logger.warn(
      `[Stage: deploy-vercel] Deployment did not fully succeed for ${issue.key}: ` +
      deployResult.error
    );
  }

  return deployResult;
}

module.exports = deployToVercel;
