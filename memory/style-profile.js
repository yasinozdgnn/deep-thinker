/**
 * Style profiler — measures the coding conventions a project actually uses.
 *
 * This is MEASUREMENT, not learning. Nothing here is inferred from model output or
 * from what a run "felt like": every number in the returned profile is a count over
 * bytes that were really read from the project, and every field carries the size of
 * the sample it came from so a caller can decide how much to trust it.
 *
 * What is measured (per field, with its own sample size):
 *   indent          style (space|tab) + width, from the most common leading-indent delta
 *   quotes          single|double, counted over real string literals (comments excluded)
 *   semicolons      whether statement lines end with ';'
 *   moduleSystem    esm|esm vs cjs (import/export vs require/module.exports)
 *   naming          camelCase|snake_case|PascalCase for functions, variables, classes
 *   trailingNewline do files end with a newline
 *   maxLineWidth    p95 (and max) physical line length
 *   testFramework   vitest | jest | node:test | pytest | phpunit | unknown
 *   importOrder     grouped | single-block, reported with a confidence ratio
 *
 * Known limits are returned in `notes` instead of being hidden — see LIMITATIONS.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateProjectId } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Bump when the measurement logic changes: stale caches must not be reused. */
export const STYLE_CACHE_VERSION = 1;

const DEFAULT_OPTIONS = {
  maxFiles: 400,                  // hard cap: a big project is sampled, not read whole
  maxFileBytes: 256 * 1024,       // skip generated / vendored giants
  maxDepth: 20,
};

/** Directories that are never project source. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.svelte-kit', '.cache', '.turbo', '.parcel-cache', 'vendor',
  '__pycache__', '.venv', 'venv', 'env', '.mypy_cache', '.pytest_cache', 'target',
  '.memory', '.plan', 'tmp', 'logs',
]);

/** Only real source text is measured. No JSON, no lockfiles, no binaries. */
const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.swift', '.scala',
  '.cs', '.c', '.h', '.cc', '.cpp', '.hpp', '.sh', '.bash', '.lua',
]);

/** Languages whose line comments start with '#'. */
const HASH_COMMENT_EXTENSIONS = new Set(['.py', '.rb', '.sh', '.bash', '.php', '.lua']);

/**
 * Module-system counting only applies to JavaScript/TypeScript. Python's `import` is
 * not an ES module, so counting it there would produce a confident lie.
 */
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts']);

/** Test framework config files that are evidence on their own. */
const TEST_CONFIG_FILES = [
  ['vitest.config.js', 'vitest'], ['vitest.config.mjs', 'vitest'], ['vitest.config.ts', 'vitest'],
  ['jest.config.js', 'jest'], ['jest.config.cjs', 'jest'], ['jest.config.mjs', 'jest'], ['jest.config.ts', 'jest'],
  ['phpunit.xml', 'phpunit'], ['phpunit.xml.dist', 'phpunit'],
  ['pytest.ini', 'pytest'], ['conftest.py', 'pytest'],
];

export const LIMITATIONS = [
  'Regex literals are not tokenised: a quote character inside a regex is counted as a string literal.',
  'Comments are understood as // and /* */, plus # for python/ruby/shell/php. Other comment syntaxes are measured approximately.',
  'Metrics are per physical line, so minified or aggressively wrapped code skews the semicolon and line-width numbers.',
  'Only up to maxFiles files (cap 400 by default, sorted by path) are read: on a huge project this is a sample, not a census.',
  'Naming counts identifiers as written; a name with no case signal (e.g. "path") is reported as uncased, never as evidence for a style.',
];

// ─── small helpers ─────────────────────────────────────────────

function resolveOptions(options = {}) {
  return {
    maxFiles: clampInt(options.maxFiles, DEFAULT_OPTIONS.maxFiles, 1, 5000),
    maxFileBytes: clampInt(options.maxFileBytes, DEFAULT_OPTIONS.maxFileBytes, 1, 50 * 1024 * 1024),
    maxDepth: clampInt(options.maxDepth, DEFAULT_OPTIONS.maxDepth, 1, 100),
  };
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function confidenceFor(samples, thresholds = { medium: 5, high: 20 }) {
  if (!Number.isFinite(samples) || samples <= 0) return 'none';
  if (samples >= thresholds.high) return 'high';
  if (samples >= thresholds.medium) return 'medium';
  return 'low';
}

function overallConfidence(filesAnalyzed, totalSamples) {
  if (filesAnalyzed === 0) return 'low';
  if (filesAnalyzed >= 8 && totalSamples >= 100) return 'high';
  if (filesAnalyzed >= 2 && totalSamples >= 20) return 'medium';
  return 'low';
}

function countMatches(text, pattern) {
  const matches = String(text).match(pattern);
  return matches ? matches.length : 0;
}

function modeEntry(counts) {
  let best = null;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount || (count === bestCount && typeof key === 'number' && key < best)) {
      best = key;
      bestCount = count;
    }
  }
  return { value: best, count: bestCount };
}

