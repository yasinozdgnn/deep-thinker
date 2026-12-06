/**
 * generate_changelog tests.
 *
 * Every fixture is a real temporary git repository: the handler reads `git log`, so the
 * only honest way to test it is with actual commits. No provider key is required.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gitOpsHandlers } from '../handlers/git-ops.js';

const run = promisify(execFile);

async function git(cwd, args) {
  const { stdout } = await run('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function initRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dt-changelog-'));
  await git(dir, ['init', '-q']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'Changelog Test']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

async function commit(cwd, subject) {
  await git(cwd, ['commit', '-q', '--allow-empty', '-m', subject]);
  return git(cwd, ['rev-parse', '--short', 'HEAD']);
}

test('generate_changelog groups real commits by conventional type', async () => {
  const repo = await initRepo();
  const featHash = await commit(repo, 'feat(api): add alpha endpoint');
  const fixHash = await commit(repo, 'fix: correct beta rounding');
  await commit(repo, 'ci: tweak the pipeline');
  const looseHash = await commit(repo, 'Update readme wording');

  const result = await gitOpsHandlers.generate_changelog({ repoPath: repo });

  assert.ok(!result.isError, `expected success, got: ${result.content[0].text}`);
  const text = result.content[0].text;

  // Grouped sections carry the real subject and the real short hash.
  assert.match(text, /## Features \(1\)/);
  assert.match(text, new RegExp(`- \`${featHash}\` feat\\(api\\): add alpha endpoint`));
  assert.match(text, /## Bug Fixes \(1\)/);
  assert.match(text, new RegExp(`- \`${fixHash}\` fix: correct beta rounding`));

  // Anything without a recognised prefix lands in the neutral bucket, never dropped.
  assert.match(text, /## Changes \(2\)/);
  assert.match(text, /ci: tweak the pipeline/);
  assert.match(text, new RegExp(`- \`${looseHash}\` Update readme wording`));

  // No empty sections are invented.
  assert.doesNotMatch(text, /## Documentation/);
  assert.doesNotMatch(text, /## Performance/);
});

test('generate_changelog defaults to the last tag..HEAD when a tag exists', async () => {
  const repo = await initRepo();
  await commit(repo, 'feat: released feature');
  await git(repo, ['tag', 'v1.0.0']);
  const newHash = await commit(repo, 'fix: post-release fix');

  const result = await gitOpsHandlers.generate_changelog({ repoPath: repo });

  assert.ok(!result.isError);
  const text = result.content[0].text;
  assert.match(text, /last tag \(v1\.0\.0\)\.\.HEAD/);
  assert.match(text, new RegExp(`- \`${newHash}\` fix: post-release fix`));
  assert.doesNotMatch(text, /feat: released feature/);
  assert.match(text, /## Bug Fixes \(1\)/);
});

test('generate_changelog reports an honest error for an empty range', async () => {
  const repo = await initRepo();
  await commit(repo, 'feat: only commit');

  const result = await gitOpsHandlers.generate_changelog({ repoPath: repo, from: 'HEAD', to: 'HEAD' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No commits in/);
  assert.match(result.content[0].text, /no changelog was invented/);
  assert.doesNotMatch(result.content[0].text, /# Changelog/);
});

test('generate_changelog refuses a directory that is not a git work tree', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dt-not-a-repo-'));

  const result = await gitOpsHandlers.generate_changelog({ repoPath: dir });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not a git work tree/);
});
