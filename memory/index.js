import { ProjectMemory, LearningMemory, CheckpointManager, closeDatabase, memoryBackendInfo } from './persistent.js';
import { SessionMemory } from './session.js';
import { generateProjectId } from '../config.js';
import { getSharedTracker } from '../learning/tracker.js';
import { SemanticSearch } from './semantic-search.js';
import { CodeIndexer } from './CodeIndexer.js';

export class MemoryManager {
  constructor(projectPath = null) {
    this.projectPath = projectPath;
    this.projectId = projectPath ? generateProjectId(projectPath) : null;
    
    this.project = projectPath ? new ProjectMemory(projectPath) : null;
    this.learning = projectPath ? new LearningMemory(projectPath) : null;
    this.checkpoint = projectPath ? new CheckpointManager(projectPath) : null;
    this.session = new SessionMemory();
    // Process-wide learning statistics fed by every recorded tool execution.
    this.tracker = getSharedTracker();
  }
  
  setProject(projectPath) {
    this.projectPath = projectPath;
    this.projectId = generateProjectId(projectPath);
    this.project = new ProjectMemory(projectPath);
    this.learning = new LearningMemory(projectPath);
    this.checkpoint = new CheckpointManager(projectPath);
  }
  
  async registerProject(info = {}) {
    if (!this.project) {
      throw new Error('No project path set');
    }
    return await this.project.register(info);
  }
  
  async getProjectInfo() {
    if (!this.project) return null;
    return await this.project.getInfo();
  }

  async recordPlan(plan) {
    if (this.project) {
      await this.project.recordPlan(plan);
    }
  }

  async updatePlanProgress(planId, status, currentStep) {
    if (this.project) {
      await this.project.updatePlanProgress(planId, status, currentStep);
    }
  }
  
  async recordToolExecution(toolName, context, success, executionTime, inputSummary = '', outputSummary = '') {
    this.session.addToHistory({
      type: 'tool_execution',
      toolName,
      success,
      executionTime
    });

    // Real learning signal: one event per execution, in-process and persisted.
    this.tracker.recordOutcome({
      tool: toolName,
      taskType: context?.taskType,
      strategy: toolName,
      success,
      executionTime,
      error: success ? null : outputSummary,
      context
    });
    
    if (this.learning) {
      await this.learning.recordToolUsage(toolName, context, success, executionTime, inputSummary, outputSummary);
    }
  }
  
  async recordError(toolName, errorType, errorMessage, context, resolution = null) {
    this.session.addToHistory({
      type: 'error',
      toolName,
      errorType,
      errorMessage
    });
    
    if (this.learning) {
      await this.learning.recordError(toolName, errorType, errorMessage, context, resolution);
    }
  }
  
  async getToolStats(toolName = null) {
    if (!this.learning) return null;
    return await this.learning.getToolStats(toolName);
  }
  
  async getToolSuccessRate(toolName) {
    if (!this.learning) return 1.0;
    return await this.learning.getSuccessRate(toolName);
  }
  
  async getSimilarPatterns(toolName, context, limit = 5) {
    if (!this.learning) return [];
    return await this.learning.getSimilarPatterns(toolName, context, limit);
  }
  
  async getBestToolForTask(taskType) {
    if (!this.learning) return this.tracker.getBestToolForTask(taskType);
    return await this.learning.getBestToolForTask(taskType);
  }

  /** Ordered tool preference for a task type (learned from recorded outcomes). */
  async getToolOrdering(taskType) {
    const persisted = this.learning ? await this.learning.rankToolsForTask(taskType) : [];
    const learned = this.tracker.rankTools(taskType);
    if (learned.length === 0) return persisted;
    if (persisted.length === 0) return learned;
    // Merge: keep persisted ordering, append tracker-only tools afterwards.
    const seen = new Set(persisted.map(p => p.tool_name));
    return [...persisted, ...learned.filter(l => !seen.has(l.tool_name))];
  }

  /** Backend + storage diagnostics (never invented: read from the real layer). */
  getBackendInfo() {
    return {
      ...memoryBackendInfo(),
      learningEvents: this.tracker.totalEvents
    };
  }

