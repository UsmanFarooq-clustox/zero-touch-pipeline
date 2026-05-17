const logger = require('../../utils/logger');

// generate-code stage
//
// Receives:
//   buildAgentService  — BuildAgentService instance
//   issue              — normalized Jira issue object { key, summary, … }
//   requirementsFilePath — absolute path to the downloaded requirements.md
//
// Returns:
//   { outputDir, files }
//     outputDir  — absolute path to workspace/{issueKey}/generated-app/
//     files      — [{ path, content }] array for downstream stages (GitHub, Vercel)
async function generateCode({ buildAgentService, issue, requirementsFilePath }) {
  logger.info(
    `[Stage: generate-code] Building app for ${issue.key} from ${requirementsFilePath}...`
  );

  // BuildAgentService.build() handles:
  //   1. Reading requirements from disk
  //   2. Generating and saving build-prompt.md
  //   3. Executing Claude Code (simulated today, real CLI in future)
  //   4. Writing generated files to workspace/{issueKey}/generated-app/
  const { outputDir, files } = await buildAgentService.build(issue.key, requirementsFilePath);

  logger.info(
    `[Stage: generate-code] ${files.length} file(s) ready in ${outputDir}`
  );

  return { outputDir, files };
}

module.exports = generateCode;
