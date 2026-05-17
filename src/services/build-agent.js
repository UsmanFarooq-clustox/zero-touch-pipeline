const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

// ─────────────────────────────────────────────────────────────────────────────
// BuildAgentService
//
// Orchestrates the "read requirements → generate prompt → build app" pipeline
// stage.  Today the build step is simulated; the public interface is designed
// so that dropping in a real Claude Code CLI call requires changing only
// _executeClaudeCode() — nothing outside this file needs to change.
//
// Public API
//   build(issueKey, requirementsPath) → { outputDir, files[] }
// ─────────────────────────────────────────────────────────────────────────────

class BuildAgentService {
  constructor(config) {
    // config is config.pipeline: { workDir, maxRetries, retryDelayMs, … }
    this.workDir = config.workDir || '/tmp/zero-touch-pipeline';
  }

  // ---------------------------------------------------------------------------
  // build(issueKey, requirementsPath)
  //
  // Main entry point called by the generate-code pipeline stage.
  // Steps:
  //   1. Read requirements.md from disk
  //   2. Generate a Claude Code prompt
  //   3. Save prompt to workspace/{issueKey}/build-prompt.md
  //   4. Execute Claude Code (simulated for now)
  //   5. Return { outputDir, files }
  // ---------------------------------------------------------------------------
  async build(issueKey, requirementsPath) {
    logger.info(`[BuildAgent] Starting build for ${issueKey}`);
    logger.info(`[BuildAgent] Reading requirements from: ${requirementsPath}`);

    // ── 1. Read requirements ─────────────────────────────────────────────────
    let requirementsContent;
    try {
      requirementsContent = fs.readFileSync(requirementsPath, 'utf-8');
    } catch (err) {
      throw new Error(
        `[BuildAgent] Cannot read requirements file at "${requirementsPath}": ${err.message}`
      );
    }

    if (!requirementsContent.trim()) {
      throw new Error(`[BuildAgent] requirements.md is empty for ${issueKey}`);
    }

    logger.info(`[BuildAgent] Requirements loaded — ${requirementsContent.length} chars`);

    // ── 2. Generate prompt ───────────────────────────────────────────────────
    const promptContent = this._generatePrompt(issueKey, requirementsContent);
    logger.info(`[BuildAgent] Build prompt generated — ${promptContent.length} chars`);

    // ── 3. Save prompt to disk ───────────────────────────────────────────────
    const promptPath = this._savePrompt(issueKey, promptContent);
    logger.info(`[BuildAgent] Build prompt saved → ${promptPath}`);

    // ── 4. Execute (real CLI call or simulation) ─────────────────────────────
    const outputDir = path.join(this.workDir, issueKey, 'generated-app');
    fs.mkdirSync(outputDir, { recursive: true });

    logger.info(`[BuildAgent] Output directory ready: ${outputDir}`);

    const files = await this._executeClaudeCode(
      issueKey,
      promptPath,
      outputDir,
      requirementsContent
    );

    logger.info(
      `[BuildAgent] Build complete for ${issueKey} — ${files.length} file(s) generated`
    );
    files.forEach((f) => logger.debug(`[BuildAgent]   ${f.path}`));

    return { outputDir, files };
  }

