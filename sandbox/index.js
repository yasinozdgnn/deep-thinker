import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { generateUUID } from '../config.js';

/** What this platform can actually enforce. Detected once, cached. */
let cachedIsolation = null;

export function detectIsolation() {
  if (cachedIsolation) return cachedIsolation;

  const [major, minor] = process.versions.node.split('.').map(Number);
  const permissionModel = major > 20 || (major === 20 && minor >= 13);

  let networkNamespace = false;
  let unsharePath = null;
  if (process.platform === 'linux') {
    try {
      const which = spawnSync('which', ['unshare'], { encoding: 'utf-8' });
      unsharePath = (which.stdout || '').trim() || null;
      if (unsharePath && typeof process.getuid === 'function' && process.getuid() === 0) {
        // Prove it rather than assume it: run a trivial command inside a fresh netns.
        const probe = spawnSync(unsharePath, ['-n', 'true'], { timeout: 5000 });
        networkNamespace = probe.status === 0;
      }
    } catch {
      networkNamespace = false;
    }
  }

  cachedIsolation = {
    permissionModel,
    networkNamespace,
    unsharePath,
    nodeVersion: process.version,
    platform: process.platform,
  };
  return cachedIsolation;
}

/**
 * Execution sandbox.
 *
 * What it actually guarantees (do not overstate this in docs):
 *  - the process runs in its own directory,
 *  - it is killed with SIGTERM and then SIGKILL after a grace period,
 *  - the kill targets the whole process group, so grandchildren die too,
 *  - the promise always settles, even if the child ignores SIGTERM or a grandchild
 *    keeps the stdio pipe open,
 *  - the parent environment is NOT inherited (no API keys leak into generated code),
 *  - output is capped and the truncation is visible in the result.
 *
 * What it does NOT guarantee in `normal` mode: filesystem or network isolation.
 *
 * `strict` mode (DEEP_THINKER_SANDBOX_MODE=strict) adds real OS isolation where the platform
 * supports it, and `describeIsolation()` reports exactly what is active.
 */
export class SandboxManager {
  constructor(config = {}) {
    const envMode = String(process.env.DEEP_THINKER_SANDBOX_MODE || '').toLowerCase();
    this.config = {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      killGraceMs: 1000,
      tempDir: path.join(os.tmpdir(), 'deep-thinker-sandbox'),
      inheritEnv: false,
      mode: envMode === 'strict' ? 'strict' : 'normal',
      ...config,
    };
  }

  log(message) {
    if (process.env.DEEP_THINKER_DEBUG) console.error(`[SANDBOX] ${message}`);
  }

  async initialize() {
    await fs.mkdir(this.config.tempDir, { recursive: true });
  }

