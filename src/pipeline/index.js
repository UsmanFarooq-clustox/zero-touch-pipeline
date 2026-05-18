const path = require('path');
const logger = require('../utils/logger');
const { withRetry } = require('../utils/retry');
const { config } = require('../../config');

const JiraService        = require('../services/jira');
const GitHubService      = require('../services/github');
const VercelService      = require('../services/vercel');
const BuildAgentService  = require('../services/build-agent');
const TestRunnerService  = require('../services/test-runner');
const PlaywrightQAService = require('../services/playwright-qa');
const MailerService      = require('../services/mailer');

const pollJira            = require('./stages/poll-jira');
const downloadRequirements = require('./stages/download-requirements');
const generateCode        = require('./stages/generate-code');
const runTests            = require('./stages/run-tests');
const pushToGitHub        = require('./stages/push-to-github');
const deployToVercel      = require('./stages/deploy-vercel');
const runQA               = require('./stages/run-qa');
const sendReport          = require('./stages/send-report');
const updateJira          = require('./stages/update-jira');

// ─────────────────────────────────────────────────────────────────────────────
// Services — instantiated once at module load; shared across all pipeline runs
// ─────────────────────────────────────────────────────────────────────────────
const services = {
  jiraService:        new JiraService(config.jira),
  githubService:      new GitHubService(config.github),
  vercelService:      new VercelService(config.vercel),
  buildAgentService:  new BuildAgentService(config.pipeline),
  testRunnerService:  new TestRunnerService(config.pipeline),
  playwrightQAService: new PlaywrightQAService(config),
  mailerService:      new MailerService(config.mailer),
};

// Log resolved email configuration at startup so missing vars are visible immediately.
services.mailerService.logConfiguration();

// ─────────────────────────────────────────────────────────────────────────────
// PipelineRun — tracks status, timing, and result of every stage
//
// Shape
//   { issueKey, issueSummary, startedAt, completedAt, durationMs,
//     status: 'running'|'completed'|'partial'|'failed',
//     stages: { [name]: StageResult } }
//
// StageResult
//   { name, status: 'pending'|'running'|'passed'|'failed'|'skipped',
//     startedAt, completedAt, durationMs, error }
// ─────────────────────────────────────────────────────────────────────────────

const STAGE_ORDER = [
  'download-requirements',
  'generate-code',
  'run-tests',
  'push-to-github',
  'deploy-vercel',
  'run-qa',
  'send-report',
  'update-jira',
];

