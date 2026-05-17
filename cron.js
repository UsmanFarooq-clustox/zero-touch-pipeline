require('dotenv').config();

const cron    = require('node-cron');
const logger  = require('./src/utils/logger');
const { config, validate } = require('./config');
const { run } = require('./src/pipeline');

// ─────────────────────────────────────────────────────────────────────────────
// Boot — validate config before doing anything else
// ─────────────────────────────────────────────────────────────────────────────
try {
  validate();
} catch (err) {
  logger.error(`[Boot] Configuration error: ${err.message}`);
  logger.error(`[Boot] Copy .env.example → .env and fill in all required values.`);
  process.exit(1);
}

const pkg = require('./package.json');

logger.info(`[Boot] ════════════════════════════════════════════`);
logger.info(`[Boot] zero-touch-pipeline  v${pkg.version}`);
logger.info(`[Boot] ────────────────────────────────────────────`);
logger.info(`[Boot] Poll schedule : ${config.pipeline.pollIntervalCron}`);
logger.info(`[Boot] Work dir      : ${config.pipeline.workDir}`);
logger.info(`[Boot] Jira project  : ${config.jira.project}`);
logger.info(`[Boot] GitHub repo   : ${config.github.owner}/${config.github.repo}`);
logger.info(`[Boot] Report email  : ${config.mailer.to}`);
logger.info(`[Boot] ════════════════════════════════════════════`);

// ─────────────────────────────────────────────────────────────────────────────
// Concurrency guard
//
// node-cron fires on a fixed wall-clock schedule regardless of how long the
// previous run took.  This flag ensures only one pipeline execution runs at a
// time; a tick that arrives mid-run is logged and dropped.
// ─────────────────────────────────────────────────────────────────────────────
let running = false;

async function scheduledRun(triggeredBy) {
  if (running) {
    logger.warn(
      `[Cron] Skipping run triggered by "${triggeredBy}" — ` +
      `previous run is still in progress.`
    );
    return;
  }

  running = true;
  logger.info(`[Cron] ▶ Run triggered by "${triggeredBy}"`);

  try {
    await run();
  } catch (err) {
    // run() has its own internal error handling — this is a last-resort guard
    logger.error(`[Cron] Unhandled error in pipeline run: ${err.message}`, {
      stack: err.stack,
    });
  } finally {
    running = false;
    logger.info(`[Cron] ✓ Run complete (triggered by "${triggeredBy}")`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Validate cron expression before scheduling
// ─────────────────────────────────────────────────────────────────────────────
if (!cron.validate(config.pipeline.pollIntervalCron)) {
  logger.error(`[Boot] Invalid cron expression: "${config.pipeline.pollIntervalCron}"`);
  logger.error(`[Boot] Set POLL_CRON in .env to a valid 5-field cron string (e.g. "*/5 * * * *")`);
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Run once immediately at startup, then on the cron schedule
// ─────────────────────────────────────────────────────────────────────────────
scheduledRun('startup');

const job = cron.schedule(config.pipeline.pollIntervalCron, () => {
  scheduledRun('cron');
});

logger.info(`[Boot] Scheduler active. Next scheduled run in ~5 minutes.`);
logger.info(`[Boot] Press Ctrl+C to stop.`);

// ─────────────────────────────────────────────────────────────────────────────
// Graceful shutdown — stop accepting new ticks; let in-flight run finish
// ─────────────────────────────────────────────────────────────────────────────
function shutdown(signal) {
  logger.info(`[Boot] ${signal} received — stopping scheduler.`);
  job.stop();
  // Do not call process.exit() — let Node.js drain naturally so any in-flight
  // pipeline run (and its open SMTP / HTTP connections) can complete.
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
