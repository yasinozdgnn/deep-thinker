import { generateUUID, ORCHESTRATION_CONFIG } from '../config.js';
import { MemoryManager } from '../memory/index.js';
import { sleep, calculateBackoff, summarizeResult, shouldRetryError } from '../utils/index.js';

export const AGENT_CONFIG = {
  maxParallelAgents: 5,
  agentTimeout: 300000,
  healthCheckInterval: 10000,
  maxQueueSize: 50,
  maxRetries: 3,
  retryDelay: 1000
};

class AgentState {
  static IDLE = 'idle';
  static RUNNING = 'running';
  static COMPLETED = 'completed';
  static FAILED = 'failed';
  static CANCELLED = 'cancelled';
}

export class MiniAgent {
  constructor(id, config = {}) {
    this.id = id || generateUUID();
    this.config = { ...AGENT_CONFIG, ...config };
    this.state = AgentState.IDLE;
    this.currentTask = null;
    this.result = null;
    this.error = null;
    this.startTime = null;
    this.endTime = null;
    this.retryCount = 0;
    this.context = {};
  }
  
  async execute(task, toolExecutor) {
    this.state = AgentState.RUNNING;
    this.currentTask = task;
    this.startTime = Date.now();
    this.error = null;
    
    try {
      const result = await this.executeWithRetry(task, toolExecutor);
      
      this.state = AgentState.COMPLETED;
      this.result = result;
      this.endTime = Date.now();
      
      return {
        agentId: this.id,
        taskId: task.id,
        success: true,
        result,
        executionTime: this.endTime - this.startTime,
        retries: this.retryCount
      };
      
    } catch (error) {
      this.state = AgentState.FAILED;
      this.error = error;
      this.endTime = Date.now();
      
      return {
        agentId: this.id,
        taskId: task.id,
        success: false,
        error: error.message,
        executionTime: this.endTime - this.startTime,
        retries: this.retryCount
      };
    }
  }
  
  async executeWithRetry(task, toolExecutor) {
    let lastError;
    
    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      this.retryCount = attempt;
      
      try {
        return await this.executeTask(task, toolExecutor);
      } catch (error) {
        lastError = error;
        
        const shouldRetry = this.shouldRetry(error, attempt);
        if (!shouldRetry) {
          throw error;
        }
        
        const delay = this.getBackoffDelay(attempt);
        await sleep(delay);
      }
    }
    