  // ---------------------------------------------------------------------------
  // _generatePrompt(issueKey, requirementsContent)
  //
  // Produces a structured markdown prompt that gives Claude Code everything it
  // needs to build the app autonomously in one shot.  The prompt is saved so it
  // can be audited alongside the generated output.
  // ---------------------------------------------------------------------------
  _generatePrompt(issueKey, requirementsContent) {
    const timestamp = new Date().toISOString();

    return `# Zero-Touch Pipeline — Build Prompt
## Issue: ${issueKey}
## Generated: ${timestamp}

---

## Role

You are an expert software engineer working inside an automated CI/CD pipeline.
Your output will be deployed directly to Vercel and tested by Playwright without
any human review.  Work autonomously — **do not ask any questions**.

---

## Requirements

The following requirements were written by the product team.  Implement them exactly.
Do not add features that are not listed.  Do not remove features that are listed.

\`\`\`markdown
${requirementsContent}
\`\`\`

---

## Deliverables

Create the following files in the current working directory.  Every file must be
complete and working — no TODO comments, no placeholder code.

| File | Purpose |
|------|---------|
| \`index.html\` | Main application entry point (must work when opened directly in a browser) |
| \`style.css\` | All CSS styles |
| \`app.js\` | All JavaScript logic |
| \`package.json\` | Minimal Vercel-compatible package.json with a \`test\` script |
| \`tests/smoke.test.js\` | Smoke tests using Node.js built-in \`node:test\` runner |

---

## Technical Constraints

- **Framework**: None. Use plain HTML5, CSS3, and vanilla JavaScript.
- **Deployment target**: Vercel static hosting — no server-side runtime required.
- **Browser support**: Modern Chrome/Firefox/Safari (no IE compatibility needed).
- **Dependencies**: Zero npm runtime dependencies. Tests may use \`node:test\` and \`node:fs\`.
- **Code style**: Clean, readable code. No minification.

---

## Test Requirements

\`tests/smoke.test.js\` must include at minimum:

1. Verify \`index.html\` exists and is non-empty
2. Verify \`index.html\` contains a valid \`<!DOCTYPE html>\` declaration
3. Verify \`index.html\` contains a \`<title>\` element
4. Verify the \`package.json\` is valid JSON
5. Any feature-specific checks that can be validated from the file contents

All tests must pass when run with: \`npm test\`

---

## Behaviour Rules

- Implement every requirement listed above.
- Make all interactive elements functional.
- Handle edge cases the user might encounter (empty inputs, errors, etc.).
- Use semantic HTML elements.
- Make the UI clean and professional — it is a demo to stakeholders.
- Add a small "Built by zero-touch-pipeline" footer with issue key \`${issueKey}\`.

---

## How to Proceed

1. Read the requirements above carefully.
2. Create each file listed in the Deliverables table.
3. When done, output a one-line summary: \`BUILD_COMPLETE: <n> files written\`.
`;
  }

  // ---------------------------------------------------------------------------
  // _savePrompt(issueKey, promptContent)
  //
  // Writes the prompt to workspace/{issueKey}/build-prompt.md.
  // Returns the absolute file path.
  // ---------------------------------------------------------------------------
  _savePrompt(issueKey, promptContent) {
    const issueDir = path.join(this.workDir, issueKey);
    fs.mkdirSync(issueDir, { recursive: true });

    const promptPath = path.join(issueDir, 'build-prompt.md');
    fs.writeFileSync(promptPath, promptContent, 'utf-8');

    return promptPath;
  }

