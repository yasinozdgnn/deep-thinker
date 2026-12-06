/**
 * Environment resolution tests.
 * Run: node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import {
  normalizeProvider,
  getProvider,
  getProviderKey,
  getModel,
  getProviderBaseUrl,
  describeKey,
  PROVIDERS,
  ENV_PATH,
  ensureEnvFile,
} from '../helpers/env.js';

const savedEnv = { ...process.env };

function withEnv(vars, fn) {
  for (const key of Object.keys(vars)) process.env[key] = vars[key];
  try {
    return fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
}

test('normalizeProvider accepts the aliases the platform actually ships', () => {
  assert.equal(normalizeProvider('opencode-go'), 'go');
  assert.equal(normalizeProvider('OPENCODE_GO'), 'go');
  assert.equal(normalizeProvider('go'), 'go');
  assert.equal(normalizeProvider('zen'), 'zen');
  assert.equal(normalizeProvider('opencode-zen'), 'zen');
  assert.equal(normalizeProvider('openrouter'), 'openrouter');
  assert.equal(normalizeProvider('google'), 'gemini');
  assert.equal(normalizeProvider(''), 'go');
  assert.equal(normalizeProvider(undefined), 'go');
});

test('a key is picked up through its alias names', () => {
  const realKey = 'sk-test-' + 'a'.repeat(32);
  withEnv({ OPENCODE_GO_API_KEY: realKey, GO_API_KEY: '' }, () => {
    assert.equal(getProviderKey('go'), realKey);
  });
  withEnv({ GO_API_KEY: realKey, OPENCODE_GO_API_KEY: '' }, () => {
    assert.equal(getProviderKey('go'), realKey);
  });
});

test('placeholder values from .env.example are never treated as a key', () => {
  const placeholders = ['your_key_here', 'your_z...n', 'changeme', 'xxxxxxxxxxxx', 'short'];
  for (const placeholder of placeholders) {
    withEnv({ GO_API_KEY: placeholder, OPENCODE_GO_API_KEY: '' }, () => {
      assert.equal(getProviderKey('go'), '', `"${placeholder}" must not count as a key`);
    });
  }
});

test('describeKey never exposes the secret', () => {
  const key = 'super-secret-value-1234567890';
  withEnv({ GO_API_KEY: key, OPENCODE_GO_API_KEY: '' }, () => {
    const description = describeKey('go');
    assert.ok(!description.includes(key));
    assert.match(description, /\d+ chars/);
  });
});

test('each provider resolves its own base URL and model', () => {
  assert.equal(getProviderBaseUrl('go'), PROVIDERS.go.defaultBaseUrl);
  assert.equal(getProviderBaseUrl('zen'), PROVIDERS.zen.defaultBaseUrl);
  assert.ok(getModel('go').length > 0);
  assert.ok(getModel('zen').length > 0);
  assert.equal(getModel('go', 'explicit-model'), 'explicit-model');
});

test('ensureEnvFile creates a file without throwing and is idempotent', () => {
  const existed = fs.existsSync(ENV_PATH);
  const created = ensureEnvFile();
  assert.equal(fs.existsSync(ENV_PATH), true);
  if (!existed) assert.equal(created, true);
  assert.equal(ensureEnvFile(), false);
});

test('getProvider never throws on a missing AI_PROVIDER', () => {
  withEnv({ AI_PROVIDER: '' }, () => {
    assert.equal(typeof getProvider(), 'string');
  });
});