// ─── source scanning ───────────────────────────────────────────

/**
 * Walk a file's characters once and return two views of it:
 *   commentStripped — comments replaced by spaces, everything else verbatim
 *                     (line structure and quoting preserved, so line metrics are real)
 *   skeleton        — additionally, string CONTENTS replaced by spaces with the
 *                     delimiters kept, so identifiers inside strings cannot be
 *                     mistaken for code
 * String literals are counted as they are seen, which is why a quote inside a
 * comment or inside another string never inflates the quote counts.
 */
export function scanSource(text, options = {}) {
  const source = String(text ?? '');
  const hashComments = options.hashComments === true;
  const len = source.length;
  const stripped = [];
  const skeleton = [];
  const quotes = { single: 0, double: 0, template: 0 };

  let i = 0;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment: // ... or # ... for languages that use it.
    if ((ch === '/' && next === '/') || (hashComments && ch === '#')) {
      const start = i;
      while (i < len && source[i] !== '\n') i++;
      for (let k = start; k < i; k++) {
        stripped.push(' ');
        skeleton.push(' ');
      }
      continue;
    }

    // Block comment: /* ... */ — newlines preserved so line numbers stay aligned.
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && i + 1 < len && source[i + 1] === '/')) i++;
      if (i < len) i += 2;
      for (let k = start; k < i; k++) {
        const c = source[k];
        stripped.push(c === '\n' ? '\n' : ' ');
        skeleton.push(c === '\n' ? '\n' : ' ');
      }
      continue;
    }

    // String literal: '...', "..." or `...`.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      if (quote === "'") quotes.single++;
      else if (quote === '"') quotes.double++;
      else quotes.template++;

      stripped.push(ch);
      skeleton.push(ch);
      i++;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          stripped.push(c);
          skeleton.push(' ');
          const escaped = i + 1 < len ? source[i + 1] : '';
          stripped.push(escaped);
          skeleton.push(escaped === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (c === quote) {
          stripped.push(c);
          skeleton.push(c);
          i++;
          break;
        }
        if (c === '\n' && quote !== '`') {
          // Unterminated single-line string (syntax error or an odd literal):
          // stop at the line end instead of swallowing the rest of the file.
          i++;
          break;
        }
        stripped.push(c);
        skeleton.push(c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    stripped.push(ch);
    skeleton.push(ch);
    i++;
  }

  return { commentStripped: stripped.join(''), skeleton: skeleton.join(''), quotes };
}

// ─── line metrics ──────────────────────────────────────────────

