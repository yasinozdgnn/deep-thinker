/**
 * Git helpers.
 *
 * Security invariant: arguments are NEVER concatenated into a shell string.
 * Every invocation goes through execFile with an explicit argv array, so a
 * branch name, path or revision coming from an LLM cannot become a command.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Run git with an argv array.
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, code: number}>}
 *          Failure is reported as data (ok:false), never thrown and never mixed into stdout.
 */
export async function runGit(repoPath, args) {
  if (!Array.isArray(args) || args.length === 0) {
    return { ok: false, stdout: '', stderr: 'runGit requires a non-empty argv array', code: -1 };
  }
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: repoPath,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { ok: true, stdout: stdout || '', stderr: stderr || '', code: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: error.stdout || '',
      stderr: error.stderr || error.message,
      code: typeof error.code === 'number' ? error.code : -1,
    };
  }
}

/** Backwards-compatible string result. Errors are prefixed so callers can tell them apart. */
export async function runGitCommand(repoPath, args) {
  const result = await runGit(repoPath, args);
  return result.ok ? result.stdout : `GIT ERROR: ${result.stderr.trim()}`;
}

export async function getGitDiff(repoPath, staged = false) {
  return runGitCommand(repoPath, staged ? ['diff', '--staged'] : ['diff']);
}

export async function getGitLog(repoPath, count = 10) {
  const safeCount = Math.min(Math.max(parseInt(count, 10) || 10, 1), 500);
  return runGitCommand(repoPath, ['log', `-n${safeCount}`, '--pretty=format:%h|%an|%ae|%ad|%s']);
}

export async function getGitStatus(repoPath) {
  return runGitCommand(repoPath, ['status', '--porcelain']);
}

export async function getGitBranches(repoPath) {
  return runGitCommand(repoPath, ['branch', '-a']);
}

export async function getGitConflicts(repoPath) {
  return runGitCommand(repoPath, ['diff', '--name-only', '--diff-filter=U']);
}

export async function isGitRepo(repoPath) {
  const result = await runGit(repoPath, ['rev-parse', '--is-inside-work-tree']);
  return result.ok && result.stdout.trim() === 'true';
}