function createPipelineRun(issue) {
  const stages = {};
  for (const name of STAGE_ORDER) {
    stages[name] = { name, status: 'pending', startedAt: null, completedAt: null, durationMs: null, error: null };
  }
  return {
    issueKey:     issue.key,
    issueSummary: issue.summary || '',
    startedAt:    new Date(),
    completedAt:  null,
    durationMs:   null,
    status:       'running',
    stages,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// runStage — wraps a stage function; NEVER throws
//
// Records timing, updates PipelineRun, returns the stage result or null on
// failure.  All stage errors are caught and logged here — the pipeline always
// advances to the next stage.
// ─────────────────────────────────────────────────────────────────────────────
async function runStage(stageName, pipelineRun, fn) {
  const stage = pipelineRun.stages[stageName];

  stage.status    = 'running';
  stage.startedAt = new Date();

  logger.info(`[Pipeline] ▶  [${stageName}]  started at ${stage.startedAt.toISOString()}`);

  try {
    const result = await fn();

    stage.status      = 'passed';
    stage.completedAt = new Date();
    stage.durationMs  = stage.completedAt - stage.startedAt;

    logger.info(
      `[Pipeline] ✓  [${stageName}]  passed in ${(stage.durationMs / 1000).toFixed(2)}s`
    );

    return result;
  } catch (err) {
    stage.status      = 'failed';
    stage.error       = err.message;
    stage.completedAt = new Date();
    stage.durationMs  = stage.completedAt - stage.startedAt;

    logger.error(
      `[Pipeline] ✗  [${stageName}]  failed in ${(stage.durationMs / 1000).toFixed(2)}s` +
      `\n           Error: ${err.message}`
    );

    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// skipStage — marks a stage as skipped when its dependencies were not met
// ─────────────────────────────────────────────────────────────────────────────
function skipStage(stageName, pipelineRun, reason) {
  const stage       = pipelineRun.stages[stageName];
  const now         = new Date();
  stage.status      = 'skipped';
  stage.error       = reason;
  stage.startedAt   = now;
  stage.completedAt = now;
  stage.durationMs  = 0;

  logger.warn(`[Pipeline] ⊘  [${stageName}]  skipped — ${reason}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// finalizePipelineRun — stamps completion time and derives overall status
// ─────────────────────────────────────────────────────────────────────────────
function finalizePipelineRun(pipelineRun) {
  pipelineRun.completedAt = new Date();
  pipelineRun.durationMs  = pipelineRun.completedAt - pipelineRun.startedAt;

  const stageList = Object.values(pipelineRun.stages);
  if (stageList.some((s) => s.status === 'failed'))       pipelineRun.status = 'failed';
  else if (stageList.some((s) => s.status === 'skipped')) pipelineRun.status = 'partial';
  else                                                     pipelineRun.status = 'completed';
}

// ─────────────────────────────────────────────────────────────────────────────
// logSummary — prints the execution summary table after an issue completes
// ─────────────────────────────────────────────────────────────────────────────
function logSummary(pipelineRun) {
  const { issueKey, issueSummary, stages, status, durationMs } = pipelineRun;
  const duration = durationMs ? `${(durationMs / 1000).toFixed(1)}s` : '?';

  const STATUS_LABEL = {
    completed: '✓ COMPLETED',
    partial:   '⚠ PARTIAL',
    failed:    '✗ FAILED',
    running:   '▶ RUNNING',
  };
  const STAGE_ICON = {
    passed:  '✓', failed: '✗', skipped: '⊘', pending: '·', running: '▶',
  };

  const W   = 64;
  const DIV = '═'.repeat(W);
  const LN  = '─'.repeat(W);

  logger.info(`[Pipeline] ${DIV}`);
  logger.info(`[Pipeline] EXECUTION SUMMARY  |  ${issueKey}  |  ${STATUS_LABEL[status] || status}  |  ${duration}`);
  logger.info(`[Pipeline] ${LN}`);
  logger.info(`[Pipeline]   ${'Stage'.padEnd(28)} ${'Status'.padEnd(12)} Duration`);
  logger.info(`[Pipeline]   ${LN}`);

  for (const stage of Object.values(stages)) {
    const icon  = STAGE_ICON[stage.status] || '?';
    const label = `${icon} ${stage.status}`;
    const dur   = stage.durationMs != null ? `${(stage.durationMs / 1000).toFixed(1)}s` : '-';
    logger.info(`[Pipeline]   ${stage.name.padEnd(28)} ${label.padEnd(12)} ${dur}`);
    if (stage.status === 'failed' && stage.error) {
      const msg = stage.error.length > 90 ? `${stage.error.slice(0, 90)}…` : stage.error;
      logger.info(`[Pipeline]     ↳ ${msg}`);
    }
  }

  logger.info(`[Pipeline] ${LN}`);
  logger.info(`[Pipeline] Issue  : ${issueKey} — "${issueSummary}"`);
  logger.info(`[Pipeline] Started: ${pipelineRun.startedAt.toISOString()}`);
  logger.info(`[Pipeline] Ended  : ${pipelineRun.completedAt?.toISOString() ?? 'N/A'}`);
  logger.info(`[Pipeline] ${DIV}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// processIssue — runs all 8 pipeline stages for a single Jira issue
//
// Guarantees:
//   • Every stage is attempted (or explicitly skipped with a reason)
//   • update-jira always runs, even if every other stage failed
//   • Never throws — errors produce a 'failed' PipelineRun
// ─────────────────────────────────────────────────────────────────────────────
async function processIssue(issue) {
  const retryOpts   = { maxRetries: config.pipeline.maxRetries, delayMs: config.pipeline.retryDelayMs };
  const pipelineRun = createPipelineRun(issue);

  logger.info(`[Pipeline] ─── Issue ${issue.key}: "${issue.summary}" ───`);
  logger.info(`[Pipeline] Pipeline started at ${pipelineRun.startedAt.toISOString()}`);

  // Accumulated outputs — null means the stage was not reached or failed
  let requirementsFilePath = null;
  let appOutputDir         = null;
  let testResult           = null;
  let prUrl                = null;
  let deploymentUrl        = null;
  let qaReport             = null;
  let mailResult           = null;

  try {

    // ── Stage 1: Download requirements ────────────────────────────────────────
    const dlResult = await runStage('download-requirements', pipelineRun, () =>
      withRetry(
        () => downloadRequirements({ ...services, issue, workDir: config.pipeline.workDir }),
        { ...retryOpts, label: `download-requirements:${issue.key}` }
      )
    );
    requirementsFilePath = dlResult?.filePath ?? null;

    // ── Stage 2: Generate code (needs requirementsFilePath) ────────────────────
    if (requirementsFilePath) {
      const genResult = await runStage('generate-code', pipelineRun, () =>
        withRetry(
          () => generateCode({ ...services, issue, requirementsFilePath }),
          { ...retryOpts, label: `generate-code:${issue.key}` }
        )
      );
      appOutputDir = genResult?.outputDir ?? null;
    } else {
      skipStage('generate-code', pipelineRun, 'download-requirements did not produce a requirements file');
    }

    // ── Stages 3-5: Need appOutputDir ─────────────────────────────────────────
    if (appOutputDir) {
      // Stage 3: Run tests
      testResult = await runStage('run-tests', pipelineRun, () =>
        withRetry(
          () => runTests({ ...services, issue, workDir: appOutputDir }),
          { ...retryOpts, label: `run-tests:${issue.key}` }
        )
      );

      // Stage 4: Push to GitHub
      const ghResult = await runStage('push-to-github', pipelineRun, () =>
        withRetry(
          () => pushToGitHub({ ...services, issue, appOutputDir }),
          { ...retryOpts, label: `push-to-github:${issue.key}` }
        )
      );
      prUrl = ghResult?.prUrl ?? null;

      // Stage 5: Deploy to Vercel (runs independently of GitHub push result)
      const deployResult = await runStage('deploy-vercel', pipelineRun, () =>
        withRetry(
          () => deployToVercel({ ...services, issue, appOutputDir }),
          { ...retryOpts, label: `deploy-vercel:${issue.key}` }
        )
      );
      deploymentUrl = deployResult?.deploymentUrl ?? null;
    } else {
      const reason = 'generate-code did not produce an output directory';
      skipStage('run-tests',      pipelineRun, reason);
      skipStage('push-to-github', pipelineRun, reason);
      skipStage('deploy-vercel',  pipelineRun, reason);
    }

    // ── Stage 6: Run QA ────────────────────────────────────────────────────────
    // Always runs — service handles null deploymentUrl gracefully (skip result)
    qaReport = await runStage('run-qa', pipelineRun, () =>
      withRetry(
        () => runQA({ ...services, deploymentUrl, issue, requirementsFilePath }),
        { ...retryOpts, label: `run-qa:${issue.key}` }
      )
    );

    // ── Stage 7: Send email report ─────────────────────────────────────────────
    // Always runs — handles null qaReport / testResult / deploymentUrl gracefully
    mailResult = await runStage('send-report', pipelineRun, () =>
      sendReport({ ...services, issue, deploymentUrl, prUrl, qaReport, testResult })
    );

  } finally {
    // ── Stage 8: Update Jira ───────────────────────────────────────────────────
    // GUARANTEED to run regardless of what happened above.
    // Transitions issue to terminal state and posts a full-pipeline summary comment.
    await runStage('update-jira', pipelineRun, () =>
      updateJira({
        ...services,
        issue,
        deploymentUrl,
        prUrl,
        qaReport,
        testResult,
        mailResult,
        config,
      })
    );

    finalizePipelineRun(pipelineRun);
    logSummary(pipelineRun);
  }

  return pipelineRun;
}

// ─────────────────────────────────────────────────────────────────────────────
// run — entry point for a single poll cycle
//
// Called by cron.js on every scheduled tick.  Polls Jira for new issues and
// processes each one in sequence, then prints an aggregate run summary.
// ─────────────────────────────────────────────────────────────────────────────
async function run() {
  const runStartedAt = new Date();

  logger.info(`[Pipeline] ${'═'.repeat(64)}`);
  logger.info(`[Pipeline] POLL RUN  started at ${runStartedAt.toISOString()}`);
  logger.info(`[Pipeline] ${'═'.repeat(64)}`);

  // ── Poll Jira for ai-ready issues ─────────────────────────────────────────
  let issues;
  try {
    logger.info(`[Pipeline] ▶  [poll-jira]`);
    issues = await pollJira(services);
    logger.info(`[Pipeline] ✓  [poll-jira]  ${issues.length} issue(s) found`);
  } catch (err) {
    logger.error(`[Pipeline] ✗  [poll-jira]  ${err.message}`);
    logger.info(`[Pipeline] Aborting run — cannot continue without issue list.`);
    return;
  }

  if (!issues || issues.length === 0) {
    logger.info(`[Pipeline] No ai-ready issues found. Next check at next cron tick.`);
    logger.info(`[Pipeline] ${'═'.repeat(64)}`);
    return;
  }

  logger.info(`[Pipeline] Processing ${issues.length} issue(s): ${issues.map((i) => i.key).join(', ')}`);

  // ── Process each issue ────────────────────────────────────────────────────
  const results = [];

  for (const issue of issues) {
    logger.info(`[Pipeline] ${'─'.repeat(64)}`);

    let pipelineRun;
    try {
      pipelineRun = await processIssue(issue);
      results.push(pipelineRun);
    } catch (unexpectedErr) {
      // processIssue uses try/finally — this guard should never fire, but belt-and-braces
      logger.error(`[Pipeline] Unexpected error processing ${issue.key}: ${unexpectedErr.message}`);
      results.push({ issueKey: issue.key, status: 'failed' });
      pipelineRun = null;
    }

    // Send a failure alert for hard pipeline failures (stages that prevented
    // meaningful output — i.e. the early blocking stages failed)
    if (pipelineRun && pipelineRun.status === 'failed') {
      const failedStage = Object.values(pipelineRun.stages).find((s) => s.status === 'failed');
      if (failedStage) {
        try {
          await services.mailerService.sendFailureAlert({
            issueKey: issue.key,
            stage:    failedStage.name,
            error:    failedStage.error || 'Unknown error',
          });
        } catch (alertErr) {
          logger.warn(`[Pipeline] Could not send failure alert: ${alertErr.message}`);
        }
      }
    }
  }

  // ── Aggregate run summary ─────────────────────────────────────────────────
  const completed = results.filter((r) => r.status === 'completed').length;
  const partial   = results.filter((r) => r.status === 'partial').length;
  const failed    = results.filter((r) => r.status === 'failed').length;
  const elapsed   = ((Date.now() - runStartedAt) / 1000).toFixed(1);

  logger.info(`[Pipeline] ${'═'.repeat(64)}`);
  logger.info(`[Pipeline] POLL RUN COMPLETE  |  ${elapsed}s total`);
  logger.info(`[Pipeline] Issues: ${results.length} total — ${completed} completed, ${partial} partial, ${failed} failed`);
  logger.info(`[Pipeline] ${'═'.repeat(64)}`);
}

module.exports = { run, processIssue, createPipelineRun };
