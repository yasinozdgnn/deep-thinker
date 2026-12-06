/**
 * DevOps artifact generators.
 *
 * generate_dockerfile / generate_github_actions / k8s_manifest / terraform_module were all
 * declared in tools/devops.js with no handler (`Error: Unknown tool`).
 *
 * Each one inspects the real project before prompting: package.json scripts and engines,
 * lockfiles, `next.config`, python/go manifests and the actual file tree. The generated
 * artifact is written to a real path, and an existing file is backed up first.
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { getWorkspaceRoot } from '../helpers/index.js';
import {
  ok,
  fail,
  requireString,
  optionalString,
  projectSnapshot,
  writeArtifact,
  extractFence,
  extractFences,
  ask,
} from './_util.js';

function hasFile(snapshot, name) {
  return snapshot.files.some((f) => f === name || f.endsWith(`/${name}`));
}

/**
 * Opt-in switch for real Docker execution.
 *
 * Generating a Dockerfile is free; running `docker build` uses the daemon, the network and
 * disk. That is never implicit: the handler refuses unless the operator set the flag.
 */
const DOCKER_ALLOW_ENV = 'DEEP_THINKER_ALLOW_DOCKER';
const DOCKER_BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const DOCKER_PROBE_TIMEOUT_MS = 15000;
const MAX_BUILD_OUTPUT_CHARS = 40000;

function dockerAllowed() {
  return String(process.env[DOCKER_ALLOW_ENV] || '').trim() === '1';
}

/**
 * Run a binary with an argv ARRAY (never a shell string) and always settle.
 * @returns {Promise<{code:number, output:string, spawnError:string|null, timedOut:boolean}>}
 */
function runProcess(bin, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let output = '';
    let totalChars = 0;
    let settled = false;
    let timedOut = false;
    let timer = null;

    // Buffer at most MAX_BUILD_OUTPUT_CHARS but keep counting, so the truncation note can
    // report exactly how much output was dropped instead of silently losing it.
    const append = (chunk) => {
      const text = chunk.toString();
      totalChars += text.length;
      if (output.length < MAX_BUILD_OUTPUT_CHARS) output += text;
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ totalChars, ...payload });
    };

    let child;
    try {
      child = spawn(bin, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, output: error.message, totalChars: 0, spawnError: error.code || 'spawn failed', timedOut: false });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ code: -1, output, spawnError: null, timedOut: true });
    }, timeoutMs);

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('close', (code) => finish({ code: typeof code === 'number' ? code : -1, output, spawnError: null, timedOut }));
    child.on('error', (error) => finish({ code: -1, output, spawnError: error.code || error.message, timedOut: false }));
  });
}

/** Docker image tags are validated before they reach argv: no leading dash, no whitespace. */
const DOCKER_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,254}$/;

/** Show at most MAX_BUILD_OUTPUT_CHARS and state how much was dropped. */
function renderOutput(raw, totalChars) {
  const shown = String(raw || '').slice(0, MAX_BUILD_OUTPUT_CHARS);
  const omitted = Math.max(0, (Number(totalChars) || shown.length) - shown.length);
  return {
    text: omitted > 0 ? `${shown}\n... [output truncated: ${omitted} characters omitted]` : shown,
    omitted,
  };
}

