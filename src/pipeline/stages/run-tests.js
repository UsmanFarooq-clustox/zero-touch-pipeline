const logger = require('../../utils/logger');

// run-tests stage
//
// Calls TestRunnerService.run() which:
//   1. Generates tests/vitest.test.js + vitest.config.mjs in the app dir
//   2. Spawns vitest, captures output
//   3. Retries once internally on failure
//   4. Saves results to workspace/{issueKey}/test-results.txt
//
// This stage NEVER throws for test failures — it returns the TestResult object
// so the pipeline can continue to deploy, report, and update Jira regardless.
// The failure is captured in the structured result and surfaced in the email report.
async function runTests({ testRunnerService, issue, workDir }) {
  // workDir here is appOutputDir: workspace/{issueKey}/generated-app/
  logger.info(
    `[Stage: run-tests] Running Vitest for ${issue.key} in ${workDir}...`
  );

  // Service handles all retries internally and always returns a result object
  const testResult = await testRunnerService.run(issue.key, workDir);

  if (testResult.passed) {
    logger.info(
      `[Stage: run-tests] ✓ Tests passed for ${issue.key} — ` +
      `${testResult.passedCount}/${testResult.totalCount} ` +
      `(attempt ${testResult.attempt})`
    );
  } else {
    logger.warn(
      `[Stage: run-tests] ✗ Tests failed for ${issue.key} — ` +
      `${testResult.passedCount} passed, ${testResult.failedCount} failed ` +
      `(after ${testResult.attempt} attempt(s)). Pipeline continues.`
    );
    if (testResult.failedTests.length > 0) {
      logger.warn(
        `[Stage: run-tests] Failed: ${testResult.failedTests.slice(0, 5).join(' | ')}`
      );
    }
    logger.warn(
      `[Stage: run-tests] Full results → ${testResult.testResultsPath}`
    );
  }

  // Return the full result so the orchestrator can pass it to report/jira stages
  return testResult;
}

module.exports = runTests;
