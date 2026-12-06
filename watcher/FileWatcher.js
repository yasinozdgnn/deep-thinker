/**
 * FileWatcher — proactive change detection.
 *
 * Fixed here (all were real defects):
 *  - directories created AFTER start() were never watched  -> now a directory
 *    event triggers a re-walk that attaches watchers to the new subtree
 *  - stop() did not clear the debounce timer, so a 'change' event could still
 *    fire after stop()                                      -> timer cleared + guarded
 *  - start() was not idempotent (double listeners)           -> guarded, returns false
 *  - no unwatch / removeAllListeners on close                -> close() disposes fully
 *  - ignore matching used `filename.includes('git')`, which also ignored
 *    "legit-file.js"                                         -> path-segment matching
 *  - changedFiles grew without bound                         -> capped (maxChangedFiles)
 *
 * Everything is synchronous fs.watch based; no chokidar dependency is added.
 */

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'events';

const DEFAULT_IGNORED_SEGMENTS = [
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.turbo', '__pycache__', '.venv', 'venv',
  '.memory', '.plan'
];

const DEFAULT_IGNORED_FILES = [
  '.deep-thinker-memory.json',
  '.deep-thinker-memory.json.tmp',
  '.DS_Store'
];

export class FileWatcher extends EventEmitter {
  constructor(projectPath, options = {}) {
    super();
    this.projectPath = projectPath;
    this.options = {
      ignored: DEFAULT_IGNORED_SEGMENTS,
      ignoredFiles: DEFAULT_IGNORED_FILES,
      debounceMs: 500,
      maxChangedFiles: 200,
      maxWatchedDirs: 2000,
      ...options
    };
    /** @type {Map<string, fs.FSWatcher>} absolute dir -> watcher */
    this.watchers = new Map();
    this.watcherList = this.watchers;   // legacy alias (was an array)
    this.changedFiles = new Set();
    this.debounceTimer = null;
    this.started = false;
    this.truncated = false;
    this._rescanScheduled = false;
  }

  get activeWatcherCount() {
    return this.watchers.size;
  }

  /** Idempotent: safe to call twice, never attaches duplicate listeners. */
  start() {
    if (this.started) {
      return false;   // already running; caller can distinguish
    }
    try {
      this.started = true;
      this.walkAndWatch(this.projectPath);
      console.log(`[Watcher] Started watching ${this.projectPath} (${this.watchers.size} directories)`);
      this.emit('started', { projectPath: this.projectPath, directories: this.watchers.size });
      return true;
    } catch (err) {
      this.started = false;
      console.error(`[Watcher] Failed to start: ${err.message}`);
      return false;
    }
  }

  /** Full stop: clears the debounce timer, closes watchers, drops listeners. */
  stop(options = {}) {
    const { removeListeners = true } = options;
    this.started = false;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this._rescanScheduled = false;

    for (const [, watcher] of this.watchers) {
      try { watcher.close(); } catch { /* already closed */ }
    }
    this.watchers.clear();

    this.changedFiles.clear();
    this.truncated = false;

    if (removeListeners) this.removeAllListeners();

    console.log('[Watcher] Stopped.');
    return true;
  }

  /** Alias used by callers that expect a dispose-style API. */
  close() {
    return this.stop();
  }

  /** Should this path segment be ignored? (segment equality, not substring) */
  isIgnoredPath(fullPath) {
    const relative = path.relative(this.projectPath, fullPath);
    if (!relative || relative.startsWith('..')) {
      // Outside the project root: only compare the basename.
      return this.options.ignoredFiles.includes(path.basename(fullPath));
    }
    const segments = relative.split(path.sep);
    for (const segment of segments) {
      if (this.options.ignored.includes(segment)) return true;
    }
    return this.options.ignoredFiles.includes(path.basename(fullPath));
  }

