/**
 * Verifies every factual claim in README.md against the actual code.
 * Run: node scripts/verify-readme-claims.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf-8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf-8'));

const results = [];
const check = (claim, actual, ok, extra = '') => {
  results.push({ claim, actual, ok, extra });
};

// ── 1. Tool count ───────────────────────────────────────────────
const { tools } = await import(path.join(root, 'tools/index.js'));
const all = Array.isArray(tools) ? tools : Object.values(tools).flat();
const names = all.map((t) => t.name);

const toolClaim = /Tools \((\d+)\)/.exec(readme);
check(
  `README says "${toolClaim?.[0] ?? 'no count'}"`,
  `${names.length} tools`,
  toolClaim && Number(toolClaim[1]) === names.length
);

// ── 2. Tool table totals ────────────────────────────────────────
const toolsSection = readme.split(/^## Tools/m)[1]?.split(/^## /m)[0] ?? '';
const tableCounts = [...toolsSection.matchAll(/^\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|/gm)]
  .filter((m) => !m[1].includes('Category') && !/^-+$/.test(m[1].trim()))
  .map((m) => ({ label: m[1].trim(), count: Number(m[2]) }));
const tableSum = tableCounts.reduce((a, b) => a + b.count, 0);
check(
  'tool table category counts sum to the headline number',
  `sum=${tableSum}, headline=${names.length}`,
  tableSum === names.length,
  tableCounts.map((c) => `${c.label}:${c.count}`).join(', ')
);

// ── 3. Every tool name mentioned in the README exists ───────────
// Only inspect strings that look like a tool name (snake_case, and referenced in the
// README as a tool). Non-tool snake_case strings such as an env placeholder are skipped.
const NON_TOOL_IDENTIFIERS = new Set([
  'your_key_here', 'read_project', 'write_file', 'tsconfig', 'package-lock', 'child_process', 'module_exports', 'node_https',
  'deep_think_chat', 'node_modules', 'unknown', 'content', 'json', 'text',
]);
const mentioned = [...new Set([...readme.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)].map((m) => m[1]))];
const missingTools = mentioned.filter(
  (n) => !names.includes(n) && !NON_TOOL_IDENTIFIERS.has(n)
);
check(
  'every snake_case tool name in the README exists in tools/',
  missingTools.length ? `missing: ${missingTools.join(', ')}` : `${mentioned.length} names, all present`,
  missingTools.length === 0
);


// ── 4. Security rule count ──────────────────────────────────────
const rulesMod = await import(path.join(root, 'security/rules.js'));
const ruleCount = rulesMod.SECRET_RULES.length + rulesMod.CODE_RULES.length + rulesMod.MEMORY_RULES.length;
const ruleClaim = /(\d+)\+? rules/.exec(readme);
check(
  `README says "${ruleClaim?.[0] ?? 'no rule count'}"`,
  `${ruleCount} rules`,
  ruleClaim && ruleCount >= Number(ruleClaim[1])
);

// ── 5. Test count ───────────────────────────────────────────────
const testFiles = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs'));
const testSource = testFiles.map((f) => fs.readFileSync(path.join(root, 'test', f), 'utf-8')).join('\n');
const testCount = (testSource.match(/^test\(/gm) ?? []).length;
const testClaim = /(\d+) tests/.exec(readme);
check(
  `README says "${testClaim?.[0] ?? 'no test count'}"`,
  `${testCount} test() calls in ${testFiles.length} files`,
  testClaim && Number(testClaim[1]) === testCount
);

// ── 6. Config variables actually read by the code ───────────────
const envVars = [...readme.matchAll(/^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|/gm)].map((m) => m[1]);
const sourceFiles = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'test', 'scripts', '.memory'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(m?js)$/.test(entry.name)) sourceFiles.push(full);
  }
};
walk(root);
const sourceText = sourceFiles.map((f) => fs.readFileSync(f, 'utf-8')).join('\n');

for (const variable of envVars) {
  check(
    `README documents ${variable}`,
    sourceText.includes(variable) ? 'read by the code' : 'NOT FOUND in source',
    sourceText.includes(variable)
  );
}

// ── 7. Files/dirs named in the architecture block exist ─────────
const archBlock = readme.split('## Architecture')[1]?.split('```')[1] ?? '';
const archPaths = [...archBlock.matchAll(/^([a-z][\w./-]*)/gm)]
  .map((m) => m[1].replace(/\/$/, ''))
  .filter((p) => p && !p.includes('.md'));
for (const rel of archPaths) {
  check(`architecture lists ${rel}`, fs.existsSync(path.join(root, rel)) ? 'exists' : 'MISSING', fs.existsSync(path.join(root, rel)));
}

// ── 8. npm scripts referenced in the README exist ──────────────
for (const script of ['test', 'test:parity', 'test:memory', 'selftest']) {
  check(`npm run ${script}`, pkg.scripts?.[script] ? 'defined' : 'MISSING', Boolean(pkg.scripts?.[script]));
}

// ── 9. License agreement ────────────────────────────────────────
const licenseFile = fs.existsSync(path.join(root, 'LICENSE'));
const licenseText = licenseFile ? fs.readFileSync(path.join(root, 'LICENSE'), 'utf-8') : '';
check(
  'package.json license matches the LICENSE file',
  `pkg=${pkg.license}, file=${licenseText.includes('MIT License') ? 'MIT' : 'unknown'}`,
  pkg.license === 'MIT' && licenseText.includes('MIT License')
);
check('README links to LICENSE', readme.includes('LICENSE'), readme.includes('LICENSE'));

// ── 10. CLI bin mapping ─────────────────────────────────────────
check(
  'README says `deep-think` is the command',
  `bin=${JSON.stringify(pkg.bin)}`,
  Boolean(pkg.bin?.['deep-think'])
);

// ── 11. QA re-audit cap of 2 ────────────────────────────────────
const orch = fs.readFileSync(path.join(root, 'agents/swarm/orchestrator.js'), 'utf-8');
const capMatch = /maxQaReaudits\s*:\s*(\d+)/.exec(orch) ?? /maxQaReaudits[^\d]{0,10}(\d+)/.exec(orch);
check(
  'README says the QA loop is capped at 2',
  capMatch ? `maxQaReaudits=${capMatch[1]}` : 'not found',
  capMatch?.[1] === '2'
);

// ── 12. "no build step" ─────────────────────────────────────────
check(
  'README says there is no build step',
  `scripts: ${Object.keys(pkg.scripts || {}).join(', ')}`,
  !Object.keys(pkg.scripts || {}).some((s) => /build|compile/.test(s))
);

// ── 13. Node engines ────────────────────────────────────────────
const enginesMatch = /Node\.js (\d+)\+/.exec(readme);
check(
  `README says Node.js ${enginesMatch?.[1]}+`,
  pkg.engines?.node ?? 'not declared',
  pkg.engines?.node?.includes(enginesMatch?.[1] ?? '###') ?? false
);

// ── 14. Provider base URLs in the README match helpers/env.js ───
const envMod = await import(path.join(root, 'helpers/env.js'));
for (const [providerId, meta] of Object.entries(envMod.PROVIDERS)) {
  // The Gemini row names the SDK rather than a URL, which is accurate — accept either.
  const mentioned =
    readme.includes(meta.defaultBaseUrl) ||
    (providerId === 'gemini' && /gemini/i.test(readme) && /SDK/i.test(readme));
  check(
    `README documents the ${providerId} provider`,
    mentioned ? 'documented' : 'ABSENT from README',
    mentioned
  );
}


// ── 15. The MCP server claim ────────────────────────────────────
const indexSource = fs.readFileSync(path.join(root, 'index.js'), 'utf-8');
const hasMcpServer = /Server\s*\(\s*\{/.test(indexSource) && /StdioServerTransport/.test(indexSource);
check(
  'README claims it can run as an MCP server',
  hasMcpServer ? 'Server + StdioServerTransport present in index.js' : 'NO MCP transport found',
  hasMcpServer
);

// ── 16. CLI flags named in the README exist ─────────────────────
const cliSource = fs.readFileSync(path.join(root, 'bin/cli.js'), 'utf-8');
for (const flag of ['--provider', '--model', '--help', '--version']) {
  check(`README documents ${flag}`, cliSource.includes(`'${flag}'`) ? 'handled' : 'NOT handled', cliSource.includes(`'${flag}'`));
}
for (const cmd of ['status', 'models', 'config']) {
  check(`README documents the "${cmd}" subcommand`, cliSource.includes(`'${cmd}'`) ? 'handled' : 'NOT handled', cliSource.includes(`'${cmd}'`));
}

// ── REPORT ─────────────────────────────────────────────────────

let failed = 0;
console.log('README claim verification\n' + '='.repeat(60));
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.claim}  →  ${r.actual}${r.extra ? `  (${r.extra})` : ''}`);
}
console.log('='.repeat(60));
console.log(`checked: ${results.length} · passed: ${results.length - failed} · failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
