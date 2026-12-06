import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

/**
 * Filesystem helpers with real path confinement.
 *
 * A tool argument is attacker-controlled data (it comes from a model, and the model
 * can be steered by the content of a repository). Therefore every path is resolved
 * and checked against a workspace root before it is touched.
 *
 * Default root: DEEP_THINKER_ROOT || process.cwd()
 * Escape hatch: DEEP_THINKER_UNRESTRICTED_FS=1 (documented, off by default)
 */

export function getWorkspaceRoot(root) {
  if (root) return path.resolve(root);
  if (process.env.DEEP_THINKER_ROOT) return path.resolve(process.env.DEEP_THINKER_ROOT);
  return process.cwd();
}

function isUnrestricted() {
  return ['1', 'true', 'yes'].includes(String(process.env.DEEP_THINKER_UNRESTRICTED_FS || '').toLowerCase());
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Resolve a user/model supplied path against a root and prove it stays inside.
 * @returns {{ok: true, path: string} | {ok: false, reason: string}}
 */
export function resolveSafePath(inputPath, options = {}) {
  const root = getWorkspaceRoot(options.root);
  if (!inputPath || typeof inputPath !== 'string') {
    return { ok: false, reason: 'no path provided' };
  }
  const raw = inputPath.trim();
  if (raw.includes('\0')) {
    return { ok: false, reason: 'path contains a null byte' };
  }

  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);

  // Symlinks can point outside the root even when the literal path looks contained.
  let realResolved = resolved;
  try {
    realResolved = fsSync.realpathSync(resolved);
  } catch {
    // Target may not exist yet (write case): validate the closest existing parent.
    let parent = path.dirname(resolved);
    while (parent !== path.dirname(parent)) {
      try {
        const realParent = fsSync.realpathSync(parent);
        realResolved = path.join(realParent, path.relative(parent, resolved));
        break;
      } catch {
        parent = path.dirname(parent);
      }
    }
  }

  let realRoot = root;
  try {
    realRoot = fsSync.realpathSync(root);
  } catch {
    realRoot = root;
  }

  if (!isInside(realRoot, realResolved) && !isUnrestricted()) {
    return {
      ok: false,
      reason: `path escapes the workspace root (${realRoot}). Set DEEP_THINKER_UNRESTRICTED_FS=1 to allow absolute access.`,
    };
  }

  return { ok: true, path: resolved };
}

function pathError(text) {
  return { content: [{ type: 'text', text: `ERROR: ${text}` }], isError: true };
}

/** Legacy-compatible validator, now with confinement. */
export function validateFilePath(filePath, options = {}) {
  const resolved = resolveSafePath(filePath, options);
  if (!resolved.ok) {
    return { valid: false, error: pathError(resolved.reason) };
  }
  try {
    if (fsSync.existsSync(resolved.path) && fsSync.lstatSync(resolved.path).isDirectory()) {
      return {
        valid: false,
        error: pathError(
          `'${filePath}' is a directory. Specify a full file path including the filename (e.g. ${filePath}/index.ts).`
        ),
      };
    }
  } catch (error) {
    return { valid: false, error: pathError(error.message) };
  }
  return { valid: true, path: resolved.path };
}

export async function readFileContent(filePath, options = {}) {
  const resolved = resolveSafePath(filePath, options);
  if (!resolved.ok) throw new Error(resolved.reason);
  try {
    return await fs.readFile(resolved.path, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`File not found: ${filePath}`);
    if (error.code === 'EISDIR') throw new Error(`'${filePath}' is a directory, not a file`);
    if (error.code === 'EACCES') throw new Error(`Permission denied: ${filePath}`);
    throw error;
  }
}

export async function writeFileContent(filePath, content, options = {}) {
  if (typeof content !== 'string') {
    throw new Error(`Refusing to write non-string content to ${filePath} (got ${typeof content})`);
  }
  const resolved = resolveSafePath(filePath, options);
  if (!resolved.ok) throw new Error(resolved.reason);
  await fs.mkdir(path.dirname(resolved.path), { recursive: true });
  await fs.writeFile(resolved.path, content, 'utf-8');
  return resolved.path;
}

