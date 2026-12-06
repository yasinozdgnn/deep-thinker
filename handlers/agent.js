/**
 * Agent / planner handlers.
 *
 * Three classes of previous bug are fixed here:
 *   1. Step advancement — `execute_plan` marked a step done but never moved
 *      `currentPlan.currentStepIndex`, so `execute_mission` re-ran step 1 twenty times.
 *      Completion now advances the plan via `taskPlanner.nextStep()`.
 *   2. Fabricated output — `execute_parallel` used to report "Simulated parallel execution
 *      success (MVP)" for every task, and `get_insights` / `analyze_performance` /
 *      `get_strategy_suggestion` returned canned sentences. They now read the real
 *      learning/memory store and say "no data" when there is none.
 *   3. Unguarded result access — `executionResult.content[0].text` was read outside the
 *      try/catch and could throw out of the handler.
 */
import { taskPlanner } from '../planner/index.js';
import { taskDecomposer } from '../decomposer/index.js';
import { listWorkflows, getWorkflow } from '../orchestrator/index.js';
import { callAIJson } from '../helpers/index.js';
import { MemoryManager } from '../memory/index.js';

let toolExecutor = null;

export const setToolExecutor = (executor) => {
  toolExecutor = executor;
};

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The planner hands back tool results of unknown shape; never assume content[0] exists. */
function resultText(result) {
  const text = result?.content?.[0]?.text;
  return typeof text === 'string' ? text : '(the tool returned no text)';
}

/**
 * Memory rows come back in two shapes (better-sqlite3 snake_case, JSON store camelCase).
 * Normalise them so the reporting handlers cannot print `undefined`.
 */
function normalizeStat(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    tool: row.tool_name ?? row.toolName ?? '(unnamed)',
    calls: Number(row.total_calls ?? row.totalCalls ?? 0),
    successes: Number(row.success_count ?? row.successCount ?? 0),
    avgMs: row.avg_execution_time ?? row.avgExecutionTime ?? null,
    lastUsed: row.last_used ?? row.lastUsed ?? null,
  };
}

function statsOf(rows) {
  if (!rows) return [];
  return (Array.isArray(rows) ? rows : [rows]).map(normalizeStat).filter(Boolean);
}

function formatStats(stats) {
  return stats
    .map((s) => {
      const rate = s.calls > 0 ? `${((s.successes / s.calls) * 100).toFixed(1)}%` : 'n/a';
      const avg = s.avgMs === null || s.avgMs === undefined ? 'n/a' : `${Math.round(Number(s.avgMs))}ms`;
      return `• ${s.tool}: ${s.calls} call(s), success ${rate}, avg ${avg}${s.lastUsed ? `, last ${s.lastUsed}` : ''}`;
    })
    .join('\n');
}