  /**
   * Attach a watcher to `dir` (if not already watched) and ALWAYS recurse into
   * its subdirectories. The recursion is what makes directories created after
   * start() discoverable: a rescan re-enters an already-watched directory and
   * picks up the children that appeared since the last walk.
   */
  walkAndWatch(dir, visited = new Set()) {
    if (!this.started) return;
    if (this.watchers.size >= this.options.maxWatchedDirs) return;
    if (this.isIgnoredPath(dir)) return;

    let resolved;
    let realDir;
    try {
      resolved = path.resolve(dir);
      realDir = fs.realpathSync(resolved);
    } catch {
      return;   // vanished mid-walk
    }
    if (visited.has(realDir)) return;   // symlink cycle
    visited.add(realDir);

    if (!this.watchers.has(resolved)) {
      let watcher;
      try {
        watcher = fs.watch(resolved, { persistent: false }, (eventType, filename) => {
          // A watcher can emit after close(); never act on it.
          if (!this.started) return;
          this.handleEvent(eventType, filename, resolved);
        });
        watcher.on('error', (err) => {
          console.error(`[Watcher] watcher error on ${resolved}: ${err.message}`);
          try { watcher.close(); } catch { /* ignore */ }
          this.watchers.delete(resolved);
          this.emit('watcher-error', { dir: resolved, error: err });
        });
      } catch (err) {
        // Directory deleted/locked between readdir and watch: not fatal.
        return;
      }
      this.watchers.set(resolved, watcher);
    }

    let entries = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!this.started) return;
      if (!entry.isDirectory()) continue;
      if (this.options.ignored.includes(entry.name)) continue;
      this.walkAndWatch(path.join(resolved, entry.name), visited);
    }
  }

  handleEvent(eventType, filename, dir = this.projectPath) {
    if (!this.started) return;
    if (!filename) return;

    const fullPath = path.isAbsolute(String(filename))
      ? String(filename)
      : path.join(dir, filename);

    if (this.isIgnoredPath(fullPath)) return;

    // Directory created after start(): existing watchers know nothing about its
    // children, so re-walk. 'rename' on a directory means create or delete.
    if (eventType === 'rename') {
      let isDirectory = false;
      try {
        isDirectory = fs.statSync(fullPath).isDirectory();
      } catch {
        isDirectory = false;   // it was deleted
      }
      if (isDirectory) {
        this.scheduleRescan();
        this.emit('newdir', fullPath);
        return;
      }
      // A path that no longer exists is still a change worth reporting.
    }

    this.addChangedFile(fullPath);
    this.scheduleFlush();
  }

  scheduleRescan() {
    if (this._rescanScheduled || !this.started) return;
    this._rescanScheduled = true;
    // Defer: the directory may still be being created.
    setTimeout(() => {
      this._rescanScheduled = false;
      if (!this.started) return;
      this.walkAndWatch(this.projectPath);
    }, Math.max(20, Math.floor(this.options.debounceMs / 5)));
  }

  addChangedFile(filePath) {
    this.changedFiles.add(filePath);
    if (this.changedFiles.size > this.options.maxChangedFiles) {
      // Drop the oldest insertions (Set preserves insertion order).
      const excess = this.changedFiles.size - this.options.maxChangedFiles;
      const iterator = this.changedFiles.values();
      for (let i = 0; i < excess; i++) {
        const oldest = iterator.next();
        if (oldest.done) break;
        this.changedFiles.delete(oldest.value);
      }
      this.truncated = true;
    }
  }

  scheduleFlush() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (!this.started) return;      // stopped while the timer was pending
      const files = Array.from(this.changedFiles);
      this.changedFiles.clear();
      const truncated = this.truncated;
      this.truncated = false;
      this.emit('change', files, { truncated });
    }, this.options.debounceMs);
    // Do not keep the event loop alive just for the debounce.
    if (typeof this.debounceTimer.unref === 'function') this.debounceTimer.unref();
  }

  /** Legacy alias. */
  watchRecursive(dir) {
    this.walkAndWatch(dir);
  }

  getStatus() {
    return {
      watching: this.started,
      projectPath: this.projectPath,
      directories: this.watchers.size,
      pendingChanges: this.changedFiles.size
    };
  }
}

export default FileWatcher;
