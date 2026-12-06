/**
 * Integration-level invariants that used to be broken in production.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { handlers } from '../handlers/index.js';
import { tools } from '../tools/index.js';
import { getSessionId, resetSessionId } from '../helpers/providers/go.js';
import { robustJSONParse } from '../helpers/json-utils.js';

const getAllTools = () => (Array.isArray(tools) ? tools : Object.values(tools).flat());

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-integ-'));

test('every declared tool has a handler and every handler is declared', () => {
  const tools = getAllTools();
  const declaredNames = tools.map((t) => t.name);
  const handlerNames = Object.keys(handlers);

  const missing = declaredNames.filter((name) => !handlers[name]);
  const undeclared = handlerNames.filter((name) => !declaredNames.includes(name));

  assert.deepEqual(missing, [], `declared but not implemented: ${missing.join(', ')}`);
  assert.deepEqual(undeclared, [], `implemented but not declared: ${undeclared.join(', ')}`);
});

test('no duplicate tool names and every schema is an object', () => {
  const tools = getAllTools();
  const names = tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, 'duplicate tool name detected');
  for (const tool of tools) {
    assert.equal(typeof tool.name, 'string');
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} has no object schema`);
  }
});

test('handlers return the MCP result shape and never reject on empty args', async (t) => {
  // Model-backed handlers are exercised in their own tests. Here we point the client
  // at a provider with no key so every model call fails instantly and offline: this
  // asserts the ERROR PATH shape (a handler must return a result, never reject).
  const savedProvider = process.env.AI_PROVIDER;
  const savedGo = process.env.GO_API_KEY;
  const savedGoAlias = process.env.OPENCODE_GO_API_KEY;
  const savedZen = process.env.ZEN_API_KEY;
  const savedZenAlias = process.env.OPENCODE_ZEN_API_KEY;

  process.env.AI_PROVIDER = 'go';
  process.env.GO_API_KEY = '';
  process.env.OPENCODE_GO_API_KEY = '';
  process.env.ZEN_API_KEY = '';
  process.env.OPENCODE_ZEN_API_KEY = '';

  t.after(() => {
    const restore = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore('AI_PROVIDER', savedProvider);
    restore('GO_API_KEY', savedGo);
    restore('OPENCODE_GO_API_KEY', savedGoAlias);
    restore('ZEN_API_KEY', savedZen);
    restore('OPENCODE_ZEN_API_KEY', savedZenAlias);
  });

  // Genuinely long-running / side-effecting handlers are covered by dedicated tests.
  const skip = new Set([
    'run_swarm', 'execute_mission', 'start_watcher', 'stop_watcher',
    'run_in_sandbox', 'execute_command', 'create_project', 'add_dependency',
    'git_commit', 'git_push', 'git_pull', 'git_init', 'create_branch',
    'index_codebase', 'dependency_audit', 'remember', 'recall', 'log',
  ]);

  const failures = [];
  for (const [name, fn] of Object.entries(handlers)) {
    if (skip.has(name) || typeof fn !== 'function') continue;
    try {
      const result = await fn({});
      if (!result || !Array.isArray(result.content) || !result.content[0]?.text) {
        failures.push(`${name}: bad shape → ${JSON.stringify(result)?.slice(0, 80)}`);
      }
    } catch (error) {
      failures.push(`${name}: rejected → ${error.message}`);
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});


test('the OpenCode Go session id is stable within a process (required by the API)', () => {
  resetSessionId();
  const first = getSessionId();
  const second = getSessionId();
  assert.equal(first, second);
  assert.equal(typeof first, 'string');
  assert.ok(first.length > 8);
  resetSessionId();
  assert.notEqual(getSessionId(), first, 'reset must produce a new session id');
});

test('robustJSONParse keeps a URL containing // intact (comment stripper regression)', () => {
  const input = '{"base":"https://opencode.ai/zen/go/v1","n":1}';
  const parsed = robustJSONParse(input);
  assert.equal(parsed.base, 'https://opencode.ai/zen/go/v1');
});

test('git handlers refuse a non-repository instead of reporting a fake diff', async () => {
  const result = await handlers.git_diff_explain({ repoPath: workspace });
  const text = result.content[0].text;
  assert.match(text, /not a git work tree|no changes|failed/i);
});

test('write_file stays inside the workspace and refuses an escape', async () => {
  const inside = path.join(workspace, 'inside.txt');
  const ok = await handlers.write_file({ filePath: inside, content: 'hello', projectPath: workspace });
  assert.equal(ok.isError, undefined, ok.content?.[0]?.text);
  assert.equal(fs.readFileSync(inside, 'utf-8'), 'hello');

  const escape = await handlers.write_file({
    filePath: '/etc/dt-should-not-exist',
    content: 'x',
    projectPath: workspace,
  });
  assert.equal(escape.isError, true);
});

test('read_file on a directory is refused with an explanation', async () => {
  const result = await handlers.read_file({ filePath: workspace, projectPath: workspace });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /directory/i);
});

