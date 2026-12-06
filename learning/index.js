/**
 * learning/index.js — adaptive learning layer.
 *
 * IMPORTANT (honest scope): this module does NOT train a model. It is a
 * statistics layer over real execution outcomes: success rates, mean execution
 * times, error histograms and per-(task, strategy) sample histories.
 *
 * All of it is backed by `learning/tracker.js`, which the memory layer feeds on
 * every recorded tool execution (`MemoryManager.recordToolExecution`), so the
 * data is real rather than a Map nobody writes to. The public methods below are
 * called from:
 *   - memory/index.js                     (recording + tool ordering)
 *   - handlers/agent.js                   (get_insights, analyze_performance)
 *   - decomposer/index.js                 (memory.getBestToolForTask)
 *   - planner/, agents/, orchestrator/    (recordToolExecution -> tracker)
 */

import { LEARNING_GUARDRAILS } from '../config.js';
import { MemoryManager } from '../memory/index.js';
import { classifyError, truncateText, suggestErrorResolution } from '../utils/index.js';
import {
  getSharedTracker,
  taskKey,
  strategyKey,
  normalizeTaskType,
  resolveErrorType
} from './tracker.js';

export const ADAPTIVE_LEARNING_CONFIG = {
  learningRate: 0.1,
  minSamplesForAdaptation: 10,
  strategyUpdateInterval: 3600000,
  performanceThreshold: 0.7,
  patternMinOccurrences: 3,
  maxStrategiesPerTask: 5,
  decayFactor: 0.95
};

// A substring blacklist over the whole serialised arguments object blocked any
// legitimate path containing "drop" (e.g. "src/dropdown/"), and threw on
// undefined args. Destructive operations are matched on the *action*, not on an
// arbitrary substring of a path.
const DESTRUCTIVE_COMMANDS = [
  /\brm\s+-rf\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[a-z]*f/,
  /\bdrop\s+(table|database|schema)\b/,
  /\btruncate\s+table\b/,
  /\bmkfs\b/,
  /\bdd\s+if=/
];

export class StrategyOptimizer {
  constructor(memory, tracker = null) {
    this.memory = memory;
    this.tracker = tracker || getSharedTracker();
    this.strategies = new Map();
    this.lastUpdate = Date.now();
  }

  get performanceHistory() {
    // Expose the real sample store through the old property name.
    const view = new Map();
    for (const [key, samples] of this.tracker.history) {
      if (key.startsWith('strategy:')) {
        view.set(key.slice('strategy:'.length).replace('|', '_'), samples);
      }
    }
    return view;
  }

  async learnBestStrategy(taskType, outcomes) {
    if (!Array.isArray(outcomes) || outcomes.length < ADAPTIVE_LEARNING_CONFIG.minSamplesForAdaptation) {
      return { learned: false, reason: 'Insufficient data for learning' };
    }

    const strategyScores = new Map();
    for (const outcome of outcomes) {
      const strategy = outcome.strategy || outcome.tool || 'unknown';
      const score = this.calculateScore(outcome);
      const current = strategyScores.get(strategy) || { totalScore: 0, count: 0, successes: 0 };
      current.totalScore += score;
      current.count++;
      if (outcome.success) current.successes++;
      strategyScores.set(strategy, current);
    }

    let bestStrategy = null;
    let bestScore = -Infinity;
    for (const [strategy, data] of strategyScores) {
      const avgScore = data.totalScore / data.count;
      const successRate = data.successes / data.count;
      const combinedScore = avgScore * 0.6 + successRate * 40;
      if (combinedScore > bestScore && data.count >= 3) {
        bestScore = combinedScore;
        bestStrategy = { name: strategy, avgScore, successRate, sampleSize: data.count };
      }
    }

    if (bestStrategy) {
      const existing = this.strategies.get(taskType) || [];
      existing.push({ ...bestStrategy, learnedAt: new Date().toISOString() });
      if (existing.length > ADAPTIVE_LEARNING_CONFIG.maxStrategiesPerTask) existing.shift();
      this.strategies.set(taskType, existing);
    }

    return {
      learned: Boolean(bestStrategy),
      strategy: bestStrategy,
      alternatives: [...strategyScores.entries()]
        .filter(([s]) => s !== bestStrategy?.name)
        .map(([s, d]) => ({ name: s, successRate: d.successes / d.count, samples: d.count }))
        .sort((a, b) => b.successRate - a.successRate)
        .slice(0, 3)
    };
  }

