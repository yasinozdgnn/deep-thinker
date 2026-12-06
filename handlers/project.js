import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { getWorkspaceRoot, resolveSafePath } from '../helpers/file-utils.js';

const PROJECT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const SUPPORTED_TYPES = ['next', 'nextjs', 'react', 'vite', 'express', 'node', 'python'];

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}
function ok(text) {
  return { content: [{ type: 'text', text }] };
}

/**
 * Run a scaffolder without a shell.
 * `shell: true` plus an interpolated project name is a command-injection hole; this
 * helper takes an argv array only and always settles the promise.
 */
function runTool(bin, args, cwd, timeoutMs = 300000) {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    let child;
    try {
      child = spawn(bin, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: -1, output: error.message });
      return;
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish({ code: -1, output: `${output}\n[timed out after ${timeoutMs}ms]` });
    }, timeoutMs);

    child.stdout?.on('data', (d) => { if (output.length < 200000) output += d.toString(); });
    child.stderr?.on('data', (d) => { if (output.length < 200000) output += d.toString(); });
    child.on('close', (code) => finish({ code, output }));
    child.on('error', (error) => finish({ code: -1, output: `${output}\n[spawn error] ${error.message}` }));
  });
}

export const projectHandlers = {
  create_project: async (args = {}) => {
    const { projectPath, projectType, projectName } = args;

    if (typeof projectName !== 'string' || !PROJECT_NAME_RE.test(projectName)) {
      return fail(
        `Invalid project name "${projectName}". Use letters, digits, dot, dash or underscore (1-64 chars), starting with a letter or digit.`
      );
    }
    if (!projectType || typeof projectType !== 'string') {
      return fail(`projectType is required. Supported: ${SUPPORTED_TYPES.join(', ')}`);
    }

    const type = projectType.toLowerCase();
    if (!SUPPORTED_TYPES.includes(type)) {
      return fail(`Unsupported project type: ${projectType}. Supported: ${SUPPORTED_TYPES.join(', ')}`);
    }

    const root = getWorkspaceRoot(projectPath);
    const target = resolveSafePath(projectName, { root });
    if (!target.ok) return fail(`Refusing to create project: ${target.reason}`);
    const fullPath = target.path;

    if (type === 'express' || type === 'node') {
      try {
        await fs.mkdir(fullPath, { recursive: true });
        await fs.writeFile(
          path.join(fullPath, 'package.json'),
          JSON.stringify(
            { name: projectName, version: '1.0.0', main: 'index.js', dependencies: { express: '^4.18.2' } },
            null,
            2
          )
        );
        await fs.writeFile(
          path.join(fullPath, 'index.js'),
          "const express = require('express');\nconst app = express();\n\napp.get('/', (req, res) => res.send('Hello World!'));\n\nconst PORT = process.env.PORT || 3000;\napp.listen(PORT, () => console.log(`Server running on port ${PORT}`));\n"
        );
        return ok(`✅ Express project created at ${fullPath}. Run npm install to finish setup.`);
      } catch (error) {
        return fail(`Failed to create project: ${error.message}`);
      }
    }

    if (type === 'python') {
      try {
        await fs.mkdir(fullPath, { recursive: true });
        await fs.writeFile(path.join(fullPath, 'main.py'), 'def main():\n    print("Hello, world!")\n\n\nif __name__ == "__main__":\n    main()\n');
        await fs.writeFile(path.join(fullPath, 'requirements.txt'), '');
        return ok(`✅ Python project created at ${fullPath}.`);
      } catch (error) {
        return fail(`Failed to create project: ${error.message}`);
      }
    }

    const root_ = getWorkspaceRoot(projectPath);
    const cwdCheck = resolveSafePath('.', { root: root_ });
    if (!cwdCheck.ok) return fail(`Invalid target directory: ${cwdCheck.reason}`);

    const command =
      type === 'next' || type === 'nextjs'
        ? { bin: 'npx', argv: ['create-next-app@latest', projectName, '--typescript', '--tailwind', '--eslint', '--use-npm', '--no-git', '--yes'] }
        : { bin: 'npm', argv: ['create', 'vite@latest', projectName, '--', '--template', 'react-ts', '--yes'] };

    const result = await runTool(command.bin, command.argv, root_);

    if (result.code === 0) {
      return ok(`✅ Project '${projectName}' created in ${root_}\n\n${result.output.slice(0, 800)}`);
    }
    return fail(`Project creation failed (exit ${result.code}):\n${result.output.slice(0, 2000)}`);
  },

  add_dependency: async (args = {}) => {
    const { projectPath, packageName, isDev } = args;

    if (typeof packageName !== 'string' || packageName.trim() === '') {
      return fail('packageName is required');
    }
    // npm package names: optional @scope/, letters digits . _ -
    const valid = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
    if (!valid.test(packageName.trim())) {
      return fail(`Invalid package name "${packageName}". Expected something like "express" or "@scope/pkg".`);
    }

    const root = getWorkspaceRoot(projectPath);
    const resolved = resolveSafePath('.', { root });
    if (!resolved.ok) return fail(`Invalid project path: ${resolved.reason}`);

    try {
      await fs.access(path.join(root, 'package.json'));
    } catch {
      return fail(`No package.json in ${root}. Create or scaffold the project first.`);
    }

    const argv = ['install', packageName.trim(), isDev ? '--save-dev' : '--save'];
    const result = await runTool('npm', argv, root, 180000);

    if (result.code === 0) {
      return ok(`✅ Added ${packageName}${isDev ? ' (dev)' : ''}\n\n${result.output.slice(0, 500)}`);
    }
    return fail(`Failed to add ${packageName} (exit ${result.code}):\n${result.output.slice(0, 2000)}`);
  },
};
