/**
 * Language (AI_LANG / --lang) tests.
 *
 * The last test drives the real client against a local fake provider, so the assertion is
 * about the actual HTTP payload: prose calls carry the language line, structured JSON calls
 * do not. No network and no API key are involved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { getLanguage, normalizeLanguage, describeLanguage, DEFAULT_LANGUAGE } from '../helpers/env.js';
import {
  withLanguageInstruction,
  applyLanguageOptions,
  STRUCTURED_CALL_OPTIONS,
  callAI,
  callAIJson,
} from '../helpers/ai-client.js';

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

test('getLanguage defaults to en and normalises the codes people actually type', () => {
  assert.equal(DEFAULT_LANGUAGE, 'en');
  delete process.env.AI_LANG;
  assert.equal(getLanguage(), 'en');
  withEnv({ AI_LANG: '' }, () => assert.equal(getLanguage(), 'en'));
  withEnv({ AI_LANG: 'tr' }, () => assert.equal(getLanguage(), 'tr'));
  withEnv({ AI_LANG: 'TR' }, () => assert.equal(getLanguage(), 'tr'));
  withEnv({ AI_LANG: 'tr-TR' }, () => assert.equal(getLanguage(), 'tr'));
  withEnv({ AI_LANG: 'de_DE' }, () => assert.equal(getLanguage(), 'de'));
  assert.equal(normalizeLanguage('nonsense language'), 'en');
  assert.equal(describeLanguage('tr'), 'Turkish (tr)');
});

test('the language line is appended for non-English and never for English', () => {
  const base = 'You are a senior engineer.';

  assert.equal(withLanguageInstruction(base, 'en'), base);
  assert.equal(withLanguageInstruction(base, undefined), base);

  const turkish = withLanguageInstruction(base, 'tr');
  assert.match(turkish, /^You are a senior engineer\.\n\n/);
  assert.match(turkish, /Turkish \(tr\)/);
  assert.match(turkish, /code, identifiers, file paths, commands and JSON keys exactly as written/i);
  assert.equal(turkish.split('\n').length, base.split('\n').length + 2);

  // An empty base prompt still gets the instruction, otherwise a bare call would be English.
  assert.match(withLanguageInstruction('', 'de'), /German \(de\)/);
});

test('structured calls opt out of the language line', () => {
  withEnv({ AI_LANG: 'tr' }, () => {
    const prose = applyLanguageOptions({ useSystemPrompt: true });
    assert.match(prose.systemPrompt, /Turkish \(tr\)/);

    const structured = applyLanguageOptions({ useSystemPrompt: true, ...STRUCTURED_CALL_OPTIONS });
    assert.equal(structured.systemPrompt, undefined);
    assert.equal(structured.langInstruction, false);
  });
});

test('callAI sends the language line and callAIJson does not', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(body || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"summary":"ok"}' }, finish_reason: 'stop' }] }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    process.env.AI_PROVIDER = 'go';
    process.env.GO_API_KEY = 'sk-test-' + 'a'.repeat(30);
    process.env.GO_API_BASE = `http://127.0.0.1:${port}`;
    process.env.AI_LANG = 'tr';

    await callAI('Explain this function', { useSystemPrompt: true });
    const parsed = await callAIJson('Summarise this repository');
    assert.deepEqual(parsed, { summary: 'ok' });

    assert.equal(requests.length, 2, 'both calls must have reached the provider');

    const proseSystem = requests[0].messages.find((m) => m.role === 'system');
    assert.ok(proseSystem, 'the prose call must carry a system message');
    assert.match(proseSystem.content, /Turkish \(tr\)/);

    const structuredSystem = requests[1].messages.find((m) => m.role === 'system');
    assert.equal(structuredSystem, undefined, 'JSON calls must not receive the language line');
    assert.equal(requests[1].messages.length, 1);
    assert.equal(requests[1].messages[0].role, 'user');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const key of ['AI_PROVIDER', 'GO_API_KEY', 'GO_API_BASE', 'AI_LANG']) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
});