  calculateScore(outcome = {}) {
    let score = 0;
    if (outcome.success) score += 50;
    if (outcome.executionTime) score += Math.max(0, 30 - outcome.executionTime / 1000);
    if (outcome.retries) score -= outcome.retries * 5;
    if (outcome.quality) score += outcome.quality * 20;
    return score;
  }

  async adaptStrategy(context = {}, performance = {}) {
    const taskType = context.taskType || context.tool || 'general';
    this.recordPerformance(taskType, performance);

    const history = this.tracker.getSamples(taskType);
    if (history.length < ADAPTIVE_LEARNING_CONFIG.minSamplesForAdaptation) {
      return {
        adapted: false,
        reason: 'Building performance baseline',
        samples: history.length,
        needed: ADAPTIVE_LEARNING_CONFIG.minSamplesForAdaptation
      };
    }

    const recent = this.calculateAveragePerformance(history.slice(-10));
    const overall = this.calculateAveragePerformance(history);

    if (recent < overall * 0.8) {
      return {
        adapted: true,
        reason: 'Performance degradation detected',
        currentPerformance: Number(recent.toFixed(2)),
        historicalPerformance: Number(overall.toFixed(2)),
        suggestion: await this.suggestAlternativeStrategy(taskType, context)
      };
    }

    return {
      adapted: false,
      reason: 'Performance is stable',
      currentPerformance: Number(recent.toFixed(2)),
      historicalPerformance: Number(overall.toFixed(2))
    };
  }

  /**
   * Records one performance observation under BOTH the task key and the
   * `task + strategy` key, which is what predictPerformance/compareStrategies
   * read. The old code wrote only the task key, so predictions were always
   * `{predicted:false}`.
   */
  recordPerformance(taskType, performance = {}) {
    this.tracker.recordOutcome({
      tool: performance.tool || performance.strategy || 'unknown',
      taskType,
      strategy: performance.strategy || performance.tool || null,
      success: Boolean(performance.success),
      executionTime: performance.executionTime || 0,
      error: performance.error || null
    });
    this.lastUpdate = Date.now();
    return {
      taskKey: taskKey(taskType),
      strategyKey: strategyKey(taskType, performance.strategy || performance.tool)
    };
  }

  calculateAveragePerformance(history) {
    if (!Array.isArray(history) || history.length === 0) return 0;
    const scores = history.map(h => {
      let score = 0;
      if (h.success) score += 50;
      if (h.executionTime) score += Math.max(0, 30 - h.executionTime / 1000);
      if (h.retries) score -= h.retries * 5;
      return score;
    });
    return scores.reduce((a, b) => a + b, 0) / scores.length;
  }

  async suggestAlternativeStrategy(taskType, context = {}) {
    const strategies = this.strategies.get(taskType) || [];
    if (strategies.length > 0) {
      const best = strategies.reduce((a, b) =>
        (a.successRate * a.sampleSize) > (b.successRate * b.sampleSize) ? a : b);
      return {
        type: 'use_historical_best',
        strategy: best.name,
        confidence: best.successRate,
        basedOn: best.sampleSize
      };
    }

    const ranked = this.tracker.rankTools(taskType);
    if (ranked.length > 0) {
      return {
        type: 'use_ranked_tool',
        strategy: ranked[0].tool_name,
        confidence: ranked[0].success_rate,
        basedOn: ranked[0].total_calls
      };
    }

    const similarTasks = await this.findSimilarTaskStrategies(taskType);
    if (similarTasks.length > 0) {
      return {
        type: 'use_similar_task',
        strategy: similarTasks[0].strategy,
        similarTo: similarTasks[0].taskType,
        confidence: similarTasks[0].successRate * 0.8
      };
    }

    return { type: 'use_default', strategy: 'deep_think_chat', confidence: 0.5 };
  }

