/**
 * Architect handlers.
 *
 * Two bugs fixed:
 *   1. `getArchitect(projectPath)` ignored its argument and handed out one process-wide
 *      singleton, so two projects shared (and overwrote) one blueprint.
 *   2. A `techStackPreference` was written into `architect.config.defaultTechStack`, which
 *      is shared state — the preference leaked into every later blueprint in the process.
 *
 * Instances are now keyed by resolved project path, and a tech-stack preference is
 * applied to a fresh per-project agent instead of mutating a shared config.
 */
import { ArchitectAgent } from '../agents/architect/index.js';
import { blueprintToSummary } from '../types/blueprint.js';
import { getWorkspaceRoot } from '../helpers/index.js';

const architects = new Map();

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Keys are resolved, so `./x` and `/root/x` share one architect — but only for that path. */
function keyOf(projectPath) {
  return getWorkspaceRoot(projectPath || process.cwd());
}

function createArchitect(techStack) {
  const config = { useLayeredAnalysis: true, autoSaveArchitectureDoc: true };
  if (Array.isArray(techStack) && techStack.length > 0) {
    // Private copy: never the shared default array.
    config.defaultTechStack = techStack.map(String);
  }
  return new ArchitectAgent(config);
}

function getArchitect(projectPath = null, techStack = null) {
  const key = keyOf(projectPath);
  const hasOverride = Array.isArray(techStack) && techStack.length > 0;

  if (hasOverride || !architects.has(key)) {
    // Override replaces only that project's agent, so the preference cannot leak.
    architects.set(key, createArchitect(techStack));
  }
  return architects.get(key);
}

function parseTechStack(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string' && value.trim() !== '') {
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return null;
}

async function summarizeOrNull(blueprint) {
  try {
    return blueprintToSummary(blueprint);
  } catch (error) {
    return null;
  }
}

export async function handleDesignSystem(args = {}) {
  const { projectPath, requirements: req, description, goal, techStackPreference } = args;
  const requirements = req || description || goal;

  if (!requirements || String(requirements).trim() === '') {
    return fail('Error: `requirements` is required (or `description` / `goal`).');
  }

  const key = keyOf(projectPath);
  const techStack = parseTechStack(techStackPreference);
  const architect = getArchitect(projectPath, techStack);

  let blueprint;
  try {
    blueprint = await architect.generateBlueprint(String(requirements), {
      projectPath: projectPath,
      // Honoured by ArchitectAgent for the layered path; the agent's own config covers the rest.
      ...(techStack ? { techStack } : {}),
    });
  } catch (error) {
    return fail(`❌ Architecture design failed: ${error.message}`);
  }

  if (!blueprint) {
    return fail('❌ The architect returned no blueprint.');
  }

  const summary = await summarizeOrNull(blueprint);
  const stackLine = summary
    ? summary.stack
    : Array.isArray(blueprint.tech_stack)
      ? blueprint.tech_stack.join(', ')
      : '(unknown)';

  const detail = summary
    ? `- Tech Stack: ${summary.stack}\n- Tables: ${summary.stats.tables}\n- API Endpoints: ${summary.stats.endpoints}\n` +
      `- Components: ${summary.stats.components}\n- Steps: ${summary.stats.steps}\n- Complexity: ${summary.complexity}`
    : `- Tech Stack: ${stackLine}\n(blueprint summary unavailable — the blueprint failed validation)`;

  return ok(
    `[Architect Agent - System Design]\n\n` +
      `✅ Blueprint created: ${blueprint.project_name || '(unnamed)'}\n` +
      `Project key: ${key}\n\n` +
      `📊 Summary:\n${detail}\n\n` +
      `${techStack ? `Requested tech stack applied to this project only: ${techStack.join(', ')}\n\n` : ''}` +
      `${projectPath ? `📄 ARCHITECTURE.md saved: ${projectPath}/ARCHITECTURE.md\n\n` : ''}` +
      `Blueprint JSON:\n\`\`\`json\n${JSON.stringify(blueprint, null, 2)}\n\`\`\``
  );
}

