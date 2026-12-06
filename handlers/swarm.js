import { SwarmOrchestrator } from '../agents/swarm/orchestrator.js';

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

export const swarmHandlers = {
  delegate_to_swarm: async (args = {}) => {
    const task = args?.task;
    if (typeof task !== 'string' || task.trim() === '') {
      return fail('❌ delegate_to_swarm requires a non-empty `task`.');
    }

    const projectPath = args.projectPath || process.cwd();

    let result;
    try {
      const orchestrator = new SwarmOrchestrator(projectPath);
      result = await orchestrator.runSwarm(task);
    } catch (error) {
      return fail(`❌ Swarm execution failed on ${projectPath}: ${error.message}`);
    }

    if (!result || typeof result !== 'object') {
      return fail(`❌ Swarm returned no usable result for ${projectPath}.`);
    }

    const codeFiles = Array.isArray(result.codeFiles) ? result.codeFiles : [];
    const fileList = codeFiles.length
      ? codeFiles.map((f) => `- 📄 ${f?.fileName ?? f?.path ?? '(unnamed)'}`).join('\n')
      : '- No files were generated.';

    const projectInfo = result.blueprint
      ? `- **Project:** ${result.blueprint.project_name || 'N/A'}\n- **Stack:** ${
          Array.isArray(result.blueprint.tech_stack) ? result.blueprint.tech_stack.join(', ') : 'N/A'
        }`
      : '- Architecture unavailable.';

    // Report what actually exists instead of asserting success unconditionally.
    const status = codeFiles.length
      ? `✅ Swarm produced ${codeFiles.length} file(s). Verify their contents before relying on them.`
      : '⚠️ The swarm produced no code files — treat this run as unfinished.';

    return {
      content: [
        {
          type: 'text',
          text:
            `🐝 **Swarm Autonomous Execution Report**\n\n` +
            `### 🏗️ Architect's Design\n${projectInfo}\n\n` +
            `### 👨‍💻 Implementation Details\n${fileList}\n\n` +
            `### 🏁 Final Status\n${status}`,
        },
      ],
      isError: codeFiles.length === 0,
    };
  },
};
