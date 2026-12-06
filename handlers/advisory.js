/**
 * Advisory handlers: architecture_review, tech_stack_migration, scaling_strategy,
 * cost_optimization.
 *
 * All four were declared in tools/project.js with no implementation. They live here rather
 * than in handlers/project.js because that file owns the scaffolder.
 *
 * Where a project path is available the report is grounded in measurements taken from the
 * repository (file counts per area, largest modules, declared dependencies). Where no data
 * can be measured — cloud bills, runtime load — the output says so instead of inventing it.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ok, fail, requireString, optionalString, projectSnapshot, ask } from './_util.js';

const AREA_HINTS = [
  { area: 'routes/controllers', re: /(route|controller|endpoint|api|handler)/i },
  { area: 'services/domain', re: /(service|domain|usecase|business|core)/i },
  { area: 'data/models', re: /(model|schema|migration|repository|db|database|entity)/i },
  { area: 'ui/components', re: /(component|view|page|screen|ui|layout)/i },
  { area: 'tests', re: /(test|spec|__tests__|e2e)/i },
  { area: 'infra/ops', re: /(docker|k8s|kubernetes|terraform|helm|deploy|ci|workflow|\.github)/i },
];

/** Measurements that need no model. */
async function measureProject(snapshot) {
  const byExt = {};
  const byTopDir = {};
  for (const file of snapshot.files) {
    const ext = path.extname(file) || '(none)';
    byExt[ext] = (byExt[ext] || 0) + 1;
    const top = file.includes('/') ? file.split('/')[0] : '(root)';
    byTopDir[top] = (byTopDir[top] || 0) + 1;
  }

  const areas = AREA_HINTS.map((hint) => ({
    area: hint.area,
    count: snapshot.files.filter((f) => hint.re.test(f)).length,
  })).filter((a) => a.count > 0);

  // Largest modules by real byte size (bounded so a huge repo stays cheap).
  const sizes = [];
  for (const file of snapshot.files.slice(0, 300)) {
    try {
      const stat = await fs.stat(path.join(snapshot.root, file));
      sizes.push({ file, bytes: stat.size });
    } catch {
      // Vanished between listing and stat: ignore.
    }
  }
  sizes.sort((a, b) => b.bytes - a.bytes);

  const presetAreas = areas.map((a) => a.area);
  const missingLayers = ['tests', 'infra/ops'].filter((layer) => !presetAreas.includes(layer));

  return { byExt, byTopDir, areas, largest: sizes.slice(0, 8), missingLayers };
}

function topEntries(map, limit = 8) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, value]) => `${key}: ${value}`)
    .join(', ');
}