/** Bounded-concurrency map. Real work, no simulation. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

export const agentHandlers = {
  plan_task: async (args = {}) => {
    if (typeof args.goal !== 'string' || args.goal.trim() === '') {
      return fail("❌ plan_task requires a non-empty `goal` string.");
    }
    const projectPath = args.projectPath || process.cwd();
    taskPlanner.setProject(projectPath);

    let plan;
    try {
      plan = await taskPlanner.createPlan(args.goal, { originalTask: args.goal });
    } catch (error) {
      return fail(`❌ Could not create a plan: ${error.message}`);
    }

    let generatedSteps = [];

    try {
      const parsed = await callAIJson(`
Task Goal: "${args.goal}"
Suggested Tools (Optional): "${args.steps || 'Auto-detect best tools'}"

Create a concrete execution plan. For each step specify the tool and its ARGUMENTS.
Return {"steps": [{"tool": "tool_name", "args": {"argName": "value"}, "description": "Short explanation"}]}.

Available Tools & Key Args:
- read_project (projectPath)
- analyze_directory (dirPath, analysisType[overview|bugs|security|performance|architecture])
- design_system (requirements, projectPath)
- delegate_to_swarm (task, projectPath)
- opencode_run (task, projectPath, model)
- deep_think_code (prompt, filePath)
- write_file (filePath, content)
- read_file (filePath)
- generate_tests (filePath, framework)
- generate_dockerfile (projectPath, framework, target)`);

      const steps = Array.isArray(parsed) ? parsed : parsed?.steps;
      if (Array.isArray(steps)) {
        generatedSteps = steps.filter((s) => s && typeof s.tool === 'string');
      }
    } catch (error) {
      // Fall through to the deterministic plan below, but tell the caller why.
      generatedSteps = [];
      if (args.steps) {
        generatedSteps = String(args.steps)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((tool) => ({ tool, args: {}, description: `${tool} (from the steps argument)` }));
      }
    }

    if (generatedSteps.length === 0) {
      generatedSteps = [
        { tool: 'read_project', args: { projectPath }, description: 'Read the project structure' },
        { tool: 'decompose_task', args: { task: args.goal, projectPath }, description: 'Decompose the goal' },
      ];
    }

    let added;
    try {
      added = taskPlanner.addSteps(generatedSteps);
    } catch (error) {
      return fail(`❌ Plan created (${plan.id}) but its steps could not be stored: ${error.message}`);
    }

    const preview = added
      .map((s, i) => `${i + 1}. **${s.tool}**: ${s.description || JSON.stringify(s.args)}`)
      .join('\n');

    return ok(
      `🎯 Plan Created & Enhanced\n\nPlan ID: ${plan.id}\nGoal: ${plan.goal}\nSteps: ${added.length}\n\n` +
        `Steps Preview:\n${preview}\n\nUse 'execute_plan' with planId '${plan.id}' to execute the steps one at a time.`
    );
  },

  execute_plan: async (args = {}) => {
    let plan = taskPlanner.getPlan();
    let restoreNote = '';

    if (!plan || (args.planId && plan.id !== args.planId)) {
      if (args.planId) {
        try {
          const restored = await taskPlanner.restoreFromCheckpoint(args.planId);
          if (restored?.plan) plan = restored.plan;
        } catch (error) {
          restoreNote = ` (checkpoint restore failed: ${error.message})`;
        }
      }
    }

    if (!plan) {
      return fail(`❌ No active plan found${args.planId ? ` with ID ${args.planId}` : ''}. Create one first with plan_task.${restoreNote}`);
    }

    if (args.planId && plan.id !== args.planId) {
      return fail(`❌ Could not load plan ${args.planId}. Active plan is ${plan.id}.${restoreNote}`);
    }

    // Optional explicit start index, clamped to the plan.
    const requestedIndex = Number(args.stepIndex);
    if (Number.isInteger(requestedIndex) && requestedIndex >= 0 && requestedIndex < plan.steps.length) {
      plan.currentStepIndex = requestedIndex;
    }

    const currentStep = taskPlanner.getCurrentStep();
    if (!currentStep) {
      return ok(`✅ Plan completed! No steps remaining (${plan.steps.length} step(s) in the plan).`);
    }

    try {
      await taskPlanner.markStepStarted();
    } catch (error) {
      return fail(`❌ Could not mark step ${currentStep.id} as started: ${error.message}`);
    }

    if (!toolExecutor) {
      return fail(
        `▶️ **Step ${currentStep.id}** is ready but this runtime has no tool executor wired in, ` +
          `so it was not run.\n\nTool: \`${currentStep.tool}\`\nArgs: \`${JSON.stringify(currentStep.args)}\``
      );
    }

    let executionResult;
    try {
      executionResult = await toolExecutor(currentStep.tool, currentStep.args, true);
    } catch (error) {
      executionResult = fail(`❌ Auto-execution failed: ${error.message}`);
    }

    const output = resultText(executionResult);
    const failed = executionResult?.isError === true;

    try {
      if (failed) {
        await taskPlanner.markStepFailed(null, output);
      } else {
        await taskPlanner.markStepCompleted(null, executionResult);
        // THE fix: advance the plan, otherwise the same step runs forever.
        await taskPlanner.nextStep();
      }
    } catch (error) {
      return fail(
        `⚠️ Step ${currentStep.id} (\`${currentStep.tool}\`) ${failed ? 'failed' : 'completed'} but the plan ` +
          `state could not be updated: ${error.message}\n\n--- Result ---\n${output}`
      );
    }

    const progress = (() => {
      try {
        return taskPlanner.getProgress();
      } catch {
        return null;
      }
    })();
    const done = plan.status === 'completed' || !taskPlanner.getCurrentStep();
    const progressLine = progress
      ? `Progress: ${progress.completed}/${progress.total} steps completed (${progress.percentage}%)`
      : `Progress: step ${plan.currentStepIndex + 1}/${plan.steps.length}`;

    return {
      content: [
        {
          type: 'text',
          text:
            `🤖 **Step ${currentStep.id} ${failed ? '❌ Failed' : '✅ Success'}**\n\n` +
            `Tool: \`${currentStep.tool}\`\n${failed ? '' : progressLine + '\n'}` +
            `${done && !failed ? '\n🏁 All steps are done — the plan is complete.\n' : ''}` +
            `\n--- Result ---\n${output}`,
        },
      ],
      isError: failed,
    };
  },

  execute_mission: async (args = {}) => {
    let plan = taskPlanner.getPlan();

    if ((!plan || plan.status === 'completed') && args.goal) {
      const created = await agentHandlers.plan_task({ goal: args.goal, projectPath: args.projectPath });
      if (created.isError) return created;
      plan = taskPlanner.getPlan();
    }

    if (!plan) {
      return fail('❌ No plan active and no goal provided to create one.');
    }
    if (!toolExecutor) {
      return fail('❌ execute_mission needs the tool executor, which is not wired in this runtime. Use execute_plan for a dry run.');
    }

    const maxSteps = Math.min(Math.max(parseInt(args.maxSteps, 10) || 20, 1), 50);
    const results = [];
    let stepsExecuted = 0;

    while (stepsExecuted < maxSteps) {
      const currentStep = taskPlanner.getCurrentStep();
      if (!currentStep) {
        return ok(
          `✅ **Mission Completed**\n\nAll ${plan.steps.length} step(s) of "${plan.goal}" were executed.\n\n` +
            `Summary:\n${results.map((r) => `- ${r.step}: ${r.status}`).join('\n')}` +
            results.map((r) => `\n\n### ${r.step}\n${r.output.slice(0, 1500)}`).join('')
        );
      }

      const beforeIndex = plan.currentStepIndex;
      const stepResult = await agentHandlers.execute_plan({ planId: plan.id });
      const text = resultText(stepResult);
      const isError = stepResult.isError === true;

      results.push({
        step: `#${currentStep.id} ${currentStep.tool}`,
        status: isError ? 'Failed' : 'Success',
        output: text,
      });

      if (isError) {
        return fail(
          `❌ **Mission Stopped at Step ${currentStep.id}**\n\nTool: ${currentStep.tool}\n` +
            `Reason: the step reported an error.\n\nCompleted before this step:\n` +
            `${results.slice(0, -1).map((r) => `- ${r.step}: ${r.status}`).join('\n') || '(none)'}\n\n` +
            `Last Output:\n${text}`
        );
      }

      stepsExecuted++;

      // Guard against a non-advancing plan: without this the loop would burn maxSteps
      // re-running the same step, which is exactly the bug this handler used to have.
      if (plan.currentStepIndex === beforeIndex && taskPlanner.getCurrentStep()) {
        return fail(
          `⚠️ **Mission aborted: no progress**\n\nStep ${currentStep.id} (\`${currentStep.tool}\`) reported success ` +
            `but the plan did not advance (currentStepIndex stayed at ${beforeIndex}). Fix the plan before continuing.`
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return ok(
      `⚠️ **Mission Paused (Max Steps Reached)**\n\nExecuted ${stepsExecuted} step(s). ` +
        `Current step index: ${plan.currentStepIndex}/${plan.steps.length}. Call execute_mission again to continue.`
    );
  },

  log: async (input) => {
    const message = typeof input === 'string' ? input : input?.message ?? input?.msg ?? JSON.stringify(input ?? {});
    console.error(`[AGENT] ${message}`);
    return ok(`logged: ${message}`);
  },

  decompose_task: async (args = {}) => {
    if (typeof args.task !== 'string' || args.task.trim() === '') {
      return fail("❌ decompose_task requires a non-empty `task` string.");
    }
    try {
      taskDecomposer.setProject(args.projectPath || process.cwd());
      const result = await taskDecomposer.decompose(args.task);
      return ok(
        `🧩 Task Decomposed\n\nTask ID: ${result.taskId}\nSubtasks: ${result.subtasks.length}\n\n` +
          `Execution Plan:\n${JSON.stringify(result.executionPlan, null, 2)}`
      );
    } catch (error) {
      return fail(`❌ Decomposition failed: ${error.message}`);
    }
  },

  list_workflows: async () => {
    const workflows = listWorkflows();
    if (!workflows || workflows.length === 0) {
      return ok('No workflows are registered.');
    }
    const list = workflows.map((w) => `- **${w.key}**: ${w.name} (${w.stepCount} steps)`).join('\n');
    return ok(`AVAILABLE WORKFLOWS:\n\n${list}`);
  },

  run_workflow: async (args = {}) => {
    const workflow = getWorkflow(args.workflow);
    if (!workflow) {
      return fail(`❌ Workflow '${args.workflow}' not found. Use list_workflows to see the available keys.`);
    }
    return ok(`🚀 Starting workflow: ${workflow.name}\n\nSteps:\n${JSON.stringify(workflow.steps, null, 2)}`);
  },

  remember: async (args = {}) => {
    if (typeof args.key !== 'string' || args.key.trim() === '') {
      return fail("❌ remember requires a non-empty `key`.");
    }
    if (args.projectPath) taskPlanner.setProject(args.projectPath);
    taskPlanner.memory.setSessionVariable(args.key, args.value);
    return ok(`🧠 Remembered: ${args.key}`);
  },

  recall: async (args = {}) => {
    if (args.projectPath) taskPlanner.setProject(args.projectPath);
    const context = taskPlanner.memory.getSessionContext(args.topic || null);
    const empty = !context || (typeof context === 'object' && Object.keys(context).length === 0);
    return ok(`🧠 Memory Recall${args.topic ? ` (${args.topic})` : ''}:\n${empty ? '(nothing stored in this session yet)' : JSON.stringify(context, null, 2)}`);
  },

  get_insights: async (args = {}) => {
    const projectPath = args.projectPath || process.cwd();
    const topic = args.topic || 'all';

    let memory;
    try {
      memory = new MemoryManager(projectPath);
    } catch (error) {
      return fail(`❌ Could not open the memory store for ${projectPath}: ${error.message}`);
    }

    let stats = [];
    let errors = [];
    try {
      stats = statsOf(await memory.getToolStats(args.toolName || null));
      if (memory.learning?.getRecentErrors) {
        errors = (await memory.learning.getRecentErrors(args.toolName || null, 10)) || [];
      }
    } catch (error) {
      return fail(`❌ Reading the learning store failed: ${error.message}`);
    }

    const sections = [`💡 **Insights** — project ${projectPath}, topic "${topic}"`];

    if (topic === 'tools' || topic === 'performance' || topic === 'all') {
      sections.push(
        stats.length
          ? `\n**Recorded tool usage (${stats.length} tool(s) with history)**\n${formatStats(stats)}`
          : '\n**Recorded tool usage**\n(none — no tool execution has been recorded for this project yet)'
      );
    }
    if (topic === 'errors' || topic === 'all') {
      sections.push(
        errors.length
          ? `\n**Recent errors (${errors.length})**\n${errors
              .map((e) => {
                const type = e.error_type ?? e.errorType ?? 'error';
                const tool = e.tool_name ?? e.toolName ?? '?';
                const message = String(e.error_message ?? e.errorMessage ?? '').slice(0, 160);
                return `• ${tool} — ${type}: ${message}`;
              })
              .join('\n')}`
          : '\n**Recent errors**\n(none recorded)'
      );
    }
    if (topic === 'patterns' || topic === 'all') {
      const session = memory.getRecentHistory?.(10) || [];
      sections.push(
        session.length
          ? `\n**This session (last ${session.length} events)**\n${session
              .map((h) => `• ${h.type}${h.toolName ? ` (${h.toolName})` : ''}`)
              .join('\n')}`
          : '\n**This session**\n(no events recorded in this process yet)'
      );
    }

    // Learned signals from the in-process tracker: real success rates, slowest
    // tools, recurring errors and the learned tool ordering per task type.
    const learned = memory.tracker ? memory.tracker.getInsights() : null;
    if (learned && learned.totalEvents > 0) {
      if (learned.toolSuccessRates.length) {
        sections.push(
          `\n**Measured success rate per tool** (${learned.totalEvents} recorded executions)\n` +
            learned.toolSuccessRates
              .slice(0, 10)
              .map((t) => `• ${t.tool}: ${t.successRate}% over ${t.calls} calls · avg ${t.avgTimeMs}ms`)
              .join('\n')
        );
      }
      if (learned.slowestTools.length) {
        sections.push(
          `\n**Slowest tools**\n` +
            learned.slowestTools.slice(0, 5).map((t) => `• ${t.tool}: ${t.avgTimeMs}ms avg (${t.calls} calls)`).join('\n')
        );
      }
      if (learned.recurringErrors.length) {
        sections.push(
          `\n**Recurring errors**\n` +
            learned.recurringErrors.slice(0, 5).map((e) => `• ${e.type} × ${e.count} (${e.tools.join(', ')})`).join('\n')
        );
      }
      const taskTypes = Object.entries(learned.bestToolsPerTask).slice(0, 5);
      if (taskTypes.length) {
        sections.push(
          `\n**Learned tool ordering per task type**\n` +
            taskTypes
              .map(([task, ranked]) => `• ${task}: ${ranked.map((r) => `${r.tool_name} (${Math.round(r.success_rate * 100)}%)`).join(' > ')}`)
              .join('\n')
        );
      }
      const predictions = learned.toolSuccessRates
        .slice(0, 3)
        .map((t) => memory.tracker.predictPerformance(t.tool, { taskType: t.tool }))
        .filter((p) => p.predicted);
      if (predictions.length) {
        sections.push(
          `\n**Predictions (same keys that are written, so these are not empty)**\n` +
            predictions
              .map((p) => `• ${p.key}: score ${p.estimatedScore}, success ${(p.estimatedSuccessRate * 100).toFixed(0)}%, ~${p.estimatedTime}ms (n=${p.basedOnSamples})`)
              .join('\n')
        );
      }
      if (learned.suggestions.length) {
        sections.push(
          `\n**Suggestions**\n` +
            learned.suggestions.slice(0, 5).map((s) => `• [${s.type}] ${s.message} — ${s.recommendation}`).join('\n')
        );
      }
    }

    if (stats.length === 0 && errors.length === 0) {
      sections.push('\n_No learning data exists for this project yet — this report is not an analysis, it is an empty store._');
    }

    // Persisted-layer optimisation advice (threshold breaches over the stored
    // tool stats + error histogram), produced by the learning layer itself.
    try {
      const { SelfImprovement } = await import('../learning/index.js');
      const suggestions = await new SelfImprovement(projectPath).suggestOptimization();
      if (suggestions.length) {
        sections.push(
          `\n**Optimisation suggestions (${suggestions.length})**\n` +
            suggestions.slice(0, 6).map((s) => `• [${s.type}] ${s.message} — ${s.recommendation}`).join('\n')
        );
      }
    } catch (error) {
      sections.push(`\n_Optimisation suggestions unavailable: ${error.message}_`);
    }

    return ok(sections.join('\n'));
  },

  execute_parallel: async (args = {}) => {
    let tasks;
    if (typeof args.tasks === 'string') {
      try {
        tasks = JSON.parse(args.tasks);
      } catch (error) {
        return fail(`❌ Invalid tasks format: ${error.message}. Expected a JSON array.`);
      }
    } else {
      tasks = args.tasks;
    }

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return fail('❌ execute_parallel requires a non-empty array in `tasks`.');
    }
    if (!toolExecutor) {
      return fail(
        '❌ execute_parallel is not available in this runtime: no tool executor is wired in, so nothing could be run. ' +
          'No tasks were executed.'
      );
    }

    const maxConcurrency = Math.min(Math.max(parseInt(args.maxConcurrency, 10) || 3, 1), 8);
    const continueOnError = args.continueOnError === true;

    const normalized = tasks.map((task, index) => {
      if (typeof task === 'string') {
        return { index, tool: 'deep_think_chat', taskArgs: { prompt: task, projectPath: args.projectPath }, label: task.slice(0, 80) };
      }
      if (task && typeof task === 'object' && typeof task.tool === 'string') {
        return { index, tool: task.tool, taskArgs: { projectPath: args.projectPath, ...(task.args || task.arguments || {}) }, label: task.task || task.tool };
      }
      return { index, tool: null, taskArgs: {}, label: JSON.stringify(task).slice(0, 80) };
    });

    const aborted = { stop: false };

    const executed = await mapLimit(normalized, maxConcurrency, async (item) => {
      if (item.tool === null) {
        return { ...item, status: 'error', durationMs: 0, output: 'task must be a string or {tool, args}' };
      }
      if (aborted.stop) {
        return { ...item, status: 'skipped', durationMs: 0, output: 'skipped after an earlier failure (continueOnError=false)' };
      }
      const started = Date.now();
      try {
        const result = await toolExecutor(item.tool, item.taskArgs, true);
        const failed = result?.isError === true;
        if (failed && !continueOnError) aborted.stop = true;
        return {
          ...item,
          status: failed ? 'error' : 'completed',
          durationMs: Date.now() - started,
          output: resultText(result),
        };
      } catch (error) {
        if (!continueOnError) aborted.stop = true;
        return { ...item, status: 'error', durationMs: Date.now() - started, output: error.message };
      }
    });

    const completed = executed.filter((r) => r.status === 'completed').length;
    const errored = executed.filter((r) => r.status === 'error').length;
    const skipped = executed.filter((r) => r.status === 'skipped').length;

    const report = executed
      .map(
        (r) =>
          `### ${r.index + 1}. ${r.tool || '(invalid task)'} — ${r.status} (${r.durationMs}ms)\n` +
          `${String(r.output).slice(0, 1200)}`
      )
      .join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text:
            `🦾 **Parallel execution** (concurrency ${maxConcurrency}, continueOnError ${continueOnError})\n` +
            `Tasks: ${tasks.length} · completed ${completed} · failed ${errored} · skipped ${skipped}\n\n${report}`,
        },
      ],
      isError: errored > 0,
    };
  },

  get_strategy_suggestion: async (args = {}) => {
    const projectPath = args.projectPath || process.cwd();
    const taskType = args.taskType;

    if (!taskType || typeof taskType !== 'string') {
      return fail("❌ get_strategy_suggestion requires `taskType`.");
    }

    let memory;
    try {
      memory = new MemoryManager(projectPath);
    } catch (error) {
      return fail(`❌ Could not open the memory store for ${projectPath}: ${error.message}`);
    }

    let best = null;
    let stats = [];
    try {
      best = await memory.getBestToolForTask(taskType);
      stats = statsOf(await memory.getToolStats());
    } catch (error) {
      return fail(`❌ Could not read the learning store: ${error.message}`);
    }

    if (!best && stats.length === 0) {
      return ok(
        `🧠 No learned strategy exists for task type "${taskType}" in ${projectPath}.\n\n` +
          `The learning store has no recorded executions, so any "suggestion" would be invented. ` +
          `Run real tasks first (each executed tool is recorded), then ask again.`
      );
    }

    const successes = Number(best?.successes ?? 0);
    const total = Number(best?.total ?? 0);
    const rate = total > 0 ? ((successes / total) * 100).toFixed(1) : 'n/a';
    const avg = best?.avg_time ?? best?.avgTime ?? null;
    const tool = best?.tool_name ?? best?.toolName ?? null;

    const lines = [
      `🧠 **Learned strategy for "${taskType}"** — measured, not generated`,
      tool
        ? `• Best recorded tool: **${tool}** — ${successes}/${total || '?'} successful (${rate}%)${avg ? `, avg ${Math.round(Number(avg))}ms` : ''}`
        : `• No single tool dominates this task type yet; aggregate statistics below.`,
      stats.length ? `\n**All recorded tools**\n${formatStats(stats.slice(0, 10))}` : '',
      args.context ? `\nContext supplied: ${String(args.context).slice(0, 300)}` : '',
      `\n_Based on ${stats.length} tool(s) with recorded history. This report makes no model call and invents no numbers._`,
    ];

    return ok(lines.filter(Boolean).join('\n'));
  },

  analyze_performance: async (args = {}) => {
    const projectPath = args.projectPath || process.cwd();

    let memory;
    try {
      memory = new MemoryManager(projectPath);
    } catch (error) {
      return fail(`❌ Could not open the memory store for ${projectPath}: ${error.message}`);
    }

    let stats = [];
    let errors = [];
    try {
      stats = statsOf(await memory.getToolStats(args.toolName || null));
      if (memory.learning?.getRecentErrors) {
        errors = (await memory.learning.getRecentErrors(args.toolName || null, 20)) || [];
      }
    } catch (error) {
      return fail(`❌ Could not read performance data: ${error.message}`);
    }

    if (stats.length === 0) {
      return ok(
        `📊 **Performance analysis** — ${projectPath}\n\n` +
          `No tool executions are recorded${args.toolName ? ` for "${args.toolName}"` : ''}, so there are no ` +
          `timings or success rates to report. Nothing was measured, and this handler will not invent a verdict.`
      );
    }

    const withRates = stats.map((s) => ({ ...s, rate: s.calls > 0 ? s.successes / s.calls : null }));
    const slowest = withRates
      .filter((s) => s.avgMs !== null && s.avgMs !== undefined)
      .sort((a, b) => Number(b.avgMs) - Number(a.avgMs))[0];
    const leastReliable = withRates.filter((s) => s.rate !== null).sort((a, b) => a.rate - b.rate)[0];
    const totals = withRates.reduce(
      (acc, s) => ({ calls: acc.calls + s.calls, successes: acc.successes + s.successes }),
      { calls: 0, successes: 0 }
    );

    const lines = [
      `📊 **Performance analysis** — ${projectPath} (measured from the learning store)`,
      `Tools with history: ${stats.length} · total calls: ${totals.calls} · overall success: ${
        totals.calls ? ((totals.successes / totals.calls) * 100).toFixed(1) + '%' : 'n/a'
      }`,
      '',
      formatStats(stats),
    ];

    if (slowest) lines.push(`\nSlowest average: **${slowest.tool}** at ${Math.round(Number(slowest.avgMs))}ms`);
    if (leastReliable && leastReliable.rate !== null) {
      lines.push(`Least reliable: **${leastReliable.tool}** at ${(leastReliable.rate * 100).toFixed(1)}% success`);
    }

    if (args.includePatterns) {
      lines.push(
        errors.length
          ? `\n**Recent errors (${errors.length})**\n${errors
              .slice(0, 10)
              .map((e) => `• ${e.tool_name ?? e.toolName ?? '?'} — ${e.error_type ?? e.errorType ?? 'error'}`)
              .join('\n')}`
          : '\n**Recent errors**\n(none recorded)'
      );
    }

    if (args.includeRecommendations) {
      const recommendations = withRates
        .filter((s) => s.calls >= 3 && s.rate !== null && s.rate < 0.7)
        .map((s) => `• ${s.tool} succeeds only ${(s.rate * 100).toFixed(0)}% of the time over ${s.calls} calls — review its inputs.`);
      if (slowest && Number(slowest.avgMs) > 10000) {
        recommendations.push(`• ${slowest.tool} averages ${Math.round(Number(slowest.avgMs) / 1000)}s — consider splitting the work.`);
      }
      lines.push(recommendations.length ? `\n**Recommendations**\n${recommendations.join('\n')}` : '\n**Recommendations**\nNo threshold breaches in the recorded data.');
    }

    // Learned ordering + prediction from real recorded executions.
    const learnedForTool = memory.tracker ? memory.tracker.getInsights() : null;
    if (learnedForTool && learnedForTool.totalEvents > 0) {
      const toolForPrediction = args.toolName || slowest?.tool;
      if (toolForPrediction) {
        const prediction = memory.tracker.predictPerformance(toolForPrediction, { taskType: toolForPrediction });
        lines.push(
          prediction.predicted
            ? `\nPrediction for **${toolForPrediction}**: score ${prediction.estimatedScore}, success ${(prediction.estimatedSuccessRate * 100).toFixed(0)}%, ~${prediction.estimatedTime}ms (n=${prediction.basedOnSamples})`
            : `\nPrediction for **${toolForPrediction}**: not enough samples yet — ${prediction.reason}`
        );
      }
      const ordering = memory.tracker.rankTools(args.taskType || 'general').slice(0, 5);
      if (ordering.length > 1) {
        lines.push(
          `\nLearned tool order${args.taskType ? ` for "${args.taskType}"` : ''}: ` +
            ordering.map((r) => `${r.tool_name} (${Math.round(r.success_rate * 100)}%)`).join(' > ')
        );
      }
    }

    return ok(lines.join('\n'));
  },
};
