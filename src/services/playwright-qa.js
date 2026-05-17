const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');

// ─────────────────────────────────────────────────────────────────────────────
// PlaywrightQAService
//
// Launches a real headless Chromium browser, navigates to the live deployment,
// and validates acceptance criteria extracted from requirements.md.
//
// Screenshots saved to workspace/{issueKey}/
//   initial-load.png      — captured right after page load
//   after-interaction.png — captured after the first meaningful user interaction
//
// Bug report saved to workspace/{issueKey}/bug-report.md
//
// Public API
//   runQA(deploymentUrl, issueKey, requirementsFilePath) → QAReport
//
// QAReport shape
//   { passed, checks, consoleErrors, screenshotPaths, bugReportPath,
//     summary, url, durationMs, error,
//     screenshotPath }   ← legacy alias for screenshotPaths.initialLoad
//
// runQA() NEVER throws — all errors produce a fallback report.
// ─────────────────────────────────────────────────────────────────────────────

const GOTO_TIMEOUT_MS   = 30_000;
const ACTION_TIMEOUT_MS =  8_000;
const MAX_CRITERIA      = 15;     // cap to keep QA time reasonable

class PlaywrightQAService {
  constructor(config) {
    // Receives the full config object; needs config.pipeline.workDir
    this.config = config;
  }