export const advisoryHandlers = {
  architecture_review: async (args = {}) => {
    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;
    const reviewType = optionalString(args, 'reviewType', 'all');

    const snapshot = await projectSnapshot(projectPath.value, { maxEntries: 2000 });
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);
    if (snapshot.files.length === 0) {
      return fail(`❌ ${snapshot.root} contains no readable files. A review of an empty tree would be invented.`);
    }

    const measured = await measureProject(snapshot);

    const answer = await ask(
      `Review this codebase architecture (focus: ${reviewType}).

Use ONLY the measurements and file list below. For each problem you raise, name the files or directories that evidence it.

Report: (1) strengths supported by the evidence, (2) concrete problems with file references, (3) three prioritised improvements, (4) what you could not assess because the data is missing. Keep it under 40 lines.

Measured facts:
${snapshot.contextText}

Files per top-level directory: ${topEntries(measured.byTopDir)}
Files per extension: ${topEntries(measured.byExt)}
Areas found by name: ${measured.areas.map((a) => `${a.area} (${a.count})`).join(', ') || '(none)'}
Layers not present by name: ${measured.missingLayers.join(', ') || '(none missing)'}
Largest modules by size: ${measured.largest.map((l) => `${l.file} (${Math.round(l.bytes / 1024)} KB)`).join(', ') || '(none measured)'}`,
      'Architecture review'
    );

    return ok(
      `🏛️ **Architecture review** (${reviewType})\n\n` +
        `Project: ${snapshot.root}\nFiles scanned: ${snapshot.files.length}\n` +
        `Stack signals: ${snapshot.stack.signals.join(', ') || '(none detected)'}\n` +
        `Declared dependencies: ${snapshot.stack.dependencyCount} runtime / ${snapshot.stack.devDependencyCount} dev\n\n` +
        `**Measurements (no model involved)**\n` +
        `• Files per top-level directory: ${topEntries(measured.byTopDir)}\n` +
        `• Files per extension: ${topEntries(measured.byExt)}\n` +
        `• Areas matched by path name: ${measured.areas.map((a) => `${a.area}(${a.count})`).join(', ') || '(none)'}\n` +
        `• Layers with no matching path: ${measured.missingLayers.join(', ') || '(none)'}\n` +
        `• Largest modules: ${measured.largest.map((l) => `${l.file} (${Math.round(l.bytes / 1024)} KB)`).join(', ') || '(none measured)'}\n\n` +
        (answer.ok ? `**Model review**\n${answer.text}` : `⚠️ ${answer.error}`) +
        `\n\n_Static review: nothing was built, profiled or executed._`
    );
  },

  tech_stack_migration: async (args = {}) => {
    const currentStack = requireString(args, 'currentStack', 'currentStack');
    if (!currentStack.ok) return currentStack.result;
    const targetStack = requireString(args, 'targetStack', 'targetStack');
    if (!targetStack.ok) return targetStack.result;
    const projectType = optionalString(args, 'projectType', 'fullstack');
    const projectPath = optionalString(args, 'projectPath', '') || process.cwd();

    const snapshot = await projectSnapshot(projectPath);
    const hasProjectContext = snapshot.ok && snapshot.files.length > 0;

    const answer = await ask(
      `Plan a migration from "${currentStack.value}" to "${targetStack.value}" for this ${projectType} project.

Provide: (1) a risk-ordered phase plan with what is shippable at the end of each phase, (2) the specific compatibility traps between these two stacks, (3) what can be migrated mechanically vs. needs a rewrite, (4) a rollback strategy, (5) how to prove each phase is safe.

${hasProjectContext ? `Ground the plan in this repository:\n${snapshot.contextText}` : 'No repository context is available, so keep the plan stack-generic.'}

Return cost/effort as relative effort (S/M/L) — do not invent day counts.`,
      'Migration plan'
    );

    return ok(
      `🧭 **Tech stack migration plan**\n\n` +
        `From: ${currentStack.value} → To: ${targetStack.value} (${projectType})\n` +
        `Repository context used: ${hasProjectContext ? `${snapshot.files.length} files under ${snapshot.root}` : 'none'}\n\n` +
        (answer.ok ? answer.text : `⚠️ ${answer.error}`) +
        `\n\n_No files were modified: this tool only produces a plan._`
    );
  },

  scaling_strategy: async (args = {}) => {
    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;
    const scaleTarget = optionalString(args, 'scaleTarget', '10000');
    const metric = optionalString(args, 'metric', 'concurrent_users');

    const snapshot = await projectSnapshot(projectPath.value);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);
    if (snapshot.files.length === 0) {
      return fail(`❌ ${snapshot.root} contains no readable files — no scaling advice can be grounded.`);
    }

    const deps = Object.keys(snapshot.stack.deps || {});
    const infra = {
      cache: deps.filter((d) => /redis|memcached|lru-cache|node-cache|keyv/i.test(d)),
      queue: deps.filter((d) => /bull|amqp|kafkajs|sqs|rabbit/i.test(d)),
      db: deps.filter((d) => /pg|mysql|sqlite|mongo|prisma|drizzle|sequelize|typeorm|knex/i.test(d)),
      cluster: deps.filter((d) => /pm2|cluster|fastify|express|hono/i.test(d)),
      observability: deps.filter((d) => /prom-client|opentelemetry|pino|winston|sentry/i.test(d)),
    };

    const answer = await ask(
      `Design a scaling strategy for this project to reach ${scaleTarget} ${metric}.

Ground every recommendation in the measured facts below. Where a dependency is missing (no cache, no queue, no metrics) say that it must be added before the target is realistic.
Include: bottleneck order of attack, statefulness audit, what must become external (sessions, files, rate limits), a staged plan (single node → horizontal → shard), and the metrics that prove each stage.

Measured facts:
${snapshot.contextText}

Dependency evidence: cache=${infra.cache.join(',') || 'none'} queue=${infra.queue.join(',') || 'none'} db=${infra.db.join(',') || 'none'} server=${infra.cluster.join(',') || 'none'} observability=${infra.observability.join(',') || 'none'}

Do not invent throughput numbers.`,
      'Scaling strategy'
    );

    return ok(
      `📈 **Scaling strategy**\n\n` +
        `Project: ${snapshot.root}\nTarget: ${scaleTarget} ${metric}\n` +
        `Stack signals: ${snapshot.stack.signals.join(', ') || '(none)'}\n` +
        `Dependency evidence: cache ${infra.cache.length}, queue ${infra.queue.length}, db ${infra.db.length}, ` +
        `server ${infra.cluster.length}, observability ${infra.observability.length}\n\n` +
        (answer.ok ? answer.text : `⚠️ ${answer.error}`) +
        `\n\n_No load test was executed and no infrastructure was changed._`
    );
  },

  cost_optimization: async (args = {}) => {
    const platform = requireString(args, 'platform', 'platform');
    if (!platform.ok) return platform.result;
    const services = requireString(args, 'services', 'services');
    if (!services.ok) return services.result;
    const usagePattern = optionalString(args, 'usagePattern', 'not specified');

    const answer = await ask(
      `Suggest cost optimisations for this ${platform.value} footprint.

Services in use: ${services.value}
Usage pattern: ${usagePattern}

Rules:
- Separate "changes with no functional risk" from "changes that need an architecture decision".
- Name the concrete ${platform.value} feature/mechanism for each suggestion (e.g. a committed-use discount, spot capacity, lifecycle rules, right-sizing).
- Do not state dollar amounts or percentages you cannot know: this tool has no access to billing data.

Provide at most 10 suggestions, each with the mechanism, the expected direction of saving (high/medium/low) and how to verify it.`,
      'Cost optimisation'
    );

    return ok(
      `💸 **Cloud cost optimisation** (${platform.value})\n\n` +
        `Services: ${services.value}\nUsage pattern: ${usagePattern}\n\n` +
        (answer.ok ? answer.text : `⚠️ ${answer.error}`) +
        `\n\n_No billing or usage API was called: no figures here are measured. Verify in the provider console before acting._`
    );
  },
};