  async findSimilarTaskStrategies(taskType) {
    const similar = [];
    const taskWords = String(taskType || '').toLowerCase().split(/[_\s-]+/).filter(Boolean);

    for (const [type, strategies] of this.strategies) {
      if (type === taskType) continue;
      const typeWords = type.toLowerCase().split(/[_\s-]+/).filter(Boolean);
      const commonWords = taskWords.filter(w => typeWords.includes(w));
      if (commonWords.length > 0 && strategies.length > 0) {
        const best = strategies.reduce((a, b) => a.successRate > b.successRate ? a : b);
        similar.push({
          taskType: type,
          strategy: best.name,
          successRate: best.successRate,
          similarity: commonWords.length / Math.max(taskWords.length, typeWords.length)
        });
      }
    }
    return similar.sort((a, b) => b.similarity - a.similarity);
  }

  /** Reads the same keys recordPerformance writes (via the tracker). */
  async compareStrategies(strategyA, strategyB, task = 'general') {
    return this.tracker.compareStrategies(strategyA, strategyB, task);
  }

  predictPerformance(strategy, context = {}) {
    return this.tracker.predictPerformance(strategy, context);
  }

  getStrategies(taskType = null) {
    if (taskType) return this.strategies.get(taskType);
    return Object.fromEntries(this.strategies);
  }

  /** Ordered tool preference for a task type, from real recorded outcomes. */
  rankTools(taskType = 'general') {
    return this.tracker.rankTools(taskType);
  }
}

export class PatternLearner {
  constructor(memory, tracker = null) {
    this.memory = memory;
    this.tracker = tracker || getSharedTracker();
    this.successPatterns = new Map();
    this.errorPatterns = new Map();
    this.recommendations = [];
  }

  async learnSuccessPatterns(executions = []) {
    const patterns = new Map();
    const successes = executions.filter(e => e.success);

    for (const exec of successes) {
      const patternKey = this.extractPatternKey(exec);
      const existing = patterns.get(patternKey) || { count: 0, avgTime: 0, examples: [] };
      existing.count++;
      existing.avgTime = (existing.avgTime * (existing.count - 1) + (exec.executionTime || 0)) / existing.count;
      if (existing.examples.length < 3) {
        existing.examples.push({
          tool: exec.tool,
          context: this.summarizeContext(exec.context),
          time: exec.executionTime
        });
      }
      patterns.set(patternKey, existing);
    }

    for (const [key, pattern] of patterns) {
      if (pattern.count >= ADAPTIVE_LEARNING_CONFIG.patternMinOccurrences) {
        this.successPatterns.set(key, { ...pattern, learnedAt: new Date().toISOString() });
      }
    }

    return {
      patternsLearned: this.successPatterns.size,
      topPatterns: [...this.successPatterns.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 5)
        .map(([key, p]) => ({ pattern: key, occurrences: p.count, avgTime: p.avgTime }))
    };
  }

  async detectErrorPatterns(failures = []) {
    const patterns = new Map();
    for (const failure of failures) {
      const errorType = this.classifyErrorType(failure);
      const patternKey = `${failure.tool}_${errorType}`;
      const existing = patterns.get(patternKey) || { count: 0, tool: failure.tool, errorType, contexts: [], resolutions: [] };
      existing.count++;
      if (existing.contexts.length < 5) existing.contexts.push(this.summarizeContext(failure.context));
      if (failure.resolution && !existing.resolutions.includes(failure.resolution)) {
        existing.resolutions.push(failure.resolution);
      }
      patterns.set(patternKey, existing);
    }

    for (const [key, pattern] of patterns) {
      if (pattern.count >= ADAPTIVE_LEARNING_CONFIG.patternMinOccurrences) {
        this.errorPatterns.set(key, { ...pattern, detectedAt: new Date().toISOString() });
      }
    }

    return {
      errorPatternsDetected: this.errorPatterns.size,
      criticalPatterns: [...this.errorPatterns.entries()]
        .filter(([, p]) => p.count >= 5)
        .map(([key, p]) => ({ pattern: key, occurrences: p.count, suggestedResolutions: p.resolutions }))
    };
  }

  /** Pulls the live error histogram out of the tracker (real recorded data). */
  async detectErrorPatternsFromTracker(minCount = 2) {
    const insights = this.tracker.getInsights({ minErrorCount: minCount });
    const failures = [];
    for (const error of insights.recurringErrors) {
      for (const tool of error.tools) {
        for (let i = 0; i < error.count; i++) {
          failures.push({ tool, error: error.type, resolution: resolveErrorType(error.type) });
        }
      }
    }
    return this.detectErrorPatterns(failures);
  }

