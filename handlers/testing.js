/**
 * Test / documentation generators.
 *
 * These 7 tools were declared in tools/testing.js and had no handler at all, so every
 * call ended in `Error: Unknown tool`. They are implemented here as model-backed
 * generators that read real project state (the file under test, package.json scripts,
 * the actual file inventory) and write the result to a real path.
 *
 * A model answer without a fenced block is an error: no file is written.
 */
import path from 'node:path';
import {
  ok,
  fail,
  requireString,
  optionalString,
  projectSnapshot,
  readTarget,
  writeArtifact,
  extractFence,
} from './_util.js';
import { callAI } from '../helpers/index.js';

const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.php', '.rb', '.java']);

function isTestPath(relPath) {
  return /(^|\/)(__tests__|tests?|spec|e2e|cypress)(\/|$)/i.test(relPath) || /\.(test|spec)\.[a-z]+$/i.test(relPath) || /(^|\/)test_.*\.py$/i.test(relPath);
}

function detectTestFramework(snapshot, fallback = 'jest') {
  const signals = snapshot?.stack?.signals || [];
  if (signals.includes('vitest')) return 'vitest';
  if (signals.includes('jest')) return 'jest';
  if (signals.includes('mocha')) return 'mocha';
  if (signals.includes('playwright')) return 'playwright';
  if (signals.includes('cypress')) return 'cypress';
  if (snapshot?.files?.some((f) => f.endsWith('.py'))) return 'pytest';
  const dep = Object.keys(snapshot?.stack?.deps || {}).find((d) => /vitest|jest|mocha|ava|tap/.test(d));
  if (dep) return dep;
  return fallback;
}

/** Sibling test path for a source file, matching the project's language. */
function suggestedTestPath(filePath, framework) {
  const ext = path.extname(filePath);
  const base = filePath.slice(0, -ext.length);
  if (ext === '.py') return path.join(path.dirname(filePath), `test_${path.basename(base)}.py`);
  if (framework === 'playwright' || framework === 'cypress') {
    return path.join('e2e', `${path.basename(base)}.e2e${ext}`);
  }
  return `${base}.test${ext}`;
}

