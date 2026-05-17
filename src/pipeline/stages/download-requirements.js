const logger = require('../../utils/logger');

// Accepts workDir (base workspace directory) from the orchestrator context.
// The service will create {workDir}/{issue.key}/ and write requirements.md there.
async function downloadRequirements({ jiraService, issue, workDir }) {
  logger.info(
    `[Stage: download-requirements] Fetching requirements.md for ${issue.key} into ${workDir}...`
  );

  // downloadRequirementsAttachment fetches fresh attachment metadata, finds the
  // exact "requirements.md" file, downloads it authenticated, and writes it to disk.
  // It throws if the attachment is missing or the download fails.
  const { filePath, content } = await jiraService.downloadRequirementsAttachment(
    issue.key,
    workDir
  );

  logger.info(
    `[Stage: download-requirements] requirements.md ready — ${content.length} chars at ${filePath}`
  );

  // Return both so the next stage can pass the path to BuildAgentService (which
  // reads from disk) and the content can be used for logging or prompt injection.
  return { filePath, content };
}

module.exports = downloadRequirements;