  /** Remove leftover run directories from previous crashed runs. */
  async sweep(olderThanMs = 60 * 60 * 1000) {
    let entries;
    try {
      entries = await fs.readdir(this.config.tempDir);
    } catch {
      return 0;
    }
    let removed = 0;
    const now = Date.now();
    for (const entry of entries) {
      const full = path.join(this.config.tempDir, entry);
      try {
        const stat = await fs.stat(full);
        if (now - stat.mtimeMs > olderThanMs) {
          await fs.rm(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Ignore.
      }
    }
    return removed;
  }

  /**
   * Human-readable statement of what this run is actually enforcing.
   * Reported to the caller so nothing can claim isolation it does not have.
   */
  describeIsolation(language = 'javascript') {
    const caps = detectIsolation();
    if (this.config.mode !== 'strict') {
      return {
        mode: 'normal',
        filesystem: 'not isolated (temp directory only)',
        childProcess: 'allowed',
        network: 'open',
        note: 'Set DEEP_THINKER_SANDBOX_MODE=strict for OS-level isolation.',
      };
    }

    const isNode = ['javascript', 'js', 'node', 'mjs'].includes(String(language).toLowerCase());
    return {
      mode: 'strict',
      filesystem:
        isNode && caps.permissionModel ? 'denied outside the run directory' : `not enforced for ${language}`,
      childProcess: isNode && caps.permissionModel ? 'blocked' : `not enforced for ${language}`,
      network: caps.networkNamespace ? 'blocked (fresh network namespace)' : 'open (unshare unavailable or not root)',
      note:
        !isNode && caps.permissionModel
          ? 'Node permission flags do not apply to this interpreter; only the network namespace applies.'
          : null,
    };
  }

  /** Build the argv for a run, applying strict-mode isolation when it is enforceable. */
  buildCommand(command, args, workDir) {
    if (this.config.mode !== 'strict') return { command, args, networkIsolated: false };

    const caps = detectIsolation();
    let finalCommand = command;
    let finalArgs = [...args];
    let networkIsolated = false;

    // 1. Node filesystem + child_process permission model.
    const base = path.basename(finalCommand);
    const isNode = base === 'node' || base === 'node.exe';
    if (isNode && caps.permissionModel) {
      finalArgs = ['--permission', `--allow-fs-read=${workDir}`, `--allow-fs-write=${workDir}`, ...finalArgs];
    }

    // 2. Network namespace (works for any interpreter).
    if (caps.networkNamespace && caps.unsharePath) {
      finalArgs = ['-n', '--', finalCommand, ...finalArgs];
      finalCommand = caps.unsharePath;
      networkIsolated = true;
    }

    return { command: finalCommand, args: finalArgs, networkIsolated };
  }

  async execute(code, language = 'javascript', dependencies = []) {
    if (typeof code !== 'string' || code.trim() === '') {
      return { success: false, error: 'No code provided', stdout: '', stderr: '', executionTime: 0 };
    }

    await this.initialize();
    const workDir = path.join(this.config.tempDir, generateUUID());

    try {
      await fs.mkdir(workDir, { recursive: true });
      const { fileName, command, args } = this.getLanguageConfig(language);
      const filePath = path.join(workDir, fileName);
      await fs.writeFile(filePath, code, 'utf-8');

      if (dependencies.length > 0) {
        this.log(`dependencies requested (${dependencies.join(', ')}) — not installed; sandbox has no package manager access`);
      }

      const built = this.buildCommand(command, [...args, filePath], workDir);
      const result = await this.runProcess(built.command, built.args, workDir);
      return { ...result, isolation: this.describeIsolation(language) };
    } catch (error) {
      return {
        success: false,
        error: error.message,
        stdout: '',
        stderr: error.message,
        executionTime: 0,
        isolation: this.describeIsolation(language),
      };
    } finally {
      try {
        await fs.rm(workDir, { recursive: true, force: true });
      } catch {
        this.log(`cleanup failed for ${workDir}`);
      }
    }
  }

  async executeCommand(command, args = [], workspaceDir, language = 'bash') {
    if (!command || typeof command !== 'string') {
      throw new Error('executeCommand requires a command');
    }
    try {
      await fs.access(workspaceDir);
    } catch {
      throw new Error(`Workspace directory does not exist: ${workspaceDir}`);
    }
    this.log(`executing ${command} ${args.join(' ')}`);
    const built = this.buildCommand(command, args, workspaceDir);
    const result = await this.runProcess(built.command, built.args, workspaceDir);
    return { ...result, isolation: this.describeIsolation(language) };
  }

  getLanguageConfig(language) {
    const lang = String(language || '').toLowerCase();
    switch (lang) {
      case 'javascript':
      case 'js':
      case 'node':
      case 'mjs':
        return { fileName: 'script.mjs', command: 'node', args: [] };
      case 'typescript':
      case 'ts':
        return { fileName: 'script.ts', command: 'npx', args: ['--no-install', 'tsx'] };
      case 'python':
      case 'py':
        return { fileName: 'script.py', command: process.env.PYTHON_BIN || 'python3', args: [] };
      case 'bash':
      case 'sh':
        return { fileName: 'script.sh', command: 'bash', args: [] };
      case 'php':
        return { fileName: 'script.php', command: 'php', args: [] };
      case 'go':
      case 'golang':
        return { fileName: 'main.go', command: 'go', args: ['run'] };
      default:
        throw new Error(`Unsupported language: ${language}. Supported: javascript, typescript, python, bash, php, go`);
    }
  }

  /** Minimal environment: no secrets from the parent process are forwarded. */
  buildEnv() {
    if (this.config.inheritEnv) return { ...process.env };
    return {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: os.tmpdir(),
      LANG: process.env.LANG || 'en_US.UTF-8',
      NODE_OPTIONS: '',
      // Deliberately NOT forwarded: any *_API_KEY, *_TOKEN, *_SECRET, AWS_*, etc.
    };
  }

  runProcess(command, args, cwd) {
    return new Promise((resolve) => {
      const startTime = Date.now();
      let stdout = '';
      let stderr = '';
      let settled = false;
      let killedForTimeout = false;
      let killTimer = null;

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        if (killTimer) clearTimeout(killTimer);
        resolve({ ...payload, executionTime: Date.now() - startTime });
      };

      const truncate = (text) =>
        text.length > this.config.maxBuffer
          ? `${text.slice(0, this.config.maxBuffer)}\n[... output truncated at ${this.config.maxBuffer} chars]`
          : text;

      let child;
      try {
        child = spawn(command, args, {
          cwd,
          env: this.buildEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true, // own process group => grandchildren can be killed
          windowsHide: true,
        });
      } catch (error) {
        resolve({ success: false, error: error.message, stdout: '', stderr: error.message, exitCode: null, executionTime: 0 });
        return;
      }

      const killTree = (signal) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          try { child.kill(signal); } catch { /* already gone */ }
        }
      };

      const timeoutId = setTimeout(() => {
        killedForTimeout = true;
        killTree('SIGTERM');
        killTimer = setTimeout(() => {
          killTree('SIGKILL');
          // Do not wait forever for 'close': a grandchild may still hold the pipe.
          finish({
            success: false,
            error: `Execution timed out after ${this.config.timeout}ms`,
            stdout: truncate(stdout),
            stderr: truncate(`${stderr}\n[Error: execution timed out]`),
            exitCode: null,
            timedOut: true,
          });
        }, this.config.killGraceMs);
      }, this.config.timeout);

      child.stdout?.on('data', (data) => {
        if (stdout.length < this.config.maxBuffer * 2) stdout += data.toString();
      });
      child.stderr?.on('data', (data) => {
        if (stderr.length < this.config.maxBuffer * 2) stderr += data.toString();
      });

      child.on('close', (code) => {
        if (killedForTimeout) {
          finish({
            success: false,
            error: `Execution timed out after ${this.config.timeout}ms`,
            stdout: truncate(stdout),
            stderr: truncate(`${stderr}\n[Error: execution timed out]`),
            exitCode: code,
            timedOut: true,
          });
          return;
        }
        finish({
          success: code === 0,
          stdout: truncate(stdout),
          stderr: truncate(stderr),
          exitCode: code,
        });
      });

      child.on('error', (error) => {
        finish({
          success: false,
          error: error.message,
          stdout: truncate(stdout),
          stderr: truncate(`${stderr}\n[spawn error]: ${error.message}`),
          exitCode: null,
        });
      });
    });
  }
}
