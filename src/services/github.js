const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const logger = require('../utils/logger');

const execFileAsync = promisify(execFile);

// ─────────────────────────────────────────────────────────────────────────────
// GitHubService
//
// All git operations use the system `git` binary.  PR creation uses the GitHub
// CLI (`gh`).  The GitHub token is embedded in the HTTPS remote URL for git auth
// and passed as GH_TOKEN for gh — it is never written to logs.
//
// Public API
//   pushAndCreatePR(issueKey, issueSummary, appOutputDir)
//     → { prUrl, branchName }
// ─────────────────────────────────────────────────────────────────────────────

class GitHubService {
  constructor(config) {
    // config.github: { token, owner, repo, baseBranch }
    this.config = config;
  }

  // ---------------------------------------------------------------------------
  // pushAndCreatePR
  //
  // Full pipeline: init repo → create branch → commit → push → open PR.
  // Each sub-step throws on failure so the pipeline's withRetry can handle
  // transient network errors.
  // ---------------------------------------------------------------------------
  async pushAndCreatePR(issueKey, issueSummary, appOutputDir) {
    logger.info(`[GitHub] ── Starting GitHub automation for ${issueKey} ──`);
    logger.info(`[GitHub] Working directory : ${appOutputDir}`);
    logger.info(`[GitHub] Target repo       : ${this.config.owner}/${this.config.repo}`);

    if (!fs.existsSync(appOutputDir)) {
      throw new Error(`[GitHub] appOutputDir does not exist: ${appOutputDir}`);
    }

    const branchName = this._deriveBranchName(issueKey);
    logger.info(`[GitHub] Branch name       : ${branchName}`);

    await this._initRepo(appOutputDir, branchName);
    await this._stageCommitPush(appOutputDir, branchName, issueKey, issueSummary);
    const prUrl = await this._openPR(appOutputDir, branchName, issueKey, issueSummary);

    logger.info(`[GitHub] ✓ PR ready: ${prUrl}`);
    return { prUrl, branchName };
  }

  // ---------------------------------------------------------------------------
  // _deriveBranchName
  //
  // Produces: feature/{issueKey-lowercased}-{first-4-words-of-summary}
  // Strips non-alphanumeric chars, collapses hyphens, caps at 100 chars.
  // ---------------------------------------------------------------------------
  _deriveBranchName(issueKey) {
    // Timestamp suffix guarantees a unique branch on every pipeline run,
    // preventing "branch already exists" failures on re-runs of the same issue.
    return `feature/${issueKey.toLowerCase()}-${Date.now()}`;
  }

  // ---------------------------------------------------------------------------
  // _initRepo
  //
  // 1. git init (if .git not already present)
  // 2. Configure bot identity for the commit
  // 3. Add remote (token embedded in URL, never logged)
  // 4. Fetch base branch (non-fatal — repo may be new/empty)
  // 5. Create the feature branch
  // ---------------------------------------------------------------------------
  async _initRepo(appOutputDir, branchName) {
    const { owner, repo, token, baseBranch } = this.config;

    // Idempotent: skip init if .git already exists (re-entrant pipeline run)
    if (fs.existsSync(path.join(appOutputDir, '.git'))) {
      logger.info(`[GitHub] .git already exists — skipping git init`);
    } else {
      logger.info(`[GitHub] Running git init...`);
      await this._git(['init'], appOutputDir);
    }

    // Set bot identity so commits are authored cleanly
    logger.info(`[GitHub] Configuring git identity...`);
    await this._git(['config', 'user.email', 'pipeline@zero-touch-pipeline.local'], appOutputDir);
    await this._git(['config', 'user.name', 'zero-touch-pipeline'], appOutputDir);

    // Remove stale remote if this directory was re-used
    try {
      await this._git(['remote', 'remove', 'origin'], appOutputDir);
      logger.debug(`[GitHub] Removed existing 'origin' remote`);
    } catch {
      // No remote yet — that's expected on first run
    }

    // GitHub HTTPS auth requires username:token format — token-only URLs return 403.
    // The sanitized form is logged; the real URL goes directly to the child process.
    const remoteUrl = `https://${owner}:${token}@github.com/${owner}/${repo}.git`;
    logger.info(`[GitHub] Adding remote: https://${owner}:***TOKEN***@github.com/${owner}/${repo}.git`);
    await this._git(['remote', 'add', 'origin', remoteUrl], appOutputDir);

    // Fetch base branch (shallow to save bandwidth)
    logger.info(`[GitHub] Fetching base branch '${baseBranch}'...`);
    let fetched = false;
    try {
      await this._git(['fetch', '--depth=1', 'origin', baseBranch], appOutputDir);
      fetched = true;
      logger.info(`[GitHub] Base branch fetched.`);
    } catch (err) {
      logger.warn(
        `[GitHub] Could not fetch '${baseBranch}' — proceeding with orphan branch. ` +
        `(This is normal for a new/empty repo.) Error: ${err.message}`
      );
    }

    // Create feature branch
    if (fetched) {
      logger.info(`[GitHub] Creating branch '${branchName}' from origin/${baseBranch}...`);
      try {
        // -f (force): discards local changes to files that exist on origin/baseBranch
        // (e.g. a leftover .gitignore from a prior run).  Untracked generated app
        // files are never touched by checkout, so they are always preserved.
        await this._git(['checkout', '-f', '-b', branchName, `origin/${baseBranch}`], appOutputDir);
      } catch (branchErr) {
        // Branch could already exist locally on a re-entrant run
        if (branchErr.message.includes('already exists')) {
          logger.warn(`[GitHub] Branch '${branchName}' already exists locally — checking it out`);
          await this._git(['checkout', '-f', branchName], appOutputDir);
        } else {
          throw branchErr;
        }
      }
    } else {
      logger.info(`[GitHub] Creating orphan branch '${branchName}'...`);
      await this._git(['checkout', '--orphan', branchName], appOutputDir);
      // Orphan checkout may leave stale index entries from a prior commit
      try {
        await this._git(['rm', '-rf', '--cached', '.'], appOutputDir);
      } catch {
        // Ignore — index is likely already empty
      }
    }

    logger.info(`[GitHub] Branch '${branchName}' ready.`);
  }

