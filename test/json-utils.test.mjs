/**
 * JSON parsing tests — model output is dirty, the parser must not be.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { robustJSONParse, parseJsonOrThrow } from '../helpers/json-utils.js';

test('plain JSON parses', () => {
  assert.deepEqual(robustJSONParse('{"a":1}'), { a: 1 });
});

test('markdown-fenced JSON parses', () => {
  const input = 'Here you go:\n```json\n{"status":"ok","n":42}\n```\nDone.';
  assert.deepEqual(robustJSONParse(input), { status: 'ok', n: 42 });
});

test('prose around an object does not break the parse', () => {
  const input = 'Sure, the plan is {"step":1,"files":["a.js"]} and that is all.';
  assert.deepEqual(robustJSONParse(input), { step: 1, files: ['a.js'] });
});

test('trailing commas are repaired', () => {
  assert.deepEqual(robustJSONParse('{"a":1,"b":2,}'), { a: 1, b: 2 });
});

test('comments are stripped outside strings only', () => {
  const input = '{\n  // a note\n  "url": "https://example.com/a//b",\n  "n": 1\n}';
  const parsed = robustJSONParse(input);
  assert.equal(parsed.url, 'https://example.com/a//b', 'a // inside a string must survive');
  assert.equal(parsed.n, 1);
});

test('braces inside strings do not confuse the extractor', () => {
  const input = 'text { "code": "function f() { return 1; }", "ok": true } tail';
  assert.deepEqual(robustJSONParse(input), { code: 'function f() { return 1; }', ok: true });
});

test('arrays parse', () => {
  assert.deepEqual(robustJSONParse('["a","b"]'), ['a', 'b']);
});

test('garbage returns null instead of throwing', () => {
  assert.equal(robustJSONParse('this is not json at all'), null);
  assert.equal(robustJSONParse(''), null);
  assert.equal(robustJSONParse(null), null);
  assert.equal(robustJSONParse(undefined), null);
});

test('an already-parsed object is passed through', () => {
  const object = { a: 1 };
  assert.equal(robustJSONParse(object), object);
});

test('parseJsonOrThrow names the context in its error', () => {
  assert.throws(() => parseJsonOrThrow('nope', 'QA audit'), /Could not parse JSON from QA audit/);
});