/** A line counts as a statement line when a semicolon would plausibly terminate it. */
function isStatementLine(trimmed) {
  if (trimmed === '') return false;
  if (!/[;)\]'"`\w]$/.test(trimmed)) return false;   // must look like an ending
  if (/[{(,[:+\-*/%&|=<>?!.]$/.test(trimmed)) return false; // continuation / opening
  return true;
}

function measureLines(commentStripped) {
  const lines = commentStripped.split('\n');
  const indentWidths = [];
  const lineLengths = [];
  let tabLines = 0;
  let spaceLines = 0;
  let statementLines = 0;
  let semicolonLines = 0;

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    lineLengths.push(line.length);

    const leading = /^[ \t]*/.exec(line)[0];
    if (leading.length > 0) {
      const tabs = (leading.match(/\t/g) || []).length;
      const spaces = leading.length - tabs;
      if (tabs > 0 && tabs >= spaces) tabLines++;
      else if (spaces > 0) spaceLines++;
      indentWidths.push(tabs + spaces);
    }

    const trimmed = line.trim();
    if (isStatementLine(trimmed)) {
      statementLines++;
      if (trimmed.endsWith(';')) semicolonLines++;
    }
  }

  return { indentWidths, lineLengths, tabLines, spaceLines, statementLines, semicolonLines };
}

/**
 * Indent width = the most common positive delta between consecutive leading-indent
 * widths. When a file never nests (only one indent level), there is no delta to take
 * a mode of, so the smallest observed indent is used instead and the method is
 * reported in the evidence — the number is measured either way, but the caller can
 * see which measurement produced it.
 */
function indentDeltaMode(indentWidths) {
  const counts = new Map();
  for (let i = 1; i < indentWidths.length; i++) {
    const delta = indentWidths[i] - indentWidths[i - 1];
    if (delta > 0 && delta <= 8) counts.set(delta, (counts.get(delta) || 0) + 1);
  }
  const { value, count } = modeEntry(counts);
  if (value !== null) return { width: value, count, method: 'most common indent delta' };

  const positive = indentWidths.filter((width) => width > 0);
  if (positive.length === 0) return { width: null, count: 0, method: 'no indented line' };
  const smallest = Math.min(...positive);
  const seen = positive.filter((width) => width === smallest).length;
  return { width: smallest, count: seen, method: 'smallest observed indent (no nesting delta)' };
}

/** Nearest-rank p95. */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(p * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

// ─── naming ────────────────────────────────────────────────────

const FUNCTION_PATTERNS = [
  /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g,                                     // function foo(
  /\bdef\s+([A-Za-z_][\w]*)\s*\(/g,                                            // python def foo(
  /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/g,                          // go func foo(
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g, // const foo = (
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/g,   // const foo = function
];

const VARIABLE_PATTERNS = [
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,                             // const foo =
  /^[ \t]+([A-Za-z_][\w]*)\s*=\s*[^=]/gm,                                      // indented assignment
];

const CLASS_PATTERNS = [/\bclass\s+([A-Za-z_$][\w$]*)/g];

/**
 * camelCase / snake_case / PascalCase, or 'uncased' for a single lowercase word
 * (no case signal at all) / 'other' for anything else.
 */
export function classifyCase(name) {
  const value = String(name ?? '');
  if (/^[A-Z][A-Za-z0-9]*$/.test(value)) return 'PascalCase';
  if (/^[a-z][a-zA-Z0-9]*$/.test(value)) return /[A-Z]/.test(value) ? 'camelCase' : 'uncased';
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)) return 'snake_case';
  return 'other';
}

function collectNames(skeleton, patterns, into) {
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(skeleton)) !== null) {
      if (pattern.lastIndex === match.index) pattern.lastIndex++;
      into.add(match[1]);
    }
  }
}

function namingField(names) {
  const counts = { camelCase: 0, snake_case: 0, PascalCase: 0, uncased: 0, other: 0 };
  for (const name of names) counts[classifyCase(name)]++;

  const cased = counts.camelCase + counts.snake_case + counts.PascalCase + counts.other;
  const samples = cased + counts.uncased;
  let dominant = null;
  if (cased > 0) {
    dominant = 'camelCase';
    if (counts.snake_case > counts[dominant]) dominant = 'snake_case';
    if (counts.PascalCase > counts[dominant]) dominant = 'PascalCase';
    if (counts.other > counts[dominant]) dominant = 'other';
  }

  return {
    case: dominant,
    samples,
    confidence: confidenceFor(cased),
    counts,
  };
}

// ─── import order ──────────────────────────────────────────────

/**
 * Best-effort: look at the leading block of import/require statements.
 * 'grouped' when blank lines separate imports, 'single-block' when they are all
 * contiguous, null when a file has fewer than two of them. Best-effort by design:
 * a multi-line import ends the block, so a heavily wrapped import list is not seen.
 */
