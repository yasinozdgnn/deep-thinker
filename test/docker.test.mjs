/**
 * docker_build_image tests.
 *
 * Nothing here builds an image: the point of these tests is that the handler refuses
 * often enough that a real `docker build` can only ever happen after an explicit opt-in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { devopsHandlers } from '../handlers/devops.js';
import { devopsTools } from '../tools/devops.js';

const savedFlag = process.env.DEEP_THINKER_ALLOW_DOCKER;

async function withFlag(value, fn) {
  if (value === undefined) delete process.env.DEEP_THINKER_ALLOW_DOCKER;
  else process.env.DEEP_THINKER_ALLOW_DOCKER = value;
  try {
    return await fn();
  } finally {
    if (savedFlag === undefined) delete process.env.DEEP_THINKER_ALLOW_DOCKER;
    else process.env.DEEP_THINKER_ALLOW_DOCKER = savedFlag;
  }
}

test('docker_build_image is declared with a schema and has a handler', () => {
  const declaration = devopsTools.find((tool) => tool.name === 'docker_build_image');
  assert.ok(declaration, 'docker_build_image must be declared in tools/devops.js');
  assert.equal(declaration.inputSchema.type, 'object');
  assert.ok(declaration.inputSchema.properties.projectPath);
  assert.ok(declaration.inputSchema.properties.tag);
  for (const field of declaration.inputSchema.required ?? []) {
    assert.ok(field in declaration.inputSchema.properties, `required "${field}" is not declared`);
  }
  assert.equal(typeof devopsHandlers.docker_build_image, 'function');
});

test('docker_build_image refuses without DEEP_THINKER_ALLOW_DOCKER=1', async () => {
  const result = await withFlag(undefined, () =>
    devopsHandlers.docker_build_image({ projectPath: process.cwd(), tag: 'dt-test:latest' })
  );

  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /DEEP_THINKER_ALLOW_DOCKER=1/);
  assert.match(text, /Nothing was built/);
});

test('docker_build_image never builds a project without a Dockerfile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dt-no-dockerfile-'));

  const result = await withFlag('1', () => devopsHandlers.docker_build_image({ projectPath: dir, tag: 'dt-test:latest' }));

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No Dockerfile/);
  assert.match(result.content[0].text, /Nothing was built/);
});

test('docker_build_image rejects an invalid image tag before touching docker', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dt-bad-tag-'));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM scratch\n', 'utf-8');

  const result = await withFlag('1', () =>
    devopsHandlers.docker_build_image({ projectPath: dir, tag: '--output=../escape' })
  );

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid image tag/);
  assert.match(result.content[0].text, /Nothing was built/);
});
