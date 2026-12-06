import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { generateUUID } from '../config.js';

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
 * What it does NOT guarantee: filesystem or network isolation. Node has no built-in
 * namespace isolation; that needs a container or `--experimental-permission`. The
 * class says so out loud instead of pretending.
 */
export class SandboxManager {
  constructor(config = {}) {
    this.config = {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      killGraceMs: 1000,
      tempDir: path.join(os.tmpdir(), 'deep-thinker-sandbox'),
      inheritEnv: false,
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

      return await this.runProcess(command, [...args, filePath], workDir);
    } catch (error) {
      return {
        success: false,
        error: error.message,
        stdout: '',
        stderr: error.message,
        executionTime: 0,
      };
    } finally {
      try {
        await fs.rm(workDir, { recursive: true, force: true });
      } catch {
        this.log(`cleanup failed for ${workDir}`);
      }
    }
  }

  async executeCommand(command, args = [], workspaceDir) {
    if (!command || typeof command !== 'string') {
      throw new Error('executeCommand requires a command');
    }
    try {
      await fs.access(workspaceDir);
    } catch {
      throw new Error(`Workspace directory does not exist: ${workspaceDir}`);
    }
    this.log(`executing ${command} ${args.join(' ')}`);
    return await this.runProcess(command, args, workspaceDir);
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
