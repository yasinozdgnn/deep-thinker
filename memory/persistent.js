import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MEMORY_CONFIG, generateProjectId } from '../config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Overridable so tests (and multi-profile setups) do not scribble on the
// repository's real memory directory.
const MEMORY_DIR = process.env.DEEP_THINKER_MEMORY_DIR
  ? path.resolve(process.env.DEEP_THINKER_MEMORY_DIR)
  : path.join(__dirname, '..', '.memory');

// ─── Dynamic better-sqlite3 loader ────────────────────────────
// DEEP_THINKER_FORCE_JSON=1 forces the JSON backend (used by the self-test and
// by setups where the native module cannot be built at all).
let Database = null;
let sqliteError = null;
if (process.env.DEEP_THINKER_FORCE_JSON === '1') {
  sqliteError = 'disabled by DEEP_THINKER_FORCE_JSON=1';
} else {
  try {
    const mod = await import('better-sqlite3');
    Database = mod.default;
  } catch (e) {
    sqliteError = e.message;
    if (!process.env.SILENT_MEMORY_WARN) {
      console.error(`[Memory] better-sqlite3 yüklenemedi, JSON depolama kullanılacak. (${e.message})`);
    }
  }
}

let sqliteDisabled = false;   // set when the DB file itself is unusable

// ─── JSON File Store ──────────────────────────────────────────

function ensureMemoryDir() {
  if (!fs.existsSync(MEMORY_DIR)) {
    fs.mkdirSync(MEMORY_DIR, { recursive: true });
  }
}

const JSON_STORE_PATH = path.join(MEMORY_DIR, 'agent-store.json');

