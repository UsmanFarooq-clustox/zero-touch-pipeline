# zero-touch-pipeline

A fully automated AI software delivery pipeline. Drop a `requirements.md` onto a Jira ticket, label it `ai-ready`, and walk away. The pipeline polls Jira every 5 minutes, generates a working web app with Claude AI, runs Vitest unit tests, opens a GitHub PR, deploys to Vercel, validates the live URL with Playwright, emails a QA report with screenshots, and closes the Jira ticket — all without human intervention.

```
Jira poll
  └─▶ Download requirements.md
        └─▶ Generate app (Claude AI)
              ├─▶ Run Vitest tests
              ├─▶ Push to GitHub + open PR
              └─▶ Deploy to Vercel
                    └─▶ Playwright QA (acceptance criteria)
                          └─▶ Email report (bug-report.md + screenshots)
                                └─▶ Update Jira → Done
```

---

## Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| Node.js | 18 + | https://nodejs.org |
| npm | 9 + | bundled with Node |
| git | any | https://git-scm.com |
| GitHub CLI (`gh`) | 2 + | https://cli.github.com |
| Vercel CLI | installed automatically | `npm install` |

You also need accounts / API tokens for:

- **Jira Cloud** — project with an `ai-ready` label workflow
- **GitHub** — personal access token (PAT) with `repo` + `workflow` scopes
- **Vercel** — API token + project ID
- **Anthropic** — Claude API key
- **SMTP** — any provider (Gmail, SendGrid, Mailgun, etc.)

---

## Installation

```bash
# 1. Clone and install dependencies
git clone <this-repo>
cd zero-touch-pipeline
npm install

# 2. Install Playwright's Chromium browser
npx playwright install chromium

# 3. Copy the env template and fill in your credentials
cp .env.example .env
```

---

## Configuration

All settings are read from `.env` at startup. Missing required values cause an immediate exit with a clear error message listing every missing key.

### Full `.env` reference

```ini
# ── Jira ──────────────────────────────────────────────────────────────────────
JIRA_HOST=https://your-org.atlassian.net   # no trailing slash
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=                            # Jira → Account settings → Security → API tokens
JIRA_PROJECT_KEY=PROJ                      # e.g. "PROJ", "ZTP", "DEV"
JIRA_READY_LABEL=ai-ready                  # label that triggers the pipeline
JIRA_IN_PROGRESS_STATUS=In Progress        # exact status name in your board
JIRA_DONE_STATUS=Done                      # terminal status the pipeline sets

# ── GitHub ────────────────────────────────────────────────────────────────────
GITHUB_TOKEN=ghp_...                       # PAT: repo + workflow scopes
GITHUB_OWNER=your-org-or-username
GITHUB_REPO=your-repo-name
GITHUB_BASE_BRANCH=main

# ── Vercel ────────────────────────────────────────────────────────────────────
VERCEL_TOKEN=                              # Vercel → Settings → Tokens
VERCEL_TEAM_ID=                            # optional — blank for personal accounts
VERCEL_PROJECT_ID=                         # Vercel project → Settings → General

# ── Anthropic / Claude ────────────────────────────────────────────────────────
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-sonnet-4-6          # or claude-opus-4-7, claude-haiku-4-5-...

# ── SMTP / Email ──────────────────────────────────────────────────────────────
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587                              # 587 = STARTTLS, 465 = SSL
SMTP_USER=you@gmail.com
SMTP_PASS=                                 # Gmail: use an App Password, not your account password
SMTP_FROM="Zero-Touch Pipeline <you@gmail.com>"
REPORT_EMAIL_TO=team@example.com           # comma-separated for multiple recipients

# ── Pipeline tuning ───────────────────────────────────────────────────────────
POLL_CRON="*/5 * * * *"                    # every 5 minutes
WORK_DIR=/tmp/zero-touch-pipeline          # scratch directory for generated files
MAX_RETRIES=3                              # retry attempts per stage
RETRY_DELAY_MS=2000                        # base delay; each retry doubles it
LOG_LEVEL=info                             # error | warn | info | debug
```

---

## Service setup guides

### Jira

1. Open your Jira project → **Project settings → Labels** — ensure the `ai-ready` label exists (or set `JIRA_READY_LABEL` to a label you already use).
2. For each ticket you want the pipeline to process:
   - Set status to **To Do** (or whatever matches `JIRA_IN_PROGRESS_STATUS` as the "not started" state).
   - Add the `ai-ready` label.
   - Attach a file named **`requirements.md`** (exact name, case-insensitive). The pipeline downloads this file and uses it for code generation and QA acceptance criteria.
3. Create a Jira API token at **Account settings → Security → Create and manage API tokens**.

#### requirements.md format

The pipeline extracts acceptance criteria from any of these sections (tried in order):