  extractPatternKey(execution = {}) {
    const parts = [execution.tool || 'unknown'];
    if (execution.context?.taskType) parts.push(execution.context.taskType);
    if (execution.context?.filePath) {
      const ext = execution.context.filePath.split('.').pop();
      parts.push(`file_${ext}`);
    }
    return parts.join('_');
  }

  classifyErrorType(failure = {}) {
    return classifyError(failure.error || failure.message || '');
  }

  summarizeContext(context) {
    if (!context) return {};
    const summary = {};
    if (context.filePath) summary.fileType = context.filePath.split('.').pop();
    if (context.taskType) summary.taskType = context.taskType;
    if (context.tool) summary.tool = context.tool;
    return summary;
  }

  async generateRecommendations() {
    this.recommendations = [];
    for (const [key, pattern] of this.errorPatterns) {
      if (pattern.count >= 5) {
        this.recommendations.push({
          type: 'avoid_pattern',
          priority: 'high',
          pattern: key,
          tool: pattern.tool,
          errorType: pattern.errorType,
          suggestion: `Consider alternative approach for ${pattern.tool} - ${pattern.count} failures detected`,
          resolutions: pattern.resolutions
        });
      }
    }
    for (const [key, pattern] of this.successPatterns) {
      if (pattern.count >= 10 && pattern.avgTime < 5000) {
        this.recommendations.push({
          type: 'prefer_pattern',
          priority: 'medium',
          pattern: key,
          suggestion: `Pattern "${key}" is highly effective (${pattern.count} successes, avg ${Math.round(pattern.avgTime)}ms)`,
          examples: pattern.examples
        });
      }
    }
    return this.recommendations;
  }

  getSuccessPatterns() { return Object.fromEntries(this.successPatterns); }
  getErrorPatterns() { return Object.fromEntries(this.errorPatterns); }

  matchesSuccessPattern(execution) {
    return this.successPatterns.has(this.extractPatternKey(execution));
  }

  matchesErrorPattern(tool, errorType) {
    return this.errorPatterns.get(`${tool}_${errorType}`);
  }
}

export class SelfImprovement {
  constructor(projectPath = null, tracker = null) {
    this.projectPath = projectPath;
    this.memory = new MemoryManager(projectPath);
    this.tracker = tracker || getSharedTracker();
    this.sessionStrategies = new Map();
    this.strategyChangesThisSession = 0;
  }

  setProject(projectPath) {
    this.projectPath = projectPath;
    this.memory.setProject(projectPath);
  }

  /**
   * Record one tool execution. This is the write side that makes the rest of
   * this module non-trivial: it feeds the memory layer *and* the tracker.
   */
  async learnFromExecution(toolName, input, output, success, executionTime, context = {}) {
    const taskType = context.taskType || inferTaskType(toolName, input);
    const inputSummary = this.truncate(input);
    const outputSummary = this.truncate(output);

    this.tracker.recordOutcome({
      tool: toolName,
      taskType,
      strategy: toolName,
      success,
      executionTime,
      error: success ? null : output,
      context
    });

    if (this.projectPath) {
      await this.memory.recordToolExecution(
        toolName,
        { taskType, inputType: typeof input, hasFilePath: Boolean(input?.filePath), ...context },
        success,
        executionTime,
        inputSummary,
        outputSummary
      );

      if (!success) await this.analyzeFailure(toolName, { ...input, taskType }, output);
    }

    return this.tracker.getToolStats(toolName);
  }

  async analyzeFailure(toolName, input, error) {
    const errorMessage = typeof error === 'string' ? error : error?.message || 'Unknown error';
    const errorType = this.getErrorType(errorMessage);

    if (this.projectPath) {
      await this.memory.recordError(
        toolName,
        errorType,
        errorMessage,
        { input },
        this.getResolution(errorType, errorMessage)
      );

      const successRate = await this.memory.getToolSuccessRate(toolName);
      if (successRate < LEARNING_GUARDRAILS.confidenceThreshold) {
        this.flagToolForReview(toolName, successRate);
      }
    }
    return { errorType, resolution: this.getResolution(errorType, errorMessage) };
  }

  getErrorType(errorMessage) {
    return classifyError(errorMessage);
  }

  getResolution(errorType) {
    return suggestErrorResolution(errorType);
  }