    throw lastError;
  }
  
  async executeTask(task, toolExecutor) {
    // BUG FIX: the timeout timer was never cleared, so the Node event loop stayed alive
    // for `agentTimeout` (default 300s) AFTER the task finished — measured 4005ms for a
    // 1ms task with a 4000ms config, and the process "hung" at exit.
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Task ${task.id} timed out after ${this.config.agentTimeout}ms`));
      }, this.config.agentTimeout);
      // Do not hold the event loop open on our own account.
      if (timer && typeof timer.unref === 'function') timer.unref();
    });

    const executionPromise = Promise.resolve().then(() => toolExecutor(task.tool, {
      ...task.args,
      prompt: task.description,
      _agentId: this.id,
      _taskId: task.id
    }));
    // If the timeout wins the race, the losing promise may still reject later; without a
    // handler that surfaces as an unhandled rejection and crashes the process.
    executionPromise.catch(() => {});

    try {
      return await Promise.race([executionPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  
  shouldRetry(error, attempt) {
    if (attempt >= this.config.maxRetries) return false;
    const result = shouldRetryError(error, attempt, this.config.maxRetries);
    return result.retry;
  }
  
  getBackoffDelay(attempt) {
    return calculateBackoff(attempt, { baseDelay: this.config.retryDelay });
  }
  
  cancel() {
    if (this.state === AgentState.RUNNING) {
      this.state = AgentState.CANCELLED;
      this.endTime = Date.now();
    }
  }
  
  reset() {
    this.state = AgentState.IDLE;
    this.currentTask = null;
    this.result = null;
    this.error = null;
    this.startTime = null;
    this.endTime = null;
    this.retryCount = 0;
  }
  
  getStatus() {
    return {
      id: this.id,
      state: this.state,
      taskId: this.currentTask?.id,
      retryCount: this.retryCount,
      executionTime: this.endTime && this.startTime 
        ? this.endTime - this.startTime 
        : this.startTime 
          ? Date.now() - this.startTime 
          : 0
    };
  }
}

export class AgentPool {
  constructor(maxAgents = AGENT_CONFIG.maxParallelAgents) {
    this.maxAgents = maxAgents;
    this.agents = [];
    this.taskQueue = [];
    this.activeCount = 0;
    this.completedTasks = [];
    this.failedTasks = [];
    this.isRunning = false;
  }
  
  async executeParallel(tasks, toolExecutor) {
    this.isRunning = true;
    const list = Array.isArray(tasks) ? tasks : [];
    // BUG FIX: results were pushed in COMPLETION order and callers assumed they matched
    // the input order (AgentCoordinator did `allResults.slice(-subtasks.length)` and mapped
    // them onto the group). Results are now written to their input index.
    this.taskQueue = list.map((task, index) => ({ task, index }));
    this.completedTasks = [];
    this.failedTasks = [];
    
    const startTime = Date.now();
    const results = new Array(list.length).fill(null);
    
    const executeNext = async () => {
      while (this.taskQueue.length > 0 && this.isRunning) {
        if (this.activeCount >= this.maxAgents) {
          await sleep(100);
          continue;
        }
        
        const item = this.taskQueue.shift();
        if (!item) break;
        const { task, index } = item;
        
        this.activeCount++;
        const agent = this.getOrCreateAgent();
        
        try {
          const result = await agent.execute(task, toolExecutor);
          results[index] = result;
          
          if (result.success) {
            this.completedTasks.push(result);
          } else {
            this.failedTasks.push(result);
          }
        } finally {
          this.activeCount--;
          agent.reset();
        }
      }
    };
    
    const workers = [];
    const workerCount = Math.min(this.maxAgents, list.length);
    
    for (let i = 0; i < workerCount; i++) {
      workers.push(executeNext());
    }
    
    await Promise.all(workers);
    this.isRunning = false;
    
    const orderedResults = results.filter(Boolean);

    return {
      totalTasks: list.length,
      completed: this.completedTasks.length,
      failed: this.failedTasks.length,
      results: orderedResults,
      executionTime: Date.now() - startTime,
      avgTimePerTask: orderedResults.length > 0 
        ? orderedResults.reduce((sum, r) => sum + r.executionTime, 0) / orderedResults.length 
        : 0
    };
  }
  
  getOrCreateAgent() {
    let agent = this.agents.find(a => a.state === AgentState.IDLE);
    
    if (!agent) {
      agent = new MiniAgent();
      this.agents.push(agent);
    }
    
    return agent;
  }
  
  stop() {
    this.isRunning = false;
    for (const agent of this.agents) {
      agent.cancel();
    }
  }
  
  getStatus() {
    return {
      maxAgents: this.maxAgents,
      totalAgents: this.agents.length,
      activeAgents: this.activeCount,
      queuedTasks: this.taskQueue.length,
      completedCount: this.completedTasks.length,
      failedCount: this.failedTasks.length,
      isRunning: this.isRunning,
      agents: this.agents.map(a => a.getStatus())
    };
  }
  
  reset() {
    this.stop();
    this.agents = [];
    this.taskQueue = [];
    this.completedTasks = [];
    this.failedTasks = [];
    this.activeCount = 0;
  }
}

export class AgentCoordinator {
  constructor(projectPath = null, toolExecutor = null) {
    this.projectPath = projectPath;
    this.memory = new MemoryManager(projectPath);
    this.toolExecutor = toolExecutor;
    this.pool = new AgentPool();
    this.currentExecution = null;
    this.executionHistory = [];
  }
  
  setProject(projectPath) {
    this.projectPath = projectPath;
    this.memory.setProject(projectPath);
  }
  
  setToolExecutor(executor) {
    this.toolExecutor = executor;
  }
  
  async orchestrate(decomposedTask) {
    if (!this.toolExecutor) {
      throw new Error('No tool executor configured');
    }
    
    const executionId = generateUUID();
    const startTime = Date.now();
    
    this.currentExecution = {
      id: executionId,
      taskId: decomposedTask.taskId,
      status: 'running',
      startTime,
      results: []
    };
    
    const allResults = [];
    const subtaskList = Array.isArray(decomposedTask?.subtasks) ? decomposedTask.subtasks : [];
    const subtaskMap = new Map(
      subtaskList.map(s => [s.id, s])
    );
    
    const executionPlan = decomposedTask?.executionPlan || null;
    let groups = Array.isArray(executionPlan?.groups) ? executionPlan.groups : null;
    if (!groups) {
      // Legacy/other shape: parallelGroups is already an array of groups of ids.
      groups = Array.isArray(decomposedTask?.parallelGroups) ? decomposedTask.parallelGroups : [];
    }
    if (groups.length === 0 && subtaskList.length > 0) {
      // Do not silently execute nothing: fall back to a single group with every subtask.
      console.warn('[AGENT] executionPlan carried no groups — executing all subtasks as one group.');
      groups = [subtaskList.map(s => s.id)];
    }
    
    try {
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        const subtaskIds = Array.isArray(group?.subtaskIds)
          ? group.subtaskIds
          : (Array.isArray(group) ? group : null);

        if (!subtaskIds) {
          throw new Error(`Execution group ${i + 1} has no subtaskIds array (got ${JSON.stringify(group)?.slice(0, 120)}). The executionPlan contract is broken.`);
        }

        const knownIds = [...subtaskMap.keys()];
        const missingIds = subtaskIds.filter(id => !subtaskMap.has(id));
        const subtasks = subtaskIds.map(id => subtaskMap.get(id)).filter(Boolean);
        
        // BUG FIX: this used to `continue`. A group whose ids matched no subtask therefore
        // produced a "completed" execution that ran ZERO subtasks (the `[[0]]` vs id `1`
        // contract bug). An empty group is now an error, not a silent skip.
        if (subtasks.length === 0) {
          throw new Error(`Execution group ${i + 1} resolved to ZERO subtasks (group ids: ${JSON.stringify(subtaskIds)}, known subtask ids: ${JSON.stringify(knownIds)}). Refusing to report success for work that never ran.`);
        }
        if (missingIds.length > 0) {
          throw new Error(`Execution group ${i + 1} references unknown subtask id(s) ${JSON.stringify(missingIds)} (known ids: ${JSON.stringify(knownIds)}). The decomposition/executionPlan contract is broken.`);
        }
        
        let groupResults;
        if (subtasks.length === 1) {
          const agent = new MiniAgent();
          const result = await agent.execute(subtasks[0], this.toolExecutor);
          groupResults = [result];
        } else {
          const poolResult = await this.pool.executeParallel(subtasks, this.toolExecutor);
          groupResults = poolResult.results;
        }
        allResults.push(...groupResults);

        // Explicit per-group mapping — no more `allResults.slice(-subtasks.length)`, which
        // broke as soon as a group produced a different number of results than expected.
        await this.recordGroupProgress(executionId, i, groupResults);
        
        const hasFailure = groupResults.some(r => !r.success);
        if (hasFailure && !decomposedTask.continueOnError) {
          break;
        }
      }
      
      this.currentExecution.status = 'completed';
      
    } catch (error) {
      this.currentExecution.status = 'failed';
      this.currentExecution.error = error.message;
    }
    
    this.currentExecution.endTime = Date.now();
    this.currentExecution.results = allResults;
    
    const summary = this.synthesizeResults(allResults, decomposedTask);
    
    this.executionHistory.push({
      ...this.currentExecution,
      summary
    });
    
    if (this.projectPath) {
      await this.recordExecution(executionId, decomposedTask, summary);
    }
    
    return {
      executionId,
      taskId: decomposedTask.taskId,
      originalTask: decomposedTask.originalTask,
      status: this.currentExecution.status,
      // A failed orchestration must be visible in the result, not only in the log.
      error: this.currentExecution.error || null,
      results: allResults,
      summary,
      executionTime: this.currentExecution.endTime - startTime
    };
  }
  
  synthesizeResults(results, decomposedTask) {
    const list = Array.isArray(results) ? results : [];
    const successful = list.filter(r => r.success);
    const failed = list.filter(r => !r.success);
    
    return {
      totalSubtasks: Array.isArray(decomposedTask?.subtasks) ? decomposedTask.subtasks.length : 0,
      attempted: list.length,
      completed: successful.length,
      failed: failed.length,
      successRate: list.length > 0 
        ? (successful.length / list.length * 100).toFixed(1) + '%' 
        : '0%',
      totalRetries: list.reduce((sum, r) => sum + (r.retries || 0), 0),
      avgExecutionTime: list.length > 0 
        ? Math.round(list.reduce((sum, r) => sum + r.executionTime, 0) / list.length) 
        : 0,
      failedTasks: failed.map(f => ({
        taskId: f.taskId,
        error: f.error
      })),
      outputs: successful.map(s => ({
        taskId: s.taskId,
        result: this.summarizeResultText(s.result)
      }))
    };
  }
  
  summarizeResultText(result) {
    return summarizeResult(result, 500);
  }
  
  async recordGroupProgress(executionId, groupIndex, results) {
    if (this.projectPath) {
      this.memory.setSessionVariable(`execution_${executionId}_group_${groupIndex}`, {
        completedAt: new Date().toISOString(),
        results: results.map(r => ({
          taskId: r.taskId,
          success: r.success,
          executionTime: r.executionTime
        }))
      });
    }
  }
  
  async recordExecution(executionId, decomposedTask, summary) {
    for (const result of this.currentExecution.results) {
      const subtask = decomposedTask.subtasks.find(s => s.id === result.taskId);
      if (subtask) {
        await this.memory.recordToolExecution(
          subtask.tool,
          { executionId, subtaskId: result.taskId },
          result.success,
          result.executionTime
        );
      }
    }
  }
  
  getStatus() {
    return {
      currentExecution: this.currentExecution,
      poolStatus: this.pool.getStatus(),
      historyCount: this.executionHistory.length
    };
  }
  
  getExecutionHistory(limit = 10) {
    return this.executionHistory.slice(-limit);
  }
  
  cancel() {
    if (this.currentExecution && this.currentExecution.status === 'running') {
      this.currentExecution.status = 'cancelled';
      this.pool.stop();
    }
  }
  
  reset() {
    this.pool.reset();
    this.currentExecution = null;
  }
}