export async function handleAnalyzeArchitecture(args = {}) {
  const { projectPath } = args;

  if (!projectPath) {
    return fail('Error: `projectPath` is required.');
  }

  const architect = getArchitect(projectPath);

  const analysisPrompt = `Analyze the existing project structure: ${projectPath}

Determine:
1. Technologies in use
2. Architectural pattern
3. Folder structure
4. Improvement suggestions`;

  let blueprint;
  try {
    blueprint = await architect.generateBlueprint(analysisPrompt, { projectPath, isAnalysis: true });
  } catch (error) {
    return fail(`❌ Architecture analysis failed: ${error.message}`);
  }

  return ok(
    `[Architect Agent - Architecture Analysis]\n\n📂 Project: ${projectPath}\n\n${JSON.stringify(blueprint, null, 2)}`
  );
}

export async function handleGenerateBlueprint(args = {}) {
  const { requirements, projectName, techStack } = args;

  if (!requirements || String(requirements).trim() === '') {
    return fail('Error: `requirements` is required.');
  }

  const projectPath = args.projectPath || process.cwd();
  const stack = parseTechStack(techStack);
  const architect = getArchitect(projectPath, stack);

  const task = projectName ? `${projectName}: ${requirements}` : String(requirements);

  let blueprint;
  try {
    blueprint = await architect.generateBlueprint(task, {
      projectPath: args.projectPath,
      ...(stack ? { techStack: stack } : {}),
    });
  } catch (error) {
    return fail(`❌ Blueprint generation failed: ${error.message}`);
  }

  return ok(
    `[Architect Agent - Blueprint Generated]\n\n` +
      `${stack ? `Tech stack for this project: ${stack.join(', ')}\n\n` : ''}` +
      `\`\`\`json\n${JSON.stringify(blueprint, null, 2)}\n\`\`\``
  );
}

export async function handleVisualizeArchitecture(args = {}) {
  const { projectPath } = args;
  const architect = getArchitect(projectPath);
  const blueprint = architect.getBlueprint();

  if (!blueprint) {
    return fail(
      `No blueprint exists for ${keyOf(projectPath)}. Run design_system or generate_blueprint for this project first.` +
        (architects.size > 1 ? `\nProjects with a blueprint: ${[...architects.keys()].join(', ')}` : '')
    );
  }

  let saved = null;
  if (projectPath) {
    try {
      await architect.saveArchitectureDoc(blueprint, projectPath);
      saved = `${projectPath}/ARCHITECTURE.md`;
    } catch (error) {
      saved = `failed to save ARCHITECTURE.md: ${error.message}`;
    }
  }

  let markdown;
  try {
    markdown = architect.generateArchitectureMarkdown(blueprint);
  } catch (error) {
    return fail(`❌ Could not render the architecture document: ${error.message}`);
  }

  return ok(
    `[Architect Agent - Architecture Visualization]\n\n` +
      `${saved ? (saved.startsWith('failed') ? `⚠️ ${saved}\n` : `📄 ARCHITECTURE.md saved: ${saved}\n`) : ''}\n` +
      `${markdown}`
  );
}

export async function handleGetBlueprintSummary(args = {}) {
  const architect = getArchitect(args?.projectPath);
  const summary = architect.getBlueprintSummary();

  if (!summary) {
    const known = [...architects.keys()];
    return fail(
      `No active blueprint for ${keyOf(args?.projectPath)}. Run design_system first.` +
        (known.length ? `\nBlueprints exist for: ${known.join(', ')}` : '')
    );
  }

  return ok(
    `[Blueprint Summary]\n\n📋 Project: ${summary.name}\n🔧 Stack: ${summary.stack}\n📊 Statistics:\n` +
      `  - Tables: ${summary.tables}\n  - Endpoints: ${summary.endpoints}\n` +
      `  - Components: ${summary.components}\n  - Steps: ${summary.steps}`
  );
}

export const architectHandlers = {
  design_system: handleDesignSystem,
  analyze_architecture: handleAnalyzeArchitecture,
  generate_blueprint: handleGenerateBlueprint,
  visualize_architecture: handleVisualizeArchitecture,
  get_blueprint_summary: handleGetBlueprintSummary,
};
