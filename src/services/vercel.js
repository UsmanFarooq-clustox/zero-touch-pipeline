const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const axios = require('axios');
const logger = require('../utils/logger');
const { sleep } = require('../utils/retry');

const execFileAsync = promisify(execFile);

// ─────────────────────────────────────────────────────────────────────────────
// VercelService
//
// Deploys a generated static app using the Vercel CLI, then verifies the live
// URL is responding with HTTP 200.
//
// The Vercel CLI blocks until the deployment reaches READY state, so no
// separate Vercel API polling is required.  The HTTP verification loop runs
// afterwards to confirm CDN propagation.
//
// Public API
//   deploy(issueKey, appOutputDir) → DeployResult
//
// DeployResult shape
//   { deployed, deploymentUrl, deploymentId, inspectUrl,
//     issueKey, durationMs, error }
//
// deploy() NEVER throws — it always returns a DeployResult so the pipeline
// can continue to report and update Jira even on deployment failure.
// ─────────────────────────────────────────────────────────────────────────────

// HTTP verification: poll every POLL_INTERVAL_MS, up to MAX_POLL_ATTEMPTS times
const MAX_POLL_ATTEMPTS = 18;  // 18 × 5 s = 90 s ceiling
const POLL_INTERVAL_MS  = 5_000;
const HTTP_TIMEOUT_MS   = 12_000;

class VercelService {
  constructor(config) {
    // config.vercel: { token, teamId, projectId }
    this.config = config;
    this.vercelBin = this._resolveVercelBin();
  }

  // ---------------------------------------------------------------------------
  // deploy(issueKey, appOutputDir)
  //
  // Orchestrates: CLI deploy → parse URL → HTTP verification.
  // Catches all errors and returns a structured DeployResult.
  // ---------------------------------------------------------------------------
  async deploy(issueKey, appOutputDir) {
    const startMs = Date.now();

    logger.info(`[Vercel] ── Starting deployment for ${issueKey} ──`);
    logger.info(`[Vercel] Source  : ${appOutputDir}`);
    logger.info(`[Vercel] Binary  : ${this.vercelBin}`);

    if (!fs.existsSync(appOutputDir)) {
      return this._failResult(issueKey, `appOutputDir does not exist: ${appOutputDir}`, startMs);
    }

    // ── 1. Write vercel.json so the CLI knows this is a static site ──────────
    this._writeVercelJson(appOutputDir, issueKey);

    // ── 2. Run the Vercel CLI ────────────────────────────────────────────────
    let cliOutput;
    try {
      cliOutput = await this._runCLI(issueKey, appOutputDir);
    } catch (err) {
      return this._failResult(issueKey, `Vercel CLI error: ${err.message}`, startMs);
    }

    // ── 3. Extract deployment URL from CLI output ────────────────────────────
    const parsed = this._parseCliOutput(cliOutput);

    if (!parsed.deploymentUrl) {
      logger.error(`[Vercel] Could not find deployment URL in CLI output:\n${cliOutput}`);
      return this._failResult(
        issueKey,
        'Vercel CLI succeeded but no deployment URL was found in its output.',
        startMs,
        { cliOutput }
      );
    }

    logger.info(`[Vercel] Deployment URL : ${parsed.deploymentUrl}`);
    if (parsed.inspectUrl) logger.info(`[Vercel] Inspect URL    : ${parsed.inspectUrl}`);

    // ── 4. Poll the URL until HTTP 200 ───────────────────────────────────────
    const verified = await this._verifyHttp(parsed.deploymentUrl);

    if (!verified) {
      // Deployment is ready but URL isn't healthy — return partial success so
      // downstream stages can still report what happened.
      logger.warn(`[Vercel] Deployment URL did not return HTTP 200 within timeout.`);
      return {
        deployed: false,
        deploymentUrl: parsed.deploymentUrl,
        deploymentId: parsed.deploymentId || null,
        inspectUrl: parsed.inspectUrl || null,
        issueKey,
        durationMs: Date.now() - startMs,
        error: `Deployment URL ${parsed.deploymentUrl} did not return HTTP 200 within ${(MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000}s`,
      };
    }

    const durationMs = Date.now() - startMs;
    logger.info(`[Vercel] ✓ Deployment live and healthy in ${(durationMs / 1000).toFixed(1)}s`);

    return {
      deployed: true,
      deploymentUrl: parsed.deploymentUrl,
      deploymentId: parsed.deploymentId || null,
      inspectUrl: parsed.inspectUrl || null,
      issueKey,
      durationMs,
      error: null,
    };
  }

