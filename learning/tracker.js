/**
 * learning/tracker.js — the *real* store behind the "learning" features.
 *
 * Why this file exists: the old learning classes kept everything in Maps that
 * were only ever populated by methods nobody called, and the read side used
 * different keys than the write side (`predictPerformance` read
 * `${taskType}_${strategy}` while `recordPerformance` wrote plain `taskType`),
 * so predictions were permanently `{predicted:false}` dead weight.
 *
 * Here a single tracker owns one key layout, used by BOTH the write and the
 * read path — see `taskKey()` / `strategyKey()` below.
 *
 * Deliberately dependency-free (no import of memory/ or learning/index.js) so
 * it can be imported from memory, learning and handlers without ESM cycles.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_SAMPLES_PER_KEY = 200;
const MAX_KEYS = 500;
const MAX_TOOLS = 200;

export function normalizeTaskType(taskType) {
  const value = String(taskType === undefined || taskType === null ? '' : taskType).trim();
  return value ? value.toLowerCase().replace(/\s+/g, '_') : 'general';
}

/** Single source of truth for the "task only" history key. */
export function taskKey(taskType) {
  return `task:${normalizeTaskType(taskType)}`;
}

/** Single source of truth for the "task + strategy" history key. */
export function strategyKey(taskType, strategy) {
  const s = String(strategy === undefined || strategy === null ? '' : strategy).trim().toLowerCase();
  return s ? `strategy:${normalizeTaskType(taskType)}|${s}` : taskKey(taskType);
}

function nowIso() {
  return new Date().toISOString();
}

export class LearningTracker {
  /**
   * @param {object} [options]
   * @param {string|null} [options.storePath] persist to this JSON file (atomic)
   * @param {boolean} [options.persist=true]
   */
  constructor(options = {}) {
    this.storePath = options.storePath || null;
    this.persist = options.persist !== false && Boolean(this.storePath);
    this.toolStats = new Map();      // tool -> {calls, successes, failures, totalTime, lastUsed, errors: {}}
    this.history = new Map();        // key -> samples[]
    this.totalEvents = 0;
    this.loaded = false;
    this.lastWarning = null;
  }

  // ─── persistence ────────────────────────────────────────────
  load() {
    if (this.loaded) return this;
    this.loaded = true;
    if (!this.persist) return this;

    let raw;
    try {
      raw = fs.readFileSync(this.storePath, 'utf-8');
    } catch (err) {
      if (err.code !== 'ENOENT') this._warn(`cannot read ${this.storePath}: ${err.message}`);
      return this;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      // Loud, and never destroy the bytes.
      const backup = `${this.storePath}.corrupt-${nowIso().replace(/[:.]/g, '-')}`;
      try { fs.renameSync(this.storePath, backup); } catch { /* ignore */ }
      this._warn(`corrupt learning store quarantined to ${backup}`);
      return this;
    }

    try {
      this.toolStats = new Map(Object.entries(parsed.toolStats || {}));
      this.history = new Map(Object.entries(parsed.history || {}));
      this.totalEvents = Number(parsed.totalEvents) || 0;
    } catch (err) {
      this._warn(`unreadable learning store payload: ${err.message}`);
      this.toolStats = new Map();
      this.history = new Map();
    }
    return this;
  }

  _warn(message) {
    this.lastWarning = message;
    console.error(`[Learning] ${message}`);
  }