function analyzeImportOrder(skeleton) {
  const lines = skeleton.split('\n');
  const sequence = []; // line index, or null for a blank line inside the block

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      sequence.push(null);
      if (sequence.length > 400) break;
      continue;
    }
    const isImport = /^import\b/.test(trimmed)
      || /^(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*require\s*\(/.test(trimmed)
      || /^require\s*\(/.test(trimmed)
      || /^from\s+['"`]/.test(trimmed)                    // python from x import y
      || /^use\s+[A-Z]/.test(trimmed)                     // php use
      || /^#include\b/.test(trimmed);                     // c/c++
    if (!isImport) break;
    sequence.push(trimmed);
    if (sequence.length > 400) break;
  }

  const imports = sequence.filter((entry) => entry !== null).length;
  if (imports < 2) return null;

  let blanksBetweenImports = 0;
  for (let i = 1; i < sequence.length - 1; i++) {
    if (sequence[i] === null && sequence[i + 1] !== null) blanksBetweenImports++;
  }

  return blanksBetweenImports > 0 ? 'grouped' : 'single-block';
}

// ─── test framework ────────────────────────────────────────────

function detectTestFramework(root, entries) {
  const signals = [];
  const candidates = new Map();
  const add = (framework, signal) => {
    signals.push(`${framework}: ${signal}`);
    candidates.set(framework, (candidates.get(framework) || 0) + 1);
  };

  // Declared dependencies and scripts are the strongest evidence.
  try {
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps.vitest) add('vitest', 'declared in package.json');
      if (deps.jest) add('jest', 'declared in package.json');
      const testScript = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test : '';
      if (/\bvitest\b/.test(testScript)) add('vitest', 'used by the "test" script');
      if (/\bjest\b/.test(testScript)) add('jest', 'used by the "test" script');
      if (/node\s+--test\b/.test(testScript)) add('node:test', 'the "test" script runs node --test');
    }
  } catch {
    // An unreadable/invalid package.json is not evidence either way.
  }

  for (const [fileName, framework] of TEST_CONFIG_FILES) {
    if (fs.existsSync(path.join(root, fileName))) add(framework, `${fileName} exists`);
  }

  // Python / PHP manifests carry their runner.
  for (const manifest of ['requirements.txt', 'pyproject.toml', 'setup.cfg', 'Pipfile']) {
    try {
      const text = fs.readFileSync(path.join(root, manifest), 'utf-8');
      if (/pytest/.test(text)) add('pytest', `${manifest} mentions pytest`);
    } catch {
      // Missing manifest: no evidence.
    }
  }
  try {
    const composer = fs.readFileSync(path.join(root, 'composer.json'), 'utf-8');
    if (/phpunit/i.test(composer)) add('phpunit', 'composer.json mentions phpunit');
  } catch {
    // Missing composer.json: no evidence.
  }

  // Importing node:test in a test file is direct evidence.
  let nodeTestFiles = 0;
  for (const entry of entries) {
    if (!/\btest\b|\.spec\.|\.test\./i.test(entry.relPath)) continue;
    if (/from\s+['"`]node:test['"`]|require\s*\(\s*['"`]node:test['"`]/.test(entry.text)) nodeTestFiles++;
  }
  if (nodeTestFiles > 0) signals.push(`node:test: imported by ${nodeTestFiles} test file(s)`);
  if (nodeTestFiles > 0) candidates.set('node:test', (candidates.get('node:test') || 0) + nodeTestFiles);

  if (candidates.size === 0) {
    return { name: 'unknown', samples: 0, confidence: 'none', signals };
  }

  const ordered = [...candidates.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [name, weight] = ordered[0];
  return { name, samples: weight, confidence: confidenceFor(weight, { medium: 1, high: 2 }), signals };
}

// ─── file collection ───────────────────────────────────────────

function collectSourceFiles(root, options) {
  const files = [];
  let truncated = false;
  let directories = 0;

  const walk = (dir, depth) => {
    if (files.length >= options.maxFiles) {
      truncated = true;
      return;
    }
    if (depth > options.maxDepth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skipped, never fatal
    }
    directories++;
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (files.length >= options.maxFiles) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!CODE_EXTENSIONS.has(ext)) continue;
      if (/\.min\.[cm]?js$/.test(entry.name)) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size === 0 || stat.size > options.maxFileBytes) continue;
      files.push({
        path: full,
        relPath: path.relative(root, full).split(path.sep).join('/'),
        ext,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  };

  try {
    if (!fs.statSync(root).isDirectory()) return { files: [], truncated: false, directories: 0 };
  } catch {
    return { files: [], truncated: false, directories: 0 };
  }

  walk(root, 0);
  return { files, truncated, directories };
}

function readEntries(files) {
  const entries = [];
  let unreadable = 0;
  let binary = 0;
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file.path, 'utf-8');
    } catch {
      unreadable++;
      continue;
    }
    if (text.includes('\u0000')) {
      binary++;
      continue;
    }
    entries.push({ ...file, text });
  }
  return { entries, unreadable, binary };
}