  // ---------------------------------------------------------------------------
  // runQA
  //
  // Orchestrates: parse criteria → launch → navigate → screenshots →
  //               structural checks → criteria checks → interaction →
  //               write bug report.
  // ---------------------------------------------------------------------------
  async runQA(deploymentUrl, issueKey, requirementsFilePath) {
    const startMs = Date.now();

    if (!deploymentUrl) {
      return this._finish(issueKey, this._fallbackReport(issueKey, 'No deployment URL provided', startMs));
    }

    logger.info(`[PlaywrightQA] ── Starting QA for ${issueKey} ──`);
    logger.info(`[PlaywrightQA] Target URL : ${deploymentUrl}`);

    const criteria = this._parseAcceptanceCriteria(requirementsFilePath);
    logger.info(`[PlaywrightQA] Criteria   : ${criteria.length} loaded from requirements`);

    const outDir = path.join(this.config.pipeline.workDir, issueKey);
    fs.mkdirSync(outDir, { recursive: true });

    const checks        = [];
    const consoleErrors = [];
    const screenshotPaths = { initialLoad: null, afterInteraction: null };

    let browser = null;
    try {
      const { chromium } = require('@playwright/test');
      browser = await chromium.launch({ headless: true });

      const context = await browser.newContext({
        userAgent: 'zero-touch-pipeline/1.0 PlaywrightQA',
        viewport: { width: 1280, height: 720 },
      });
      const page = await context.newPage();

      // ── Wire console / page-error listeners before navigation ─────────────
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push({
            text: msg.text(),
            url:  msg.location()?.url  || '',
            line: msg.location()?.lineNumber || '',
          });
        }
      });
      page.on('pageerror', (err) => {
        consoleErrors.push({ text: `Uncaught: ${err.message}`, url: '', line: '' });
      });

      // ── 1. Navigate ────────────────────────────────────────────────────────
      let loadOk = false;
      let loadDetail = 'No response';
      try {
        const response = await page.goto(deploymentUrl, {
          waitUntil: 'domcontentloaded',
          timeout: GOTO_TIMEOUT_MS,
        });
        loadOk    = !!response && response.status() === 200;
        loadDetail = response ? `HTTP ${response.status()}` : loadDetail;
      } catch (err) {
        loadDetail = err.message;
      }
      checks.push(_check('page-load', 'Page loads successfully', loadOk, loadDetail, 'structural'));

      // ── 2. Initial screenshot (taken even on load failure) ─────────────────
      screenshotPaths.initialLoad = await this._screenshot(page, path.join(outDir, 'initial-load.png'));

      if (loadOk) {
        // ── 3. Structural smoke checks ───────────────────────────────────────

        const title = await page.title().catch(() => '');
        const titleOk = title.trim().length > 0;
        checks.push(_check('title-present', 'Page has a <title>', titleOk,
          titleOk ? `"${title}"` : 'Empty or missing <title>', 'structural'));

        const bodyText = await page.locator('body')
          .innerText({ timeout: ACTION_TIMEOUT_MS }).catch(() => '');
        const bodyOk = bodyText.trim().length > 10;
        checks.push(_check('body-has-content', 'Page renders meaningful content', bodyOk,
          bodyOk ? `${bodyText.trim().length} chars` : 'Body appears empty', 'structural'));

        const headingCount = await page.locator('h1, h2, h3').count().catch(() => 0);
        checks.push(_check('heading-present', 'Page has at least one heading',
          headingCount > 0,
          headingCount > 0 ? `${headingCount} heading(s) found` : 'No h1/h2/h3 found',
          'structural'));

        // ── 4. Acceptance criteria checks ────────────────────────────────────
        for (const criterion of criteria) {
          const result = await this._runCriterionCheck(page, criterion);
          checks.push(_check(
            `criterion-${criterion.index}`,
            criterion.text.slice(0, 80),
            result.passed,
            result.details,
            'requirements'
          ));
        }

        // ── 5. Interaction + after-interaction screenshot ────────────────────
        await this._tryInteraction(page);
        await new Promise((r) => setTimeout(r, 600));

        // JS error check is after interaction so it captures click-triggered errors
        const noErrors = consoleErrors.length === 0;
        checks.push(_check('no-js-errors', 'No JavaScript console errors', noErrors,
          noErrors
            ? 'No errors detected'
            : `${consoleErrors.length} error(s): ${consoleErrors.slice(0, 2).map((e) => e.text).join('; ')}`,
          'structural'));
      }

      // ── 6. After-interaction screenshot (taken even if load failed) ────────
      screenshotPaths.afterInteraction = await this._screenshot(
        page, path.join(outDir, 'after-interaction.png')
      );

      await browser.close();
      browser = null;
    } catch (err) {
      logger.error(`[PlaywrightQA] Unexpected error: ${err.message}`);
      if (browser) { try { await browser.close(); } catch { /* swallow */ } }

      return this._finish(
        issueKey,
        this._fallbackReport(issueKey, err.message, startMs, checks, consoleErrors, screenshotPaths)
      );
    }

    const passedCount = checks.filter((c) => c.passed).length;
    const passed      = checks.length > 0 && passedCount === checks.length;
    const durationMs  = Date.now() - startMs;

    logger.info(
      `[PlaywrightQA] ${passed ? '✓' : '✗'} ${passedCount}/${checks.length} checks passed` +
      ` in ${(durationMs / 1000).toFixed(1)}s`
    );

    return this._finish(issueKey, {
      passed,
      checks,
      consoleErrors,
      screenshotPaths,
      summary:        `${passedCount}/${checks.length} checks passed`,
      url:            deploymentUrl,
      durationMs,
      error:          null,
      screenshotPath: screenshotPaths.initialLoad, // legacy alias
    });
  }

  // ---------------------------------------------------------------------------
  // _finish — writes bug-report.md, injects bugReportPath into the report
  // ---------------------------------------------------------------------------
  _finish(issueKey, qaReport) {
    const bugReportPath = this._writeBugReport(issueKey, qaReport);
    return { ...qaReport, bugReportPath };
  }

  // ===========================================================================
  // Acceptance criteria parsing
  // ===========================================================================

  // ---------------------------------------------------------------------------
  // _parseAcceptanceCriteria
  //
  // Reads requirements.md and extracts acceptance criteria items.
  // Priority: "## Acceptance Criteria" section > "## Features/Requirements"
  // section > checkbox items anywhere > first bullet list (fallback).
  // ---------------------------------------------------------------------------
  _parseAcceptanceCriteria(filePath) {
    if (!filePath) return [];

    let markdown;
    try {
      markdown = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      logger.warn(`[PlaywrightQA] Could not read requirements file: ${err.message}`);
      return [];
    }

    const lines = markdown.split('\n');

    const CRITERIA_HDR = /^#{1,3}\s+(acceptance\s*criteria|acceptance|criteria)\b/i;
    const FEATURES_HDR = /^#{1,3}\s+(features?|requirements?|user\s*stories|functional\s*requirements?)\b/i;
    const ANY_HDR      = /^#{1,3}\s+/;
    const BULLET       = /^[-*+]\s+(?:\[[x ]\]\s+)?(.+)/i;
    const NUMBERED     = /^\d+\.\s+(.+)/;

    let inCriteria = false;
    let inFeatures = false;
    const items = [];

    for (const line of lines) {
      const t = line.trim();

      if (ANY_HDR.test(t)) {
        inCriteria = CRITERIA_HDR.test(t);
        inFeatures = !inCriteria && FEATURES_HDR.test(t);
        continue;
      }

      if (inCriteria || inFeatures) {
        const m = t.match(BULLET) || t.match(NUMBERED);
        if (m) {
          const text = (m[1] || '').trim();
          if (text.length > 5) {
            items.push({ index: items.length + 1, text, type: this._classify(text) });
          }
        }
      }
    }

    // Fallback 1: checkbox items anywhere in the document
    if (items.length === 0) {
      for (const line of lines) {
        const m = line.trim().match(/^[-*+]\s+\[[x ]\]\s+(.+)/i);
        if (m) {
          const text = m[1].trim();
          items.push({ index: items.length + 1, text, type: this._classify(text) });
        }
      }
    }

    // Fallback 2: first non-trivial bullet list (max 10 items)
    if (items.length === 0) {
      for (const line of lines) {
        const m = line.trim().match(/^[-*+]\s+(?!\[)(.+)/);
        if (m) {
          const text = m[1].trim();
          if (text.length > 10 && items.length < 10) {
            items.push({ index: items.length + 1, text, type: this._classify(text) });
          }
        }
      }
    }

    return items.slice(0, MAX_CRITERIA);
  }

  _classify(text) {
    const t = text.toLowerCase();
    if (/\bbutton\b|click|press|\bsubmit\b/.test(t))           return 'button';
    if (/\binput\b|\bform\b|field|enter|type|fill|search|textarea/.test(t)) return 'form';
    if (/\blink\b|navigate|redirect|\bhref\b|\banchor\b/.test(t)) return 'link';
    if (/\bimage\b|\bimg\b|\bicon\b|\blogo\b|\bphoto\b/.test(t)) return 'image';
    if (/\bheading\b|\btitle\b|\bheader\b|\bh1\b|\bh2\b/.test(t)) return 'heading';
    if (/display|show|visible|appear|render|present|\bview\b/.test(t)) return 'visibility';
    if (/\berror\b|\balert\b|message|notification|toast/.test(t)) return 'message';
    if (/responsive|mobile|resize|viewport|breakpoint/.test(t)) return 'responsive';
    if (/\bcolor\b|\bstyle\b|\btheme\b|\bdark\b|\blight\b/.test(t)) return 'style';
    return 'general';
  }

  // ===========================================================================
  // Criterion execution
  // ===========================================================================

  async _runCriterionCheck(page, criterion) {
    const { text, type } = criterion;

    // Extract quoted search terms from the criterion text
    const quoted = [];
    for (const re of [/'([^']{2,60})'/g, /"([^"]{2,60})"/g]) {
      let m;
      while ((m = re.exec(text)) !== null) quoted.push(m[1]);
    }

    try {
      switch (type) {

        case 'button': {
          if (quoted.length) {
            for (const q of quoted) {
              const byRole = page.getByRole('button', { name: new RegExp(q, 'i') });
              if (await byRole.count().catch(() => 0) > 0)
                return { passed: true, details: `Button "${q}" found` };

              const byInput = page.locator(
                `input[type="submit"][value*="${q}" i], input[type="button"][value*="${q}" i]`
              );
              if (await byInput.count().catch(() => 0) > 0)
                return { passed: true, details: `Submit input "${q}" found` };
            }
            return { passed: false, details: `Button(s) "${quoted.join('", "')}" not found` };
          }
          const n = await page
            .locator('button, input[type="submit"], input[type="button"], [role="button"]')
            .count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} button(s) found` }
            : { passed: false, details: 'No buttons found on page' };
        }

        case 'form': {
          if (quoted.length) {
            for (const q of quoted) {
              const el = page.locator(
                `input[placeholder*="${q}" i], input[name*="${q}" i], ` +
                `[aria-label*="${q}" i], label`
              ).filter({ hasText: new RegExp(q, 'i') });
              if (await el.count().catch(() => 0) > 0)
                return { passed: true, details: `Input/label for "${q}" found` };
            }
          }
          const n = await page
            .locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select')
            .count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} form field(s) found` }
            : { passed: false, details: 'No form inputs found on page' };
        }

        case 'link': {
          if (quoted.length) {
            for (const q of quoted) {
              const el = page.getByRole('link', { name: new RegExp(q, 'i') });
              if (await el.count().catch(() => 0) > 0)
                return { passed: true, details: `Link "${q}" found` };
            }
          }
          const n = await page.locator('a[href]').count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} link(s) found` }
            : { passed: false, details: 'No links found on page' };
        }

        case 'image': {
          if (quoted.length) {
            for (const q of quoted) {
              const el = page.locator(`img[alt*="${q}" i], img[src*="${q}" i], [title*="${q}" i]`);
              if (await el.count().catch(() => 0) > 0)
                return { passed: true, details: `Image matching "${q}" found` };
            }
          }
          const n = await page.locator('img, svg[role="img"]').count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} image(s) found` }
            : { passed: false, details: 'No images found on page' };
        }

        case 'heading': {
          if (quoted.length) {
            for (const q of quoted) {
              const el = page.locator('h1, h2, h3, h4').filter({ hasText: new RegExp(q, 'i') });
              if (await el.count().catch(() => 0) > 0)
                return { passed: true, details: `Heading "${q}" found` };
            }
          }
          const n = await page.locator('h1, h2, h3').count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} heading(s) found` }
            : { passed: false, details: 'No headings found' };
        }

        case 'visibility':
        case 'message':
        case 'general': {
          if (quoted.length) {
            for (const q of quoted) {
              const el = page.getByText(new RegExp(q, 'i'), { exact: false });
              if (await el.count().catch(() => 0) > 0)
                return { passed: true, details: `"${q}" is visible on page` };
            }
            return { passed: false, details: `"${quoted.join('", "')}" not found on page` };
          }
          // No quoted terms: extract key nouns and search for any of them
          const keywords = this._keywords(text);
          for (const kw of keywords) {
            const el = page.getByText(new RegExp(`\\b${kw}\\b`, 'i'), { exact: false });
            if (await el.count().catch(() => 0) > 0)
              return { passed: true, details: `Keyword "${kw}" found on page` };
          }
          // Final fallback — page health
          const bodyOk = await page.locator('body')
            .innerText({ timeout: ACTION_TIMEOUT_MS })
            .then((t) => t.trim().length > 10)
            .catch(() => false);
          return { passed: bodyOk, details: bodyOk ? 'Page is functional' : 'Page appears non-functional' };
        }

        case 'responsive': {
          await page.setViewportSize({ width: 375, height: 667 });
          await new Promise((r) => setTimeout(r, 300));
          const mobileText = await page.locator('body')
            .innerText({ timeout: ACTION_TIMEOUT_MS }).catch(() => '');
          await page.setViewportSize({ width: 1280, height: 720 });
          return mobileText.trim().length > 10
            ? { passed: true,  details: 'Page renders at 375px mobile viewport' }
            : { passed: false, details: 'Page appears broken at 375px mobile viewport' };
        }

        case 'style': {
          const n = await page.locator('link[rel="stylesheet"], style').count().catch(() => 0);
          return n > 0
            ? { passed: true,  details: `${n} stylesheet(s) applied` }
            : { passed: false, details: 'No stylesheets detected' };
        }

        default:
          return { passed: true, details: 'Check not applicable (type unrecognised)' };
      }
    } catch (err) {
      return { passed: false, details: `Check error: ${err.message}` };
    }
  }

  // Extract meaningful keywords from a criterion sentence (filter stop words)
  _keywords(text) {
    const STOP = new Set([
      'the','a','an','is','are','was','were','be','been','have','has','had',
      'do','does','did','will','would','could','should','may','might','shall',
      'can','must','to','of','in','for','on','with','at','by','from','as',
      'or','and','but','not','if','this','that','it','its','user','users',
      'app','page','should','must','need','needs','able','allow','allows',
      'when','then','given','after','before','that','which','able','also',
    ]);
    return text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 3 && !STOP.has(w))
      .slice(0, 3); // try at most 3 keywords
  }

  // ===========================================================================
  // Interaction
  // ===========================================================================

  async _tryInteraction(page) {
    try {
      // Prefer buttons
      const buttons = page.locator(
        'button:visible, input[type="submit"]:visible, input[type="button"]:visible, [role="button"]:visible'
      );
      if (await buttons.count().catch(() => 0) > 0) {
        await buttons.first().click({ timeout: ACTION_TIMEOUT_MS }).catch(() => {});
        logger.debug('[PlaywrightQA] Clicked first visible button');
        return;
      }

      // Try an input
      const inputs = page.locator(
        'input:visible:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea:visible'
      );
      if (await inputs.count().catch(() => 0) > 0) {
        await inputs.first().fill('test input').catch(() => {});
        logger.debug('[PlaywrightQA] Filled first visible input');
        return;
      }

      // Focus a link (won't navigate)
      const links = page.locator('a:visible');
      if (await links.count().catch(() => 0) > 0) {
        await links.first().focus({ timeout: ACTION_TIMEOUT_MS }).catch(() => {});
        logger.debug('[PlaywrightQA] Focused first visible link');
      }
    } catch (err) {
      logger.debug(`[PlaywrightQA] Interaction attempt exception: ${err.message}`);
    }
  }

  // ===========================================================================
  // Screenshot helper
  // ===========================================================================

  async _screenshot(page, filePath) {
    try {
      await page.screenshot({ path: filePath, fullPage: true });
      logger.info(`[PlaywrightQA] Screenshot: ${filePath}`);
      return filePath;
    } catch (err) {
      logger.warn(`[PlaywrightQA] Screenshot failed (${path.basename(filePath)}): ${err.message}`);
      return null;
    }
  }

  // ===========================================================================
  // Bug report
  // ===========================================================================

  _writeBugReport(issueKey, qaReport) {
    const outDir = path.join(this.config.pipeline.workDir, issueKey);
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* exists */ }

    const reportPath = path.join(outDir, 'bug-report.md');
    try {
      fs.writeFileSync(reportPath, this._buildMarkdown(issueKey, qaReport), 'utf-8');
      logger.info(`[PlaywrightQA] Bug report: ${reportPath}`);
    } catch (err) {
      logger.warn(`[PlaywrightQA] Could not write bug report: ${err.message}`);
      return null;
    }
    return reportPath;
  }

  _buildMarkdown(issueKey, qaReport) {
    const {
      checks = [], consoleErrors = [], screenshotPaths = {},
      summary = 'N/A', url, durationMs, error, passed,
    } = qaReport;

    const now          = new Date().toISOString();
    const statusBadge  = passed ? '✅ PASSED' : '❌ FAILED';
    const passedCount  = checks.filter((c) => c.passed).length;
    const duration     = durationMs ? `${(durationMs / 1000).toFixed(1)}s` : 'N/A';

    const L = [];   // lines buffer

    // ── Header ───────────────────────────────────────────────────────────────
    L.push(`# QA Bug Report: ${issueKey}`);
    L.push('');
    L.push(`| Field | Value |`);
    L.push(`|-------|-------|`);
    L.push(`| **Status** | ${statusBadge} |`);
    L.push(`| **Date** | ${now} |`);
    L.push(`| **URL** | ${url ? `[${url}](${url})` : 'N/A'} |`);
    L.push(`| **Duration** | ${duration} |`);
    L.push('');

    // ── Summary ───────────────────────────────────────────────────────────────
    L.push('## Summary');
    L.push('');
    if (error && checks.length === 0) {
      L.push(`QA run encountered a fatal error and could not complete:`);
      L.push('');
      L.push('```');
      L.push(error);
      L.push('```');
    } else {
      L.push(`**${passedCount}/${checks.length}** checks passed.`);
      const jsErrCount = consoleErrors.length;
      L.push(jsErrCount > 0
        ? `**${jsErrCount}** JavaScript console error(s) detected.`
        : 'No JavaScript console errors detected.');
    }
    L.push('');

    // ── Pass/Fail table ───────────────────────────────────────────────────────
    if (checks.length > 0) {
      L.push('## Acceptance Criteria Results');
      L.push('');
      L.push('| # | Check | Source | Status | Details |');
      L.push('|---|-------|--------|--------|---------|');
      checks.forEach((c, i) => {
        const status  = c.passed ? '✅ Pass' : '❌ Fail';
        const source  = c.source === 'requirements' ? '📋 Requirements' : '🔧 Structural';
        const name    = (c.name    || '').replace(/\|/g, '\\|').slice(0, 72);
        const details = (c.details || '').replace(/\|/g, '\\|');
        L.push(`| ${i + 1} | ${name} | ${source} | ${status} | ${details} |`);
      });
      L.push('');
    }

    // ── Failing checks detail ────────────────────────────────────────────────
    const failing = checks.filter((c) => !c.passed);
    if (failing.length > 0) {
      L.push('## Failing Checks');
      L.push('');
      failing.forEach((c) => {
        L.push(`### ❌ ${c.name}`);
        L.push('');
        L.push(`**Details:** ${c.details || 'No details available'}`);
        L.push('');
      });
    }

    // ── Console errors ────────────────────────────────────────────────────────
    L.push('## Console Errors');
    L.push('');
    if (consoleErrors.length === 0) {
      L.push('> No console errors detected.');
    } else {
      L.push(`**${consoleErrors.length} error(s) found during page execution:**`);
      L.push('');
      L.push('```');
      consoleErrors.forEach((e) => {
        const loc = [e.url, e.line].filter(Boolean).join(':');
        L.push(`[ERROR] ${e.text}${loc ? `  (${loc})` : ''}`);
      });
      L.push('```');
    }
    L.push('');

    // ── Screenshots ───────────────────────────────────────────────────────────
    L.push('## Screenshots');
    L.push('');
    const shots = [
      ['initial-load.png',      screenshotPaths.initialLoad,      'Page state on initial load'],
      ['after-interaction.png', screenshotPaths.afterInteraction,  'Page state after first interaction'],
    ];
    shots.forEach(([name, filePath, desc]) => {
      if (filePath) {
        L.push(`- **${name}** — ${desc}`);
        L.push(`  \`${filePath}\``);
      } else {
        L.push(`- **${name}** — ⚠️ Not captured`);
      }
    });
    L.push('');

    // ── Footer ────────────────────────────────────────────────────────────────
    L.push('---');
    L.push('');
    L.push('> 🤖 Generated by **zero-touch-pipeline** Playwright QA');
    L.push('');

    return L.join('\n');
  }

  // ===========================================================================
  // Fallback
  // ===========================================================================

  _fallbackReport(issueKey, reason, startMs, checks = [], consoleErrors = [], screenshotPaths = {}) {
    logger.warn(`[PlaywrightQA] Fallback report for ${issueKey}: ${reason}`);
    return {
      passed:         false,
      checks,
      consoleErrors,
      screenshotPaths: { initialLoad: null, afterInteraction: null, ...screenshotPaths },
      summary:        `QA failed: ${reason}`,
      url:            null,
      durationMs:     Date.now() - startMs,
      error:          reason,
      screenshotPath: null,
    };
  }
}

// ---------------------------------------------------------------------------
// Small factory helper — keeps check construction consistent
// ---------------------------------------------------------------------------
function _check(id, name, passed, details, source) {
  return { id, name, passed, details, source };
}

module.exports = PlaywrightQAService;