  // ---------------------------------------------------------------------------
  // _writeVercelJson
  //
  // Creates a minimal vercel.json in the app directory.  This guarantees the
  // CLI recognises the project as a static site and doesn't try to detect a
  // framework, which can fail in CI environments.
  // ---------------------------------------------------------------------------
  _writeVercelJson(appOutputDir, issueKey) {
    const projectName = issueKey.toLowerCase().replace(/[^a-z0-9-]/g, '-');

    const config = {
      version: 2,
      name: projectName,
      public: true,
      builds: [
        { src: '**/*.html', use: '@vercel/static' },
        { src: '**/*.css',  use: '@vercel/static' },
        { src: '**/*.js',   use: '@vercel/static' },
      ],
    };

    const vercelJsonPath = path.join(appOutputDir, 'vercel.json');
    fs.writeFileSync(vercelJsonPath, JSON.stringify(config, null, 2), 'utf-8');
    logger.debug(`[Vercel] Wrote vercel.json (project=${projectName})`);
  }

  // ---------------------------------------------------------------------------
  // _runCLI
  //
  // Executes `vercel --token TOKEN --yes` with VERCEL_ORG_ID / VERCEL_PROJECT_ID
  // injected as env vars.  The CLI blocks until the deployment is READY and
  // prints the URL.
  // ---------------------------------------------------------------------------
  async _runCLI(issueKey, appOutputDir) {
    const { token, teamId, projectId } = this.config;

    // Build args — keep --token last so it's easy to redact in logs
    const args = [
      '--yes',      // non-interactive: auto-confirm all prompts
      '--no-clipboard', // don't open browser or copy URL
    ];

    // Scope to team if configured
    if (teamId) {
      args.push('--scope', teamId);
    }

    // Always add token last — it's scrubbed before reaching the logger
    args.push('--token', token);

    // Safe args for logging (token removed)
    const displayArgs = ['vercel', ...args.filter((a) => a !== token)].join(' ');
    logger.info(`[Vercel] Running: ${displayArgs}`);

    // Pass project / org IDs via env so the CLI links to the right project
    const env = { ...process.env, VERCEL_TOKEN: token };
    if (teamId)    env.VERCEL_ORG_ID     = teamId;
    if (projectId) env.VERCEL_PROJECT_ID = projectId;

    // 5-minute hard timeout — Vercel deployments should complete well within this
    try {
      const { stdout, stderr } = await execFileAsync(this.vercelBin, args, {
        cwd: appOutputDir,
        env,
        timeout: 300_000,
        maxBuffer: 10 * 1024 * 1024,
      });

      if (stderr && stderr.trim()) {
        const cleanStderr = this._sanitize(stderr.trim());
        // Vercel CLI writes progress/info to stderr even on success
        cleanStderr.split('\n').forEach((line) => {
          if (line.trim()) logger.debug(`[Vercel:cli] ${line}`);
        });
      }

      if (stdout && stdout.trim()) {
        const cleanStdout = this._sanitize(stdout.trim());
        cleanStdout.split('\n').forEach((line) => {
          if (line.trim()) logger.info(`[Vercel:cli] ${line}`);
        });
      }

      return this._sanitize((stdout || '') + '\n' + (stderr || ''));
    } catch (err) {
      if (err.code === 'ENOENT') {
        throw new Error(
          `Vercel CLI not found at '${this.vercelBin}'. ` +
          `Install it with: npm install -g vercel  OR  npm install --save-dev vercel`
        );
      }

      // Combine stdout/stderr for context (both may contain the error detail)
      const detail = [err.stdout, err.stderr, err.message]
        .filter(Boolean)
        .join('\n');

      throw new Error(this._sanitize(detail));
    }
  }

  // ---------------------------------------------------------------------------
  // _parseCliOutput
  //
  // Extracts deployment URL, inspect URL, and deployment ID from Vercel CLI
  // stdout.  Handles multiple output formats across CLI versions:
  //
  //   v30+:  "✅  Preview: https://proj-xxx.vercel.app [3s]"
  //          "✅  Production: https://proj.vercel.app [3s]"
  //          "🔍  Inspect: https://vercel.com/team/proj/id"
  //   older: bare URL on the last line
  // ---------------------------------------------------------------------------
  _parseCliOutput(output) {
    const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);

    let deploymentUrl = null;
    let inspectUrl    = null;
    let deploymentId  = null;

    for (const line of lines) {
      // Deployment URL: "✅  Preview: URL" or "✅  Production: URL"
      const deployMatch = line.match(
        /(?:Preview|Production|Deployment)[:：]\s+(https?:\/\/[^\s\[\]]+)/i
      );
      if (deployMatch && !deploymentUrl) {
        deploymentUrl = deployMatch[1].replace(/\/$/, '');
      }

      // Inspect URL: "🔍  Inspect: https://vercel.com/..."
      const inspectMatch = line.match(/Inspect[:：]\s+(https?:\/\/vercel\.com\/[^\s\[\]]+)/i);
      if (inspectMatch && !inspectUrl) {
        inspectUrl = inspectMatch[1].replace(/\/$/, '');
      }

      // Deployment ID from inspect URL: .../team/project/DEPLOY_ID
      if (inspectUrl && !deploymentId) {
        const idMatch = inspectUrl.match(/\/([a-zA-Z0-9]{20,})$/);
        if (idMatch) deploymentId = idMatch[1];
      }
    }

