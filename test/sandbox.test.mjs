/**
 * Sandbox tests — the promise must always settle and no parent secret may leak.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SandboxManager } from '../sandbox/index.js';

test('javascript runs and returns real stdout', async () => {
  const sandbox = new SandboxManager({ timeout: 10000 });
  const result = await sandbox.execute('console.log("hello from sandbox")', 'javascript');
  assert.equal(result.success, true);
  assert.match(result.stdout, /hello from sandbox/);
});

test('a non-zero exit is reported as failure, not success', async () => {
  const sandbox = new SandboxManager({ timeout: 10000 });
  const result = await sandbox.execute('process.exit(3)', 'javascript');
  assert.equal(result.success, false);
  assert.equal(result.exitCode, 3);
});

test('the sandbox does NOT isolate the host: document the real limit', async () => {
  // Honesty over marketing. Filesystem writes and outbound network are NOT blocked —
  // Node has no built-in namespace isolation. Anything stronger needs a container or
  // `node --experimental-permission`. If this test ever starts failing, the sandbox
  // gained real isolation and the docs must be updated.
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const probe = path.join(os.tmpdir(), `dt-sandbox-escape-${Date.now()}.txt`);

  const sandbox = new SandboxManager({ timeout: 10000 });
  // The sandbox runs ESM, so use a dynamic import rather than require().
  await sandbox.execute(
    `const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(probe)}, "escaped");`,
    'javascript'
  );

  const escaped = fs.existsSync(probe);
  if (escaped) fs.unlinkSync(probe);
  assert.equal(
    escaped,
    true,
    'Filesystem writes outside the temp dir are possible — keep the documentation warning in place'
  );
});

test('an endless loop is killed and the promise still settles', async () => {
  const sandbox = new SandboxManager({ timeout: 1200, killGraceMs: 300 });
  const started = Date.now();
  const result = await sandbox.execute('while (true) {}', 'javascript');
  const elapsed = Date.now() - started;

  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.ok(elapsed < 15000, `settled in ${elapsed}ms`);
});

test('a child that ignores SIGTERM is still killed (SIGKILL escalation)', async () => {
  const code = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
  const sandbox = new SandboxManager({ timeout: 800, killGraceMs: 200 });
  const started = Date.now();
  const result = await sandbox.execute(code, 'javascript');
  const elapsed = Date.now() - started;

  assert.equal(result.success, false);
  assert.ok(elapsed < 15000, `escalation took ${elapsed}ms`);
});

test('parent environment secrets are not inherited', async () => {
  process.env.DEEP_THINKER_TEST_SECRET = 'super-secret-value';
  try {
    const sandbox = new SandboxManager({ timeout: 10000 });
    const result = await sandbox.execute(
      'console.log(process.env.DEEP_THINKER_TEST_SECRET || "ABSENT")',
      'javascript'
    );
    assert.match(result.stdout, /ABSENT/);
  } finally {
    delete process.env.DEEP_THINKER_TEST_SECRET;
  }
});

test('huge output is capped and says so', async () => {
  const sandbox = new SandboxManager({ timeout: 10000, maxBuffer: 5000 });
  const result = await sandbox.execute('console.log("x".repeat(200000))', 'javascript');
  assert.ok(result.stdout.length < 200000);
  assert.match(result.stdout, /truncated/);
});

test('an unsupported language is reported, not silently executed', async () => {
  const sandbox = new SandboxManager({ timeout: 5000 });
  const result = await sandbox.execute('echo hi', 'cobol');
  assert.equal(result.success, false);
  assert.match(result.error, /Unsupported language/);
});

test('empty code is refused', async () => {
  const sandbox = new SandboxManager();
  const result = await sandbox.execute('   ', 'javascript');
  assert.equal(result.success, false);
});

test('strict mode denies a filesystem escape (verified, not assumed)', async () => {
  const previous = process.env.DEEP_THINKER_SANDBOX_MODE;
  process.env.DEEP_THINKER_SANDBOX_MODE = 'strict';
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const probe = path.join(os.tmpdir(), `dt-strict-escape-${Date.now()}.txt`);

  try {
    const { SandboxManager: StrictSandbox, detectIsolation } = await import('../sandbox/index.js');
    const caps = detectIsolation();
    if (!caps.permissionModel) {
      // Older Node: the platform cannot enforce it, and the code must say so.
      const sandbox = new StrictSandbox();
      assert.equal(sandbox.describeIsolation('javascript').filesystem, 'not enforced for javascript');
      return;
    }

    const sandbox = new StrictSandbox();
    const report = sandbox.describeIsolation('javascript');
    assert.equal(report.mode, 'strict');
    assert.match(report.filesystem, /denied outside the run directory/);
    assert.match(report.childProcess, /blocked/);

    await sandbox.execute(
      `const fs = await import("node:fs"); fs.writeFileSync(${JSON.stringify(probe)}, "escaped");`,
      'javascript'
    );
    const escaped = fs.existsSync(probe);
    if (escaped) fs.unlinkSync(probe);
    assert.equal(escaped, false, 'strict mode must deny writes outside the run directory');
  } finally {
    if (previous === undefined) delete process.env.DEEP_THINKER_SANDBOX_MODE;
    else process.env.DEEP_THINKER_SANDBOX_MODE = previous;
  }
});

test('strict mode reports honestly for a non-Node interpreter', async () => {
  const previous = process.env.DEEP_THINKER_SANDBOX_MODE;
  process.env.DEEP_THINKER_SANDBOX_MODE = 'strict';
  try {
    const { SandboxManager: StrictSandbox } = await import('../sandbox/index.js');
    const report = new StrictSandbox().describeIsolation('python');
    // Node's permission flags cannot restrain another interpreter; the report must say so.
    assert.match(report.filesystem, /not enforced for python/);
  } finally {
    if (previous === undefined) delete process.env.DEEP_THINKER_SANDBOX_MODE;
    else process.env.DEEP_THINKER_SANDBOX_MODE = previous;
  }
});