/**
 * Search file contents.
 *
 * The previous implementation reused a single /g RegExp across lines; `lastIndex`
 * survives between .test() calls, so roughly half of all matches were silently lost.
 * A fresh non-global regex per line fixes the count exactly.
 */
export async function searchFiles(dirPath, pattern, extensions, options = {}) {
  const root = getWorkspaceRoot(options.root || dirPath);
  // The directory must be resolved against the root, otherwise a relative path is
  // walked from process.cwd() and silently returns zero results.
  const resolvedDir = resolveSafePath(dirPath, { root });
  if (!resolvedDir.ok) throw new Error(resolvedDir.reason);

  const results = [];
  let regex;
  try {
    regex = new RegExp(pattern, 'i');
  } catch (error) {
    throw new Error(`Invalid search pattern: ${error.message}`);
  }

  const extList = Array.isArray(extensions)
    ? extensions.map((e) => (e.startsWith('.') ? e : `.${e.trim()}`))
    : extensions
      ? extensions.split(',').map((e) => `.${e.trim().replace(/^\./, '')}`)
      : null;

  const maxResults = options.maxResults || 2000;

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (!isInside(getWorkspaceRoot(root), fullPath) && !isUnrestricted()) continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        if (extList && !extList.includes(path.extname(entry.name))) continue;
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const lines = content.split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              results.push({ file: fullPath, line: i + 1, content: lines[i].trim() });
              if (results.length >= maxResults) return;
            }
          }
        } catch {
          // Unreadable/binary file: skip, do not abort the whole search.
        }
      }
    }
  }
  await walk(resolvedDir.path);
  return results;
}

export async function listDirectory(dirPath, options = {}) {
  const resolved = resolveSafePath(dirPath, options);
  if (!resolved.ok) throw new Error(resolved.reason);
  const entries = await fs.readdir(resolved.path, { withFileTypes: true });
  return entries.map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
    type: entry.isDirectory() ? 'directory' : 'file',
  }));
}

export async function scanProjectStructure(projectPath, depth = 3) {
  async function scanDir(dir, currentDepth = 0, prefix = '') {
    if (currentDepth >= depth) return '';
    let structure = '';
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        structure += `${prefix}${entry.isDirectory() ? '📁' : '📄'} ${entry.name}\n`;
        if (entry.isDirectory()) {
          structure += await scanDir(path.join(dir, entry.name), currentDepth + 1, prefix + '  ');
        }
      }
    } catch {
      // Unreadable directory: skip it.
    }
    return structure;
  }
  return await scanDir(projectPath);
}

export async function readImportantProjectFiles(projectPath) {
  const importantFiles = [
    'package.json', 'tsconfig.json', 'vite.config.js', 'vite.config.ts',
    'next.config.js', 'next.config.ts', '.env.example', 'README.md',
    'index.js', 'index.ts', 'main.js', 'main.ts', 'app.js', 'app.ts',
    'src/index.js', 'src/index.ts', 'src/main.js', 'src/main.ts', 'src/App.tsx', 'src/App.jsx'
  ];

  const results = {};
  for (const file of importantFiles) {
    try {
      const content = await readFileContent(path.join(projectPath, file), { root: projectPath });
      results[file] = content.slice(0, 2000) + (content.length > 2000 ? '\n...(truncated)' : '');
    } catch {
      // Optional file.
    }
  }
  return results;
}

export async function collectDirectoryFiles(dirPath, extensions, maxTotalSize = 50000) {
  const extList = extensions.split(',').map((e) => `.${e.trim().replace(/^\./, '')}`);
  const files = [];
  let totalSize = 0;

  async function collectFiles(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (totalSize >= maxTotalSize) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await collectFiles(fullPath);
      } else if (extList.includes(path.extname(entry.name))) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          if (totalSize + content.length > maxTotalSize) continue;
          files.push({ file: fullPath, content });
          totalSize += content.length;
        } catch {
          // Skipped unreadable file.
        }
      }
    }
  }

  await collectFiles(dirPath);
  return { files, fileCount: files.length, totalSize };
}
