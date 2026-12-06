/**
 * Filesystem-level scanner shared by the security tools.
 * Everything reported by these functions comes from a file that was actually read.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveSafePath, getWorkspaceRoot } from '../helpers/file-utils.js';
import {
  SECRET_RULES,
  CODE_RULES,
  MEMORY_RULES,
  applyRules,
  languageFromPath,
  shannonEntropy,
  isPlaceholder,
} from './rules.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'vendor',
  '__pycache__', '.venv', 'venv', '.cache', 'target', '.idea', '.vscode',
]);

/**
 * Files that must never be read by a scanner: they hold live credentials, and printing
 * them into a report is itself the leak. (Found by dogfooding: the scanner used to read
 * .env and echo the real key in its output.)
 */
const SKIP_FILES = new Set([
  '.env', '.env.local', '.env.production', '.env.development', '.env.staging',
  '.npmrc', '.netrc', '.pgpass', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'credentials',
]);

const SKIP_EXT = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks', '.lock']);


const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svg', '.pdf', '.zip', '.gz',
  '.tar', '.mp4', '.mp3', '.wav', '.woff', '.woff2', '.ttf', '.eot', '.so', '.dll',
  '.exe', '.db', '.sqlite', '.lock',
]);

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;

/**
 * Read files under `target` (a file or a directory).
 * @returns {Promise<{files: Array<{path: string, content: string}>, skipped: number, truncated: boolean}>}
 */
export async function collectFiles(target, options = {}) {
  const root = getWorkspaceRoot(options.root || target);
  const resolved = resolveSafePath(target, { root });
  if (!resolved.ok) throw new Error(resolved.reason);

  const files = [];
  let skipped = 0;
  let truncated = false;

  async function readOne(filePath) {
    if (files.length >= MAX_FILES) {
      truncated = true;
      return;
    }
    const base = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();
    if (SKIP_FILES.has(base.toLowerCase()) || SKIP_EXT.has(ext)) {
      skipped++;
      return;
    }
    if (BINARY_EXT.has(ext)) {
      skipped++;
      return;
    }
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > MAX_FILE_BYTES) {
        skipped++;
        return;
      }
      const content = await fs.readFile(filePath, 'utf-8');
      if (content.includes('\0')) { // binary sniff
        skipped++;
        return;
      }
      files.push({ path: filePath, content });
    } catch {
      skipped++;
    }
  }

  async function walk(dir) {
    if (files.length >= MAX_FILES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) { truncated = true; return; }
      if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.env.example') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        await readOne(full);
      }
    }
  }

  const stat = await fs.stat(resolved.path);
  if (stat.isDirectory()) await walk(resolved.path);
  else await readOne(resolved.path);

  return { files, skipped, truncated };
}

export function scanFilesForRules(files, rules, options = {}) {
  const findings = [];
  for (const file of files) {
    const language = languageFromPath(file.path);
    const hits = applyRules(file.content, rules, language, options);
    for (const hit of hits) findings.push({ ...hit, file: file.path });
  }
  return findings;
}

/**
 * High-entropy string detection, used as a second pass for secrets that no rule names.
 *
 * Deliberately conservative: a random-looking string alone is not evidence (every hash,
 * minified identifier and base64 blob looks random). A line must ALSO contain a credential
 * keyword. Without this constraint the scanner drowns a real project in noise — measured
 * on this repository: 181 findings, 19 of them real.
 */
export function detectEntropySecrets(files, minLength = 24, threshold = 4.5) {
  const findings = [];
  const candidateRegex = /["'`]([A-Za-z0-9+/=_-]{24,120})["'`]/g;
  const contextRegex = /\b(api[_-]?key|apikey|secret|token|password|passwd|passphrase|credential|auth|private)\b/i;

  for (const file of files) {
    const lines = file.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!contextRegex.test(line)) continue;
      candidateRegex.lastIndex = 0;
      let match;
      while ((match = candidateRegex.exec(line)) !== null) {
        const value = match[1];
        if (isPlaceholder(value)) continue;
        if (/^[a-z-]+$/i.test(value)) continue;
        if (/^(https?|\/|\.\/)/.test(value)) continue;
        const entropy = shannonEntropy(value);
        if (entropy >= threshold) {
          findings.push({
            ruleId: 'high-entropy-string',
            severity: 'medium',
            cwe: 'CWE-798',
            message: `High-entropy string (${entropy.toFixed(2)} bits/char) next to a credential keyword`,
            file: file.path,
            line: i + 1,
            column: match.index + 1,
            excerpt: line.trim().slice(0, 80).replace(value, `${value.slice(0, 4)}****`),
          });
        }
      }
    }
  }
  return findings;
}


export function allSecurityRules() {
  return [...SECRET_RULES, ...CODE_RULES, ...MEMORY_RULES];
}

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

export function summarize(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] = (counts[finding.severity] || 0) + 1;
  const sorted = [...findings].sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9)
  );
  return { counts, sorted };
}

export function formatFindings(findings, options = {}) {
  const { counts, sorted } = summarize(findings);
  const total = findings.length;
  const heading =
    `Kritik ${counts.critical} · Yüksek ${counts.high} · Orta ${counts.medium} · ` +
    `Düşük ${counts.low} · Bilgi ${counts.info}`;

  if (total === 0) {
    return `✅ No matching patterns found. ${heading}\n\n` +
      `This is a heuristic scan of ${options.scanned ?? '?'} file(s): absence of matches is not a proof of security.`;
  }

  const limit = options.limit ?? 40;
  const shown = sorted.slice(0, limit).map(
    (f, i) =>
      `${i + 1}. [${f.severity.toUpperCase()}] ${f.message}\n` +
      `   ${f.file}:${f.line}:${f.column}  (${f.cwe})\n` +
      `   > ${f.excerpt}`
  );

  const more = total > limit ? `\n\n…and ${total - limit} more finding(s) not shown.` : '';
  return `${heading}\n\n${shown.join('\n\n')}${more}`;
}

/** npm audit, executed without a shell, on real project state. */
export async function runNpmAudit(projectPath) {
  try {
    const { stdout } = await execFileAsync('npm', ['audit', '--json'], {
      cwd: projectPath,
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, data: JSON.parse(stdout) };
  } catch (error) {
    // npm audit exits non-zero when vulnerabilities exist — the JSON is still valid.
    const stdout = error.stdout || '';
    if (stdout.trim().startsWith('{')) {
      try {
        return { ok: true, data: JSON.parse(stdout) };
      } catch {
        // fall through
      }
    }
    return { ok: false, error: error.stderr || error.message };
  }
}

/** Total size of a build output directory, in bytes. */
export async function directorySize(dirPath) {
  let total = 0;
  let files = 0;
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        try {
          const stat = await fs.stat(full);
          total += stat.size;
          files++;
        } catch {
          // ignore
        }
      }
    }
  }
  await walk(dirPath);
  return { bytes: total, files };
}