  /** Semantic-ish (TF-IDF cosine) search over the indexed project files. */
  async searchProject(query, options = {}) {
    const projectPath = this.projectPath || process.cwd();
    const search = new SemanticSearch(projectPath, {
      indexPath: options.indexPath,
      llm: options.llm || null,
      onWarning: options.onWarning
    });
    return await search.search(query, options);
  }

  async indexProject(options = {}) {
    const projectPath = this.projectPath || process.cwd();
    const indexer = new CodeIndexer(projectPath, options);
    return await indexer.index();
  }
  
  async saveCheckpoint(planId, stepIndex, state, fileSnapshots = {}) {
    if (!this.checkpoint) {
      throw new Error('No project path set');
    }
    return await this.checkpoint.save(planId, stepIndex, state, fileSnapshots);
  }
  
  async loadCheckpoint(checkpointId) {
    if (!this.checkpoint) return null;
    return await this.checkpoint.load(checkpointId);
  }
  
  async getLatestCheckpoint(planId) {
    if (!this.checkpoint) return null;
    return await this.checkpoint.getLatest(planId);
  }
  
  setSessionTask(task) {
    this.session.setCurrentTask(task);
  }
  
  clearSessionTask() {
    this.session.clearCurrentTask();
  }
  
  setActivePlan(plan) {
    this.session.setActivePlan(plan);
  }
  
  getActivePlan() {
    return this.session.getActivePlan();
  }
  
  setSessionVariable(key, value) {
    this.session.setVariable(key, value);
  }
  
  getSessionVariable(key, defaultValue = null) {
    return this.session.getVariable(key, defaultValue);
  }
  
  setSessionContext(key, value) {
    this.session.setContext(key, value);
  }
  
  getSessionContext(key = null) {
    return this.session.getContext(key);
  }
  
  getRecentHistory(count = 10) {
    return this.session.getRecentHistory(count);
  }
  
  saveSession() {
    return this.session.save();
  }
  
  async getInsights(topic = 'all') {
    const insights = {
      topic,
      projectId: this.projectId,
      generatedAt: new Date().toISOString(),
      backend: this.getBackendInfo().backend,
      storeBackend: 'tf-idf cosine (local) + ' + this.getBackendInfo().backend
    };

    // Learnings come from the in-process tracker, so insights exist even
    // without a project path (they are not tied to a persisted row).
    const trackerInsights = this.tracker.getInsights();
    if (topic === 'tools' || topic === 'performance' || topic === 'all') {
      insights.toolSuccessRates = trackerInsights.toolSuccessRates;
      insights.slowestTools = trackerInsights.slowestTools;
      insights.totalRecordedEvents = trackerInsights.totalEvents;
    }
    if (topic === 'errors' || topic === 'all') {
      insights.recurringErrors = trackerInsights.recurringErrors;
    }
    if (topic === 'patterns' || topic === 'all') {
      insights.bestToolsPerTask = trackerInsights.bestToolsPerTask;
      insights.sessionHistory = this.session.getRecentHistory(20);
    }
    if (topic === 'all' || topic === 'performance') {
      insights.suggestions = trackerInsights.suggestions;
    }

    if (!this.learning) {
      return { ...insights, message: 'No project context: only in-process learnings are available' };
    }

    if (topic === 'tools' || topic === 'all') {
      const stats = await this.learning.getToolStats();
      insights.toolStats = (stats || []).map(s => ({
        name: s.tool_name,
        totalCalls: s.total_calls,
        successRate: s.total_calls > 0 ? (s.success_count / s.total_calls * 100).toFixed(1) + '%' : 'N/A',
        avgTime: s.avg_execution_time ? Math.round(s.avg_execution_time) + 'ms' : 'N/A'
      }));
    }

    if (topic === 'errors' || topic === 'all') {
      const errors = await this.learning.getRecentErrors(null, 10);
      insights.recentErrors = (errors || []).map(e => ({
        tool: e.tool_name ?? e.toolName,
        type: e.error_type ?? e.errorType,
        message: e.error_message ?? e.errorMessage,
        resolution: e.resolution,
        date: e.created_at ?? e.createdAt
      }));
    }

    return insights;
  }
  
  destroy() {
    this.session.destroy();
  }
  
  static cleanup() {
    SessionMemory.cleanup();
    closeDatabase();
  }
}

export { ProjectMemory, LearningMemory, CheckpointManager, SessionMemory };
