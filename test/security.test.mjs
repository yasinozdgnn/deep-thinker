/**
 * Security scanner tests.
 * The old handlers returned "No critical vulnerabilities found" without opening the
 * file; these tests exist so that can never come back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { securityHandlers } from '../handlers/security.js';
import { scanFilesForRules, allSecurityRules, summarize } from '../security/scanner.js';
import { shannonEntropy } from '../security/rules.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-sec-'));

function writeFixture(name, content) {
  const target = path.join(root, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

const VULNERABLE = `
const { exec } = require('child_process');
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const password = "SuperSecret123!";
function run(input) {
  exec(\`ls \${input}\`);
  eval(input);
  const q = "SELECT * FROM users WHERE id = " + input;
  return q;
}
`;

test('real vulnerabilities are found with file, line and CWE', async () => {
  const file = writeFixture('bad.js', VULNERABLE);
  const result = await securityHandlers.security_scan({ filePath: file, scanType: 'full' });
  const text = result.content[0].text;

  assert.match(text, /Kritik|CRITICAL/i);
  assert.match(text, /CWE-798/, 'hardcoded credential CWE');
  assert.match(text, /CWE-78/, 'command injection CWE');
  assert.match(text, /CWE-95/, 'eval CWE');
  assert.match(text, /CWE-89/, 'SQL injection CWE');
  assert.match(text, /bad\.js:\d+:\d+/, 'file:line:column must be reported');
});

test('a clean file is not reported as vulnerable', async () => {
  const file = writeFixture('clean.js', 'export const add = (a, b) => a + b;\n');
  const result = await securityHandlers.security_scan({ filePath: file, scanType: 'full' });
  assert.match(result.content[0].text, /No matching patterns found/);
  assert.match(result.content[0].text, /not a proof of security/, 'the caveat must be present');
});

test('a missing path is an ERROR, never a clean verdict', async () => {
  const result = await securityHandlers.security_scan({
    filePath: path.join(root, 'does-not-exist.js'),
    scanType: 'full',
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not a clean result|Cannot scan/i);
});

test('placeholders are not reported as secrets', () => {
  const files = [
    {
      path: 'config.js',
      content: 'const apiKey = "your_key_here";\nconst password = "changeme";\n',
    },
  ];
  const findings = scanFilesForRules(files, allSecurityRules());
  assert.equal(findings.length, 0, JSON.stringify(findings));
});

test('connection strings with a password are detected', () => {
  const files = [{ path: 'db.js', content: 'const url = "postgres://admin:hunter2@db.local/app";\n' }];
  const findings = scanFilesForRules(files, allSecurityRules());
  assert.ok(findings.some((f) => f.ruleId === 'credential-in-url'));
});

test('severity summary counts match the findings', () => {
  const files = [{ path: 'x.js', content: VULNERABLE }];
  const findings = scanFilesForRules(files, allSecurityRules());
  const { counts, sorted } = summarize(findings);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(total, findings.length);
  assert.ok(sorted.length === findings.length);
});

test('entropy maths is sane', () => {
  assert.equal(shannonEntropy(''), 0);
  assert.equal(shannonEntropy('aaaa'), 0);
  assert.ok(shannonEntropy('aB3$xY9!qW2') > 3);
});

test('dependency_audit refuses to invent a verdict without a lockfile', async () => {
  const dir = path.join(root, 'no-lock');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0' } }));

  const result = await securityHandlers.dependency_audit({ projectPath: dir, packageManager: 'npm' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /package-lock\.json/);
});

test('secrets_scanner reads the files it claims to scan', async () => {
  const dir = path.join(root, 'secrets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.js'), 'const k = "AKIAIOSFODNN7EXAMPLE";\n');

  const result = await securityHandlers.secrets_scanner({ dirPath: dir, secretTypes: 'all' });
  assert.match(result.content[0].text, /AWS access key/i);
  assert.match(result.content[0].text, /Files read: 1/);
});

test('security_capabilities states the limits out loud', async () => {
  const result = await securityHandlers.security_capabilities();
  assert.match(result.content[0].text, /CANNOT/);
  assert.match(result.content[0].text, /Prove absence of vulnerabilities/);
});

test('.env is never read and a live key never reaches the report', async () => {
  const dir = path.join(root, 'env-leak');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), 'GO_API_KEY=sk-live-' + 'a'.repeat(40) + '\n');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n');

  const result = await securityHandlers.secrets_scanner({ dirPath: dir, secretTypes: 'all' });
  const text = result.content[0].text;

  assert.ok(!text.includes('a'.repeat(40)), 'the secret value must never appear in a report');
  assert.match(text, /Files read: 1/, '.env must be skipped');
});

test('matched credentials are masked in the excerpt', async () => {
  const file = writeFixture('mask.js', 'const aws = "AKIAIOSFODNN7EXAMPLE";\n');
  const result = await securityHandlers.security_scan({ filePath: file, scanType: 'full' });
  const text = result.content[0].text;

  assert.match(text, /AWS access key/i);
  assert.ok(!text.includes('AKIAIOSFODNN7EXAMPLE'), 'the raw key must be masked');
  assert.match(text, /AKIA\*+/);
});

test('a random string without a credential keyword is not reported (noise control)', async () => {
  const file = writeFixture('noise.js', 'const checksum = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";\n');
  const result = await securityHandlers.security_scan({ filePath: file, scanType: 'full' });
  assert.match(result.content[0].text, /No matching patterns found/);
});