/** Facts the Dockerfile must respect, all read from disk. */
function dockerFacts(snapshot) {
  const pkg = snapshot.pkg || {};
  const scripts = pkg.scripts || {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  const isNext = 'next' in deps || hasFile(snapshot, 'next.config.js') || hasFile(snapshot, 'next.config.ts');
  const isVite = 'vite' in deps || hasFile(snapshot, 'vite.config.ts') || hasFile(snapshot, 'vite.config.js');
  const isPython = hasFile(snapshot, 'requirements.txt') || hasFile(snapshot, 'pyproject.toml') || snapshot.files.some((f) => f.endsWith('.py'));
  const isGo = hasFile(snapshot, 'go.mod');
  const isRust = hasFile(snapshot, 'Cargo.toml');

  return {
    runtime: isGo ? 'go' : isRust ? 'rust' : isPython ? 'python' : 'node',
    isNext,
    isVite,
    scripts,
    hasBuildScript: typeof scripts.build === 'string',
    hasStartScript: typeof scripts.start === 'string',
    hasLockfile: hasFile(snapshot, 'package-lock.json'),
    engines: pkg.engines || {},
    entryCandidates: snapshot.files.filter((f) => /^(index|main|server|app)\.(js|ts|mjs|cjs|py|go)$/.test(f)).slice(0, 10),
    usesPrisma: 'prisma' in deps || '@prisma/client' in deps,
    monorepo: hasFile(snapshot, 'pnpm-workspace.yaml') || hasFile(snapshot, 'turbo.json') || hasFile(snapshot, 'lerna.json'),
  };
}

export const devopsHandlers = {
  generate_dockerfile: async (args = {}) => {
    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;

    const frameworkHint = optionalString(args, 'framework', 'auto');
    const target = optionalString(args, 'target', 'production').toLowerCase();
    const optimization = optionalString(args, 'optimization', 'multi-stage').toLowerCase();

    const snapshot = await projectSnapshot(projectPath.value);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const facts = dockerFacts(snapshot);
    if (snapshot.files.length === 0) {
      return fail(
        `❌ No files found under ${snapshot.root}. A Dockerfile generated from nothing would be fiction — ` +
          `point projectPath at the real project.`
      );
    }

    const answer = await ask(
      `Write a Dockerfile for this project.

Hard requirements:
- Target stage: ${target}. Optimization: ${optimization}.
- Base it ONLY on the facts below. Do not add build steps, package managers or runtimes that are not present.
- ${facts.runtime === 'node' ? `Use node:${String(facts.engines.node || '22').replace(/[^\d.]/g, '') || '22'}-slim (or -alpine if the project has no native deps).` : ''}
- ${facts.hasBuildScript ? 'Run the build step (npm run build) in a builder stage and ship only the runtime output.' : 'There is no build script: do not invent one.'}
- ${facts.isNext ? 'Next.js detected: use the standalone output pattern and note that output:"standalone" must be set in next.config.' : ''}
- Run as a non-root user, add a HEALTHCHECK where a port is knowable, and do not copy node_modules from the host.
- Return ONLY one fenced code block containing the complete Dockerfile.

Requested framework: ${frameworkHint}

Measured project facts:
${snapshot.contextText}

Detected runtime: ${facts.runtime} · build script: ${facts.hasBuildScript} · start script: ${facts.hasStartScript} · lockfile: ${facts.hasLockfile} · monorepo: ${facts.monorepo}`,
      'Dockerfile generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const dockerfile = extractFence(answer.text);
    if (dockerfile === null) return fail('⚠️ The model returned no fenced code block, so no Dockerfile was written.');

    const outPath = optionalString(args, 'outputPath') || 'Dockerfile';
    const written = await writeArtifact(outPath, dockerfile, projectPath.value);
    if (!written.ok) return fail(`❌ Dockerfile generated but could not be written: ${written.error}`);

    return ok(
      `🐳 **Dockerfile generated** (${target}/${optimization})\n\n` +
        `Project: ${snapshot.root}\nRuntime detected: ${facts.runtime}\n` +
        `package.json scripts: ${Object.keys(facts.scripts).join(', ') || '(none)'}\n` +
        `Lockfile: ${facts.hasLockfile ? 'present' : 'MISSING — the generated file cannot use npm ci until one exists'}\n` +
        `Node engine: ${facts.engines.node || '(unspecified)'}\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n` +
        `${dockerfile}`
    );
  },

  generate_github_actions: async (args = {}) => {
    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;

    const workflowType = optionalString(args, 'workflowType', 'ci').toLowerCase();
    const language = optionalString(args, 'language', '').toLowerCase();

    const snapshot = await projectSnapshot(projectPath.value);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const scripts = snapshot.stack.scripts || {};
    const detectedLanguage = language || (snapshot.files.some((f) => f.endsWith('.ts')) ? 'ts' : hasFile(snapshot, 'go.mod') ? 'go' : hasFile(snapshot, 'Cargo.toml') ? 'rust' : snapshot.files.some((f) => f.endsWith('.py')) ? 'py' : 'js');

    const answer = await ask(
      `Write a GitHub Actions workflow file for this repository.

- Workflow type: ${workflowType}
- Language: ${detectedLanguage}
- Only call npm scripts that actually exist: ${Object.keys(scripts).join(', ') || '(none)'}
- Use current action versions (actions/checkout@v4, actions/setup-node@v4 etc.).
- Set an explicit node/python version from the project config when known.
- Do not add deploy steps that need secrets which the repo does not document.
- Return ONLY one fenced code block containing the complete workflow YAML.

Measured project facts:
${snapshot.contextText}`,
      'GitHub Actions generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const workflow = extractFence(answer.text);
    if (workflow === null) return fail('⚠️ The model returned no fenced code block, so no workflow was written.');

    const safeType = workflowType.replace(/[^a-z0-9_-]/g, '') || 'ci';
    const outPath = optionalString(args, 'outputPath') || path.join('.github', 'workflows', `${safeType}.yml`);
    const written = await writeArtifact(outPath, workflow, projectPath.value);
    if (!written.ok) return fail(`❌ Workflow generated but could not be written: ${written.error}`);

    return ok(
      `⚙️ **GitHub Actions workflow generated** (${workflowType}, ${detectedLanguage})\n\n` +
        `Project: ${snapshot.root}\nAvailable npm scripts: ${Object.keys(scripts).join(', ') || '(none — the workflow cannot run script steps)'}\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n${workflow}`
    );
  },

  k8s_manifest: async (args = {}) => {
    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;

    const deploymentType = optionalString(args, 'deploymentType', 'deployment').toLowerCase();
    const resources = optionalString(args, 'resources', 'Deployment,Service,Ingress')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);

    const snapshot = await projectSnapshot(projectPath.value);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const appName = (snapshot.pkg?.name || path.basename(snapshot.root))
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'app';

    const dockerfilePresent = hasFile(snapshot, 'Dockerfile');
    const portHint = snapshot.pkg?.dependencies?.express || snapshot.pkg?.dependencies?.fastify ? 3000 : 8080;

    const answer = await ask(
      `Generate Kubernetes manifests for this project.

- Workload type: ${deploymentType}
- Resources to include, in order: ${resources.join(', ')}
- Application name: ${appName}
- Container image placeholder: ghcr.io/CHANGE_ME/${appName}:latest
- A Dockerfile ${dockerfilePresent ? 'is' : 'is NOT'} present in the repo${dockerfilePresent ? '' : ' — say so in a comment'}
- Include readiness/liveness probes, resource requests+limits and a non-root securityContext.
- Return each manifest in its OWN fenced yaml block, each starting with a comment "# file: <name>.yaml".

Measured project facts:
${snapshot.contextText}`,
      'Kubernetes manifest generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const blocks = extractFences(answer.text).filter((b) => /yaml|yml/.test(b.language) || /^\s*apiVersion:/m.test(b.content));
    if (blocks.length === 0) return fail('⚠️ The model returned no fenced YAML block, so no manifests were written.');

    const written = [];
    const problems = [];
    for (let i = 0; i < blocks.length; i++) {
      const nameMatch = /^\s*#\s*file:\s*(\S+)/m.exec(blocks[i].content);
      const fileName = nameMatch ? path.basename(nameMatch[1]) : `${String(i + 1).padStart(2, '0')}-${(deploymentType || 'resource')}.yaml`;
      const rel = path.join('k8s', fileName);
      const result = await writeArtifact(rel, blocks[i].content, projectPath.value);
      if (result.ok) written.push(result.path + (result.backup ? ' (backup kept)' : ''));
      else problems.push(`${rel}: ${result.error}`);
    }

    if (written.length === 0) {
      return fail(`❌ Manifests generated but none could be written:\n${problems.join('\n')}`);
    }

    return ok(
      `☸️ **Kubernetes manifests generated** (${deploymentType})\n\n` +
        `Project: ${snapshot.root}\nApp name: ${appName}\nRequested resources: ${resources.join(', ')}\n` +
        `Suggested container port (heuristic): ${portHint}\n` +
        `Files written:\n${written.map((w) => `• ${w}`).join('\n')}` +
        (problems.length ? `\n\n⚠️ Could not write:\n${problems.join('\n')}` : '') +
        `\n\n_Manifests were not applied to a cluster._`
    );
  },

  /**
   * docker_build_image — the only place in the codebase that RUNS `docker build`.
   *
   * Three gates before anything is executed:
   *   1. explicit opt-in (DEEP_THINKER_ALLOW_DOCKER=1), otherwise an error with the exact
   *      instruction to set it;
   *   2. a real Dockerfile on disk (no build of nothing);
   *   3. `docker` actually present on PATH, otherwise an honest report instead of ENOENT.
   * The build itself is `spawn('docker', ['build', '-t', tag, '.'], {shell:false})`.
   */
  docker_build_image: async (args = {}) => {
    if (!dockerAllowed()) {
      return fail(
        `❌ Docker execution is disabled. This tool never runs a build unless you opt in explicitly.\n\n` +
          `Set ${DOCKER_ALLOW_ENV}=1 and call it again:\n` +
          `  ${DOCKER_ALLOW_ENV}=1 deep-think "build the docker image"\n` +
          `or add this line to .env:\n` +
          `  ${DOCKER_ALLOW_ENV}=1\n\n` +
          `Nothing was built.`
      );
    }

    const projectPath = requireString(args, 'projectPath', 'projectPath');
    if (!projectPath.ok) return projectPath.result;

    let root;
    try {
      root = getWorkspaceRoot(projectPath.value);
      const stat = await fs.stat(root);
      if (!stat.isDirectory()) return fail(`❌ "${root}" is not a directory.`);
    } catch (error) {
      return fail(`❌ Cannot read the project at "${projectPath.value}": ${error.message}`);
    }

    try {
      await fs.access(path.join(root, 'Dockerfile'));
    } catch {
      return fail(
        `❌ No Dockerfile in ${root}, so there is nothing to build. Generate one first with ` +
          `\`generate_dockerfile\` (projectPath: "${root}"). Nothing was built.`
      );
    }

    const rawTag = optionalString(args, 'tag', '') ||
      `${path.basename(root).toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'app'}:latest`;
    if (!DOCKER_TAG_RE.test(rawTag)) {
      return fail(
        `❌ Invalid image tag "${rawTag}". Use the docker tag grammar ` +
          `([A-Za-z0-9] then A-Za-z0-9._:/@-, max 255 chars). Nothing was built.`
      );
    }

    const probe = await runProcess('docker', ['--version'], root, DOCKER_PROBE_TIMEOUT_MS);
    if (probe.spawnError === 'ENOENT' || (probe.code !== 0 && !probe.output.trim())) {
      return fail(
        `❌ \`docker\` was not found on PATH (probe exit ${probe.code}${
          probe.spawnError ? `, ${probe.spawnError}` : ''
        }). Install Docker or fix PATH, then call this tool again. Nothing was built.`
      );
    }
    const dockerVersion = probe.code === 0 ? (probe.output.trim().split('\n')[0] || 'unknown') : 'unknown';

    const argv = ['build', '-t', rawTag, '.'];
    const build = await runProcess('docker', argv, root, DOCKER_BUILD_TIMEOUT_MS);
    const output = renderOutput(build.output, build.totalChars);
    const command = `docker ${argv.join(' ')}`;
    const body =
      `Project: ${root}\nImage tag: ${rawTag}\nDocker: ${dockerVersion}\nCommand: ${command} (shell: false)\n` +
      `Exit code: ${build.code}${build.timedOut ? ` (killed after ${DOCKER_BUILD_TIMEOUT_MS / 1000}s timeout)` : ''}\n` +
      (output.omitted > 0 ? `Output truncated: ${output.omitted} characters omitted\n` : '') +
      `\n--- build output (stdout + stderr) ---\n${output.text.trim() || '(no output)'}`;

    if (build.timedOut) {
      return fail(`⏱️ **docker build timed out** after ${DOCKER_BUILD_TIMEOUT_MS / 1000}s and was killed.\n\n${body}`);
    }
    if (build.spawnError) {
      return fail(`❌ Could not start \`docker build\` (${build.spawnError}).\n\n${body}`);
    }
    if (build.code !== 0) {
      return fail(`❌ **docker build failed** — docker exited with code ${build.code}. The image \`${rawTag}\` was NOT created.\n\n${body}`);
    }

    return ok(`🐳 **docker build succeeded** — image \`${rawTag}\` (exit code 0).\n\n${body}`);
  },

  terraform_module: async (args = {}) => {
    const infrastructureType = requireString(args, 'infrastructureType', 'infrastructureType');
    if (!infrastructureType.ok) return infrastructureType.result;
    const serviceType = requireString(args, 'serviceType', 'serviceType');
    if (!serviceType.ok) return serviceType.result;

    const projectPath = optionalString(args, 'projectPath', '') || process.cwd();
    const snapshot = await projectSnapshot(projectPath);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const answer = await ask(
      `Write a Terraform module.

- Infrastructure: ${infrastructureType.value}
- Service type: ${serviceType.value}
- Provide separate files: main.tf (resources), variables.tf, outputs.tf, and versions.tf (required_providers with pinned constraints).
- Every input must be a variable with a description and a type. No hardcoded account ids, regions or secrets.
- Return each file in its OWN fenced hcl block, each starting with a comment "# file: <name>.tf".

Context about the consuming project:
${snapshot.contextText.slice(0, 2000)}`,
      'Terraform module generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const blocks = extractFences(answer.text).filter((b) => /hcl|terraform|tf/.test(b.language) || /(^|\n)\s*(resource|variable|provider|module|output)\s+"/.test(b.content));
    if (blocks.length === 0) return fail('⚠️ The model returned no fenced HCL block, so no module files were written.');

    const moduleDir = optionalString(args, 'outputPath') || path.join('terraform', `${infrastructureType.value}-${serviceType.value}`.replace(/[^a-zA-Z0-9._-]/g, '-'));
    const written = [];
    const problems = [];

    for (let i = 0; i < blocks.length; i++) {
      const nameMatch = /^\s*#\s*file:\s*(\S+)/m.exec(blocks[i].content);
      const fileName = nameMatch ? path.basename(nameMatch[1]) : `file-${i + 1}.tf`;
      const rel = path.join(moduleDir, fileName);
      const result = await writeArtifact(rel, blocks[i].content, projectPath);
      if (result.ok) written.push(result.path + (result.backup ? ' (backup kept)' : ''));
      else problems.push(`${rel}: ${result.error}`);
    }

    if (written.length === 0) {
      return fail(`❌ Terraform module generated but nothing could be written:\n${problems.join('\n')}`);
    }

    return ok(
      `🌍 **Terraform module generated** (${infrastructureType.value} / ${serviceType.value})\n\n` +
        `Files written:\n${written.map((w) => `• ${w}`).join('\n')}` +
        (problems.length ? `\n\n⚠️ Could not write:\n${problems.join('\n')}` : '') +
        `\n\n_terraform validate/plan were NOT run — no provider credentials were used._`
    );
  },
};