  // ---------------------------------------------------------------------------
  // _stageCommitPush
  //
  // Writes a .gitignore, stages all files, commits with a conventional message,
  // and pushes the branch to origin.
  // ---------------------------------------------------------------------------
  async _stageCommitPush(appOutputDir, branchName, issueKey, summary) {
    // Ensure node_modules and other junk never get committed
    fs.writeFileSync(
      path.join(appOutputDir, '.gitignore'),
      ['node_modules/', '.DS_Store', '*.log', '.env', ''].join('\n')
    );

    logger.info(`[GitHub] Staging all files...`);
    await this._git(['add', '-A'], appOutputDir);

    // Log the staged file list for observability
    const staged = await this._git(['status', '--short'], appOutputDir);
    logger.info(`[GitHub] Files staged:\n${staged.trim()}`);

    const commitMessage = [
      `feat: [${issueKey}] AI Generated App`,
      ``,
      `Generated automatically by zero-touch-pipeline.`,
      ``,
      `Jira: ${issueKey}`,
      `Summary: ${summary || 'N/A'}`,
    ].join('\n');

    logger.info(`[GitHub] Committing...`);
    await this._git(['commit', '-m', commitMessage], appOutputDir);

    logger.info(
      `[GitHub] Pushing '${branchName}' → ` +
      `https://${this.config.owner}:***TOKEN***@github.com/${this.config.owner}/${this.config.repo}.git`
    );
    await this._git(['push', '-u', 'origin', branchName], appOutputDir);
    logger.info(`[GitHub] Push succeeded.`);
  }

  // ---------------------------------------------------------------------------
  // _openPR
  //
  // Runs `gh pr create`.  Handles the "PR already exists" case by fetching the
  // existing PR URL rather than failing.
  // ---------------------------------------------------------------------------
  async _openPR(appOutputDir, branchName, issueKey, summary) {
    const { owner, repo, baseBranch, token } = this.config;

    const prTitle = `[${issueKey}] AI Generated App`;
    const prBody  = this._buildPRBody(issueKey, summary, branchName);

    logger.info(`[GitHub] Creating PR: "${prTitle}"`);
    logger.info(`[GitHub] ${branchName} → ${baseBranch} in ${owner}/${repo}`);

    // GH_TOKEN / GITHUB_TOKEN is the standard env var for non-interactive gh auth
    const ghEnv = { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token };

    let output;
    try {
      output = await this._gh(
        [
          'pr', 'create',
          '--title', prTitle,
          '--body', prBody,
          '--base', baseBranch,
          '--head', branchName,
          '--repo', `${owner}/${repo}`,
        ],
        appOutputDir,
        ghEnv
      );
    } catch (err) {
      // gh exits non-zero when a PR already exists for this branch
      if (
        err.message.includes('already exists') ||
        err.message.includes('pull request for branch') ||
        err.message.includes('already has a pull request')
      ) {
        logger.warn(`[GitHub] PR already exists for '${branchName}' — fetching existing URL...`);
        return this._findExistingPRUrl(appOutputDir, branchName, ghEnv);
      }
      throw err;
    }

    return this._extractPRUrl(output, `${owner}/${repo}`);
  }