```markdown
## Acceptance Criteria
- The page title should be "Task Manager"
- A 'Submit' button is visible and clickable
- The task list displays added items
- Mobile layout works at 375 px viewport

## Features
- Users can add tasks with a title and due date
- Completed tasks show a strikethrough style
```

Quoted strings (`'Submit'`, `"Task Manager"`) become targeted Playwright assertions. Bullet points without quotes are classified by keyword and matched heuristically.

---

### GitHub

1. Go to **GitHub → Settings → Developer settings → Personal access tokens → Tokens (classic)**.
2. Generate a new token with scopes: `repo` (full), `workflow`.
3. Set `GITHUB_TOKEN` in `.env`.
4. The pipeline creates branches named `feature/{jira-key}-{short-summary}` and opens PRs against `GITHUB_BASE_BRANCH`.

---

### Vercel

1. Go to **Vercel → Settings → Tokens** — create a token with full access.
2. Set `VERCEL_TOKEN`.
3. For team accounts, find your Team ID at **Vercel → Team settings → General** and set `VERCEL_TEAM_ID`.
4. Find the Project ID at **Vercel → [project] → Settings → General** and set `VERCEL_PROJECT_ID`.

---

### Gmail SMTP

Gmail requires an **App Password** — your normal account password will be rejected.

1. Enable 2-Factor Authentication on your Google account.
2. Go to **Google Account → Security → 2-Step Verification → App passwords**.
3. Create an app password (select "Mail" + "Other").
4. Use the 16-character password as `SMTP_PASS`.

For other providers: SendGrid uses port 587 with `SMTP_USER=apikey` and `SMTP_PASS=<your-sendgrid-api-key>`.

---

## Running

### Single run (no cron)

```bash
npm run pipeline:once
```

Runs one poll cycle and exits. Good for testing your configuration.

### Scheduled mode (every 5 minutes)

```bash
npm start
```

Boots the cron scheduler. Runs one poll immediately on startup, then repeats on `POLL_CRON`. A concurrency guard ensures overlapping runs are skipped rather than stacked.

### Stop

`Ctrl+C` sends `SIGINT`. The scheduler stops accepting new ticks; any in-flight pipeline run completes before the process exits.

---

## Pipeline stages

| # | Stage | What it does | Failure behaviour |
|---|-------|--------------|-------------------|
| 0 | **poll-jira** | JQL query for `ai-ready` issues in `To Do` | Aborts the run; no issues processed |
| 1 | **download-requirements** | Downloads `requirements.md` attachment from Jira | Skips generate-code and all downstream stages |
| 2 | **generate-code** | Calls Claude AI to produce `index.html`, `style.css`, `app.js`, `package.json`, and a Vitest suite | Skips run-tests, push-to-github, deploy-vercel |
| 3 | **run-tests** | Runs Vitest in the generated directory; retries once on failure | Returns a structured result; pipeline continues |
| 4 | **push-to-github** | `git init` → commit → push → `gh pr create` | PR URL is null; pipeline continues to deploy |
| 5 | **deploy-vercel** | `vercel --yes` CLI; polls HTTP until 200 | Deployment URL is null; QA runs with null URL |
| 6 | **run-qa** | Playwright smoke checks + acceptance criteria; screenshots; writes `bug-report.md` | Returns a fallback report; pipeline continues |
| 7 | **send-report** | Nodemailer: HTML body from `bug-report.md` + screenshot attachments | Logs warning; Jira update still runs |
| 8 | **update-jira** | Transitions issue → Done; posts summary comment | Always runs (guaranteed via `finally`) |

> **Resilience rule**: stages 3–7 never stop the pipeline on failure. Stage 8 (update-jira) is wrapped in a `finally` block — it runs even if all other stages crashed.

---

## Output files

After a pipeline run, the work directory (`WORK_DIR/{jiraKey}/`) contains:

```
/tmp/zero-touch-pipeline/PROJ-42/
├── requirements.md          # downloaded from Jira
├── index.html               # AI-generated app entry point
├── style.css                # AI-generated styles
├── app.js                   # AI-generated logic
├── package.json             # app package config
├── vitest.config.mjs        # Vitest configuration
├── tests/
│   └── vitest.test.js       # AI-generated test suite
├── vercel.json              # written by Vercel stage
├── test-results.txt         # Vitest output
├── initial-load.png         # Playwright screenshot (page load)
├── after-interaction.png    # Playwright screenshot (post-click)
└── bug-report.md            # full QA report (also emailed)
```

---

## Logs

```
logs/
├── combined.log    # all levels — info, warn, error, debug
└── error.log       # errors only
```

Console output is colourised (Winston). Set `LOG_LEVEL=debug` in `.env` for verbose output including raw CLI invocations (tokens are redacted).

Each run produces an **execution summary table** in the logs:

```
[Pipeline] ════════════════════════════════════════════════════════════════
[Pipeline] EXECUTION SUMMARY  |  PROJ-42  |  ✓ COMPLETED  |  47.3s
[Pipeline] ────────────────────────────────────────────────────────────────
[Pipeline]   Stage                        Status       Duration
[Pipeline]   ────────────────────────────────────────────────────────────
[Pipeline]   download-requirements        ✓ passed     1.2s
[Pipeline]   generate-code                ✓ passed     8.4s
[Pipeline]   run-tests                    ✓ passed     4.1s
[Pipeline]   push-to-github               ✓ passed     6.3s
[Pipeline]   deploy-vercel                ✓ passed     18.7s
[Pipeline]   run-qa                       ✓ passed     9.2s
[Pipeline]   send-report                  ✓ passed     0.8s
[Pipeline]   update-jira                  ✓ passed     0.6s
[Pipeline] ════════════════════════════════════════════════════════════════
```

---

## Project structure

```
zero-touch-pipeline/
├── cron.js                        # Entry point — boots scheduler + concurrency guard
├── package.json
├── .env.example
├── config/
│   └── index.js                   # Typed config loader + validate()
├── src/
│   ├── pipeline/
│   │   ├── index.js               # Orchestrator: runStage, skipStage, logSummary
│   │   └── stages/
│   │       ├── poll-jira.js
│   │       ├── download-requirements.js
│   │       ├── generate-code.js
│   │       ├── run-tests.js
│   │       ├── push-to-github.js
│   │       ├── deploy-vercel.js
│   │       ├── run-qa.js
│   │       ├── send-report.js
│   │       └── update-jira.js
│   ├── services/
│   │   ├── jira.js                # Jira REST API v3 (download, transition, comment)
│   │   ├── github.js              # git CLI + gh CLI (branch, commit, push, PR)
│   │   ├── vercel.js              # Vercel CLI + HTTP verification
│   │   ├── build-agent.js         # Claude AI code generation
│   │   ├── test-runner.js         # Vitest programmatic runner
│   │   ├── playwright-qa.js       # Chromium smoke tests + bug-report.md
│   │   └── mailer.js              # Nodemailer HTML report + attachments
│   └── utils/
│       ├── logger.js              # Winston: console (coloured) + file transports
│       └── retry.js               # withRetry(fn, {maxRetries, delayMs, label})
├── scripts/
│   └── test-jira-connection.js    # Manual credential verification script
└── logs/                          # Runtime log files (gitignored)
```

---

## Troubleshooting

### "Missing required environment variables: …"

The named variables are empty in `.env`. Every variable listed is required — there are no optional values except `VERCEL_TEAM_ID` (blank for personal accounts).

### Jira: "No ai-ready issues found" (but ticket exists)

Check all three conditions on the ticket:
- Status is exactly **To Do** (or whatever the label resolver queries — the JQL is `status = "To Do"`).
- Label is exactly `ai-ready` (case-sensitive).
- A file named `requirements.md` is attached (name is matched case-insensitively).

### GitHub: "gh: command not found"

Install the GitHub CLI: https://cli.github.com — then re-run `npm start`.

### Vercel: deployment URL never returns 200

The pipeline polls for up to 90 seconds (18 × 5 s). If your deployment takes longer, increase `MAX_POLL_ATTEMPTS` in `src/services/vercel.js` or check the Inspect URL logged at `[Vercel] Inspect URL`.

### Gmail: "Invalid login" or "Username and Password not accepted"

You must use an **App Password**, not your Gmail account password. See [Gmail SMTP](#gmail-smtp) above.

### Playwright: "browserType.launch: Executable doesn't exist"

Run `npx playwright install chromium` to download the browser binary.

### Cron run skipped: "previous run still in progress"

A previous pipeline run is still executing. This is normal if a run takes longer than 5 minutes (e.g., slow Vercel deployments). Increase `POLL_CRON` interval or reduce `MAX_POLL_ATTEMPTS`.

---

## How the orchestrator handles failures

The orchestrator (`src/pipeline/index.js`) wraps every stage in `runStage()` which catches all errors and records them in the `PipelineRun` object without throwing. This means:

- A failed stage logs `✗ [stage-name]` and records the error.
- Downstream stages that depend on the failed stage's output receive `null` and are **skipped** (not failed — they never ran).
- Stages that don't depend on the failed output continue normally.
- `update-jira` is called from a `finally` block — it **always** runs regardless of what happened, ensuring the Jira ticket is always moved to a terminal state.

```
download-requirements  ✗ failed   → Jira API returned 404
generate-code          ⊘ skipped  → no requirements file
run-tests              ⊘ skipped  → no output directory
push-to-github         ⊘ skipped  → no output directory
deploy-vercel          ⊘ skipped  → no output directory
run-qa                 ✓ passed   → ran with null URL (skip result)
send-report            ✓ passed   → sent failure notification
update-jira            ✓ passed   → transitioned → Done, comment posted
```

---

## License

ISC