/** Fingerprint used as the cache key: file count + newest mtime. Cheap (stats only). */
function fingerprint(files) {
  let newestMtimeMs = 0;
  for (const file of files) {
    if (file.mtimeMs > newestMtimeMs) newestMtimeMs = file.mtimeMs;
  }
  return { fileCount: files.length, newestMtimeMs };
}

// ─── the measurement ───────────────────────────────────────────

function measure(entries, meta, options) {
  const quoteTotals = { single: 0, double: 0, template: 0 };
  const deltaCounts = new Map();
  const lineLengths = [];
  const names = { functions: new Set(), variables: new Set(), classes: new Set() };
  const importOrderCounts = new Map();

  let tabLines = 0;
  let spaceLines = 0;
  let indentedLines = 0;
  let statementLines = 0;
  let semicolonLines = 0;
  let esmDeclarations = 0;
  let cjsDeclarations = 0;
  let filesWithTrailingNewline = 0;
  let importFiles = 0;
  let nestingObserved = false;

  for (const entry of entries) {
    const scan = scanSource(entry.text, { hashComments: HASH_COMMENT_EXTENSIONS.has(entry.ext) });

    quoteTotals.single += scan.quotes.single;
    quoteTotals.double += scan.quotes.double;
    quoteTotals.template += scan.quotes.template;

    const metrics = measureLines(scan.commentStripped);
    tabLines += metrics.tabLines;
    spaceLines += metrics.spaceLines;
    indentedLines += metrics.indentWidths.length;
    statementLines += metrics.statementLines;
    semicolonLines += metrics.semicolonLines;
    for (const length of metrics.lineLengths) lineLengths.push(length);

    const deltas = indentDeltaMode(metrics.indentWidths);
    if (deltas.width !== null) {
      deltaCounts.set(deltas.width, (deltaCounts.get(deltas.width) || 0) + deltas.count);
      if (deltas.method === 'most common indent delta') nestingObserved = true;
    }

    if (entry.text.endsWith('\n')) filesWithTrailingNewline++;

    const skeleton = scan.skeleton;
    if (JS_EXTENSIONS.has(entry.ext)) {
      esmDeclarations += countMatches(skeleton, /\bimport\b/g) + countMatches(skeleton, /\bexport\b/g);
      cjsDeclarations += countMatches(skeleton, /\brequire\s*\(/g)
        + countMatches(skeleton, /\bmodule\.exports\b/g)
        + countMatches(skeleton, /\bexports\.[A-Za-z_$]/g);
    }

    collectNames(skeleton, FUNCTION_PATTERNS, names.functions);
    collectNames(skeleton, VARIABLE_PATTERNS, names.variables);
    collectNames(skeleton, CLASS_PATTERNS, names.classes);

    const order = analyzeImportOrder(skeleton);
    if (order) {
      importFiles++;
      importOrderCounts.set(order, (importOrderCounts.get(order) || 0) + 1);
    }
  }

  // ── indent ──
  const indentDelta = modeEntry(deltaCounts);
  const indentMethod = indentDelta.value === null
    ? 'no indentation measured'
    : (nestingObserved ? 'most common leading-indent delta' : 'smallest observed indent (no nesting delta)');
  const indentStyle = indentedLines === 0
    ? null
    : (tabLines > spaceLines ? 'tab' : 'space');
  const indentWidth = indentStyle === null ? null : (indentDelta.value ?? null);

  // ── quotes ── (template literals are not a quote style, so they are excluded)
  const quoteSamples = quoteTotals.single + quoteTotals.double;
  const quoteStyle = quoteSamples === 0
    ? null
    : (quoteTotals.single >= quoteTotals.double ? 'single' : 'double');

  // ── semicolons ──
  const semicolonRatio = statementLines === 0 ? null : semicolonLines / statementLines;

  // ── module system ──
  const moduleDeclarations = esmDeclarations + cjsDeclarations;
  const moduleSystem = moduleDeclarations === 0
    ? null
    : (esmDeclarations > cjsDeclarations ? 'esm' : (cjsDeclarations > esmDeclarations ? 'cjs' : null));

  // ── naming ──
  const naming = {
    functions: namingField(names.functions),
    variables: namingField(names.variables),
    classes: namingField(names.classes),
  };

  // ── trailing newline ──
  const filesWithContent = entries.length;

  // ── line width ──
  const p95 = percentile(lineLengths, 0.95);
  const maxLine = lineLengths.length > 0 ? Math.max(...lineLengths) : null;

  // ── import order ──
  const importOrderMode = modeEntry(importOrderCounts);
  const importOrderStyle = importFiles === 0 ? null : importOrderMode.value;
  const importOrderConfidence = importFiles === 0 ? 0 : Number((importOrderMode.count / importFiles).toFixed(2));

  const namingSamples = naming.functions.samples + naming.variables.samples + naming.classes.samples;
  const totalSamples = indentedLines + quoteSamples + statementLines + namingSamples + moduleDeclarations;

  const testFramework = detectTestFramework(meta.root, entries);

  const profile = {
    filesAnalyzed: filesWithContent,
    confidence: overallConfidence(filesWithContent, totalSamples),
    measuredWith: {
      maxFiles: options.maxFiles,
      maxFileBytes: options.maxFileBytes,
      maxDepth: options.maxDepth,
      truncated: meta.truncated,
    },
    indent: {
      style: indentStyle,
      width: indentWidth,
      samples: indentedLines,
      confidence: confidenceFor(indentedLines),
      tabLines,
      spaceLines,
    },
    quotes: {
      style: quoteStyle,
      samples: quoteSamples,
      confidence: confidenceFor(quoteSamples),
      single: quoteTotals.single,
      double: quoteTotals.double,
      template: quoteTotals.template,
    },
    semicolons: {
      required: semicolonRatio === null ? null : semicolonRatio > 0.5,
      ratio: semicolonRatio === null ? null : Number(semicolonRatio.toFixed(3)),
      samples: statementLines,
      confidence: confidenceFor(statementLines),
    },
    moduleSystem: {
      style: moduleSystem,
      samples: moduleDeclarations,
      confidence: confidenceFor(moduleDeclarations),
      esmDeclarations,
      cjsDeclarations,
    },
    naming,
    trailingNewline: {
      value: filesWithContent === 0 ? null : filesWithTrailingNewline > filesWithContent / 2,
      samples: filesWithContent,
      confidence: confidenceFor(filesWithContent, { medium: 2, high: 5 }),
      withNewline: filesWithTrailingNewline,
    },
    maxLineWidth: {
      p95,
      max: maxLine,
      samples: lineLengths.length,
      confidence: confidenceFor(lineLengths.length),
    },
    testFramework,
    importOrder: {
      style: importOrderStyle,
      confidence: importOrderConfidence,
      samples: importFiles,
      counts: Object.fromEntries(importOrderCounts),
    },
  };

  const evidence = {
    source: filesWithContent === 0
      ? 'no source files found (nothing was measured)'
      : `${filesWithContent} file(s) read: ${entries.slice(0, 12).map((e) => e.relPath).join(', ')}`
        + (entries.length > 12 ? `, +${entries.length - 12} more` : '')
        + (meta.truncated ? ' [file cap reached: this is a sample]' : ''),
    indent: indentStyle === null
      ? 'no indented lines found'
      : `${indentStyle} with width ${indentWidth} (${indentMethod} seen ${indentDelta.count} time(s); `
        + `${indentedLines} indented line(s), ${tabLines} tab-indented, ${spaceLines} space-indented)`,
    quotes: quoteSamples === 0
      ? 'no string literals found'
      : `${quoteStyle}: ${quoteTotals.single} single-quoted vs ${quoteTotals.double} double-quoted literal(s) `
        + `(${quoteTotals.template} template literal(s) excluded from the vote)`,
    semicolons: statementLines === 0
      ? 'no statement lines found'
      : `${semicolonLines}/${statementLines} statement line(s) end with ';' (ratio ${semicolonRatio?.toFixed(3)})`,
    moduleSystem: moduleDeclarations === 0
      ? 'no import/export/require found'
      : `${esmDeclarations} import/export vs ${cjsDeclarations} require/module.exports declaration(s)`,
    naming: `functions: ${naming.functions.samples} name(s) ${JSON.stringify(naming.functions.counts)}; `
      + `variables: ${naming.variables.samples} name(s) ${JSON.stringify(naming.variables.counts)}; `
      + `classes: ${naming.classes.samples} name(s) ${JSON.stringify(naming.classes.counts)}`,
    trailingNewline: filesWithContent === 0
      ? 'no files read'
      : `${filesWithTrailingNewline}/${filesWithContent} file(s) end with a newline`,
    maxLineWidth: lineLengths.length === 0
      ? 'no lines measured'
      : `p95 ${p95} of ${lineLengths.length} line(s), longest line ${maxLine}`,
    testFramework: testFramework.signals.length === 0
      ? 'no test framework signal found in package.json, config files or test imports'
      : testFramework.signals.join('; '),
    importOrder: importFiles === 0
      ? 'no file has two or more leading import/require statements'
      : `${importOrderStyle} in ${importOrderMode.count}/${importFiles} file(s) with import blocks `
        + `(${importOrderConfidence * 100}% agreement)`,
  };

  return { profile, evidence };
}

// ─── public API ────────────────────────────────────────────────

/**
 * Measure a project's conventions. No cache, no writes: call this when you need
 * a fresh measurement (tests, verification), and `getStyleProfile` in hot paths.
 *
 * @returns {Promise<{profile: object, evidence: object, filesAnalyzed: number,
 *                    notes: string[], root: string, fromCache: false}>}
 */
export async function analyzeStyle(projectPath, options = {}) {
  return analyzeStyleSync(projectPath, options);
}

/** Synchronous form of `analyzeStyle` (the prompt builder cannot await). */
export function analyzeStyleSync(projectPath, options = {}) {
  const root = path.resolve(projectPath || '.');
  const resolved = resolveOptions(options);
  const scan = collectSourceFiles(root, resolved);
  const { entries, unreadable, binary } = readEntries(scan.files);
  const { profile, evidence } = measure(entries, { root, truncated: scan.truncated }, resolved);

  const notes = [...LIMITATIONS];
  if (unreadable > 0) notes.push(`${unreadable} source file(s) could not be read and were skipped.`);
  if (binary > 0) notes.push(`${binary} candidate file(s) looked binary and were skipped.`);

  return {
    profile,
    evidence,
    filesAnalyzed: profile.filesAnalyzed,
    notes,
    root,
    fromCache: false,
  };
}

// ─── cache (mtime-keyed, atomic writes, beside the other memory files) ──

/**
 * Resolved per call, not at import time: tests and multi-profile setups point
 * DEEP_THINKER_MEMORY_DIR at a scratch directory, exactly like memory/persistent.js.
 */
function cacheDir() {
  return process.env.DEEP_THINKER_MEMORY_DIR
    ? path.resolve(process.env.DEEP_THINKER_MEMORY_DIR)
    : path.join(__dirname, '..', '.memory');
}

export function styleCachePath(projectPath) {
  const id = generateProjectId(path.resolve(projectPath || '.'));
  return path.join(cacheDir(), `style-profile-${id}.json`);
}

function readCache(projectPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(styleCachePath(projectPath), 'utf-8'));
    if (!parsed || parsed.version !== STYLE_CACHE_VERSION || !parsed.result?.profile) return null;
    return parsed;
  } catch {
    // Missing or corrupt cache means "no cache". A cache is derivable data, so it is
    // simply rewritten; nothing a user cares about is stored here.
    return null;
  }
}

