/**
 * Shared plumbing for the generator handlers.
 *
 * The rules this file enforces for its callers:
 *   - a handler returns {content:[{type:'text',text}], isError?} and never rejects;
 *   - a path is resolved against the workspace root before it is read or written;
 *   - a model answer without a fenced code block produces an error, never a file write;
 *   - existing files are backed up to `<file>.bak` before being overwritten;
 *   - "the project" means bytes that were actually read, not an assumption.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getWorkspaceRoot,
  resolveSafePath,
  readFileContent,
  writeFileContent,
  callAI,
  callAIJson,
} from '../helpers/index.js';

export function ok(text) {
  return { content: [{ type: 'text', text }] };
}

export function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Required non-empty string argument, or a ready-made error result. */
export function requireString(args, key, label = key) {
  const value = args?.[key];
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, result: fail(`❌ ${label} is required (a non-empty string).`) };
  }
  return { ok: true, value: value.trim() };
}

/** Optional string with a default. */
export function optionalString(args, key, fallback = '') {
  const value = args?.[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

const KEY_CONFIG_FILES = [
  'package.json',
  'tsconfig.json',
  'requirements.txt',
  'pyproject.toml',
  'go.mod',
  'Cargo.toml',
  'composer.json',
  'Gemfile',
  'Dockerfile',
  'docker-compose.yml',
  '.nvmrc',
  '.node-version',
  'next.config.js',
  'next.config.ts',
  'vite.config.js',
  'vite.config.ts',
  'jest.config.js',
  'vitest.config.ts',
  'playwright.config.ts',
  'cypress.config.ts',
];

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'vendor',
  '__pycache__', '.venv', 'venv', '.cache', 'target', '.idea', '.vscode', '.hermes',
]);

const ENTRY_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.php', '.rb', '.java',
]);

/** Which framework/deps the project actually declares. */
function detectStack(pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const has = (name) => Object.prototype.hasOwnProperty.call(deps, name);
  const signals = [];

  if (has('next')) signals.push('next');
  else if (has('react')) signals.push('react');
  else if (has('vue')) signals.push('vue');
  else if (has('svelte')) signals.push('svelte');
  if (has('@nestjs/core')) signals.push('nestjs');
  else if (has('express')) signals.push('express');
  else if (has('fastify')) signals.push('fastify');
  else if (has('koa')) signals.push('koa');
  if (has('typescript')) signals.push('typescript');
  if (has('jest')) signals.push('jest');
  if (has('vitest')) signals.push('vitest');
  if (has('mocha')) signals.push('mocha');
  if (has('@playwright/test')) signals.push('playwright');
  if (has('cypress')) signals.push('cypress');
  if (has('prisma') || has('@prisma/client')) signals.push('prisma');
  if (has('drizzle-orm')) signals.push('drizzle');
  if (has('jest') && has('msw')) signals.push('msw');

  return {
    signals,
    deps,
    scripts: pkg?.scripts || {},
    engines: pkg?.engines || {},
    dependencyCount: Object.keys(pkg?.dependencies || {}).length,
    devDependencyCount: Object.keys(pkg?.devDependencies || {}).length,
  };
}

/**
 * Read real project state: bounded file inventory, key config files, declared scripts.
 * @returns {Promise<{ok:true, root, files, keyFiles, pkg, stack, contextText}|{ok:false, error}>}
 */