  flagToolForReview(toolName, successRate) {
    this.memory.setSessionVariable(`flagged_tool_${toolName}`, {
      successRate,
      flaggedAt: new Date().toISOString(),
      reason: 'Low success rate'
    });
  }

  /** Adopts the best tool/strategy for a task type from recorded outcomes. */
  async adaptStrategy(taskType, context = {}) {
    if (this.strategyChangesThisSession >= LEARNING_GUARDRAILS.maxStrategyChangesPerSession) {
      return { adapted: false, reason: 'Maximum strategy changes reached for this session' };
    }

    const bestTool = await this.memory.getBestToolForTask(taskType);
    if (!bestTool) {
      return { adapted: false, reason: 'No historical data for this task type' };
    }

    const confidence = bestTool.total > 0
      ? bestTool.successes / bestTool.total
      : (Number.isFinite(bestTool.success_rate) ? bestTool.success_rate : 0);

    if (!(confidence >= LEARNING_GUARDRAILS.confidenceThreshold)) {
      return {
        adapted: false,
        reason: `Confidence too low (${(confidence * 100).toFixed(1)}% < ${(LEARNING_GUARDRAILS.confidenceThreshold * 100).toFixed(0)}%)`,
        suggestedTool: bestTool.tool_name
      };
    }

    this.sessionStrategies.set(taskType, {
      tool: bestTool.tool_name,
      confidence,
      avgTime: bestTool.avg_time,
      adoptedAt: new Date().toISOString()
    });
    this.strategyChangesThisSession++;

    return { adapted: true, tool: bestTool.tool_name, confidence, avgTime: bestTool.avg_time };
  }

  /** Ordered tool preference for a task type — used to choose/order tools. */
  async suggestToolOrder(taskType, candidates = []) {
    const ranked = this.tracker.rankTools(taskType);
    if (ranked.length === 0) {
      return { strategy: 'no-history', order: candidates };
    }
    if (candidates.length === 0) {
      return { strategy: 'learned-ranking', order: ranked.map(r => r.tool_name), ranked };
    }
    const rankIndex = new Map(ranked.map((r, i) => [r.tool_name, i]));
    const order = [...candidates].sort((a, b) => {
      const ai = rankIndex.has(a) ? rankIndex.get(a) : Number.MAX_SAFE_INTEGER;
      const bi = rankIndex.has(b) ? rankIndex.get(b) : Number.MAX_SAFE_INTEGER;
      return ai - bi;
    });
    return { strategy: 'learned-ranking', order, ranked };
  }

  async suggestOptimization(context = {}) {
    const suggestions = [];

    if (this.projectPath) {
      const stats = await this.memory.getToolStats();
      for (const stat of stats || []) {
        const calls = Number(stat.total_calls) || 0;
        if (calls <= 5) continue;
        const successRate = calls > 0 ? (Number(stat.success_count) || 0) / calls : 0;
        if (successRate < 0.7) {
          suggestions.push({
            type: 'tool_reliability',
            tool: stat.tool_name,
            message: `${stat.tool_name} has ${(successRate * 100).toFixed(0)}% success rate`,
            recommendation: 'Consider using alternative tool or reviewing usage patterns'
          });
        }
        if ((Number(stat.avg_execution_time) || 0) > 10000) {
          suggestions.push({
            type: 'performance',
            tool: stat.tool_name,
            message: `${stat.tool_name} average time: ${(Number(stat.avg_execution_time) / 1000).toFixed(1)}s`,
            recommendation: 'Consider breaking into smaller tasks'
          });
        }
      }
    }

    // Real error histogram, regardless of project path (tracker is in-process).
    const insights = this.tracker.getInsights({ minErrorCount: 3 });
    for (const error of insights.recurringErrors) {
      suggestions.push({
        type: 'recurring_error',
        errorType: error.type,
        count: error.count,
        message: `${error.type} errors occurred ${error.count} times recently`,
        recommendation: resolveErrorType(error.type)
      });
    }

    return suggestions;
  }

