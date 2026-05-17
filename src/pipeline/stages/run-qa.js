const logger = require('../../utils/logger');

// run-qa stage
//
// Drives PlaywrightQAService.runQA() against the live deployment URL,
// validating acceptance criteria extracted from requirements.md.
//
// NEVER throws — the service handles all Playwright errors internally and
// always returns a QAReport (with a fallback bug-report.md on crash).
async function runQA({ playwrightQAService, deploymentUrl, issue, requirementsFilePath }) {
  logger.info(`[Stage: run-qa] Running Playwright QA for ${issue.key}...`);

  if (!deploymentUrl) {
    logger.warn(`[Stage: run-qa] No deployment URL — skipping QA for ${issue.key}`);
    return {
      passed:         false,
      checks:         [],
      consoleErrors:  [],
      screenshotPaths: { initialLoad: null, afterInteraction: null },
      bugReportPath:  null,
      summary:        'QA skipped: no deployment URL',
      url:            null,
      durationMs:     0,
      error:          'No deployment URL',
      screenshotPath: null,
    };
  }

  const qaReport = await playwrightQAService.runQA(
    deploymentUrl,
    issue.key,
    requirementsFilePath
  );

  if (qaReport.passed) {
    logger.info(`[Stage: run-qa] ✓ QA passed: ${qaReport.summary}`);
  } else {
    logger.warn(`[Stage: run-qa] QA did not fully pass: ${qaReport.summary}`);
  }

  if (qaReport.bugReportPath) {
    logger.info(`[Stage: run-qa] Bug report: ${qaReport.bugReportPath}`);
  }

  return qaReport;
}

module.exports = runQA;