export async function projectSnapshot(projectPath, options = {}) {
  const { maxEntries = 400, maxDepth = 4, keyFileChars = 4000 } = options;
  const root = getWorkspaceRoot(projectPath);

  const resolved = resolveSafePath('.', { root });
  if (!resolved.ok) return { ok: false, error: `invalid project path: ${resolved.reason}` };

  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return { ok: false, error: `"${root}" is not a directory.` };
  } catch (error) {
    return { ok: false, error: `cannot read "${root}": ${error.code === 'ENOENT' ? 'directory not found' : error.message}` };
  }

  const files = [];
  let entriesSeen = 0;
  const unreadable = [];

  async function walk(dir, depth) {
    if (files.length >= maxEntries || depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      unreadable.push(`${dir}: ${error.message}`);
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxEntries) return;
      entriesSeen++;
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full));
      }
    }
  }
  await walk(root, 1);

  const keyFiles = {};
  for (const name of KEY_CONFIG_FILES) {
    try {
      const content = await readFileContent(name, { root });
      keyFiles[name] = content.slice(0, keyFileChars) + (content.length > keyFileChars ? '\n...(truncated)' : '');
    } catch {
      // Optional file; absence is information, not an error.
    }
  }

  let pkg = null;
  if (keyFiles['package.json']) {
    try {
      pkg = JSON.parse(keyFiles['package.json'].replace(/\n\.\.\.\(truncated\)$/, ''));
    } catch {
      pkg = null;
    }
  }

  const stack = detectStack(pkg);

  const contextText = [
    `Project root: ${root}`,
    `Files discovered (bounded to ${maxEntries}, depth ${maxDepth}): ${files.length}`,
    files.length ? `File list:\n${files.slice(0, 150).join('\n')}${files.length > 150 ? `\n...(+${files.length - 150} more)` : ''}` : 'File list: (empty directory)',
    Object.keys(keyFiles).length
      ? `\nKey files present: ${Object.keys(keyFiles).join(', ')}`
      : '\nKey files present: (none of the well-known config files were readable)',
    pkg
      ? `\npackage.json scripts: ${Object.keys(stack.scripts).join(', ') || '(none)'}\n` +
        `Runtime dependencies (${stack.dependencyCount}): ${Object.keys(pkg.dependencies || {}).join(', ') || '(none)'}\n` +
        `Dev dependencies (${stack.devDependencyCount}): ${Object.keys(pkg.devDependencies || {}).join(', ') || '(none)'}\n` +
        `Engines: ${JSON.stringify(stack.engines)}`
      : '\nNo readable package.json — this may not be a Node.js project.',
    stack.signals.length ? `\nDetected stack signals: ${stack.signals.join(', ')}` : '',
    unreadable.length ? `\nUnreadable directories: ${unreadable.slice(0, 5).join(' | ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return { ok: true, root, files, keyFiles, pkg, stack, contextText };
}

/** Read a single file inside the workspace root. */
export async function readTarget(filePath, projectPath) {
  const root = getWorkspaceRoot(projectPath);
  try {
    const content = await readFileContent(filePath, { root });
    return { ok: true, content, root };
  } catch (error) {
    return { ok: false, error: error.message, root };
  }
}

/**
 * Write a generated artifact. An existing file is copied to `<file>.bak` first, so a
 * generator can never silently destroy the only copy of something.
 * @returns {Promise<{ok:true, path:string, backup:string|null}|{ok:false, error:string}>}
 */
export async function writeArtifact(relativeOrAbsolutePath, content, projectPath, options = {}) {
  if (typeof content !== 'string') {
    return { ok: false, error: `refusing to write non-string content (${typeof content})` };
  }
  const root = getWorkspaceRoot(projectPath);
  const resolved = resolveSafePath(relativeOrAbsolutePath, { root });
  if (!resolved.ok) return { ok: false, error: resolved.reason };

  let backup = null;
  if (options.backup !== false) {
    try {
      await fs.access(resolved.path);
      backup = `${resolved.path}.bak`;
      await fs.copyFile(resolved.path, backup);
    } catch {
      backup = null; // File did not exist yet — nothing to preserve.
    }
  }

  try {
    await writeFileContent(relativeOrAbsolutePath, content, { root });
    return { ok: true, path: resolved.path, backup };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Ask the model for a single fenced block. Null means "no code block was returned". */
export function extractFence(text) {
  if (typeof text !== 'string') return null;
  const matches = [...text.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)];
  if (matches.length === 0) return null;
  return matches.map((m) => m[1]).join('\n');
}

/**
 * Every fenced block, in order. Used when one answer legitimately contains several
 * files (k8s manifests, terraform modules) — joining them into one file would corrupt
 * all of them.
 */
export function extractFences(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(/```([a-zA-Z0-9+#._-]*)\n([\s\S]*?)```/g)].map((m) => ({
    language: (m[1] || '').toLowerCase(),
    content: m[2],
  }));
}

/** Plain model call that returns {ok, text} instead of throwing. */
export async function ask(prompt, label = 'model call') {
  try {
    return { ok: true, text: await callAI(prompt) };
  } catch (error) {
    return { ok: false, error: `${label} failed: ${error.message}` };
  }
}

/** Structured model call that returns {ok, data} instead of throwing. */
export async function askJson(prompt, label = 'model call') {
  try {
    return { ok: true, data: await callAIJson(prompt) };
  } catch (error) {
    return { ok: false, error: `${label} failed: ${error.message}` };
  }
}

export function fence(text, language = '') {
  return `\`\`\`${language}\n${text}\n\`\`\``;
}
