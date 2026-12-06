/**
 * Security tool implementations.
 *
 * Previous versions of these handlers returned canned strings such as
 * "No critical vulnerabilities found" WITHOUT OPENING THE FILE. Every handler below
 * reads real bytes and reports what it actually found; when it cannot measure
 * something it says so instead of inventing a verdict.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  collectFiles,
  scanFilesForRules,
  detectEntropySecrets,
  allSecurityRules,
  formatFindings,
  runNpmAudit,
  directorySize,
  summarize,
} from '../security/scanner.js';
import { CAPABILITIES } from '../security/capabilities.js';
import { MEMORY_RULES, applyRules, languageFromPath } from '../security/rules.js';
import { resolveSafePath, getWorkspaceRoot } from '../helpers/file-utils.js';
import { callAI } from '../helpers/index.js';

function ok(text) {
  return { content: [{ type: 'text', text }] };
}
function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

const QUICK_RULES = () => allSecurityRules().filter((r) => r.severity === 'critical' || r.severity === 'high');

export const securityHandlers = {
  security_scan: async (args = {}) => {
    const { filePath, scanType = 'full' } = args;
    if (!filePath) return fail('security_scan requires `filePath` (a file or a directory).');

    let collected;
    try {
      collected = await collectFiles(filePath);
    } catch (error) {
      return fail(`Cannot scan: ${error.message}`);
    }
    if (collected.files.length === 0) {
      return fail(`No readable source files found at ${filePath}. Nothing was scanned — this is not a clean result.`);
    }

    const rules = scanType === 'quick' ? QUICK_RULES() : allSecurityRules();
    const findings = scanFilesForRules(collected.files, rules);
    if (scanType !== 'quick') findings.push(...detectEntropySecrets(collected.files));

    const header =
      `🔒 **Security scan** — ${scanType}\n` +
      `Target: ${filePath}\n` +
      `Files read: ${collected.files.length}${collected.skipped ? ` (${collected.skipped} skipped: binary/too large)` : ''}` +
      `${collected.truncated ? ' — file limit reached, results are partial' : ''}\n` +
      `Rules applied: ${rules.length}\n\n`;

    return ok(header + formatFindings(findings, { scanned: collected.files.length }));
  },

  dependency_audit: async (args = {}) => {
    const { projectPath = '.', packageManager = 'npm' } = args;
    const root = getWorkspaceRoot(projectPath);
    const resolved = resolveSafePath('.', { root });
    if (!resolved.ok) return fail(`Invalid project path: ${resolved.error || resolved.reason}`);

    let pkg;
    try {
      pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf-8'));
    } catch (error) {
      return fail(`No readable package.json in ${root}: ${error.message}`);
    }

    const depCount =
      Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length;

    if (packageManager !== 'npm') {
      return fail(
        `Only npm is supported for a real audit right now (asked for "${packageManager}"). ` +
          `Detected ${depCount} declared dependencies in package.json — run the equivalent audit command manually.`
      );
    }

    let hasLock = true;
    try {
      await fs.access(path.join(root, 'package-lock.json'));
    } catch {
      hasLock = false;
    }
    if (!hasLock) {
      return fail(
        `No package-lock.json in ${root}. "npm audit" needs a lockfile, so the dependency set cannot be resolved. ` +
          `Declared dependencies: ${depCount}. Run npm install first, then re-audit.`
      );
    }

    const audit = await runNpmAudit(root);
    if (!audit.ok) {
      return fail(`npm audit failed: ${String(audit.error).slice(0, 500)}`);
    }

    const meta = audit.data?.metadata?.vulnerabilities || {};
    const advisories = Object.values(audit.data?.vulnerabilities || {});
    const lines = advisories
      .filter((a) => a.severity !== 'info')
      .slice(0, 30)
      .map((a) => `• [${String(a.severity).toUpperCase()}] ${a.name}${a.range ? ` (${a.range})` : ''} — ${a.via?.map?.((v) => (typeof v === 'string' ? v : v.title)).filter(Boolean).join('; ') || 'see advisory'}`);

    const summary =
      `Kritik ${meta.critical || 0} · Yüksek ${meta.high || 0} · Orta ${meta.moderate || 0} · ` +
      `Düşük ${meta.low || 0} · Bilgi ${meta.info || 0}`;

    const body =
      `🔒 **Dependency audit (npm)**\n` +
      `Project: ${root}\n` +
      `Declared dependencies: ${depCount}\n` +
      `Audited packages: ${meta.totalDependencies ?? 'unknown'}\n\n` +
      `${summary}\n\n` +
      (lines.length ? lines.join('\n') : 'No advisories returned by npm.');

    return meta.critical || meta.high ? { ...ok(body), isError: false } : ok(body);
  },

  secrets_scanner: async (args = {}) => {
    const { dirPath = '.', secretTypes = 'all' } = args;
    let collected;
    try {
      collected = await collectFiles(dirPath);
    } catch (error) {
      return fail(`Cannot scan: ${error.message}`);
    }
    if (collected.files.length === 0) {
      return fail(`No readable files found at ${dirPath}. Nothing was scanned.`);
    }

    const findings = detectEntropySecrets(collected.files);
    findings.push(
      ...scanFilesForRules(collected.files, allSecurityRules().filter((r) => r.cwe === 'CWE-798'))
    );

    const header =
      `🔑 **Secrets scan** (${secretTypes})\n` +
      `Directory: ${dirPath}\n` +
      `Files read: ${collected.files.length}\n\n`;

    return ok(header + formatFindings(findings, { scanned: collected.files.length }));
  },

  api_security: async (args = {}) => {
    const { apiSpec, securityHeaders = false, authType } = args;
    if (!apiSpec) return fail('api_security requires `apiSpec` (a path to code, a spec file, or a URL).');

    let collected;
    try {
      collected = await collectFiles(apiSpec);
    } catch (error) {
      return fail(
        `Cannot read "${apiSpec}": ${error.message}. A remote URL is not fetched by this tool — download the spec first.`
      );
    }
    if (collected.files.length === 0) {
      return fail(`No readable files at ${apiSpec}. Nothing was analysed.`);
    }

    const apiRules = allSecurityRules().filter((r) =>
      ['CWE-89', 'CWE-22', 'CWE-601', 'CWE-942', 'CWE-295', 'CWE-79'].includes(r.cwe)
    );
    const findings = scanFilesForRules(collected.files, apiRules);

    const combined = collected.files.map((f) => f.content).join('\n');
    const authHints = [];
    if (/\/api\//.test(combined) || /router\./.test(combined) || /app\.(get|post|put|delete)/.test(combined)) {
      if (!/(auth|authenticate|authorize|requireAuth|verifyToken|middleware)/i.test(combined)) {
        authHints.push('No authentication/authorization helper name appears anywhere in the scanned code.');
      }
    }
    if (securityHeaders && !/(helmet|Content-Security-Policy|X-Frame-Options|Strict-Transport-Security)/i.test(combined)) {
      authHints.push('No security-header library or header name found (helmet, CSP, X-Frame-Options, HSTS).');
    }
    if (authType && !new RegExp(authType, 'i').test(combined)) {
      authHints.push(`Declared auth type "${authType}" does not appear in the code.`);
    }

    const body =
      `🔒 **API security analysis**\n` +
      `Target: ${apiSpec}\n` +
      `Files read: ${collected.files.length}\n` +
      `Method: pattern matching over the source (heuristic, not a runtime test)\n\n` +
      (authHints.length ? `**Observations**\n${authHints.map((h) => `• ${h}`).join('\n')}\n\n` : '') +
      formatFindings(findings, { scanned: collected.files.length });

    return ok(body);
  },

  bundle_analysis: async (args = {}) => {
    const { projectPath = '.', framework, target } = args;
    const root = getWorkspaceRoot(projectPath);
    const candidates = ['.next', 'dist', 'build', 'out', '.output', 'coverage'];
    const found = [];

    for (const dir of candidates) {
      const full = path.join(root, dir);
      try {
        const stat = await fs.stat(full);
        if (!stat.isDirectory()) continue;
        const size = await directorySize(full);
        found.push({ dir, ...size });
      } catch {
        // not present
      }
    }

    if (found.length === 0) {
      return fail(
        `No build output found in ${root} (looked for ${candidates.join(', ')}). ` +
          `Run the build first — this tool measures what exists, it does not estimate.`
      );
    }

    const lines = found.map(
      (f) => `• ${f.dir}: ${(f.bytes / 1024 / 1024).toFixed(2)} MB across ${f.files} files`
    );
    return ok(
      `📦 **Bundle analysis**\n` +
        `Project: ${root}\n` +
        `Framework: ${framework || 'not specified'} · Target: ${target || 'not specified'}\n\n` +
        `${lines.join('\n')}\n\n` +
        `These are on-disk sizes of real build output. Gzip/brotli transfer sizes are not measured here.`
    );
  },

  memory_leak_detect: async (args = {}) => {
    const { filePath, language } = args;
    if (!filePath) return fail('memory_leak_detect requires `filePath`.');

    let collected;
    try {
      collected = await collectFiles(filePath);
    } catch (error) {
      return fail(`Cannot read: ${error.message}`);
    }
    if (collected.files.length === 0) return fail(`No readable files at ${filePath}.`);

    const findings = [];
    for (const file of collected.files) {
      const lang = language || languageFromPath(file.path);
      const hits = applyRules(file.content, MEMORY_RULES, lang);
      for (const hit of hits) findings.push({ ...hit, file: file.path });

      // Paired-occurrence checks: a match count difference is the real signal.
      const intervals = (file.content.match(/setInterval\s*\(/g) || []).length;
      const clears = (file.content.match(/clearInterval\s*\(/g) || []).length;
      if (intervals > clears) {
        findings.push({
          ruleId: 'interval-unbalanced',
          severity: 'high',
          cwe: 'CWE-401',
          message: `${intervals} setInterval call(s) but only ${clears} clearInterval call(s)`,
          file: file.path,
          line: 1,
          column: 1,
          excerpt: 'unbalanced timers keep closures and memory alive',
        });
      }
      const listeners = (file.content.match(/addEventListener\s*\(/g) || []).length;
      const removers = (file.content.match(/removeEventListener\s*\(/g) || []).length;
      if (listeners > removers) {
        findings.push({
          ruleId: 'listener-unbalanced',
          severity: 'medium',
          cwe: 'CWE-401',
          message: `${listeners} addEventListener call(s) but only ${removers} removeEventListener call(s)`,
          file: file.path,
          line: 1,
          column: 1,
          excerpt: 'listener leak if the component/connection is recreated',
        });
      }
    }

    return ok(
      `🧠 **Memory leak heuristics**\n` +
        `Files read: ${collected.files.length}\n\n` +
        formatFindings(findings, { scanned: collected.files.length })
    );
  },

  api_response_time: async (args = {}) => {
    const { apiEndpoint, method = 'GET', iterations = 5 } = args;
    if (!apiEndpoint || !/^https?:\/\//i.test(apiEndpoint)) {
      return fail('api_response_time requires an absolute http(s) URL in `apiEndpoint`.');
    }
    const runs = Math.min(Math.max(parseInt(iterations, 10) || 5, 1), 50);

    const { default: axios } = await import('axios');
    const samples = [];
    const errors = [];

    for (let i = 0; i < runs; i++) {
      const started = performance.now();
      try {
        const response = await axios.request({
          url: apiEndpoint,
          method: String(method).toUpperCase(),
          timeout: 30000,
          validateStatus: () => true,
          maxRedirects: 0,
        });
        samples.push({ ms: performance.now() - started, status: response.status });
      } catch (error) {
        errors.push(error.message);
      }
    }

    if (samples.length === 0) {
      return fail(`All ${runs} request(s) failed: ${errors.slice(0, 3).join(' | ')}`);
    }

    const times = samples.map((s) => s.ms).sort((a, b) => a - b);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))];

    return ok(
      `⏱️ **API response time** (measured)\n` +
        `Endpoint: ${String(method).toUpperCase()} ${apiEndpoint}\n` +
        `Requests: ${samples.length} ok, ${errors.length} failed\n\n` +
        `• min: ${times[0].toFixed(0)} ms\n` +
        `• avg: ${avg.toFixed(0)} ms\n` +
        `• p95: ${p95.toFixed(0)} ms\n` +
        `• max: ${times[times.length - 1].toFixed(0)} ms\n` +
        `• status codes: ${[...new Set(samples.map((s) => s.status))].join(', ')}`
    );
  },

  caching_strategy: async (args = {}) => {
    const { projectPath = '.', cacheType, useCase } = args;
    const root = getWorkspaceRoot(projectPath);

    let pkg = {};
    try {
      pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf-8'));
    } catch {
      // Optional.
    }
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const detected = ['redis', 'ioredis', 'memcached', 'lru-cache', 'node-cache', 'next'].filter((d) => deps[d]);

    let advice = '';
    try {
      advice = await callAI(
        `Project dependencies: ${Object.keys(deps).slice(0, 60).join(', ') || '(none detected)'}
Asked for cache type: ${cacheType || 'unspecified'}; use case: ${useCase || 'unspecified'}.

Give at most 6 concrete caching recommendations as a plain bullet list. Base them on the dependencies above. If the project has no cache library installed, say which one to add and why. Do not invent metrics.`
      );
    } catch (error) {
      return fail(`Could not produce advice (model call failed: ${error.message}). Detected cache libraries: ${detected.join(', ') || 'none'}`);
    }

    return ok(
      `💾 **Caching strategy**\n` +
        `Project: ${root}\n` +
        `Detected cache libraries: ${detected.join(', ') || 'none'}\n` +
        `Requested: ${cacheType || 'unspecified'} / ${useCase || 'unspecified'}\n\n` +
        `_This is model advice based on the dependency list above — no benchmark was run._\n\n` +
        advice
    );
  },

  security_capabilities: async () => ok(CAPABILITIES),
};