function emptyStore() {
  return {
    projects: {},
    patterns: [],
    toolStats: {},
    errors: [],
    checkpoints: [],
    plans: {}
  };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Loud, non-silent recovery step: never delete history, always rename it aside. */
function quarantineFile(filePath, reason) {
  const backupPath = `${filePath}.corrupt-${stamp()}`;
  console.error(`[Memory] CORRUPT STORE (${reason}). Quarantining ${filePath} -> ${backupPath}`);
  try {
    fs.renameSync(filePath, backupPath);
    return backupPath;
  } catch (err) {
    console.error(`[Memory] Failed to quarantine ${filePath}: ${err.message}`);
    return null;
  }
}

/**
 * Read the JSON store.
 * - missing file  -> fresh empty store
 * - unreadable    -> THROWS (an I/O problem must never look like "no history")
 * - unparseable   -> quarantined aside, loud, fresh store (backup preserved)
 */
function readStore() {
  ensureMemoryDir();
  let raw;
  try {
    raw = fs.readFileSync(JSON_STORE_PATH, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyStore();
    throw new Error(`[Memory] Cannot read JSON store ${JSON_STORE_PATH}: ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // A parse error is NOT an empty store. Preserve the bytes, then start fresh.
    quarantineFile(JSON_STORE_PATH, `invalid JSON: ${err.message}`);
    return emptyStore();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    quarantineFile(JSON_STORE_PATH, 'unexpected top-level shape');
    return emptyStore();
  }

  const store = emptyStore();
  for (const key of Object.keys(store)) {
    if (parsed[key] === undefined) continue;
    store[key] = parsed[key];
  }
  return store;
}

/** Atomic JSON write: `<path>.tmp` then rename over the target. */
function writeStore(store) {
  ensureMemoryDir();
  const tmpPath = `${JSON_STORE_PATH}.tmp`;
  const payload = JSON.stringify(store, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf-8');
  fs.renameSync(tmpPath, JSON_STORE_PATH);
}

let nextId = 1;
function uid() { return nextId++; }

// ─── SQLite Backend ───────────────────────────────────────────

let db = null;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, name TEXT,
    tech_stack TEXT, file_structure TEXT, code_style TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS patterns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL, tool_name TEXT NOT NULL,
    context TEXT, input_summary TEXT, output_summary TEXT,
    success INTEGER DEFAULT 1, confidence REAL DEFAULT 1.0,
    execution_time INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE TABLE IF NOT EXISTS tool_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL, tool_name TEXT NOT NULL,
    total_calls INTEGER DEFAULT 0, success_count INTEGER DEFAULT 0,
    failure_count INTEGER DEFAULT 0, avg_execution_time REAL DEFAULT 0,
    last_used TEXT, UNIQUE(project_id, tool_name),
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE TABLE IF NOT EXISTS errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL, tool_name TEXT NOT NULL,
    error_type TEXT, error_message TEXT, context TEXT,
    resolution TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
    plan_id TEXT NOT NULL, step_index INTEGER,
    state TEXT NOT NULL, file_snapshots TEXT,
    hash TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
    goal TEXT NOT NULL, status TEXT DEFAULT 'pending',
    current_step INTEGER DEFAULT 0, total_steps INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (project_id) REFERENCES projects(id)
  );
  CREATE INDEX IF NOT EXISTS idx_patterns_project ON patterns(project_id);
  CREATE INDEX IF NOT EXISTS idx_patterns_tool ON patterns(tool_name);
  CREATE INDEX IF NOT EXISTS idx_tool_stats_project ON tool_stats(project_id);
  CREATE INDEX IF NOT EXISTS idx_errors_project ON errors(project_id);
  CREATE INDEX IF NOT EXISTS idx_checkpoints_plan ON checkpoints(plan_id);
  CREATE INDEX IF NOT EXISTS idx_plans_project ON plans(project_id);
`;

function openDatabase(dbPath) {
  const instance = new Database(dbPath);
  instance.pragma('journal_mode = WAL');
  instance.exec(SCHEMA_SQL);
  // Prove the file is really readable, not just openable.
  instance.prepare('SELECT COUNT(*) AS c FROM projects').get();
  return instance;
}

/** Remove a DB file plus its WAL/SHM siblings (used when quarantining). */
function quarantineDatabase(dbPath, reason) {
  const backup = `${dbPath}.corrupt-${stamp()}`;
  console.error(`[Memory] CORRUPT DATABASE (${reason}). Quarantining ${dbPath} -> ${backup} and recreating.`);
  try {
    if (db) { try { db.close(); } catch { /* ignore */ } db = null; }
    if (fs.existsSync(dbPath)) fs.renameSync(dbPath, backup);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try { fs.renameSync(sidecar, `${backup}${suffix}`); } catch { /* best effort */ }
      }
    }
    return backup;
  } catch (err) {
    console.error(`[Memory] Failed to quarantine database: ${err.message}`);
    return null;
  }
}

function getSqliteDb() {
  if (db) return db;
  if (!Database || sqliteDisabled) return null;

  ensureMemoryDir();
  const dbPath = path.join(MEMORY_DIR, 'agent.db');

  try {
    db = openDatabase(dbPath);
    return db;
  } catch (err) {
    // Corrupt file (SQLITE_NOTADB / malformed) or unrestorable state: move it
    // aside once and recreate. Never leave the process throwing forever.
    quarantineDatabase(dbPath, err.message);
    try {
      db = openDatabase(dbPath);
      console.error('[Memory] Recreated a fresh SQLite memory database after quarantine.');
      return db;
    } catch (secondErr) {
      sqliteDisabled = true;
      db = null;
      console.error(`[Memory] SQLite unusable (${secondErr.message}). Falling back to the JSON store for this process.`);
      return null;
    }
  }
}

function usingSqlite() {
  return Database !== null && getSqliteDb() !== null;
}

/**
 * Every child table has a FOREIGN KEY on projects(id), but the row used to be
 * created only by registerProject() (called from a single code path). Writing
 * tool usage on a fresh project therefore failed with
 * SQLITE_CONSTRAINT_FOREIGNKEY. Insert the parent row on demand instead.
 */
function ensureProjectRow(projectId, projectPath) {
  const instance = getSqliteDb();
  if (!instance) return;
  instance.prepare(`
    INSERT INTO projects (id, path, name)
    VALUES (?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `).run(
    projectId,
    projectPath || '',
    projectPath ? path.basename(projectPath) : projectId
  );
}

/** tool_stats rows are snake_case in SQLite and were camelCase in JSON. */
function normalizeStats(row) {
  if (!row) return null;
  const total = Number(row.total_calls ?? row.totalCalls ?? 0) || 0;
  const success = Number(row.success_count ?? row.successCount ?? 0) || 0;
  const failure = Number(row.failure_count ?? row.failureCount ?? 0) || 0;
  const avg = Number(row.avg_execution_time ?? row.avgTime ?? 0) || 0;
  return {
    tool_name: row.tool_name ?? row.toolName ?? null,
    project_id: row.project_id ?? row.projectId ?? null,
    total_calls: total,
    success_count: success,
    failure_count: failure,
    avg_execution_time: avg,
    last_used: row.last_used ?? row.lastUsed ?? null,
    success_rate: total > 0 ? success / total : null
  };
}

function jsonStorePath() {
  return JSON_STORE_PATH;
}

// ─── ProjectMemory ────────────────────────────────────────────

export class ProjectMemory {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.projectId = generateProjectId(projectPath);
  }

  async register(info = {}) {
    if (usingSqlite()) {
      const s = getSqliteDb().prepare(`
        INSERT INTO projects (id, path, name, tech_stack, file_structure, code_style)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          tech_stack = excluded.tech_stack,
          file_structure = excluded.file_structure,
          code_style = excluded.code_style,
          updated_at = CURRENT_TIMESTAMP
      `);
      s.run(this.projectId, this.projectPath, info.name || path.basename(this.projectPath),
        JSON.stringify(info.techStack || []), JSON.stringify(info.fileStructure || {}),
        JSON.stringify(info.codeStyle || {}));
    } else {
      const store = readStore();
      store.projects[this.projectId] = {
        id: this.projectId,
        path: this.projectPath,
        name: info.name || path.basename(this.projectPath),
        techStack: info.techStack || [],
        fileStructure: info.fileStructure || {},
        codeStyle: info.codeStyle || {},
        createdAt: store.projects[this.projectId]?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      writeStore(store);
    }
    return this.projectId;
  }

  async getInfo() {
    if (usingSqlite()) {
      const row = getSqliteDb().prepare('SELECT * FROM projects WHERE id = ?').get(this.projectId);
      if (!row) return null;
      return { id: row.id, path: row.path, name: row.name,
        techStack: JSON.parse(row.tech_stack || '[]'),
        fileStructure: JSON.parse(row.file_structure || '{}'),
        codeStyle: JSON.parse(row.code_style || '{}'),
        createdAt: row.created_at, updatedAt: row.updated_at };
    } else {
      const store = readStore();
      return store.projects[this.projectId] || null;
    }
  }

  async updateTechStack(techStack) {
    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare('UPDATE projects SET tech_stack = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(JSON.stringify(techStack), this.projectId);
    } else {
      const store = readStore();
      if (store.projects[this.projectId]) {
        store.projects[this.projectId].techStack = techStack;
        store.projects[this.projectId].updatedAt = new Date().toISOString();
        writeStore(store);
      }
    }
  }

  async updateCodeStyle(codeStyle) {
    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare('UPDATE projects SET code_style = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(JSON.stringify(codeStyle), this.projectId);
    } else {
      const store = readStore();
      if (store.projects[this.projectId]) {
        store.projects[this.projectId].codeStyle = codeStyle;
        store.projects[this.projectId].updatedAt = new Date().toISOString();
        writeStore(store);
      }
    }
  }

  async recordPlan(plan) {
    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare(`
        INSERT INTO plans (id, project_id, goal, status, current_step, total_steps)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status, current_step=excluded.current_step, total_steps=excluded.total_steps, updated_at=CURRENT_TIMESTAMP
      `).run(plan.id, this.projectId, plan.goal, plan.status, plan.currentStepIndex || 0, plan.steps?.length || 0);
    } else {
      const store = readStore();
      store.plans[plan.id] = { id: plan.id, projectId: this.projectId, goal: plan.goal, status: plan.status,
        currentStep: plan.currentStepIndex || 0, totalSteps: plan.steps?.length || 0,
        createdAt: store.plans[plan.id]?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString() };
      writeStore(store);
    }
  }

  async updatePlanProgress(planId, status, currentStep) {
    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare('UPDATE plans SET status=?, current_step=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND project_id=?')
        .run(status, currentStep, planId, this.projectId);
    } else {
      const store = readStore();
      if (store.plans[planId]) {
        store.plans[planId].status = status;
        store.plans[planId].currentStep = currentStep;
        store.plans[planId].updatedAt = new Date().toISOString();
        writeStore(store);
      }
    }
  }
}

// ─── LearningMemory ───────────────────────────────────────────

export class LearningMemory {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.projectId = generateProjectId(projectPath);
  }

  async recordToolUsage(toolName, context, success, executionTime, inputSummary = '', outputSummary = '') {
    const ms = Number.isFinite(Number(executionTime)) ? Number(executionTime) : 0;
    const safeContext = context === undefined || context === null ? {} : context;

    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare(`INSERT INTO patterns (project_id, tool_name, context, input_summary, output_summary, success, execution_time) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(this.projectId, toolName, JSON.stringify(safeContext), inputSummary, outputSummary, success ? 1 : 0, ms);

      // The ON CONFLICT branch sees the OLD row, so:
      //   new_avg = (old_avg * old_total + new_sample) / (old_total + 1)
      getSqliteDb().prepare(`
        INSERT INTO tool_stats (project_id, tool_name, total_calls, success_count, failure_count, avg_execution_time, last_used)
        VALUES (?, ?, 1, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(project_id, tool_name) DO UPDATE SET
          total_calls = total_calls + 1,
          success_count = success_count + ?,
          failure_count = failure_count + ?,
          avg_execution_time = (avg_execution_time * total_calls + ?) / (total_calls + 1),
          last_used = CURRENT_TIMESTAMP
      `).run(
        this.projectId, toolName,
        success ? 1 : 0, success ? 0 : 1, ms,
        success ? 1 : 0, success ? 0 : 1, ms
      );
    } else {
      const store = readStore();
      store.patterns.push({
        id: uid(), projectId: this.projectId, toolName, context: JSON.stringify(safeContext),
        inputSummary, outputSummary, success, executionTime: ms,
        createdAt: new Date().toISOString()
      });
      const key = `${this.projectId}:${toolName}`;
      if (!store.toolStats[key]) {
        store.toolStats[key] = { projectId: this.projectId, toolName, totalCalls: 0, successCount: 0, failureCount: 0, avgTime: 0, lastUsed: '' };
      }
      const t = store.toolStats[key];
      t.totalCalls++;
      if (success) t.successCount++; else t.failureCount++;
      t.avgTime = (t.avgTime * (t.totalCalls - 1) + ms) / t.totalCalls;
      t.lastUsed = new Date().toISOString();
      writeStore(store);
    }
    await this.pruneOldPatterns();
  }

  async recordError(toolName, errorType, errorMessage, context, resolution = null) {
    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare('INSERT INTO errors (project_id, tool_name, error_type, error_message, context, resolution) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.projectId, toolName, errorType, errorMessage, JSON.stringify(context ?? {}), resolution);
    } else {
      const store = readStore();
      store.errors.push({ id: uid(), projectId: this.projectId, toolName, errorType, errorMessage,
        context: JSON.stringify(context ?? {}), resolution, createdAt: new Date().toISOString() });
      writeStore(store);
    }
  }

  /** Returns canonical snake_case stats for both backends. */
  async getToolStats(toolName = null) {
    if (usingSqlite()) {
      if (toolName) {
        return normalizeStats(getSqliteDb().prepare('SELECT * FROM tool_stats WHERE project_id = ? AND tool_name = ?').get(this.projectId, toolName));
      }
      return getSqliteDb().prepare('SELECT * FROM tool_stats WHERE project_id = ? ORDER BY total_calls DESC').all(this.projectId)
        .map(normalizeStats);
    } else {
      const store = readStore();
      const entries = Object.values(store.toolStats || {})
        .filter(t => t.projectId === this.projectId)
        .map(normalizeStats);
      if (toolName) return entries.find(t => t.tool_name === toolName) || null;
      return entries.sort((a, b) => b.total_calls - a.total_calls);
    }
  }

  /** Success rate as a real number in [0,1]; NaN is impossible here. */
  async getSuccessRate(toolName) {
    const stats = await this.getToolStats(toolName);
    if (!stats) return 1.0;                       // unknown tool: neutral prior
    const total = Number(stats.total_calls) || 0;
    if (total <= 0) return 1.0;
    const successes = Number(stats.success_count) || 0;
    return successes / total;
  }

  async getSimilarPatterns(toolName, context, limit = 5) {
    if (usingSqlite()) {
      return getSqliteDb().prepare('SELECT * FROM patterns WHERE project_id = ? AND tool_name = ? AND success = 1 ORDER BY created_at DESC LIMIT ?')
        .all(this.projectId, toolName, limit);
    } else {
      const store = readStore();
      return (store.patterns || [])
        .filter(p => p.projectId === this.projectId && p.toolName === toolName && p.success)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, limit);
    }
  }

  async getRecentErrors(toolName = null, limit = 10) {
    if (usingSqlite()) {
      if (toolName) {
        return getSqliteDb().prepare('SELECT * FROM errors WHERE project_id = ? AND tool_name = ? ORDER BY created_at DESC LIMIT ?')
          .all(this.projectId, toolName, limit);
      }
      return getSqliteDb().prepare('SELECT * FROM errors WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(this.projectId, limit);
    } else {
      const store = readStore();
      let errs = (store.errors || []).filter(e => e.projectId === this.projectId);
      if (toolName) errs = errs.filter(e => e.toolName === toolName);
      return errs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, limit);
    }
  }

  async pruneOldPatterns() {
    if (usingSqlite()) {
      const { count } = getSqliteDb().prepare('SELECT COUNT(*) as count FROM patterns WHERE project_id = ?').get(this.projectId);
      if (count > MEMORY_CONFIG.maxPatternCount * MEMORY_CONFIG.pruneThreshold) {
        const toDelete = Math.floor(count - MEMORY_CONFIG.maxPatternCount * 0.5);
        getSqliteDb().prepare(`DELETE FROM patterns WHERE project_id = ? AND id IN (SELECT id FROM patterns WHERE project_id = ? ORDER BY created_at ASC LIMIT ?)`)
          .run(this.projectId, this.projectId, toDelete);
      }
    } else {
      const store = readStore();
      const projectPatterns = (store.patterns || []).filter(p => p.projectId === this.projectId);
      if (projectPatterns.length > MEMORY_CONFIG.maxPatternCount * MEMORY_CONFIG.pruneThreshold) {
        const toDelete = Math.floor(projectPatterns.length - MEMORY_CONFIG.maxPatternCount * 0.5);
        const idsToRemove = projectPatterns
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
          .slice(0, toDelete)
          .map(p => p.id);
        store.patterns = store.patterns.filter(p => !idsToRemove.includes(p.id));
        writeStore(store);
      }
    }
  }

  /**
   * Best tool for a task type. Always returns a canonical shape:
   * `{ tool_name, successes, total, success_rate, avg_time, source }`.
   *
   * Matching order:
   *   1. patterns whose context mentions the task type (case-insensitive)
   *   2. patterns whose tool name mentions it
   *   3. global tool_stats ranking (so callers always get a usable answer)
   */
  async getBestToolForTask(taskType) {
    const needle = String(taskType || '').toLowerCase().trim();

    if (usingSqlite()) {
      if (!needle) {
        return this._bestFromToolStats();
      }
      const row = getSqliteDb().prepare(`
        SELECT tool_name,
               SUM(success) AS successes,
               COUNT(*) AS total,
               AVG(execution_time) AS avg_time
        FROM patterns
        WHERE project_id = ?
          AND (LOWER(IFNULL(context,'')) LIKE ? OR LOWER(tool_name) LIKE ?)
        GROUP BY tool_name
        ORDER BY (CAST(SUM(success) AS REAL) / COUNT(*)) DESC, avg_time ASC
        LIMIT 1
      `).get(this.projectId, `%${needle}%`, `%${needle}%`);

      if (!row) return this._bestFromToolStats();
      const total = Number(row.total) || 0;
      return {
        tool_name: row.tool_name,
        successes: Number(row.successes) || 0,
        total,
        success_rate: total > 0 ? (Number(row.successes) || 0) / total : 0,
        avg_time: Number(row.avg_time) || 0,
        source: 'patterns'
      };
    }

    const store = readStore();
    const matches = (store.patterns || []).filter(p => {
      if (p.projectId !== this.projectId) return false;
      if (!needle) return true;
      const ctx = String(p.context || '').toLowerCase();
      return ctx.includes(needle) || String(p.toolName || '').toLowerCase().includes(needle);
    });

    if (matches.length === 0) return this._bestFromToolStats();

    const grouped = new Map();
    for (const m of matches) {
      const entry = grouped.get(m.toolName) || { successes: 0, total: 0, timeSum: 0 };
      entry.total++;
      entry.timeSum += Number(m.executionTime) || 0;
      if (m.success) entry.successes++;
      grouped.set(m.toolName, entry);
    }

    const ranked = [...grouped.entries()]
      .map(([tool_name, d]) => ({
        tool_name,
        successes: d.successes,
        total: d.total,
        success_rate: d.total > 0 ? d.successes / d.total : 0,
        avg_time: d.total > 0 ? d.timeSum / d.total : 0,
        source: 'patterns'
      }))
      .sort((a, b) => b.success_rate - a.success_rate || a.avg_time - b.avg_time);

    return ranked[0] || this._bestFromToolStats();
  }

  /** Fallback ranking from aggregate tool stats (works on a fresh project too). */
  async _bestFromToolStats() {
    const stats = await this.getToolStats();
    if (!Array.isArray(stats) || stats.length === 0) return null;
    const ranked = stats
      .filter(s => s.tool_name && (Number(s.total_calls) || 0) > 0)
      .map(s => ({
        tool_name: s.tool_name,
        successes: Number(s.success_count) || 0,
        total: Number(s.total_calls) || 0,
        success_rate: (Number(s.success_count) || 0) / (Number(s.total_calls) || 1),
        avg_time: Number(s.avg_execution_time) || 0,
        source: 'tool_stats'
      }))
      .sort((a, b) => b.success_rate - a.success_rate || a.avg_time - b.avg_time);
    return ranked[0] || null;
  }

  /** Ordered tool preference list for a task type (used to order tool choices). */
  async rankToolsForTask(taskType) {
    const stats = await this.getToolStats();
    if (!Array.isArray(stats) || stats.length === 0) return [];
    const needle = String(taskType || '').toLowerCase().trim();
    const patterns = usingSqlite()
      ? getSqliteDb().prepare(`SELECT tool_name, SUM(success) AS successes, COUNT(*) AS total, AVG(execution_time) AS avg_time
           FROM patterns WHERE project_id = ? AND LOWER(IFNULL(context,'')) LIKE ? GROUP BY tool_name`)
          .all(this.projectId, `%${needle}%`)
      : null;

    const patternMap = new Map();
    if (patterns) {
      for (const row of patterns) {
        patternMap.set(row.tool_name, {
          success_rate: (Number(row.total) || 0) > 0 ? (Number(row.successes) || 0) / Number(row.total) : 0,
          avg_time: Number(row.avg_time) || 0
        });
      }
    } else {
      const store = readStore();
      const grouped = new Map();
      for (const p of store.patterns || []) {
        if (p.projectId !== this.projectId) continue;
        if (needle && !String(p.context || '').toLowerCase().includes(needle)) continue;
        const g = grouped.get(p.toolName) || { successes: 0, total: 0, timeSum: 0 };
        g.total++;
        g.timeSum += Number(p.executionTime) || 0;
        if (p.success) g.successes++;
        grouped.set(p.toolName, g);
      }
      for (const [tool, g] of grouped) {
        patternMap.set(tool, {
          success_rate: g.total > 0 ? g.successes / g.total : 0,
          avg_time: g.total > 0 ? g.timeSum / g.total : 0
        });
      }
    }

    return stats.map(s => {
      const matched = patternMap.get(s.tool_name);
      const total = Number(s.total_calls) || 0;
      const globalRate = total > 0 ? (Number(s.success_count) || 0) / total : 0;
      return {
        tool_name: s.tool_name,
        success_rate: matched ? matched.success_rate : globalRate,
        avg_time: matched ? matched.avg_time : (Number(s.avg_execution_time) || 0),
        total_calls: total,
        task_matched: Boolean(matched)
      };
    }).sort((a, b) =>
      Number(b.task_matched) - Number(a.task_matched) ||
      b.success_rate - a.success_rate ||
      a.avg_time - b.avg_time
    );
  }
}

// ─── CheckpointManager ────────────────────────────────────────

export class CheckpointManager {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.projectId = generateProjectId(projectPath);
  }

  async save(planId, stepIndex, state, fileSnapshots = {}) {
    const id = `cp_${Date.now()}_${stepIndex}`;
    const hash = crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex');

    if (usingSqlite()) {
      ensureProjectRow(this.projectId, this.projectPath);
      getSqliteDb().prepare('INSERT INTO checkpoints (id, project_id, plan_id, step_index, state, file_snapshots, hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, this.projectId, planId, stepIndex, JSON.stringify(state), JSON.stringify(fileSnapshots), hash);
    } else {
      const store = readStore();
      store.checkpoints.push({ id, projectId: this.projectId, planId, stepIndex, state: JSON.stringify(state),
        fileSnapshots: JSON.stringify(fileSnapshots), hash, createdAt: new Date().toISOString() });
      writeStore(store);
    }
    await this.pruneOldCheckpoints(planId);
    return id;
  }

  async load(checkpointId) {
    let row;
    if (usingSqlite()) {
      row = getSqliteDb().prepare('SELECT * FROM checkpoints WHERE id = ? AND project_id = ?').get(checkpointId, this.projectId);
    } else {
      const store = readStore();
      row = (store.checkpoints || []).find(c => c.id === checkpointId && c.projectId === this.projectId);
    }
    if (!row) return null;
    const state = JSON.parse(row.state);
    const currentHash = crypto.createHash('sha256').update(JSON.stringify(state)).digest('hex');
    return { id: row.id, planId: row.plan_id || row.planId, stepIndex: row.step_index ?? row.stepIndex,
      state, fileSnapshots: JSON.parse(row.file_snapshots || row.fileSnapshots || '{}'), hash: row.hash,
      isValid: currentHash === row.hash, createdAt: row.created_at || row.createdAt };
  }

  async getLatest(planId) {
    let row;
    if (usingSqlite()) {
      row = getSqliteDb().prepare('SELECT * FROM checkpoints WHERE project_id = ? AND plan_id = ? ORDER BY step_index DESC LIMIT 1').get(this.projectId, planId);
    } else {
      const store = readStore();
      row = (store.checkpoints || []).filter(c => c.projectId === this.projectId && (c.planId || c.plan_id) === planId)
        .sort((a, b) => (b.stepIndex || b.step_index) - (a.stepIndex || a.step_index))[0];
    }
    if (!row) return null;
    return this.load(row.id);
  }

  async pruneOldCheckpoints(planId) {
    if (usingSqlite()) {
      getSqliteDb().prepare(`DELETE FROM checkpoints WHERE project_id = ? AND plan_id = ? AND id NOT IN (SELECT id FROM checkpoints WHERE project_id = ? AND plan_id = ? ORDER BY created_at DESC LIMIT ?)`)
        .run(this.projectId, planId, this.projectId, planId, MEMORY_CONFIG.maxCheckpoints || 10);
    } else {
      const store = readStore();
      const relevant = (store.checkpoints || []).filter(c => c.projectId === this.projectId && (c.planId || c.plan_id) === planId)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      if (relevant.length > (MEMORY_CONFIG.maxCheckpoints || 10)) {
        const keepIds = relevant.slice(0, MEMORY_CONFIG.maxCheckpoints || 10).map(c => c.id);
        store.checkpoints = store.checkpoints.filter(c => !(c.projectId === this.projectId && (c.planId || c.plan_id) === planId && !keepIds.includes(c.id)));
        writeStore(store);
      }
    }
  }

  async deleteAll(planId) {
    if (usingSqlite()) {
      getSqliteDb().prepare('DELETE FROM checkpoints WHERE project_id = ? AND plan_id = ?').run(this.projectId, planId);
    } else {
      const store = readStore();
      store.checkpoints = (store.checkpoints || []).filter(c => !(c.projectId === this.projectId && (c.planId || c.plan_id) === planId));
      writeStore(store);
    }
  }
}

// ─── Diagnostics / Cleanup ────────────────────────────────────

export function memoryBackendInfo() {
  return {
    memoryDir: MEMORY_DIR,
    jsonStorePath: JSON_STORE_PATH,
    sqliteAvailable: Database !== null,
    sqliteDisabled,
    sqliteError,
    backend: usingSqlite() ? 'sqlite' : 'json'
  };
}

export function closeDatabase() {
  if (db) {
    db.close();
    db = null;
  }
}
