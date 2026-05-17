const logger = require('../../utils/logger');

// send-report stage
//
// Sends the QA report email (bug-report.md body + screenshot attachments).
// Email is a best-effort notification — missing / invalid config causes the
// stage to be skipped cleanly rather than failing the pipeline.
//
// MailResult shape: { sent, skipped, messageId, attachmentCount, recipientCount, error }
async function sendReport({ mailerService, issue, deploymentUrl, prUrl, qaReport, testResult }) {
  logger.info(`[Stage: send-report] ${issue.key} — preparing QA report email...`);

  const result = await mailerService.sendQAReport({
    issueKey: issue.key,
    deploymentUrl,
    prUrl,
    qaReport,
    testResult,
  });

  if (result.skipped) {
    logger.warn(`[Stage: send-report] Email stage skipped due to missing configuration`);
  } else if (result.sent) {
    logger.info(
      `[Stage: send-report] ✓ Email sent successfully to ${result.recipientCount} recipient(s)` +
      ` with ${result.attachmentCount} attachment(s)`
    );
  } else {
    logger.warn(`[Stage: send-report] Email not sent: ${result.error}`);
  }

  return result;
}

module.exports = sendReport;
