#!/usr/bin/env node
/**
 * Tool/handler parity check.
 *
 * A declared tool without an implementation fails at runtime with `Error: Unknown tool`,
 * and an implementation without a declaration is invisible to the model. Both are silent
 * in normal use, so they are asserted here.
 *
 * Checks:
 *   1. every declared tool name has a handler;
 *   2. every handler is declared as a tool;
 *   3. no duplicate declarations;
 *   4. every declaration is well formed (name, description, object inputSchema,
 *      required ⊆ properties);
 *   5. every handler is a function.
 *
 * Exit code 0 = parity holds, 1 = it does not.
 */
import { tools } from '../tools/index.js';
import { handlers } from '../handlers/index.js';

const problems = [];

// ── 1. declarations ────────────────────────────────────────────
const declared = [];
const duplicates = [];
const decoded = new Set();

for (const tool of tools) {
  if (!tool || typeof tool !== 'object') {
    problems.push(`a declaration in tools/ is not an object: ${JSON.stringify(tool)?.slice(0, 80)}`);
    continue;
  }
  if (typeof tool.name !== 'string' || tool.name.trim() === '') {
    problems.push(`a declaration has no usable name: ${JSON.stringify(tool).slice(0, 120)}`);
    continue;
  }
  if (decoded.has(tool.name)) duplicates.push(tool.name);
  decoded.add(tool.name);
  declared.push(tool.name);

  if (typeof tool.description !== 'string' || tool.description.trim() === '') {
    problems.push(`${tool.name}: missing description`);
  }
  const schema = tool.inputSchema;
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') {
    problems.push(`${tool.name}: inputSchema must be an object schema with type:"object"`);
    continue;
  }
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const field of required) {
    if (!Object.prototype.hasOwnProperty.call(properties, field)) {
      problems.push(`${tool.name}: required field "${field}" is not in inputSchema.properties`);
    }
  }
}

for (const name of duplicates) problems.push(`${name}: declared more than once in tools/`);

// ── 2. implementations ─────────────────────────────────────────
const implemented = Object.keys(handlers);
for (const name of implemented) {
  if (typeof handlers[name] !== 'function') {
    problems.push(`${name}: handler is not a function (got ${typeof handlers[name]})`);
  }
}

// ── 3. the two directions that matter ──────────────────────────
const missingHandler = declared.filter((name) => typeof handlers[name] !== 'function');
const undeclared = implemented.filter((name) => !decoded.has(name));

for (const name of missingHandler) problems.push(`${name}: declared in tools/ but has no handler (would throw "Unknown tool")`);
for (const name of undeclared) problems.push(`${name}: implemented in handlers/ but not declared in tools/ (model cannot see it)`);

// ── report ─────────────────────────────────────────────────────
const list = (items) => (items.length === 0 ? '(none)' : items.join(', '));

console.log('Tool / handler parity check');
console.log('===========================');
console.log(`declared tools      : ${declared.length}`);
console.log(`implemented handlers: ${implemented.length}`);
console.log(`missing handlers    : ${missingHandler.length}  ${list(missingHandler)}`);
console.log(`undeclared handlers : ${undeclared.length}  ${list(undeclared)}`);
console.log(`duplicate names     : ${duplicates.length}  ${list(duplicates)}`);

if (problems.length > 0) {
  console.log(`\nFAIL — ${problems.length} problem(s):`);
  for (const problem of problems) console.log(`  ✗ ${problem}`);
  process.exit(1);
}

console.log('\nOK — every declared tool has a handler, every handler is declared, no duplicates, all schemas well formed.');
process.exit(0);