function writeCache(projectPath, payload) {
  const target = styleCachePath(projectPath);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmpPath, target); // atomic: readers see the old file or the new one
    return target;
  } catch {
    return null; // a failed cache write must never fail the measurement
  }
}

/**
 * Cached profile accessor. The cache key is the number of source files plus the
 * newest mtime among them, so the profile is recomputed only when the project's
 * source changed — not once per task.
 *
 * @returns {{profile: object, evidence: object, filesAnalyzed: number, notes: string[],
 *            root: string, fromCache: boolean, cachePath: string|null}}
 */
export function getStyleProfileSync(projectPath, options = {}) {
  const root = path.resolve(projectPath || '.');
  const resolved = resolveOptions(options);
  const scan = collectSourceFiles(root, resolved);
  const print = fingerprint(scan.files);
  const cachePath = styleCachePath(root);

  if (options.refresh !== true) {
    const cached = readCache(root);
    if (cached && cached.fileCount === print.fileCount && cached.newestMtimeMs === print.newestMtimeMs) {
      return { ...cached.result, fromCache: true, cachePath };
    }
  }

  const { entries, unreadable, binary } = readEntries(scan.files);
  const { profile, evidence } = measure(entries, { root, truncated: scan.truncated }, resolved);

  const notes = [...LIMITATIONS];
  if (unreadable > 0) notes.push(`${unreadable} source file(s) could not be read and were skipped.`);
  if (binary > 0) notes.push(`${binary} candidate file(s) looked binary and were skipped.`);

  const result = {
    profile,
    evidence,
    filesAnalyzed: profile.filesAnalyzed,
    notes,
    root,
    fromCache: false,
  };

  writeCache(root, {
    version: STYLE_CACHE_VERSION,
    projectPath: root,
    fileCount: print.fileCount,
    newestMtimeMs: print.newestMtimeMs,
    cachedAt: new Date().toISOString(),
    result,
  });

  return { ...result, cachePath };
}