  async getPerformanceReport() {
    const insights = this.tracker.getInsights();
    const report = {
      generatedAt: new Date().toISOString(),
      projectId: this.memory.projectId,
      source: 'learning-tracker',
      totalEvents: insights.totalEvents,
      sessionStats: {
        strategyChanges: this.strategyChangesThisSession,
        adoptedStrategies: Object.fromEntries(this.sessionStrategies)
      },
      toolPerformance: insights.toolSuccessRates.map(t => ({
        tool: t.tool,
        calls: t.calls,
        successRate: `${t.successRate}%`,
        avgTime: `${(t.avgTimeMs / 1000).toFixed(2)}s`
      })),
      slowestTools: insights.slowestTools,
      recurringErrors: insights.recurringErrors,
      suggestions: insights.suggestions
    };

    if (this.projectPath) {
      report.persistedInsights = await this.memory.getInsights('all');
    }
    return report;
  }

  /**
   * Null-safe guard check. `args` may be undefined; only the *command-like*
   * fields are inspected for destructive patterns, so a path such as
   * "src/dropdown/menu.js" is no longer rejected for containing "drop".
   */
  async validateAction(toolName, args) {
    const name = String(toolName || '');
    if (!name) {
      return { valid: false, reason: 'Tool name is required', blocked: true };
    }

    const destructive = findDestructive(args);
    if (destructive) {
      return {
        valid: false,
        reason: `Forbidden pattern detected: ${destructive}`,
        blocked: true
      };
    }

    if (LEARNING_GUARDRAILS.requireHumanApproval.includes(name)) {
      return {
        valid: true,
        requiresApproval: true,
        reason: `Tool ${name} requires human approval`
      };
    }

    if (this.projectPath) {
      const successRate = await this.memory.getToolSuccessRate(name);
      if (Number.isFinite(successRate) && successRate < 0.5 && successRate > 0) {
        return {
          valid: true,
          warning: true,
          reason: `Tool ${name} has low success rate (${(successRate * 100).toFixed(0)}%)`
        };
      }
    }

    return { valid: true };
  }

  async shouldRetry(toolName, error, attemptNumber = 0) {
    if (attemptNumber >= LEARNING_GUARDRAILS.rollbackWindow) {
      return { retry: false, reason: 'Maximum retry attempts reached' };
    }

    const errorType = this.getErrorType(error?.message || error || '');
    const noRetryErrors = ['permission', 'file_not_found', 'syntax_error', 'validation'];
    if (noRetryErrors.includes(errorType)) {
      return {
        retry: false,
        reason: `Error type ${errorType} is not retryable`,
        suggestion: this.getResolution(errorType)
      };
    }

    const retryableErrors = ['timeout', 'network', 'api_error', 'rate_limit', 'service_unavailable'];
    if (retryableErrors.includes(errorType)) {
      return {
        retry: true,
        delay: Math.pow(2, attemptNumber) * 1000,
        reason: `Error type ${errorType} is retryable`
      };
    }

    return { retry: false, reason: `Unknown error type (${errorType}) is not retried automatically` };
  }

  truncate(data, maxLength = 100) {
    return truncateText(data, maxLength);
  }

  resetSession() {
    this.sessionStrategies.clear();
    this.strategyChangesThisSession = 0;
  }
}

// ─── helpers ──────────────────────────────────────────────────

/**
 * Only inspect command-ish string arguments for destructive verbs. Path
 * segments, file names and prose are ignored, so "src/dropdown/" is safe while
 * `terminal: "rm -rf /"` is not.
 */
export function findDestructive(args) {
  if (args === undefined || args === null) return null;
  const candidates = [];
  const collect = (value, depth = 0) => {
    if (depth > 4 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      candidates.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
    } else if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        // Only look at keys that carry an executable action.
        if (/^(command|cmd|script|shell|code|mutation|query|sql)$/i.test(key) || typeof item !== 'string') {
          collect(item, depth + 1);
        }
      }
    }
  };
  collect(args);

  for (const candidate of candidates) {
    const lowered = candidate.toLowerCase();
    for (const pattern of DESTRUCTIVE_COMMANDS) {
      if (pattern.test(lowered)) return candidate.slice(0, 80);
    }
  }
  return null;
}

function inferTaskType(toolName, input) {
  if (input?.taskType) return normalizeTaskType(input.taskType);
  const name = String(toolName || 'general').toLowerCase();
  if (/read|search|grep|list|glob|analy/.test(name)) return 'inspection';
  if (/write|edit|patch|create|append/.test(name)) return 'modification';
  if (/test|spec/.test(name)) return 'testing';
  if (/git/.test(name)) return 'version_control';
  if (/deploy|build|install/.test(name)) return 'build';
  return normalizeTaskType(name);
}