  // ---------------------------------------------------------------------------
  // _executeClaudeCode(issueKey, promptPath, outputDir, requirementsContent)
  //
  // SIMULATION MODE — generates a realistic sample app without calling the CLI.
  //
  // ─── Real Claude Code CLI integration (future) ───────────────────────────
  //
  //   const { execFile } = require('child_process');
  //   const { promisify } = require('util');
  //   const execFileAsync = promisify(execFile);
  //
  //   const promptText = fs.readFileSync(promptPath, 'utf-8');
  //
  //   // Run Claude Code in non-interactive print mode inside the output directory.
  //   // --print        → print the response and exit (non-interactive)
  //   // --no-confirm   → skip all confirmation prompts
  //   const { stdout, stderr } = await execFileAsync(
  //     'claude',
  //     ['--print', '--no-confirm', promptText],
  //     { cwd: outputDir, timeout: 300_000 }
  //   );
  //
  //   logger.info(`[BuildAgent] Claude Code stdout:\n${stdout}`);
  //   if (stderr) logger.warn(`[BuildAgent] Claude Code stderr:\n${stderr}`);
  //
  //   // Scan outputDir for all written files and return them as { path, content }
  //   return this._scanOutputDir(outputDir);
  //
  // ─────────────────────────────────────────────────────────────────────────
  async _executeClaudeCode(issueKey, promptPath, outputDir, requirementsContent) {
    logger.info(`[BuildAgent] ⚙  SIMULATION MODE — generating sample app for ${issueKey}`);
    logger.info(`[BuildAgent]    Prompt: ${promptPath}`);
    logger.info(`[BuildAgent]    Output: ${outputDir}`);

    // Parse the requirements once so all generators share the same extracted data.
    const parsed = this._parseRequirements(requirementsContent, issueKey);

    const fileDefs = [
      { relPath: 'index.html',          content: this._generateIndexHtml(issueKey, parsed) },
      { relPath: 'style.css',           content: this._generateStyleCss(parsed) },
      { relPath: 'app.js',              content: this._generateAppJs(parsed) },
      { relPath: 'package.json',        content: this._generatePackageJson(issueKey, parsed) },
      { relPath: 'tests/smoke.test.js', content: this._generateSmokeTest(issueKey, parsed) },
    ];

    // Write every file to the output directory
    for (const { relPath, content } of fileDefs) {
      const absPath = path.join(outputDir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, 'utf-8');
      logger.debug(`[BuildAgent]   wrote ${relPath} (${content.length} chars)`);
    }

    // Return the canonical { path, content } array used by downstream stages
    return fileDefs.map(({ relPath, content }) => ({ path: relPath, content }));
  }

  // ---------------------------------------------------------------------------
  // _scanOutputDir(outputDir)  [used by real CLI path]
  //
  // Walks the outputDir tree and returns every file as { path, content }.
  // Relative paths are used so Vercel deployment and GitHub push stay portable.
  // ---------------------------------------------------------------------------
  _scanOutputDir(outputDir) {
    const results = [];

    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else {
          results.push({
            path: path.relative(outputDir, abs),
            content: fs.readFileSync(abs, 'utf-8'),
          });
        }
      }
    };

    walk(outputDir);
    return results;
  }

  // ---------------------------------------------------------------------------
  // _parseRequirements(markdownContent, issueKey)
  //
  // Lightweight markdown parser — extracts title, feature bullets, and section
  // headings so the generators can produce contextually accurate output instead
  // of a purely generic placeholder.
  // ---------------------------------------------------------------------------
  _parseRequirements(markdownContent, issueKey) {
    const lines = markdownContent.split('\n');

    let title = null;
    const features = [];
    const sections = [];
    let description = '';
    let capturingDesc = false;

    for (const line of lines) {
      const trimmed = line.trim();

      if (!title && trimmed.startsWith('# ')) {
        title = trimmed.slice(2).trim();
        capturingDesc = true;
        continue;
      }

      if (trimmed.startsWith('## ')) {
        sections.push(trimmed.slice(3).trim());
        capturingDesc = false;
        continue;
      }

      if (capturingDesc && trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('-') && !trimmed.startsWith('*')) {
        description += (description ? ' ' : '') + trimmed;
      }

      if (trimmed.match(/^[-*]\s+.+/)) {
        features.push(trimmed.replace(/^[-*]\s+/, '').trim());
      }
    }

    return {
      title: title || `App — ${issueKey}`,
      description: description.slice(0, 200) || 'A web application built by the zero-touch pipeline.',
      features: features.slice(0, 8),
      sections: sections.slice(0, 6),
      issueKey,
    };
  }

  // ---------------------------------------------------------------------------
  // File generators
  // Each generator receives the parsed requirements object and returns a string.
  // ---------------------------------------------------------------------------

  _generateIndexHtml(issueKey, parsed) {
    const featureItems = parsed.features.length
      ? parsed.features.map((f) => `        <li>${_escHtml(f)}</li>`).join('\n')
      : `        <li>Feature details will appear here once requirements are loaded.</li>`;

    const sectionCards = parsed.sections.length
      ? parsed.sections
          .map(
            (s) => `
      <div class="card">
        <h3>${_escHtml(s)}</h3>
        <p>Implementation complete — see the source for details.</p>
      </div>`
          )
          .join('')
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${_escHtml(parsed.title)}</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <header class="site-header">
    <div class="container">
      <h1>${_escHtml(parsed.title)}</h1>
      <p class="subtitle">${_escHtml(parsed.description)}</p>
    </div>
  </header>

  <main class="container" id="app">

    <section class="features-section">
      <h2>Features</h2>
      <ul class="feature-list">
${featureItems}
      </ul>
    </section>
${sectionCards ? `
    <section class="cards-section">
      <h2>Sections</h2>
      <div class="card-grid">${sectionCards}
      </div>
    </section>` : ''}
    <section class="status-section">
      <div class="status-banner" id="status-banner">
        <span class="status-dot"></span>
        <span id="status-text">Application loaded successfully</span>
      </div>
    </section>

  </main>

  <footer class="site-footer">
    <div class="container">
      <p>Built by <strong>zero-touch-pipeline</strong> &mdash; Issue: <code>${_escHtml(issueKey)}</code></p>
    </div>
  </footer>

  <script src="app.js"></script>
</body>
</html>
`;
  }

  _generateStyleCss(parsed) {
    return `/* Generated by zero-touch-pipeline for ${parsed.issueKey} */

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  background: #f8f9fa;
  color: #212529;
  line-height: 1.6;
}

