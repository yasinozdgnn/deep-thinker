/**
 * Style profiler tests.
 *
 * Every assertion is about MEASURED numbers: two fixture projects with opposite
 * conventions must produce opposite profiles, a directory with no source must
 * produce nulls (never invented values), and the prompt block must stay short.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  analyzeStyle,
  analyzeStyleSync,
  getStyleProfileSync,
  clearStyleCache,
  stylePromptSection,
  scanSource,
} from '../memory/style-profile.js';

/** Write a throwaway project and return its root. */
function makeProject(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-style-'));
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * 2-space indent, single quotes, semicolons, ESM.
 * The comments deliberately contain double quotes: they must never be counted.
 */
const ESM_FIXTURE = (name) => `import path from 'node:path';
import fs from 'node:fs';

// This comment has "double quotes" and 'single quotes' that are NOT literals.
/** Another "comment" with quotes. */
export function ${name}(projectPath) {
  const resolvedPath = path.resolve(projectPath);
  const baseName = path.basename(resolvedPath);
  if (resolvedPath === '') {
    return null;
  }
  const label = 'loaded ' + baseName;
  return { resolvedPath, baseName, label };
}

export const ${name}Config = {
  mode: 'strict',
  label: 'esm fixture',
};
`;

/** Tabs, double quotes, no semicolons, CommonJS — the exact opposite. */
const CJS_FIXTURE = (name) => `const path = require("node:path")
const fs = require("node:fs")

// This comment has "double quotes" that are NOT literals.
function ${name}(projectPath) {
\tconst resolvedPath = path.resolve(projectPath)
\tconst baseName = path.basename(resolvedPath)
\tif (resolvedPath === "") {
\t\treturn null
\t}
\tconst label = "loaded " + baseName
\treturn { resolvedPath, baseName, label }
}

module.exports = { ${name} }
`;

const ESM_PROJECT = {
  'src/alpha.js': ESM_FIXTURE('loadAlpha'),
  'src/beta.js': ESM_FIXTURE('loadBeta'),
  'src/gamma.js': ESM_FIXTURE('loadGamma'),
  'lib/delta.js': ESM_FIXTURE('loadDelta'),
  // Opposite style inside a skipped directory: it must not influence the measurement.
  'node_modules/evil/index.js': CJS_FIXTURE('evilLoader'),
  'dist/bundle.js': CJS_FIXTURE('builtLoader'),
  'README.md': '# Fixture\n',
};

const CJS_PROJECT = {
  'src/alpha.js': CJS_FIXTURE('loadAlpha'),
  'src/beta.js': CJS_FIXTURE('loadBeta'),
  'src/gamma.js': CJS_FIXTURE('loadGamma'),
  'lib/delta.js': CJS_FIXTURE('loadDelta'),
};

test('2-space, single-quote, semicolon, ESM fixture yields exactly that profile', async (t) => {
  const root = makeProject(t, ESM_PROJECT);
  const result = await analyzeStyle(root);
  const { profile } = result;

  assert.equal(result.filesAnalyzed, 4, 'only real source files are read (node_modules and dist are skipped)');
  assert.equal(profile.filesAnalyzed, 4);

  assert.equal(profile.indent.style, 'space');
  assert.equal(profile.indent.width, 2);
  assert.equal(profile.indent.tabLines, 0);

  assert.equal(profile.quotes.style, 'single');
  assert.equal(profile.quotes.double, 0, 'quotes inside comments are not string literals');
  assert.equal(profile.quotes.single, 24, '6 single-quoted literals per file x 4 files');

  assert.equal(profile.semicolons.required, true);
  assert.ok(profile.semicolons.ratio > 0.9, `expected a semicolon ratio near 1, got ${profile.semicolons.ratio}`);

  assert.equal(profile.moduleSystem.style, 'esm');
  assert.equal(profile.moduleSystem.cjsDeclarations, 0);

  assert.equal(profile.naming.functions.case, 'camelCase');
  assert.equal(profile.naming.variables.case, 'camelCase');
  assert.equal(profile.naming.variables.counts.snake_case, 0);

  assert.equal(profile.trailingNewline.value, true);
  assert.equal(profile.testFramework.name, 'unknown', 'no test framework was declared in the fixture');
  assert.notEqual(profile.confidence, 'low');
});

test('tabs, double-quote, no-semicolon, CommonJS fixture yields the opposite profile', async (t) => {
  const root = makeProject(t, CJS_PROJECT);
  const { profile, filesAnalyzed } = await analyzeStyle(root);

  assert.equal(filesAnalyzed, 4);
  assert.equal(profile.indent.style, 'tab');
  assert.equal(profile.indent.spaceLines, 0);

  assert.equal(profile.quotes.style, 'double');
  assert.equal(profile.quotes.single, 0, 'the comments use double quotes but only literals count');

  assert.equal(profile.semicolons.required, false);
  assert.equal(profile.semicolons.ratio, 0);

  assert.equal(profile.moduleSystem.style, 'cjs');
  assert.equal(profile.moduleSystem.esmDeclarations, 0);
  assert.ok(profile.moduleSystem.cjsDeclarations >= 8);

  assert.equal(profile.trailingNewline.value, true);
});

test('stylePromptSection contains the measured values and stays under 12 lines', async (t) => {
  const root = makeProject(t, ESM_PROJECT);
  const result = await analyzeStyle(root);
  const section = stylePromptSection(result);

  assert.match(section, /measured from 4 files/);
  assert.match(section, /Indent: 2-space/);
  assert.match(section, /Quotes: single/);
  assert.match(section, /Semicolons: required/);
  assert.match(section, /Modules: ESM/);
  assert.match(section, /Naming: camelCase functions/);

  const lines = section.split('\n');
  assert.ok(lines.length < 12, `prompt section must stay under 12 lines, got ${lines.length}`);
  assert.ok(!/tab/i.test(section), 'no tab claim in a space-indented project');

  // A bare profile must render the same block as a full result object.
  assert.equal(stylePromptSection(result.profile), section);
  assert.equal(stylePromptSection(null), '');
});

test('a directory with no source files yields a low-confidence profile instead of fake values', async (t) => {
  const root = makeProject(t, {
    'README.md': '# Docs only\n',
    'notes.txt': 'plain text\n',
    'data.json': '{ "a": 1 }\n',
    'assets/logo.svg': '<svg></svg>\n',
  });

  const result = await analyzeStyle(root);
  const { profile } = result;

  assert.equal(result.filesAnalyzed, 0);
  assert.equal(profile.filesAnalyzed, 0);
  assert.equal(profile.confidence, 'low');

  // No evidence -> no value. Nothing is guessed.
  assert.equal(profile.indent.style, null);
  assert.equal(profile.indent.width, null);
  assert.equal(profile.indent.samples, 0);
  assert.equal(profile.quotes.style, null);
  assert.equal(profile.quotes.samples, 0);
  assert.equal(profile.semicolons.required, null);
  assert.equal(profile.moduleSystem.style, null);
  assert.equal(profile.trailingNewline.value, null);
  assert.equal(profile.maxLineWidth.p95, null);
  assert.equal(profile.naming.variables.case, null);
  assert.equal(profile.testFramework.name, 'unknown');
  assert.equal(profile.importOrder.style, null);

  assert.match(result.evidence.source, /no source files found/);

  const section = stylePromptSection(result);
  assert.match(section, /nothing could be measured/);
  assert.ok(!/Indent:/.test(section), 'no indent claim is made without a measurement');
  assert.ok(section.split('\n').length < 12);
});

test('a python fixture measures 4-space indent and snake_case without faking a module system', async (t) => {
  const root = makeProject(t, {
    'service.py': [
      '# a comment with "double quotes" that are not literals',
      'import os',
      '',
      '',
      'def load_project(project_path):',
      '    resolved_path = os.path.abspath(project_path)',
      '    return resolved_path',
      '',
    ].join('\n'),
  });

  const { profile } = await analyzeStyle(root);

  assert.equal(profile.indent.style, 'space');
  assert.equal(profile.indent.width, 4);
  assert.equal(profile.quotes.samples, 0, 'the only quotes are inside a # comment');
  assert.equal(profile.quotes.style, null);
  assert.equal(profile.naming.functions.case, 'snake_case');
  assert.equal(profile.naming.variables.case, 'snake_case');
  assert.equal(profile.moduleSystem.style, null, 'python import is not an ES module');
});

test('the profile is cached by mtime and recomputed when a source file changes', async (t) => {
  const root = makeProject(t, { 'src/alpha.js': ESM_FIXTURE('loadAlpha'), 'src/beta.js': ESM_FIXTURE('loadBeta') });
  const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-style-memory-'));
  const previous = process.env.DEEP_THINKER_MEMORY_DIR;
  process.env.DEEP_THINKER_MEMORY_DIR = memoryDir;
  t.after(() => {
    if (previous === undefined) delete process.env.DEEP_THINKER_MEMORY_DIR;
    else process.env.DEEP_THINKER_MEMORY_DIR = previous;
    fs.rmSync(memoryDir, { recursive: true, force: true });
  });

  const first = getStyleProfileSync(root);
  assert.equal(first.fromCache, false, 'the first call measures');
  assert.ok(first.cachePath && fs.existsSync(first.cachePath), 'the profile is cached beside the memory files');

  const second = getStyleProfileSync(root);
  assert.equal(second.fromCache, true, 'the second call is served from the cache');
  assert.deepEqual(second.profile, first.profile);

  // A new source file changes the fingerprint, so the profile is measured again.
  fs.writeFileSync(path.join(root, 'src', 'gamma.js'), CJS_FIXTURE('loadGamma'), 'utf-8');
  const third = getStyleProfileSync(root);
  assert.equal(third.fromCache, false, 'a changed project invalidates the cache');
  assert.equal(third.filesAnalyzed, 3);
  assert.ok(third.profile.quotes.double > 0, 'the new file is really part of the measurement');

  assert.equal(clearStyleCache(root), true);
  assert.equal(fs.existsSync(first.cachePath), false);
});

test('every measured field carries the sample size it came from', async (t) => {
  const root = makeProject(t, ESM_PROJECT);
  const { profile } = analyzeStyleSync(root);

  for (const field of ['indent', 'quotes', 'semicolons', 'moduleSystem', 'trailingNewline', 'maxLineWidth']) {
    assert.equal(typeof profile[field].samples, 'number', `${field}.samples must be a number`);
    assert.ok(profile[field].samples > 0, `${field} was measured in this fixture`);
    assert.ok(['low', 'medium', 'high'].includes(profile[field].confidence), `${field}.confidence must be a level`);
  }
  for (const kind of ['functions', 'variables', 'classes']) {
    assert.ok(profile.naming[kind].samples > 0 || profile.naming[kind].case === null);
  }
  assert.equal(typeof profile.importOrder.confidence, 'number');
  assert.ok(profile.importOrder.samples >= 0);
  assert.ok(Array.isArray(profile.testFramework.signals));

  // The scanner that all of this rests on: comments are stripped, literals are counted.
  const scan = scanSource('const a = "x"; // "ignored"\n/* \'also ignored\' */ const b = \'y\';\n');
  assert.equal(scan.quotes.double, 1);
  assert.equal(scan.quotes.single, 1);
  assert.ok(!scan.skeleton.includes('ignored'));
});