  save() {
    if (!this.persist) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const payload = JSON.stringify({
        savedAt: nowIso(),
        totalEvents: this.totalEvents,
        toolStats: Object.fromEntries(this.toolStats),
        history: Object.fromEntries(this.history)
      }, null, 2);
      const tmpPath = `${this.storePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf-8');
      fs.renameSync(tmpPath, this.storePath);   // atomic
    } catch (err) {
      this._warn(`could not persist learning store: ${err.message}`);
    }
  }

  // ─── write path ─────────────────────────────────────────────
  /**
   * Record the outcome of one tool execution.
   * @param {{tool:string, taskType?:string, strategy?:string, success:boolean,
   *          executionTime?:number, error?:string|Error, context?:object}} outcome
   */
  recordOutcome(outcome = {}) {
    if (!outcome || !outcome.tool) return null;
    this.load();

    const tool = String(outcome.tool);
    const taskType = normalizeTaskType(outcome.taskType ?? outcome.context?.taskType);
    const strategy = outcome.strategy ?? tool;
    const success = Boolean(outcome.success);
    const executionTime = Number.isFinite(Number(outcome.executionTime)) ? Number(outcome.executionTime) : 0;

    const stats = this.toolStats.get(tool) || {
      calls: 0, successes: 0, failures: 0, totalTime: 0, lastUsed: null, errors: {}
    };
    stats.calls += 1;
    stats.totalTime += executionTime;
    stats.lastUsed = nowIso();
    if (success) stats.successes += 1; else stats.failures += 1;

    const errorMessage = outcome.error instanceof Error ? outcome.error.message : outcome.error;
    if (!success && errorMessage) {
      const type = classifyErrorMessage(String(errorMessage));
      stats.errors[type] = (stats.errors[type] || 0) + 1;
    }
    this.toolStats.set(tool, stats);

    const sample = { success, executionTime, tool, taskType, strategy, at: Date.now(), error: errorMessage ? String(errorMessage).slice(0, 300) : null };

    // Same keys the read path uses — this is the mismatch that used to exist.
    this._pushSample(taskKey(taskType), sample);
    if (strategy) this._pushSample(strategyKey(taskType, strategy), sample);

    this.totalEvents += 1;
    this._trim();
    if (this.persist && this.totalEvents % 10 === 0) this.save();
    return this.getToolStats(tool);
  }

  _pushSample(key, sample) {
    const list = this.history.get(key) || [];
    list.push(sample);
    if (list.length > MAX_SAMPLES_PER_KEY) list.splice(0, list.length - MAX_SAMPLES_PER_KEY);
    this.history.set(key, list);
  }

  _trim() {
    if (this.toolStats.size > MAX_TOOLS) {
      const sorted = [...this.toolStats.entries()].sort((a, b) => (b[1].lastUsed || '').localeCompare(a[1].lastUsed || ''));
      this.toolStats = new Map(sorted.slice(0, MAX_TOOLS));
    }
    if (this.history.size > MAX_KEYS) {
      const keys = [...this.history.keys()].slice(0, this.history.size - MAX_KEYS);
      for (const key of keys) this.history.delete(key);
    }
  }

  // ─── read path ──────────────────────────────────────────────
  getToolStats(toolName = null) {
    this.load();
    if (toolName) {
      const stats = this.toolStats.get(String(toolName));
      return stats ? this._shape(String(toolName), stats) : null;
    }
    return [...this.toolStats.entries()]
      .map(([tool, stats]) => this._shape(tool, stats))
      .sort((a, b) => b.total_calls - a.total_calls);
  }

  _shape(tool, stats) {
    const calls = Number(stats.calls) || 0;
    return {
      tool_name: tool,
      total_calls: calls,
      success_count: Number(stats.successes) || 0,
      failure_count: Number(stats.failures) || 0,
      avg_execution_time: calls > 0 ? (Number(stats.totalTime) || 0) / calls : 0,
      success_rate: calls > 0 ? (Number(stats.successes) || 0) / calls : null,
      last_used: stats.lastUsed,
      errors: { ...(stats.errors || {}) }
    };
  }

  getSuccessRate(toolName) {
    const stats = this.getToolStats(toolName);
    if (!stats || stats.total_calls === 0) return null;
    return stats.success_count / stats.total_calls;
  }

  getSamples(taskType, strategy = null) {
    this.load();
    const key = strategy ? strategyKey(taskType, strategy) : taskKey(taskType);
    return [...(this.history.get(key) || [])];
  }

  /** Predicts performance for a (taskType, strategy) pair from real samples. */
  predictPerformance(strategy, context = {}) {
    this.load();
    const rawTaskType = context?.taskType ?? context ?? 'general';
    let samples = this.getSamples(rawTaskType, strategy);
    let usedKey = strategyKey(rawTaskType, strategy);
    if (samples.length === 0) {
      samples = this.getSamples(rawTaskType);          // fall back to task-only key
      usedKey = taskKey(rawTaskType);
    }
    if (samples.length === 0 && strategy) {
      // Last resort: any recorded samples for this tool, whatever the task label.
      const tool = String(strategy);
      const seen = new Set();
      const collected = [];
      for (const [, list] of this.history) {
        for (const sample of list) {
          if (sample.tool !== tool) continue;
          const signature = `${sample.at}:${sample.tool}:${sample.executionTime}:${sample.success}`;
          if (seen.has(signature)) continue;   // the same event lives under two keys
          seen.add(signature);
          collected.push(sample);
        }
      }
      if (collected.length > 0) {
        collected.sort((a, b) => a.at - b.at);
        samples = collected;
        usedKey = `tool:${tool} (any task type)`;
      }
    }
    if (samples.length < 3) {
      return {
        predicted: false,
        reason: `insufficient samples (${samples.length}/3) for ${usedKey}`,
        key: usedKey,
        samples: samples.length,
        defaultEstimate: 50
      };
    }
    const recent = samples.slice(-10);
    const successRate = recent.filter(s => s.success).length / recent.length;
    const avgTime = recent.reduce((sum, s) => sum + (Number(s.executionTime) || 0), 0) / recent.length;
    const score = recent.reduce((sum, s) => sum + sampleScore(s), 0) / recent.length;
    return {
      predicted: true,
      key: usedKey,
      estimatedScore: Number(score.toFixed(2)),
      estimatedSuccessRate: Number(successRate.toFixed(4)),
      estimatedTime: Math.round(avgTime),
      confidence: Number(Math.min(recent.length / 20, 1).toFixed(3)),
      basedOnSamples: recent.length
    };
  }

  compareStrategies(strategyA, strategyB, task = 'general') {
    const a = this.getSamples(task, strategyA);
    const b = this.getSamples(task, strategyB);
    const perfA = averageScore(a);
    const perfB = averageScore(b);
    return {
      task: normalizeTaskType(task),
      strategyA: { name: strategyA, performance: Number(perfA.toFixed(2)), samples: a.length },
      strategyB: { name: strategyB, performance: Number(perfB.toFixed(2)), samples: b.length },
      winner: perfA > perfB ? strategyA : perfB > perfA ? strategyB : 'tie',
      confidence: Number((Math.abs(perfA - perfB) / Math.max(perfA, perfB, 1)).toFixed(3)),
      recommendation: a.length < 5 || b.length < 5
        ? 'Need more data for reliable comparison'
        : `Use ${perfA > perfB ? strategyA : strategyB}`
    };
  }

  /** Ordered tools for a task type: task-matched first, then success rate, then speed. */
  rankTools(taskType = 'general') {
    this.load();
    const all = this.getToolStats();
    return all.map(entry => {
      const samples = this.getSamples(taskType, entry.tool_name);
      const taskSamples = samples.length ? samples : this.getSamples(taskType);
      const taskRate = taskSamples.length
        ? taskSamples.filter(s => s.success).length / taskSamples.length
        : null;
      return {
        tool_name: entry.tool_name,
        success_rate: taskRate !== null ? Number(taskRate.toFixed(4)) : Number((entry.success_rate ?? 0).toFixed(4)),
        avg_time: Math.round(entry.avg_execution_time),
        total_calls: entry.total_calls,
        task_matched: samples.length > 0
      };
    }).sort((a, b) =>
      Number(b.task_matched) - Number(a.task_matched) ||
      b.success_rate - a.success_rate ||
      a.avg_time - b.avg_time
    );
  }

  getBestToolForTask(taskType = 'general') {
    const ranked = this.rankTools(taskType);
    if (!ranked.length) return null;
    const best = ranked[0];
    return {
      tool_name: best.tool_name,
      successes: Math.round(best.success_rate * best.total_calls),
      total: best.total_calls,
      success_rate: best.success_rate,
      avg_time: best.avg_time,
      source: 'learning-tracker'
    };
  }

  /**
   * Real insight dataset: per-tool success rate, slowest tools, recurring errors.
   */
  getInsights(options = {}) {
    this.load();
    const { limit = 10, minErrorCount = 2 } = options;
    const stats = this.getToolStats();

    const toolSuccessRates = stats
      .filter(s => s.total_calls > 0)
      .map(s => ({
        tool: s.tool_name,
        calls: s.total_calls,
        successes: s.success_count,
        failures: s.failure_count,
        successRate: Number(((s.success_count / s.total_calls) * 100).toFixed(1)),
        avgTimeMs: Math.round(s.avg_execution_time)
      }))
      .sort((a, b) => a.successRate - b.successRate)
      .slice(0, limit);

    const slowestTools = stats
      .filter(s => s.total_calls > 0)
      .map(s => ({ tool: s.tool_name, avgTimeMs: Math.round(s.avg_execution_time), calls: s.total_calls }))
      .sort((a, b) => b.avgTimeMs - a.avgTimeMs)
      .slice(0, limit);

    const errorCounts = new Map();
    for (const s of stats) {
      for (const [type, count] of Object.entries(s.errors || {})) {
        const entry = errorCounts.get(type) || { type, count: 0, tools: [] };
        entry.count += count;
        entry.tools.push(s.tool_name);
        errorCounts.set(type, entry);
      }
    }
    const recurringErrors = [...errorCounts.values()]
      .filter(e => e.count >= minErrorCount)
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map(e => ({ type: e.type, count: e.count, tools: [...new Set(e.tools)] }));

    const bestToolsPerTask = {};
    for (const key of this.history.keys()) {
      if (!key.startsWith('task:')) continue;
      const taskType = key.slice(5);
      const ranked = this.rankTools(taskType).slice(0, 3);
      if (ranked.length) bestToolsPerTask[taskType] = ranked;
    }

    return {
      generatedAt: nowIso(),
      source: 'learning-tracker',
      totalEvents: this.totalEvents,
      toolCount: stats.length,
      toolSuccessRates,
      slowestTools,
      recurringErrors,
      bestToolsPerTask,
      suggestions: this._suggestions(toolSuccessRates, slowestTools, recurringErrors)
    };
  }

  _suggestions(toolSuccessRates, slowestTools, recurringErrors) {
    const suggestions = [];
    for (const t of toolSuccessRates) {
      if (t.calls >= 3 && t.successRate < 70) {
        suggestions.push({
          type: 'tool_reliability',
          tool: t.tool,
          message: `${t.tool} succeeds ${t.successRate}% of ${t.calls} calls`,
          recommendation: 'Prefer a higher-success tool for this task, or fix the failing path'
        });
      }
    }
    for (const t of slowestTools) {
      if (t.avgTimeMs > 10000) {
        suggestions.push({
          type: 'performance',
          tool: t.tool,
          message: `${t.tool} averages ${(t.avgTimeMs / 1000).toFixed(1)}s per call`,
          recommendation: 'Split into smaller operations or raise the timeout deliberately'
        });
      }
    }
    for (const e of recurringErrors) {
      suggestions.push({
        type: 'recurring_error',
        errorType: e.type,
        message: `${e.type} occurred ${e.count} times (${e.tools.join(', ')})`,
        recommendation: resolveErrorType(e.type)
      });
    }
    return suggestions;
  }

  reset() {
    this.toolStats = new Map();
    this.history = new Map();
    this.totalEvents = 0;
    this.save();
  }
}

function sampleScore(sample) {
  let score = 0;
  if (sample.success) score += 50;
  const time = Number(sample.executionTime) || 0;
  if (time > 0) score += Math.max(0, 30 - time / 1000);
  return score;
}

function averageScore(samples) {
  if (!samples || samples.length === 0) return 0;
  return samples.reduce((sum, s) => sum + sampleScore(s), 0) / samples.length;
}

export function classifyErrorMessage(message) {
  const m = String(message || '').toLowerCase();
  if (/timeout|timed?\s*out|etimedout/.test(m)) return 'timeout';
  if (/network|connection|econnrefused|enotfound|socket/.test(m)) return 'network';
  if (/rate.?limit|too.?many.?requests|429/.test(m)) return 'rate_limit';
  if (/permission|access.?denied|forbidden|eacces|403/.test(m)) return 'permission';
  if (/not.?found|enoent|404/.test(m)) return 'file_not_found';
  if (/syntax|parse.?error|unexpected token/.test(m)) return 'syntax_error';
  if (/validation|invalid|schema/.test(m)) return 'validation';
  if (/sqlite_constraint|foreign.?key|constraint/.test(m)) return 'storage_constraint';
  if (/api|upstream|5\d\d/.test(m)) return 'api_error';
  return 'unknown';
}

export function resolveErrorType(type) {
  const map = {
    timeout: 'Increase the timeout or split the operation',
    network: 'Check connectivity; retry with backoff',
    rate_limit: 'Wait and retry with exponential backoff',
    permission: 'Fix file permissions before retrying',
    file_not_found: 'Verify the path exists before the call',
    syntax_error: 'Fix the generated syntax before re-running',
    validation: 'Validate inputs against the tool schema',
    storage_constraint: 'Ensure the parent project row exists / migrations applied',
    api_error: 'Check upstream API limits and credentials',
    unknown: 'Inspect the tool output for the real cause'
  };
  return map[type] || map.unknown;
}

// ─── shared singleton ─────────────────────────────────────────

let _sharedTracker = null;

/**
 * The process-wide tracker. Everything that records a tool outcome
 * (MemoryManager.recordToolExecution, SelfImprovement, the orchestrator) lands
 * here, so predictions/rankings are computed from real data.
 */
export function getSharedTracker(options = {}) {
  if (_sharedTracker) return _sharedTracker;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const memoryDir = process.env.DEEP_THINKER_MEMORY_DIR
    ? path.resolve(process.env.DEEP_THINKER_MEMORY_DIR)
    : path.join(moduleDir, '..', '.memory');
  _sharedTracker = new LearningTracker({
    storePath: options.storePath || path.join(memoryDir, 'learning-tracker.json'),
    persist: options.persist !== false
  });
  return _sharedTracker;
}

export function setSharedTracker(tracker) {
  _sharedTracker = tracker;
  return _sharedTracker;
}

export default LearningTracker;