export const testingHandlers = {
  generate_tests: async (args = {}) => {
    const filePath = requireString(args, 'filePath');
    if (!filePath.ok) return filePath.result;

    const projectPath = args.projectPath || process.cwd();
    const target = await readTarget(filePath.value, projectPath);
    if (!target.ok) return fail(`❌ Cannot read ${filePath.value}: ${target.error}`);

    const snapshot = await projectSnapshot(projectPath);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const framework = optionalString(args, 'framework') || detectTestFramework(snapshot);

    let answer;
    try {
      answer = await callAI(
        `Write ${framework} unit tests for the file below.

Rules:
- Cover the exported/public surface and the error paths you can see in the code.
- Use the project's existing conventions${Object.keys(snapshot.stack.scripts || {}).length ? ` (package.json scripts: ${Object.keys(snapshot.stack.scripts).join(', ')})` : ''}.
- Replace relative import paths with sensible placeholders if unsure; do not invent modules that clearly do not exist.
- Return ONLY one fenced code block containing the complete test file.

File: ${filePath.value}
\`\`\`${path.extname(filePath.value).replace('.', '')}
${target.content}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ Test generation failed, no file written: ${error.message}`);
    }

    const code = extractFence(answer);
    if (code === null) return fail('⚠️ The model returned no fenced code block, so no test file was written.');

    const outPath = optionalString(args, 'outputPath') || suggestedTestPath(filePath.value, framework);
    const written = await writeArtifact(outPath, code, projectPath);
    if (!written.ok) return fail(`❌ Tests generated but could not be written to ${outPath}: ${written.error}`);

    return ok(
      `🧪 **Unit tests generated** (${framework})\n\nSource: ${filePath.value}\nWritten: ${written.path}` +
        `${written.backup ? `\nBackup of previous version: ${written.backup}` : ''}\n\n${code}`
    );
  },

  generate_docs: async (args = {}) => {
    const filePath = requireString(args, 'filePath');
    if (!filePath.ok) return filePath.result;

    const projectPath = args.projectPath || process.cwd();
    const target = await readTarget(filePath.value, projectPath);
    if (!target.ok) return fail(`❌ Cannot read ${filePath.value}: ${target.error}`);

    const ext = path.extname(filePath.value);
    const style = ext === '.ts' || ext === '.tsx' ? 'TSDoc' : ext === '.py' ? 'Python docstrings' : 'JSDoc';

    let answer;
    try {
      answer = await callAI(
        `Add ${style} documentation to this file: document every exported symbol, its parameters and its return value. Keep the code byte-for-byte identical except for the added comments.

Return ONLY one fenced code block with the complete documented file.

\`\`\`${ext.replace('.', '')}
${target.content}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ Documentation generation failed, no file written: ${error.message}`);
    }

    const documented = extractFence(answer);
    if (documented === null) return fail('⚠️ The model returned no fenced code block, so the file was NOT modified.');
    if (documented.trim() === target.content.trim()) {
      return ok(`ℹ️ ${filePath.value} is already documented — nothing was written.`);
    }

    // Never overwrite the source in place by default: write a documented copy.
    const outPath = optionalString(args, 'outputPath') || `${filePath.value}.documented${ext}`;
    const written = await writeArtifact(outPath, documented, projectPath);
    if (!written.ok) return fail(`❌ Documentation generated but could not be written: ${written.error}`);

    return ok(
      `📝 **${style} documentation generated**\n\nSource: ${filePath.value}\nWritten: ${written.path}` +
        `\n_The source file itself was not modified._`
    );
  },

  create_readme: async (args = {}) => {
    const projectPath = args.projectPath || process.cwd();
    const snapshot = await projectSnapshot(projectPath);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const existing = snapshot.keyFiles['README.md'] || null;

    let answer;
    try {
      answer = await callAI(
        `Write a README.md for this project. Base every claim on the material below — do not invent features, badges or install steps that are not supported by it.

${snapshot.contextText}

${existing ? `The current README (rewrite/improve it, keep anything accurate):\n\`\`\`markdown\n${existing}\n\`\`\`` : 'There is no existing README.'}

Return ONLY one fenced code block containing the complete README.md in Markdown.`
      );
    } catch (error) {
      return fail(`❌ README generation failed, no file written: ${error.message}`);
    }

    const readme = extractFence(answer);
    if (readme === null) return fail('⚠️ The model returned no fenced code block, so README.md was NOT written.');

    const outPath = optionalString(args, 'outputPath') || 'README.md';
    const written = await writeArtifact(outPath, readme, projectPath);
    if (!written.ok) return fail(`❌ README generated but could not be written: ${written.error}`);

    return ok(
      `📖 **README generated**\n\nProject: ${snapshot.root}\nFiles considered: ${snapshot.files.length}\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n${readme}`
    );
  },

  generate_e2e_tests: async (args = {}) => {
    const filePath = requireString(args, 'filePath');
    if (!filePath.ok) return filePath.result;

    const framework = optionalString(args, 'framework', 'playwright').toLowerCase();
    if (!['playwright', 'cypress'].includes(framework)) {
      return fail(`❌ Unsupported E2E framework "${framework}". Use playwright or cypress.`);
    }
    const testType = optionalString(args, 'testType', 'happy_path');

    const projectPath = args.projectPath || process.cwd();
    const target = await readTarget(filePath.value, projectPath);
    if (!target.ok) return fail(`❌ Cannot read ${filePath.value}: ${target.error}`);

    const snapshot = await projectSnapshot(projectPath);
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const devDependencyPresent =
      framework === 'playwright' ? 'playwright' in snapshot.stack.deps : 'cypress' in snapshot.stack.deps;

    let answer;
    try {
      answer = await callAI(
        `Write ${framework} end-to-end tests (coverage focus: ${testType}) for the UI/flow exposed by this file.

Constraints:
- ${devDependencyPresent ? `${framework} is already a dependency, follow its current API.` : `${framework} is NOT in package.json yet; still write the test and mention the install step in a comment.`}
- Only reference routes/selectors that exist in the code below.
- Return ONLY one fenced code block with the complete test file.

File: ${filePath.value}
\`\`\`
${target.content}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ E2E test generation failed, no file written: ${error.message}`);
    }

    const code = extractFence(answer);
    if (code === null) return fail('⚠️ The model returned no fenced code block, so no E2E test file was written.');

    const ext = framework === 'playwright' ? '.spec.ts' : '.cy.ts';
    const outPath = optionalString(args, 'outputPath') || path.join('e2e', `${path.basename(filePath.value, path.extname(filePath.value))}${ext}`);
    const written = await writeArtifact(outPath, code, projectPath);
    if (!written.ok) return fail(`❌ E2E tests generated but could not be written: ${written.error}`);

    return ok(
      `🌐 **E2E tests generated** (${framework}, ${testType})\n\nSource: ${filePath.value}\nWritten: ${written.path}` +
        `${devDependencyPresent ? '' : `\n⚠️ ${framework} is not installed — add it before running these tests.`}\n\n${code}`
    );
  },

  test_coverage_analysis: async (args = {}) => {
    const projectPath = args.projectPath || process.cwd();
    const snapshot = await projectSnapshot(projectPath, { maxEntries: 3000 });
    if (!snapshot.ok) return fail(`❌ Cannot inspect the project: ${snapshot.error}`);

    const framework = optionalString(args, 'testFramework') || detectTestFramework(snapshot);
    const targetCoverage = Number(args.targetCoverage) > 0 ? Number(args.targetCoverage) : 80;

    const sourceFiles = snapshot.files.filter((f) => SOURCE_EXT.has(path.extname(f)) && !isTestPath(f));
    const testFiles = snapshot.files.filter((f) => SOURCE_EXT.has(path.extname(f)) && isTestPath(f));

    if (sourceFiles.length === 0) {
      return fail(`❌ No source files found under ${snapshot.root}. Nothing to analyse.`);
    }

    const testBases = new Set(
      testFiles.map((f) => path.basename(f).replace(/^test_/, '').replace(/\.(test|spec|e2e|cy)(\.[a-z]+)?$/i, '').replace(/\.[a-z]+$/i, ''))
    );
    const untested = sourceFiles.filter((f) => !testBases.has(path.basename(f, path.extname(f))));

    const ratio = (testFiles.length / sourceFiles.length) * 100;
    const hasFrameworkDep = Object.keys(snapshot.stack.deps).some((d) => /jest|vitest|mocha|ava|tap|playwright|cypress|pytest/.test(d));
    const hasTestScript = Object.keys(snapshot.stack.scripts).some((s) => /test|spec|coverage/.test(s));

    return ok(
      `📊 **Test coverage analysis** (static, measured on real files)\n\n` +
        `Project: ${snapshot.root}\n` +
        `Framework requested/detected: ${framework}${hasFrameworkDep ? '' : ' (not declared in package.json dependencies)'}\n` +
        `Test script in package.json: ${hasTestScript ? 'yes' : 'no'}\n\n` +
        `Source files: ${sourceFiles.length}\n` +
        `Test files: ${testFiles.length}\n` +
        `Test/source file ratio: ${ratio.toFixed(1)}% (target ${targetCoverage}%)\n` +
        `Source files with no same-named test file: ${untested.length}\n\n` +
        (untested.length
          ? `**Untested (first 25)**\n${untested.slice(0, 25).map((f) => `• ${f}`).join('\n')}` +
            `${untested.length > 25 ? `\n…and ${untested.length - 25} more` : ''}\n\n`
          : 'Every source file has a same-named test file.\n\n') +
        `_This is a static file-ratio report. It is NOT line/branch coverage: no instrumented test run was performed, ` +
        `so treat the ratio as an indicator, not a coverage percentage._`
    );
  },

  mock_generator: async (args = {}) => {
    const apiSpec = requireString(args, 'apiSpec');
    if (!apiSpec.ok) return apiSpec.result;

    const outputFormat = optionalString(args, 'outputFormat', 'msw').toLowerCase();
    const projectPath = args.projectPath || process.cwd();

    // `apiSpec` may be a path or an inline spec.
    let specText = apiSpec.value;
    let sourceLabel = 'inline spec';
    if (!/[{}]/.test(apiSpec.value.slice(0, 200))) {
      const read = await readTarget(apiSpec.value, projectPath);
      if (!read.ok) {
        return fail(
          `❌ Cannot read the API spec "${apiSpec.value}" (${read.error}) and it does not look like an inline spec. ` +
            `Pass a path to an OpenAPI document or paste the spec itself.`
        );
      }
      specText = read.content;
      sourceLabel = read.root ? apiSpec.value : apiSpec.value;
    }

    let answer;
    try {
      answer = await callAI(
        `Generate ${outputFormat} API mocks from this specification. Derive every handler from the spec — do not invent endpoints.

Spec source: ${sourceLabel}
Return ONLY one fenced code block with the complete mock file (or JSON body when outputFormat=json).

\`\`\`
${specText.slice(0, 20000)}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ Mock generation failed, no file written: ${error.message}`);
    }

    const code = extractFence(answer);
    if (code === null) return fail('⚠️ The model returned no fenced code block, so no mock file was written.');

    const ext = outputFormat === 'json' ? '.json' : '.js';
    const outPath = optionalString(args, 'outputPath') || path.join('mocks', `handlers.${outputFormat}${ext}`);
    const written = await writeArtifact(outPath, code, projectPath);
    if (!written.ok) return fail(`❌ Mocks generated but could not be written: ${written.error}`);

    return ok(`🎭 **API mocks generated** (${outputFormat})\n\nFrom: ${sourceLabel}\nWritten: ${written.path}\n\n${code}`);
  },

  load_test_script: async (args = {}) => {
    const apiSpec = requireString(args, 'apiSpec');
    if (!apiSpec.ok) return apiSpec.result;

    const framework = optionalString(args, 'framework', 'k6').toLowerCase();
    if (!['k6', 'artillery', 'locust'].includes(framework)) {
      return fail(`❌ Unsupported load-test framework "${framework}". Use k6, artillery or locust.`);
    }
    const testProfile = optionalString(args, 'testProfile', 'smoke');

    const projectPath = args.projectPath || process.cwd();

    let specText = apiSpec.value;
    if (!/[\s{,:\/]/.test(apiSpec.value) || !/[\n{]/.test(apiSpec.value)) {
      const read = await readTarget(apiSpec.value, projectPath);
      if (read.ok) specText = read.content;
      else if (!/https?:\/\//i.test(apiSpec.value)) {
        return fail(`❌ Cannot read "${apiSpec.value}" (${read.error}) and it is neither an inline list nor an absolute URL.`);
      }
    }

    let answer;
    try {
      answer = await callAI(
        `Write a ${framework} load-test script for the ${testProfile} profile against the endpoints below.

Requirements:
- Use the real ${framework} API (${framework === 'k6' ? 'export const options / export default function' : framework === 'artillery' ? 'config + scenarios YAML' : 'Locust HttpUser class'}).
- Encode the ${testProfile} profile in the load stages/thresholds.
- Read the target base URL from an environment variable, never hardcode a production host.
- Return ONLY one fenced code block with the complete script.

Endpoints / spec:
\`\`\`
${specText.slice(0, 15000)}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ Load-test generation failed, no file written: ${error.message}`);
    }

    const code = extractFence(answer);
    if (code === null) return fail('⚠️ The model returned no fenced code block, so no script was written.');

    const ext = { k6: '.js', artillery: '.yml', locust: '.py' }[framework];
    const outPath = optionalString(args, 'outputPath') || path.join('perf', `${testProfile}-${framework}${ext}`);
    const written = await writeArtifact(outPath, code, projectPath);
    if (!written.ok) return fail(`❌ Script generated but could not be written: ${written.error}`);

    return ok(
      `🔥 **Load-test script generated** (${framework}, ${testProfile})\n\nWritten: ${written.path}\n` +
        `_No load was executed — this tool only writes the script._\n\n${code}`
    );
  },
};

/** Re-exported for callers that need the same source/test split. */
export { isTestPath, SOURCE_EXT };