  // Retrieve the URL of an already-open PR for a given head branch
  async _findExistingPRUrl(cwd, branchName, ghEnv) {
    const { owner, repo } = this.config;
    try {
      const out = await this._gh(
        [
          'pr', 'list',
          '--head', branchName,
          '--repo', `${owner}/${repo}`,
          '--json', 'url',
          '--jq', '.[0].url',
        ],
        cwd,
        ghEnv
      );
      const url = out.trim();
      if (url && url.startsWith('https://')) {
        logger.info(`[GitHub] Existing PR found: ${url}`);
        return url;
      }
    } catch (err) {
      logger.warn(`[GitHub] Could not retrieve existing PR URL: ${err.message}`);
    }
    // Return a non-crashing fallback rather than throwing
    return `https://github.com/${this.config.owner}/${this.config.repo}/pulls`;
  }

  // Parse the PR URL out of `gh pr create` stdout
  _extractPRUrl(output, repoPath) {
    const lines = (output || '').trim().split('\n').filter(Boolean);

    // gh pr create prints the URL as the last line
    const lastLine = lines[lines.length - 1];
    if (lastLine && lastLine.startsWith('https://')) return lastLine;

    // Fallback: scan all lines for a GitHub PR URL
    const match = output.match(
      new RegExp(`https://github\\.com/${repoPath.replace('/', '/')}/pull/\\d+`)
    );
    if (match) return match[0];

    // Generic GitHub PR URL anywhere in output
    const generic = output.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
    if (generic) return generic[0];

    logger.warn(`[GitHub] Could not parse PR URL from output: ${this._sanitize(output)}`);
    return `https://github.com/${this.config.owner}/${this.config.repo}/pulls`;
  }

  // ---------------------------------------------------------------------------
  // PR body builder
  // ---------------------------------------------------------------------------
  _buildPRBody(issueKey, summary, branchName) {
    return [
      `## Summary`,
      ``,
      `This PR was created automatically by **zero-touch-pipeline**.`,
      ``,
      `| Field | Value |`,
      `|-------|-------|`,
      `| Jira Issue | \`${issueKey}\` |`,
      `| Summary | ${summary || 'N/A'} |`,
      `| Branch | \`${branchName}\` |`,
      `| Base | \`${this.config.baseBranch}\` |`,
      ``,
      `### Generated Files`,
      ``,
      `| File | Purpose |`,
      `|------|---------|`,
      `| \`index.html\` | Main application entry point |`,
      `| \`style.css\` | Application styles |`,
      `| \`app.js\` | Application logic |`,
      `| \`package.json\` | Package configuration |`,
      `| \`tests/vitest.test.js\` | Automated Vitest test suite |`,
      `| \`vitest.config.mjs\` | Vitest configuration |`,
      ``,
      `---`,
      ``,
      `> 🤖 Generated by **zero-touch-pipeline**`,
    ].join('\n');
  }

  // ---------------------------------------------------------------------------
  // Low-level command wrappers
  // ---------------------------------------------------------------------------

  // _git — runs `git` with automatic token sanitization on all args + output.
  // GIT_TERMINAL_PROMPT=0 and GIT_ASKPASS=echo prevent any interactive password
  // prompt, making every invocation safe for unattended pipeline execution.
  async _git(args, cwd) {
    const displayArgs = args.map((a) => this._sanitize(a));
    logger.debug(`[GitHub] git ${displayArgs.join(' ')}`);
    return this._exec('git', args, cwd, {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'echo',
    });
  }

  // _gh — runs `gh` with the provided env (which includes GH_TOKEN)
  async _gh(args, cwd, env) {
    logger.debug(`[GitHub] gh ${args.join(' ')}`);
    return this._exec('gh', args, cwd, env);
  }

  // _exec — promisified execFile with timeout, buffer limits, and error cleaning
  async _exec(cmd, args, cwd, env) {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        cwd,
        env: env || process.env,
        timeout: 90_000,
        maxBuffer: 10 * 1024 * 1024, // 10 MB
      });

      if (stderr && stderr.trim()) {
        // git and gh write progress to stderr even on success — log at debug
        logger.debug(`[GitHub] ${cmd} stderr: ${this._sanitize(stderr.trim())}`);
      }

      return stdout || '';
    } catch (err) {
      // ENOENT means the binary isn't installed
      if (err.code === 'ENOENT') {
        throw new Error(
          `[GitHub] '${cmd}' not found. ` +
            (cmd === 'gh'
              ? 'Install the GitHub CLI: https://cli.github.com'
              : 'Ensure git is installed and on PATH.')
        );
      }

      // Combine message + stderr, then sanitize before throwing
      const raw = [err.message, err.stderr].filter(Boolean).join('\n');
      throw new Error(this._sanitize(raw));
    }
  }

  // Replace all occurrences of the GitHub token with a placeholder
  _sanitize(text) {
    if (!text || !this.config.token) return String(text || '');
    return String(text).replace(new RegExp(this.config.token, 'g'), '***TOKEN***');
  }
}

module.exports = GitHubService;
