import { generateUUID } from '../config.js';
import { MemoryManager } from '../memory/index.js';
import { CHECKPOINT_CONFIG, LEARNING_GUARDRAILS } from '../config.js';
import path from 'node:path';

export class TaskPlanner {
  constructor(projectPath = null) {
    this.projectPath = projectPath;
    this.memory = new MemoryManager(projectPath);
    this.currentPlan = null;
  }

  /**
   * Guard for every method that dereferences `this.currentPlan`.
   *
   * These used to do `this.currentPlan.currentStepIndex` directly, which threw
   * "Cannot read properties of null" (TypeError) when called before createPlan — a raw
   * TypeError instead of an actionable message.
   */
  _requirePlan(action = 'this operation') {
    if (!this.currentPlan) {
      throw new Error(`No active plan — ${action} requires a plan. Call createPlan() first.`);
    }
    return this.currentPlan;
  }
  
  setProject(projectPath) {
    this.projectPath = projectPath;
    this.memory.setProject(projectPath);
  }
  
  async createPlan(goal, context = {}) {
    if (this.projectPath) {
      await this.memory.registerProject({ name: path.basename(this.projectPath) });
    }
    const planId = generateUUID();
    
    const plan = {
      id: planId,
      goal,
      context,
      status: 'pending',
      steps: [],
      currentStepIndex: 0,
      checkpoints: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      error: null
    };
    
    this.currentPlan = plan;
    this.memory.setActivePlan(plan);
    await this.memory.recordPlan(plan);
    
    return plan;
  }
  
  addStep(step) {
    if (!this.currentPlan) {
      throw new Error('No active plan. Call createPlan first.');
    }
    
    const stepWithId = {
      id: this.currentPlan.steps.length + 1,
      ...step,
      status: 'pending',
      result: null,
      error: null,
      startedAt: null,
      completedAt: null,
      retryCount: 0
    };
    
    this.currentPlan.steps.push(stepWithId);
    this.currentPlan.updatedAt = new Date().toISOString();
    
    // Sync with DB to update total_steps count
    this.memory.recordPlan(this.currentPlan).catch(err => console.error("DB Sync Error:", err));
    
    return stepWithId;
  }
  
  addSteps(steps) {
    return steps.map(step => this.addStep(step));
  }
  
  async startPlan() {
    if (!this.currentPlan) {
      throw new Error('No active plan');
    }
    
    this.currentPlan.status = 'in_progress';
    this.currentPlan.updatedAt = new Date().toISOString();
    await this.memory.updatePlanProgress(this.currentPlan.id, 'in_progress', this.currentPlan.currentStepIndex);
    
    return this.currentPlan;
  }
  
  getCurrentStep() {
    if (!this.currentPlan) return null;
    return this.currentPlan.steps[this.currentPlan.currentStepIndex] || null;
  }
  
  async markStepStarted(stepIndex = null) {
    const plan = this._requirePlan('markStepStarted');
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) {
      throw new Error(`Step ${index} not found`);
    }
    
    step.status = 'in_progress';
    step.startedAt = new Date().toISOString();
    plan.updatedAt = new Date().toISOString();
    
