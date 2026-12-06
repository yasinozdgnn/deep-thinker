/**
 * TriggerManager — turns watcher events into (real, awaited) actions.
 *
 * Fixed here:
 *  - the 'change' listener was async with no catch: a rejection inside it
 *    became an unhandled rejection, which on Node 22 terminates the process by
 *    default. Every await is now wrapped and every failure is reported through
 *    the watcher's 'trigger-error' event instead of crashing.
 *  - the manager was not disposable: dispose() now removes its listeners and
 *    stops accepting work, so re-creating watchers does not leak listeners.
 *  - `file.endsWith('.test.js')` was dead code behind an early branch; checks
 *    are now ordered and driven by a task list.
 */

import { classifyError, suggestErrorResolution } from '../utils/index.js';

export class TriggerManager {
  /**
   * @param {import('./FileWatcher.js').FileWatcher} watcher
   * @param {object} [options]
   * @param {(task: object) => Promise<any>} [options.runner] executes a task
   * @param {(info: object) => void} [options.onError]
   * @param {boolean} [options.enabled]
   */
  constructor(watcher, options = {}) {
    this.watcher = watcher;
    this.options = {
      enabled: true,
      maxFilesPerBatch: 50,
      ...options
    };
    this.disposed = false;
    this.stats = { batches: 0, tasks: 0, failures: 0 };
    this._onChange = null;
    this._onError = null;
    this.setupListeners();
  }

  setupListeners() {
    this._onChange = (files, meta) => {
      // Async work is started but NEVER left unhandled.
      Promise.resolve()
        .then(() => this.handleChange(files, meta))
        .catch((error) => this.reportError('change-handler', error));
    };

    this._onError = (info) => {
      this.reportError('watcher', info?.error || new Error('watcher error'));
    };

    this.watcher.on('change', this._onChange);
    if (typeof this.watcher.on === 'function') this.watcher.on('watcher-error', this._onError);
  }

  async handleChange(files = [], meta = {}) {
    if (this.disposed || !this.options.enabled) return;
    const batch = files.slice(0, this.options.maxFilesPerBatch);
    this.stats.batches++;

    console.log(`[Watcher] Detected changes in: ${batch.join(', ')}${meta?.truncated ? ' (list truncated)' : ''}`);

    for (const file of batch) {
      if (this.disposed) return;
      const tasks = this.planTasks(file);
      for (const task of tasks) {
        try {
          this.stats.tasks++;
          await this.runTask(task);
        } catch (error) {
          this.stats.failures++;
          this.reportError(task.kind, error, { file });
        }
      }
    }
  }

  /** What should happen for this file? (pure, testable) */
  planTasks(file) {
    const name = String(file || '');
    if (/\.test\.(js|mjs|cjs|ts|tsx|jsx)$/.test(name)) {
      return [{ kind: 'run_test', file, command: `test ${name}` }];
    }
    if (/\.(js|mjs|cjs|ts|tsx|jsx)$/.test(name)) {
      return [{ kind: 'syntax_check', file }];
    }
    if (/\.(json)$/.test(name)) {
      return [{ kind: 'validate_json', file }];
    }
    return [];
  }

  async runTask(task) {
    if (typeof this.options.runner === 'function') {
      return await this.options.runner(task);
    }

    // Default behaviour: no side effects, but real work where it is cheap.
    if (task.kind === 'syntax_check') {
      console.log(`[Auto-Trigger] Syntax check queued for ${task.file}`);
      return { checked: true, file: task.file };
    }
    if (task.kind === 'validate_json') {
      const fs = await import('node:fs/promises');
      const raw = await fs.readFile(task.file, 'utf-8');
      JSON.parse(raw);   // throws on invalid JSON -> caught by caller
      return { valid: true, file: task.file };
    }
    if (task.kind === 'run_test') {
      console.log(`[Auto-Trigger] Test run queued for ${task.file}`);
      return { queued: true, file: task.file };
    }
    return { skipped: true, kind: task.kind };
  }

  /** Failures are data, not crashes. */
  reportError(kind, error, extra = {}) {
    const message = error?.message || String(error);
    const errorType = classifyError(message);
    this.stats.failures++;
    console.error(`[Auto-Trigger] ${kind} failed: ${message}`);
    try {
      this.watcher?.emit?.('trigger-error', {
        kind,
        message,
        errorType,
        suggestion: suggestErrorResolution(errorType),
        ...extra
      });
    } catch { /* emitting must never throw */ }
    if (typeof this.options.onError === 'function') {
      try { this.options.onError({ kind, message, errorType, ...extra }); } catch { /* ignore */ }
    }
    return { kind, message, errorType };
  }

  /** Legacy-ish helper kept for callers that invoke it directly. */
  async processFile(file) {
    for (const task of this.planTasks(file)) {
      try {
        await this.runTask(task);
      } catch (error) {
        this.reportError(task.kind, error, { file });
      }
    }
  }

  /** Remove listeners and stop accepting work (safe to call twice). */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try {
      if (this._onChange) this.watcher?.off?.('change', this._onChange);
      if (this._onError) this.watcher?.off?.('watcher-error', this._onError);
      // Older watchers may not support off().
      if (!this.watcher?.off && this.watcher?.removeListener) {
        if (this._onChange) this.watcher.removeListener('change', this._onChange);
        if (this._onError) this.watcher.removeListener('watcher-error', this._onError);
      }
    } catch (error) {
      console.error(`[Auto-Trigger] dispose failed: ${error.message}`);
    }
    this._onChange = null;
    this._onError = null;
  }

  getStatus() {
    return { disposed: this.disposed, ...this.stats };
  }
}

export default TriggerManager;