    // Fallback 1: any *.vercel.app URL in the output
    if (!deploymentUrl) {
      const m = output.match(/https?:\/\/[^\s\[\]"']+\.vercel\.app\b/);
      if (m) deploymentUrl = m[0].replace(/\/$/, '');
    }

    // Fallback 2: last HTTPS URL in the output (bare URL format, older CLIs)
    if (!deploymentUrl) {
      const allUrls = [...output.matchAll(/https?:\/\/[^\s\[\]"']+/g)];
      if (allUrls.length) {
        deploymentUrl = allUrls[allUrls.length - 1][0].replace(/\/$/, '');
      }
    }

    return { deploymentUrl, inspectUrl, deploymentId };
  }

  // ---------------------------------------------------------------------------
  // _verifyHttp
  //
  // Polls the deployment URL until it returns HTTP 200, or the attempt ceiling
  // is reached.  Returns true if verified, false if timed out.
  //
  // A 200 confirms the static files are being served; anything else (404, 5xx,
  // ECONNREFUSED) means the deployment hasn't fully propagated yet.
  // ---------------------------------------------------------------------------
  async _verifyHttp(url) {
    logger.info(
      `[Vercel] Verifying HTTP response at ${url} ` +
      `(up to ${MAX_POLL_ATTEMPTS} attempts × ${POLL_INTERVAL_MS / 1000}s)...`
    );

    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      try {
        const response = await axios.get(url, {
          timeout: HTTP_TIMEOUT_MS,
          // Don't let axios throw on non-2xx — we want to inspect the status
          validateStatus: () => true,
          // Follow redirects (Vercel may redirect http → https)
          maxRedirects: 5,
          headers: { 'User-Agent': 'zero-touch-pipeline/1.0' },
        });

        logger.info(
          `[Vercel] HTTP check ${attempt}/${MAX_POLL_ATTEMPTS}: ` +
          `${response.status} ${response.statusText || ''}`
        );

        if (response.status === 200) {
          logger.info(`[Vercel] ✓ HTTP 200 confirmed on attempt ${attempt}`);
          return true;
        }

        // Vercel returns 404 while the deployment is still propagating
        // Vercel returns 530 / 5xx on internal errors
        if (response.status >= 500) {
          logger.warn(`[Vercel] Server error ${response.status} — will retry`);
        } else if (response.status === 401 || response.status === 403) {
          // Auth errors won't resolve on retry — fail fast
          logger.error(`[Vercel] Auth error ${response.status} — stopping HTTP verification`);
          return false;
        }
      } catch (networkErr) {
        logger.warn(
          `[Vercel] HTTP check ${attempt}/${MAX_POLL_ATTEMPTS} network error: ` +
          `${networkErr.message}`
        );
      }

      if (attempt < MAX_POLL_ATTEMPTS) {
        logger.debug(`[Vercel] Waiting ${POLL_INTERVAL_MS / 1000}s before next check...`);
        await sleep(POLL_INTERVAL_MS);
      }
    }

    logger.warn(
      `[Vercel] HTTP 200 not received after ${MAX_POLL_ATTEMPTS} attempts ` +
      `(${(MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000}s total)`
    );
    return false;
  }

  // ---------------------------------------------------------------------------
  // _resolveVercelBin
  //
  // Prefers the pipeline-local vercel binary so the pipeline is self-contained.
  // Falls back to the system PATH (globally installed vercel).
  // ---------------------------------------------------------------------------
  _resolveVercelBin() {
    const local = path.resolve(
      __dirname, '..', '..', 'node_modules', '.bin', 'vercel'
    );

    if (fs.existsSync(local)) {
      logger.debug(`[Vercel] Using local binary: ${local}`);
      return local;
    }

    logger.debug(`[Vercel] Local binary not found — falling back to system PATH 'vercel'`);
    return 'vercel';
  }

  // ---------------------------------------------------------------------------
  // _failResult — constructs a consistent failure DeployResult
  // ---------------------------------------------------------------------------
  _failResult(issueKey, error, startMs, extra = {}) {
    logger.error(`[Vercel] Deployment failed: ${error}`);
    return {
      deployed: false,
      deploymentUrl: null,
      deploymentId: null,
      inspectUrl: null,
      issueKey,
      durationMs: Date.now() - startMs,
      error,
      ...extra,
    };
  }

  // ---------------------------------------------------------------------------
  // _sanitize — redacts the Vercel token from any string before logging/throwing
  // ---------------------------------------------------------------------------
  _sanitize(text) {
    if (!text || !this.config.token) return String(text || '');
    return String(text).replace(new RegExp(this.config.token, 'g'), '***TOKEN***');
  }
}

module.exports = VercelService;
