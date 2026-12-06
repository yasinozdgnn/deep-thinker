/**
 * Path confinement and file helper tests.
 * These are the security-critical ones: a model-supplied path must never escape
 * the workspace root.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  resolveSafePath,
  validateFilePath,
  readFileContent,
  writeFileContent,
  searchFiles,
  getWorkspaceRoot,
} from '../helpers/file-utils.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-files-'));

test('paths inside the root are allowed', () => {
  assert.equal(resolveSafePath('src/app.js', { root }).ok, true);
  assert.equal(resolveSafePath(path.join(root, 'src/app.js'), { root }).ok, true);
  assert.equal(resolveSafePath('.', { root }).ok, true);
});

test('absolute paths outside the root are refused', () => {
  const result = resolveSafePath('/etc/passwd', { root });
  assert.equal(result.ok, false);
  assert.match(result.reason, /escapes the workspace root/);
});

test('parent-directory traversal is refused', () => {
  for (const attempt of ['../../../etc/shadow', '../../package.json', '../outside.txt']) {
    const result = resolveSafePath(attempt, { root });
    assert.equal(result.ok, false, `${attempt} must be refused`);
  }
});

test('a symlink pointing outside the root is refused', () => {
  const link = path.join(root, 'escape-link');
  fs.symlinkSync('/etc', link);
  const result = resolveSafePath('escape-link/passwd', { root });
  assert.equal(result.ok, false);
});

test('null bytes in a path are refused', () => {
  const result = resolveSafePath('src/app.js\0.png', { root });
  assert.equal(result.ok, false);
  assert.match(result.reason, /null byte/);
});

test('validateFilePath keeps its legacy shape', () => {
  const good = validateFilePath('src/index.js', { root });
  assert.equal(good.valid, true);

  const bad = validateFilePath('/etc/passwd', { root });
  assert.equal(bad.valid, false);
  assert.equal(bad.error.isError, true);
});

test('an empty string can be written (the old code turned "" into undefined)', async () => {
  const target = path.join(root, 'empty.txt');
  await writeFileContent(target, '', { root });
  assert.equal(fs.readFileSync(target, 'utf-8'), '');
});

test('non-string content is refused with a clear message', async () => {
  await assert.rejects(
    () => writeFileContent(path.join(root, 'x.txt'), undefined, { root }),
    /Refusing to write non-string content/
  );
});

test('reading a missing file reports the reason instead of throwing raw ENOENT', async () => {
  await assert.rejects(() => readFileContent('nope.txt', { root }), /File not found/);
});

test('searchFiles finds every matching line (the /g lastIndex bug lost half of them)', async () => {
  const dir = path.join(root, 'search-dir');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.js'), 'foo\nfoo\nfoo\nfoo\n');

  const results = await searchFiles('search-dir', 'foo', null, { root });
  assert.equal(results.length, 4, `expected 4 matches, got ${results.length}`);
});

test('searchFiles reports an invalid regex instead of crashing the caller', async () => {
  await assert.rejects(() => searchFiles('.', 'foo(', null, { root }), /Invalid search pattern/);
});

test('extensions filter accepts an array or a comma string', async () => {
  const dir = path.join(root, 'ext-dir');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'one.js'), 'needle');
  fs.writeFileSync(path.join(dir, 'two.py'), 'needle');

  assert.equal((await searchFiles('ext-dir', 'needle', 'js', { root })).length, 1);
  assert.equal((await searchFiles('ext-dir', 'needle', ['py'], { root })).length, 1);
});

test('getWorkspaceRoot falls back to the process cwd', () => {
  assert.equal(getWorkspaceRoot(), process.cwd());
  assert.equal(getWorkspaceRoot('/tmp'), '/tmp');
});