.container {
  max-width: 960px;
  margin: 0 auto;
  padding: 0 1.5rem;
}

/* ── Header ── */
.site-header {
  background: linear-gradient(135deg, #0052cc 0%, #0065ff 100%);
  color: #fff;
  padding: 3rem 0 2.5rem;
  box-shadow: 0 2px 8px rgba(0,0,0,0.15);
}

.site-header h1 { font-size: 2rem; font-weight: 700; margin-bottom: 0.5rem; }
.site-header .subtitle { opacity: 0.85; font-size: 1.05rem; }

/* ── Main ── */
main { padding: 2.5rem 0; }
section { margin-bottom: 2.5rem; }
section h2 { font-size: 1.35rem; font-weight: 600; margin-bottom: 1rem; color: #0052cc; }

/* ── Feature list ── */
.feature-list { list-style: none; display: grid; gap: 0.6rem; }
.feature-list li {
  background: #fff;
  border: 1px solid #dee2e6;
  border-left: 4px solid #0052cc;
  border-radius: 4px;
  padding: 0.75rem 1rem;
  font-size: 0.95rem;
}

/* ── Cards ── */
.card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 1rem; }
.card {
  background: #fff;
  border: 1px solid #dee2e6;
  border-radius: 8px;
  padding: 1.25rem;
  box-shadow: 0 1px 3px rgba(0,0,0,0.06);
}
.card h3 { font-size: 1rem; margin-bottom: 0.4rem; color: #343a40; }
.card p  { font-size: 0.875rem; color: #6c757d; }

/* ── Status banner ── */
.status-banner {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  background: #d4edda;
  border: 1px solid #c3e6cb;
  color: #155724;
  padding: 0.6rem 1.25rem;
  border-radius: 6px;
  font-size: 0.9rem;
}
.status-dot {
  width: 8px; height: 8px;
  background: #28a745;
  border-radius: 50%;
  animation: pulse 2s infinite;
}
@keyframes pulse {
  0%, 100% { opacity: 1; }
  50%       { opacity: 0.4; }
}

/* ── Footer ── */
.site-footer {
  background: #343a40;
  color: #adb5bd;
  text-align: center;
  padding: 1.25rem 0;
  font-size: 0.85rem;
  margin-top: 2rem;
}
.site-footer strong { color: #fff; }
.site-footer code {
  background: #495057;
  padding: 0.1em 0.4em;
  border-radius: 3px;
  font-size: 0.8rem;
}
`;
  }

  _generateAppJs(parsed) {
    return `// Generated by zero-touch-pipeline — ${parsed.issueKey}
// Application initialisation

(function () {
  'use strict';

  function init() {
    const banner = document.getElementById('status-banner');
    const statusText = document.getElementById('status-text');

    // Confirm DOM is ready and update status
    if (statusText) {
      const now = new Date().toLocaleTimeString();
      statusText.textContent = \`Application ready — loaded at \${now}\`;
    }

    console.info('[${parsed.issueKey}] Application initialised successfully.');
  }

  // Run after DOM is fully parsed
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
`;
  }

  _generatePackageJson(issueKey, parsed) {
    const name = issueKey.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    return JSON.stringify(
      {
        name,
        version: '1.0.0',
        description: parsed.title,
        private: true,
        scripts: {
          test: 'node --test tests/smoke.test.js',
        },
        engines: { node: '>=18' },
      },
      null,
      2
    ) + '\n';
  }

  _generateSmokeTest(issueKey, parsed) {
    const titleEscaped = parsed.title.replace(/'/g, "\\'");
    return `// Smoke tests for ${issueKey} — generated by zero-touch-pipeline
// Runner: node:test (Node.js >= 18, no extra deps)

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

describe('Generated app — ${issueKey}', () => {

  describe('index.html', () => {
    let html;

    it('file exists and is non-empty', () => {
      const p = path.join(ROOT, 'index.html');
      assert.ok(fs.existsSync(p), 'index.html must exist');
      html = fs.readFileSync(p, 'utf-8');
      assert.ok(html.length > 0, 'index.html must not be empty');
    });

    it('contains DOCTYPE declaration', () => {
      html = html || fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
      assert.ok(
        html.toLowerCase().includes('<!doctype html>'),
        'index.html must start with <!DOCTYPE html>'
      );
    });

    it('contains a <title> element', () => {
      html = html || fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
      assert.match(html, /<title[^>]*>[^<]+<\\/title>/i, 'index.html must have a <title>');
    });

    it('contains a <main> or <body> element', () => {
      html = html || fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
      assert.ok(
        /<main[\s>]/i.test(html) || /<body[\s>]/i.test(html),
        'index.html must have a <main> or <body> element'
      );
    });

    it('references the issue key ${issueKey}', () => {
      html = html || fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
      assert.ok(html.includes('${issueKey}'), 'index.html must reference ${issueKey}');
    });
  });

  describe('package.json', () => {
    let pkg;

    it('file exists', () => {
      const p = path.join(ROOT, 'package.json');
      assert.ok(fs.existsSync(p), 'package.json must exist');
    });

    it('is valid JSON', () => {
      const raw = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8');
      assert.doesNotThrow(() => { pkg = JSON.parse(raw); }, 'package.json must be valid JSON');
    });

    it('has a test script', () => {
      pkg = pkg || JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
      assert.ok(pkg.scripts?.test, 'package.json must define a "test" script');
    });
  });

  describe('style.css', () => {
    it('file exists and is non-empty', () => {
      const p = path.join(ROOT, 'style.css');
      assert.ok(fs.existsSync(p), 'style.css must exist');
      const css = fs.readFileSync(p, 'utf-8');
      assert.ok(css.length > 0, 'style.css must not be empty');
    });
  });

  describe('app.js', () => {
    it('file exists and is non-empty', () => {
      const p = path.join(ROOT, 'app.js');
      assert.ok(fs.existsSync(p), 'app.js must exist');
      const js = fs.readFileSync(p, 'utf-8');
      assert.ok(js.length > 0, 'app.js must not be empty');
    });
  });

});
`;
  }
}

// HTML-escape helper — prevents XSS if requirements contain angle brackets
function _escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = BuildAgentService;