/** Async wrapper so callers can use the same await-style API as the rest of memory/. */
export async function getStyleProfile(projectPath, options = {}) {
  return getStyleProfileSync(projectPath, options);
}

/** Drop the cached profile for a project. Returns true when a file was removed. */
export function clearStyleCache(projectPath) {
  const target = styleCachePath(projectPath);
  try {
    fs.rmSync(target, { force: true });
    return true;
  } catch {
    return false;
  }
}

// ─── prompt rendering ──────────────────────────────────────────

const MAX_PROMPT_LINES = 11; // the section must stay under 12 lines

function pluralFiles(count) {
  return `${count} file${count === 1 ? '' : 's'}`;
}

function indentText(indent) {
  if (!indent || indent.style === null) return null;
  if (indent.style === 'tab') return 'tabs';
  return `${indent.width}-space`;
}

/**
 * Render the measured profile as a short imperative prompt block.
 * Accepts either a full result ({profile, evidence, filesAnalyzed}) or a bare profile.
 * Returns '' only when there is nothing to say at all.
 */
export function stylePromptSection(input) {
  const result = input && typeof input === 'object' && input.profile ? input : null;
  const profile = result ? result.profile : input;
  if (!profile || typeof profile !== 'object') return '';

  const files = Number(profile.filesAnalyzed) || 0;
  if (files === 0) {
    return [
      'Project conventions: no source files were found, so nothing could be measured.',
      'Match the style of the files you touch; do not introduce a new one.',
    ].join('\n');
  }

  const lines = [`Project conventions (measured from ${pluralFiles(files)} — match them exactly):`];

  const indent = indentText(profile.indent);
  if (indent) lines.push(`- Indent: ${indent}`);

  if (profile.quotes?.style) lines.push(`- Quotes: ${profile.quotes.style}`);

  if (profile.semicolons?.required !== null && profile.semicolons?.required !== undefined) {
    lines.push(`- Semicolons: ${profile.semicolons.required ? 'required' : 'omitted'}`);
  }

  if (profile.moduleSystem?.style) {
    lines.push(`- Modules: ${profile.moduleSystem.style === 'esm' ? 'ESM (import/export)' : 'CommonJS (require/module.exports)'}`);
  }

  const functionCase = profile.naming?.functions?.case;
  const variableCase = profile.naming?.variables?.case;
  if (functionCase || variableCase) {
    const parts = [];
    if (functionCase) parts.push(`${functionCase} functions`);
    if (variableCase && variableCase !== functionCase) parts.push(`${variableCase} variables`);
    if (parts.length > 0) lines.push(`- Naming: ${parts.join(', ')}`);
  }

  if (profile.maxLineWidth?.p95) lines.push(`- Line width: keep lines under ${profile.maxLineWidth.p95} characters (p95)`);

  if (profile.trailingNewline?.value !== null && profile.trailingNewline?.value !== undefined) {
    lines.push(`- File ending: ${profile.trailingNewline.value ? 'a trailing newline' : 'no trailing newline'}`);
  }

  if (profile.testFramework?.name && profile.testFramework.name !== 'unknown') {
    lines.push(`- Tests: ${profile.testFramework.name}`);
  }

  if (profile.importOrder?.style && profile.importOrder.samples > 0) {
    const percent = Math.round((profile.importOrder.confidence || 0) * 100);
    lines.push(`- Import order: ${profile.importOrder.style} (${percent}% of ${pluralFiles(profile.importOrder.samples)})`);
  }

  lines.push('Apply these to every file you generate; they were measured, not assumed.');

  if (lines.length > MAX_PROMPT_LINES) {
    const head = lines.slice(0, MAX_PROMPT_LINES - 1);
    head.push(lines[lines.length - 1]);
    return head.join('\n');
  }
  return lines.join('\n');
}