    return step;
  }
  
  async markStepCompleted(stepIndex = null, result = null) {
    const plan = this._requirePlan('markStepCompleted');
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) {
      throw new Error(`Step ${index} not found`);
    }
    
    step.status = 'completed';
    step.result = result;
    step.completedAt = new Date().toISOString();
    plan.updatedAt = new Date().toISOString();
    await this.memory.updatePlanProgress(plan.id, plan.status, index + 1);
    
    if (this.projectPath) {
      await this.memory.recordToolExecution(
        step.tool,
        { planId: plan.id, stepIndex: index, ...step.args },
        true,
        step.completedAt && step.startedAt 
          ? new Date(step.completedAt) - new Date(step.startedAt) 
          : 0
      );
    }
    
    if (this.shouldAutoCheckpoint(index)) {
      await this.checkpoint();
    }
    
    return step;
  }
  
  async markStepFailed(stepIndex = null, error = null) {
    const plan = this._requirePlan('markStepFailed');
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) {
      throw new Error(`Step ${index} not found`);
    }
    
    step.status = 'failed';
    step.error = error;
    step.completedAt = new Date().toISOString();
    // `step.retryCount++` on an older/partial plan object produced NaN.
    step.retryCount = Number.isInteger(step.retryCount) ? step.retryCount + 1 : 1;
    plan.updatedAt = new Date().toISOString();
    await this.memory.updatePlanProgress(plan.id, 'failed', index);
    
    if (this.projectPath) {
      await this.memory.recordError(
        step.tool,
        'step_failure',
        typeof error === 'string' ? error : error?.message || 'Unknown error',
        { planId: plan.id, stepIndex: index, ...step.args }
      );
    }
    
    return step;
  }
  
  async nextStep() {
    const plan = this._requirePlan('nextStep');
    
    plan.currentStepIndex++;
    
    if (plan.currentStepIndex >= plan.steps.length) {
      return this.completePlan();
    }
    
    return this.getCurrentStep();
  }
  
  async completePlan() {
    if (!this.currentPlan) return null;
    
    this.currentPlan.status = 'completed';
    this.currentPlan.completedAt = new Date().toISOString();
    this.currentPlan.updatedAt = new Date().toISOString();
    await this.memory.updatePlanProgress(this.currentPlan.id, 'completed', this.currentPlan.steps.length);
    
    const plan = { ...this.currentPlan };
    this.memory.clearSessionTask();
    
    return plan;
  }
  
  async failPlan(error) {
    if (!this.currentPlan) return null;
    
    this.currentPlan.status = 'failed';
    this.currentPlan.error = typeof error === 'string' ? error : (error?.message || String(error ?? 'Unknown error'));
    this.currentPlan.updatedAt = new Date().toISOString();
    
    // BUG FIX: only completePlan() ever wrote to the DB, so a failed plan stayed
    // 'pending'/'in_progress' in storage forever. Persist the failure too — and if the
    // write itself fails, say so on the plan instead of hiding it.
    try {
      await this.memory.updatePlanProgress(this.currentPlan.id, 'failed', this.currentPlan.currentStepIndex || 0);
      this.currentPlan.persistenceError = null;
    } catch (persistError) {
      this.currentPlan.persistenceError = `failed to persist failed status: ${persistError.message}`;
      console.error(`[PLANNER] ${this.currentPlan.persistenceError}`);
    }
    
    return this.currentPlan;
  }
  
  shouldAutoCheckpoint(stepIndex) {
    return (stepIndex + 1) % CHECKPOINT_CONFIG.autoCheckpointInterval === 0;
  }
  
  async checkpoint(fileSnapshots = {}) {
    if (!this.currentPlan || !this.projectPath) return null;
    
    const state = {
      plan: this.currentPlan,
      sessionContext: this.memory.getSessionContext()
    };
    
    const checkpointId = await this.memory.saveCheckpoint(
      this.currentPlan.id,
      this.currentPlan.currentStepIndex,
      state,
      fileSnapshots
    );
    
    // A restored plan may not carry `checkpoints` (older snapshots).
    if (!Array.isArray(this.currentPlan.checkpoints)) this.currentPlan.checkpoints = [];
    this.currentPlan.checkpoints.push({
      id: checkpointId,
      stepIndex: this.currentPlan.currentStepIndex,
      createdAt: new Date().toISOString()
    });
    
    return checkpointId;
  }
  
  async restoreFromCheckpoint(checkpointId = null) {
    if (!this.projectPath) {
      throw new Error('No project path set');
    }
    
    let checkpoint;
    
    if (checkpointId) {
      checkpoint = await this.memory.loadCheckpoint(checkpointId);
    } else if (this.currentPlan) {
      checkpoint = await this.memory.getLatestCheckpoint(this.currentPlan.id);
    }
    
    if (!checkpoint) {
      throw new Error('No checkpoint found');
    }
    
    if (CHECKPOINT_CONFIG.validateBeforeRestore && !checkpoint.isValid) {
      throw new Error('Checkpoint validation failed - data may be corrupted');
    }
    
    this.currentPlan = checkpoint.state.plan;
    
    for (const [key, value] of Object.entries(checkpoint.state.sessionContext || {})) {
      this.memory.setSessionContext(key, value);
    }
    
    return {
      restoredTo: checkpoint.stepIndex,
      plan: this.currentPlan,
      fileSnapshots: checkpoint.fileSnapshots
    };
  }
  
  async retryStep(stepIndex = null) {
    const plan = this._requirePlan('retryStep');
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) {
      throw new Error(`Step ${index} not found`);
    }
    
    step.status = 'pending';
    step.error = null;
    step.startedAt = null;
    step.completedAt = null;
    
    return step;
  }
  
  async skipStep(stepIndex = null) {
    const plan = this._requirePlan('skipStep');
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) {
      throw new Error(`Step ${index} not found`);
    }
    
    step.status = 'skipped';
    step.completedAt = new Date().toISOString();
    
    return this.nextStep();
  }
  
  canRetry(stepIndex = null) {
    const plan = this.currentPlan;
    if (!plan || !Array.isArray(plan.steps)) return false;
    const index = stepIndex ?? plan.currentStepIndex;
    const step = plan.steps[index];
    
    if (!step) return false;
    return (step.retryCount || 0) < (step.maxRetries || 2);
  }
  
  getProgress() {
    if (!this.currentPlan) return null;
    const steps = Array.isArray(this.currentPlan.steps) ? this.currentPlan.steps : [];
    
    const total = steps.length;
    const completed = steps.filter(s => s.status === 'completed').length;
    const failed = steps.filter(s => s.status === 'failed').length;
    const skipped = steps.filter(s => s.status === 'skipped').length;
    
    return {
      total,
      completed,
      failed,
      skipped,
      pending: total - completed - failed - skipped,
      percentage: total > 0 ? Math.round((completed / total) * 100) : 0,
      currentStep: (this.currentPlan.currentStepIndex || 0) + 1
    };
  }
  
  getPlan() {
    return this.currentPlan;
  }
  
  getSteps() {
    return this.currentPlan?.steps || [];
  }
  
  validateStep(step) {
    if (!step.tool) {
      return { valid: false, reason: 'Step must have a tool' };
    }
    
    for (const pattern of LEARNING_GUARDRAILS.forbiddenPatterns) {
      const argsStr = JSON.stringify(step.args || {}).toLowerCase();
      if (argsStr.includes(pattern.toLowerCase())) {
        return { valid: false, reason: `Forbidden pattern detected: ${pattern}` };
      }
    }
    
    return { valid: true };
  }
  
  toJSON() {
    return this.currentPlan;
  }
}

// Export singleton instance for state persistence
export const taskPlanner = new TaskPlanner();
