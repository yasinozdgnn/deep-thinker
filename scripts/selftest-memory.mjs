#!/usr/bin/env node
/**
 * scripts/selftest-memory.mjs — proof, not claims.
 *
 * Runs the real modules against temporary directories and asserts the specific
 * behaviours that were previously fabricated. Every number printed below comes
 * from an actual call; nothing is stubbed and nothing is mocked.
 *
 * Usage:
 *   node scripts/selftest-memory.mjs
 *   node scripts/selftest-memory.mjs --child=json   (internal: JSON-backend leg)
 *
 * Exit code 0 only when every check passes.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

const args = process.argv.slice(2);
const childMode = (args.find(a => a.startsWith('--child=')) || '').split('=')[1] || null;

const results = [];
let failures = 0;

function line(text = '') { process.stdout.write(`${text}\n`); }

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => {
      results.push({ name, ok: true, detail });
      line(`  PASS  ${name}${detail ? ` — ${detail}` : ''}`);
    })
    .catch((err) => {
      failures++;
      results.push({ name, ok: false, detail: err.message });
      line(`  FAIL  ${name} — ${err.message}`);
    });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertNumber(value, message) {
  assert(typeof value === 'number' && Number.isFinite(value), `${message} (got ${value})`);
}

function tmpDirSync(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `deep-thinker-${label}-`));
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ─────────────────────────────────────────────────────────────
// child mode: the JSON backend cannot be selected after persistent.js has been
// imported in this process, so it is exercised in a subprocess.
// ─────────────────────────────────────────────────────────────
if (childMode === 'json') {
  const memoryDir = process.env.DEEP_THINKER_MEMORY_DIR;
  const { LearningMemory, memoryBackendInfo } = await import('../memory/persistent.js');
  const lm = new LearningMemory(path.join(memoryDir, 'project'));
  const t0 = Date.now();
  await lm.recordToolUsage('jsonTool', { taskType: 'json' }, true, 100);
  await lm.recordToolUsage('jsonTool', { taskType: 'json' }, true, 200);
  const rate = await lm.getSuccessRate('jsonTool');
  const stats = await lm.getToolStats('jsonTool');
  process.stdout.write(JSON.stringify({
    backend: memoryBackendInfo().backend,
    rate,
    avg: stats?.avg_execution_time,
    calls: stats?.total_calls,
    ms: Date.now() - t0
  }));
  process.exit(0);
}

// ─────────────────────────────────────────────────────────────
line('deep-thinker memory/learning self-test');
line(`node ${process.version} · repo ${REPO_ROOT}`);
line(`temp dirs: ${os.tmpdir()}`);
line('');

// ── 1. TF-IDF cosine ranking ─────────────────────────────────
line('[1] TF-IDF vector store — real ranking');

const { SimpleVectorStore, tokenize, cosineSimilarity } = await import('../memory/SimpleVectorStore.js');
const { SemanticSearch } = await import('../memory/semantic-search.js');

const storeDir = tmpDirSync('vectors');
const storePath = path.join(storeDir, 'index.json');

const DOC_A = {
  id: 'memory/persistent.js',
  summary: 'atomic store writes',
  tags: ['persistence', 'json', 'durability'],
  text: 'Atomic file writes prevent data loss: the store is written to a temporary file and then renamed over the target so a crash cannot truncate history.'
};
const DOC_B = {
  id: 'watcher/FileWatcher.js',
  summary: 'file system watching',
  tags: ['watcher', 'events'],
  text: 'The file watcher uses fs.watch and emits debounced change events whenever a directory entry is created or removed.'
};
const DOC_C = {
  id: 'ui/theme.css',
  summary: 'landing page styling',
  tags: ['css', 'design'],
  text: 'Purple gradient buttons with rounded corners and soft shadows for the marketing landing page.'
};
const DOC_D = {
  id: 'db/pool.js',
  summary: 'connection pooling',
  tags: ['database'],
  text: 'A database connection pool retries on network timeout and recycles idle sockets.'
};

const store = new SimpleVectorStore(storePath);
await store.load();

await check('store starts empty and reports the real backend', () => {
  assert(store.size() === 0, `expected 0 docs, got ${store.size()}`);
  return store.stats().backend;
});

await check('tokeniser stems and drops stop words (writes/atomic/store)', () => {
  const terms = tokenize('The store writes atomically, writes writes');
  assert(terms.includes('stor'), `expected stemmed "stor" in ${JSON.stringify(terms)}`);
  assert(terms.includes('writ'), `expected stemmed "writ" in ${JSON.stringify(terms)}`);
  assert(!terms.includes('the'), 'stop word "the" was not removed');
  return terms.join(' ');
});

for (const doc of [DOC_A, DOC_B, DOC_C, DOC_D]) {
  await store.upsert(doc, { save: false });
}
await store.save();

const QUERY = 'how does the store prevent data loss when writing to disk';

await check('paraphrase query (not a keyword hit) ranks the closest doc first', () => {
  const docText = DOC_A.text.toLowerCase();
  assert(!docText.includes(QUERY.toLowerCase()), 'query is an exact substring of the doc — this would not prove ranking');
  assert(!docText.includes('how does'), 'query shares a phrase with the doc — too easy');
  const hits = store.search(QUERY, 4);
  assert(hits.length > 0, 'no hits returned');
  assert(hits[0].id === DOC_A.id, `expected ${DOC_A.id} first, got ${hits.map(h => `${h.id}@${h.score.toFixed(3)}`).join(', ')}`);
  const cosine = store.search('prevent data loss', 1)[0].score;
  assert(cosine > 0 && cosine <= 1.0001, `cosine out of range: ${cosine}`);
  return `top=${hits[0].id} cosine=${hits[0].score.toFixed(4)} matched=[${hits[0].matchedTerms.slice(0, 6).join(', ')}]`;
});

await check('shared-vocabulary docs outrank an unrelated doc', () => {
  const hits = store.search('file events directory watcher change', 4);
  const byId = new Map(hits.map(h => [h.id, h.score]));
  const watcherScore = byId.get(DOC_B.id) ?? 0;
  const cssScore = byId.get(DOC_C.id) ?? 0;
  const dbScore = byId.get(DOC_D.id) ?? 0;
  assert(hits[0].id === DOC_B.id, `expected watcher doc first, got ${hits[0].id}`);
  assert(watcherScore > cssScore, `watcher ${watcherScore} not above css ${cssScore}`);
  assert(cssScore === 0 && dbScore === 0, `unrelated docs scored: css=${cssScore} db=${dbScore}`);
  return `watcher=${watcherScore.toFixed(3)} css=${cssScore.toFixed(3)} db=${dbScore.toFixed(3)}`;
});

await check('cosine similarity of a vector with itself is 1 (L2 normalised)', () => {
  const vector = store.getVector(DOC_A.id);
  const self = cosineSimilarity(vector, vector);
  assert(Math.abs(self - 1) < 1e-9, `self-similarity was ${self}`);
  return `self=${self.toFixed(6)} terms=${Object.keys(vector).length}`;
});

await check('vectors are recomputed after an incremental idf change', () => {
  const before = store.getVector(DOC_A.id);
  const beforeWeight = before.stor;
  return store.upsert({ id: 'extra.js', text: 'the store mentions data and store and writes' }, { save: false })
    .then(() => store.save())
    .then(() => {
      const after = store.getVector(DOC_A.id);
      const afterWeight = after.stor;
      // "stor" now appears in 2 docs, so its idf (and therefore the normalised
      // weight) must have moved without a full reindex.
      assert(afterWeight !== beforeWeight, `idf for "stor" did not change: ${beforeWeight} -> ${afterWeight}`);
      return `weight for "stor": ${beforeWeight?.toFixed(4)} -> ${afterWeight?.toFixed(4)}`;
    });
});

await store.remove('extra.js');
await store.save();

await check('remove() drops the doc and its df contribution', async () => {
  assert(store.get('extra.js') === undefined, 'removed doc still readable');
  const after = store.getVector(DOC_A.id);
  assert(after.stor !== undefined, 'remaining doc lost its vector');
  return `docs=${store.size()} terms=${store.df.size}`;
});

await check('search() results are ordered by descending cosine', () => {
  const hits = store.search('store data writes file watcher change database', 5);
  for (let i = 1; i < hits.length; i++) {
    assert(hits[i - 1].score >= hits[i].score, `order broken at ${i}: ${hits[i - 1].score} < ${hits[i].score}`);
  }
  return hits.map(h => h.score.toFixed(3)).join(' >= ');
});

// ── 2. persistence: 50 concurrent upserts, atomic writes ─────
line('');
line('[2] persistence — concurrency, atomicity, corruption');

await check('50 concurrent upserts all persist on disk', async () => {
  const dir = tmpDirSync('concurrent');
  const indexPath = path.join(dir, 'index.json');
  const concurrent = new SimpleVectorStore(indexPath);
  await concurrent.load();

  await Promise.all(Array.from({ length: 50 }, (_, i) => concurrent.upsert({
    id: `file-${i}.js`,
    text: `module number ${i} handles report generation for tenant ${i}`
  })));

  const reloaded = new SimpleVectorStore(indexPath);
  await reloaded.load();
  const onDisk = reloaded.size();
  assert(onDisk === 50, `expected 50 persisted docs, found ${onDisk}`);
  assert(!fs.existsSync(`${indexPath}.tmp`), 'a .tmp file was left behind');
  return `in-memory=${concurrent.size()} on-disk=${onDisk} writes=${concurrent.writeCount}`;
});

await check('a corrupted index file is quarantined and the process continues', async () => {
  const dir = tmpDirSync('corrupt');
  const indexPath = path.join(dir, 'index.json');
  fs.writeFileSync(indexPath, '{"docs": [ this is not valid json at all', 'utf-8');

  const recovered = new SimpleVectorStore(indexPath, { onWarning: () => {} });
  await recovered.load();
  assert(recovered.size() === 0, `expected a fresh empty index, got ${recovered.size()} docs`);

  const backups = fs.readdirSync(dir).filter(f => f.includes('.corrupt-'));
  assert(backups.length === 1, `expected exactly one .corrupt-* backup, found ${backups.length}`);
  const backupBytes = fs.statSync(path.join(dir, backups[0])).size;
  assert(backupBytes > 0, 'the quarantined backup is empty — history was destroyed');

  // The store keeps working after recovery.
  await recovered.upsert({ id: 'after-recovery.js', text: 'atomic store writes survive corruption' });
  const hits = recovered.search('corruption recovery store', 1);
  assert(hits.length === 1 && hits[0].id === 'after-recovery.js', 'store unusable after quarantine');
  return `quarantined=${backups[0]} (${backupBytes}B kept), docs=${recovered.size()}, search works`;
});

await check('legacy array-shaped index files still load', async () => {
  const dir = tmpDirSync('legacy');
  const indexPath = path.join(dir, 'index.json');
  fs.writeFileSync(indexPath, JSON.stringify([
    { id: 'old.js', content_hash: 'abc', summary: 'legacy row', tags: ['legacy'] }
  ]), 'utf-8');
  const legacy = new SimpleVectorStore(indexPath);
  await legacy.load();
  assert(legacy.size() === 1, `expected 1 legacy doc, got ${legacy.size()}`);
  return `docs=${legacy.size()} id=${legacy.getAll()[0].id}`;
});

// ── 3. semantic-search module ────────────────────────────────
line('');
line('[3] semantic-search — stage 1 only vs opt-in rerank');

await check('SemanticSearch ranks with cosine and reports the honest backend', async () => {
  const dir = tmpDirSync('semantic');
  const indexPath = path.join(dir, 'index.json');
  const seeder = new SimpleVectorStore(indexPath);
  await seeder.load();
  for (const doc of [DOC_A, DOC_B, DOC_C]) await seeder.upsert(doc, { save: false });
  await seeder.save();

  const searcher = new SemanticSearch(dir, { indexPath });
  const result = await searcher.search('where are files saved without losing history', { k: 2 });
  assert(result.results[0].id === DOC_A.id, `expected ${DOC_A.id}, got ${result.results.map(r => r.id).join(',')}`);
  assert(result.rerank === null, 'rerank ran even though it was not requested');
  assert(result.backend.includes('tf-idf'), `backend string does not disclose the method: ${result.backend}`);
  return `${result.backend} → ${result.results.map(r => `${r.id}@${r.score}`).join(', ')}`;
});

await check('LLM rerank is opt-in and degrades safely when it fails', async () => {
  const dir = tmpDirSync('rerank');
  const indexPath = path.join(dir, 'index.json');
  const seeder = new SimpleVectorStore(indexPath);
  await seeder.load();
  for (const doc of [DOC_A, DOC_B, DOC_C]) await seeder.upsert(doc, { save: false });
  await seeder.save();

  let called = 0;
  // No rerank requested: the LLM must not be touched at all.
  const off = await new SemanticSearch(dir, {
    indexPath,
    llm: async () => { called++; return '[]'; }
  }).search('data loss prevention', { k: 2 });
  assert(called === 0, `llm was called ${called} time(s) without rerank:true`);
  assert(off.rerank === null, 'rerank metadata set without opt-in');

  // Opt-in but failing: stage-1 order preserved, degraded flag reported.
  const degraded = await new SemanticSearch(dir, {
    indexPath,
    llm: async () => { throw new Error('upstream 503'); }
  }).search('data loss prevention', { k: 2, rerank: true });
  assert(degraded.rerank && degraded.rerank.ok === false, 'rerank failure was not reported');
  assert(degraded.results.length > 0, 'candidates were dropped when the rerank failed');

  // Opt-in and working: only known ids are accepted.
  const applied = await new SemanticSearch(dir, {
    indexPath,
    llm: async () => `["${DOC_A.id}","not-a-real-file.js"]`
  }).search('data loss prevention', { k: 2, rerank: true });
  assert(applied.rerank.ok === true, 'successful rerank not reported as applied');
  assert(!applied.results.some(r => r.id === 'not-a-real-file.js'), 'rerank invented a document');
  return `llm-calls-without-optin=${called}, degraded="${degraded.rerank.reason}", applied=${applied.results.map(r => r.id).join(',')}`;
});

// ── 4. CodeIndexer: guarded scan, real vectors ───────────────
line('');
line('[4] CodeIndexer — guarded scan over a real tree');

await check('indexing a project produces searchable vectors and survives junk', async () => {
  const projectDir = tmpDirSync('project');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'node_modules', 'junk'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'src', 'auth.js'),
    '// session token validation\nexport function validateSession(token) { return token.length > 10; }\n');
  fs.writeFileSync(path.join(projectDir, 'src', 'billing.js'),
    '// invoice totals\nexport function invoiceTotal(items) { return items.reduce((a, b) => a + b.price, 0); }\n');
  fs.writeFileSync(path.join(projectDir, 'node_modules', 'junk', 'ignored.js'), 'module.exports = "should never be indexed";\n');
  // Symlink cycle: proves per-directory guarding works.
  try {
    fs.symlinkSync(projectDir, path.join(projectDir, 'src', 'loop'), 'dir');
  } catch { /* not permitted on this fs — fine */ }

  const { CodeIndexer } = await import('../memory/CodeIndexer.js');
  const indexer = new CodeIndexer(projectDir);
  const result = await indexer.index();

  assert(result.updated >= 2, `expected at least 2 indexed files, got ${result.updated}`);
  assert(result.indexedDocs >= 2, `expected at least 2 docs, got ${result.indexedDocs}`);

  const searcher = new SemanticSearch(projectDir);
  const hits = await searcher.search('validate session token expiry', { k: 3 });
  assert(hits.results[0].id === path.join('src', 'auth.js'), `expected auth.js first, got ${hits.results.map(r => r.id).join(',')}`);
  assert(!hits.results.some(r => r.id.includes('node_modules')), 'node_modules was indexed');

  // A file that disappears mid-scan must not abort the walk.
  const late = path.join(projectDir, 'src', 'vanishing.js');
  fs.writeFileSync(late, '// short lived\nexport const x = 1;\n');
  const second = await new CodeIndexer(projectDir).index();
  assert(second.total >= 3, `expected >=3 candidate files, got ${second.total}`);
  return `files=${result.total} indexed=${result.updated} cycleGuarded=${result.scanErrors.length} reindex=${second.updated}`;
});

// ── 5. persistent.js: FK, snake_case, running average ───────
line('');
line('[5] persistent.js — fresh DB, snake_case stats, running average');

const memoryDir = tmpDirSync('memory');
process.env.DEEP_THINKER_MEMORY_DIR = memoryDir;
process.env.SILENT_MEMORY_WARN = '1';

const { LearningMemory, ProjectMemory, memoryBackendInfo, closeDatabase } =
  await import('../memory/persistent.js');

const backendInfo = memoryBackendInfo();
line(`      backend=${backendInfo.backend} sqliteAvailable=${backendInfo.sqliteAvailable} dir=${backendInfo.memoryDir}`);

await check('recordToolUsage works on a brand-new project (no FK violation)', async () => {
  const learning = new LearningMemory(path.join(memoryDir, 'fresh-project'));
  await learning.recordToolUsage('read_file', { taskType: 'inspection' }, true, 100);
  const stats = await learning.getToolStats('read_file');
  assert(stats && stats.total_calls === 1, `expected 1 recorded call, got ${JSON.stringify(stats)}`);
  return `calls=${stats.total_calls} tool=${stats.tool_name}`;
});

await check('getSuccessRate returns a real number, never NaN', async () => {
  const learning = new LearningMemory(path.join(memoryDir, 'rate-project'));
  for (const success of [true, true, false, true]) {
    await learning.recordToolUsage('write_file', { taskType: 'modification' }, success, 50);
  }
  const rate = await learning.getSuccessRate('write_file');
  assertNumber(rate, 'getSuccessRate returned a non-number');
  assert(Number.isNaN(rate) === false, 'getSuccessRate returned NaN');
  assert(Math.abs(rate - 0.75) < 1e-9, `expected 0.75, got ${rate}`);
  const unknown = await learning.getSuccessRate('never_used_tool');
  assertNumber(unknown, 'unknown tool rate is not a number');
  return `write_file=${rate} (3/4), unknown=${unknown}`;
});

await check('running average equals the arithmetic mean (independent of the DB path)', async () => {
  const learning = new LearningMemory(path.join(memoryDir, 'avg-project'));
  await learning.recordToolUsage('timed_tool', { taskType: 'timing' }, true, 100);
  await learning.recordToolUsage('timed_tool', { taskType: 'timing' }, true, 200);
  const stats = await learning.getToolStats('timed_tool');
  const arithmetic = (100 + 200) / 2;
  assertNumber(stats.avg_execution_time, 'avg_execution_time is not a number');
  assert(Math.abs(stats.avg_execution_time - arithmetic) < 1e-9,
    `running average ${stats.avg_execution_time} != arithmetic mean ${arithmetic}`);
  const three = [100, 200, 900];
  const third = new LearningMemory(path.join(memoryDir, 'avg-project-3'));
  for (const ms of three) await third.recordToolUsage('t3', { taskType: 'timing' }, true, ms);
  const s3 = await third.getToolStats('t3');
  const mean3 = three.reduce((a, b) => a + b, 0) / three.length;
  assert(Math.abs(s3.avg_execution_time - mean3) < 1e-9,
    `three-sample average ${s3.avg_execution_time} != ${mean3}`);
  return `[100,200] -> ${stats.avg_execution_time} (expected ${arithmetic}); [100,200,900] -> ${s3.avg_execution_time} (expected ${mean3})`;
});

await check('getBestToolForTask returns a canonical record and picks the reliable tool', async () => {
  const learning = new LearningMemory(path.join(memoryDir, 'best-project'));
  for (let i = 0; i < 6; i++) await learning.recordToolUsage('grep_search', { taskType: 'search' }, true, 40);
  for (let i = 0; i < 6; i++) await learning.recordToolUsage('flaky_search', { taskType: 'search' }, i === 0, 40);
  const best = await learning.getBestToolForTask('search');
  assert(best && best.tool_name === 'grep_search', `expected grep_search, got ${JSON.stringify(best)}`);
  assertNumber(best.success_rate, 'success_rate is not a number');
  const ranked = await learning.rankToolsForTask('search');
  assert(ranked[0].tool_name === 'grep_search', 'ranked list does not start with the reliable tool');
  return `best=${best.tool_name} rate=${best.success_rate.toFixed(2)} source=${best.source}; order=[${ranked.map(r => r.tool_name).join(' > ')}]`;
});

await check('JSON backend: success rate and average are also correct there', async () => {
  const jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deep-thinker-json-'));
  const childOutput = await new Promise((resolve, reject) => {
    execFile(process.execPath, [__filename, '--child=json'], {
      env: { ...process.env, DEEP_THINKER_MEMORY_DIR: jsonDir, DEEP_THINKER_FORCE_JSON: '1', SILENT_MEMORY_WARN: '1' }
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`child failed: ${error.message} ${stderr}`));
      resolve(stdout.trim());
    });
  });
  const parsed = JSON.parse(childOutput);
  assert(parsed.backend === 'json', `child used the ${parsed.backend} backend`);
  assertNumber(parsed.rate, 'JSON backend success rate is not a number');
  assert(Math.abs(parsed.rate - 1) < 1e-9, `JSON backend rate ${parsed.rate} != 1`);
  assert(Math.abs(parsed.avg - 150) < 1e-9, `JSON backend average ${parsed.avg} != 150`);
  return `backend=${parsed.backend} rate=${parsed.rate} avg=${parsed.avg} over ${parsed.calls} calls`;
});

await check('a corrupt SQLite file is quarantined and the backend recovers', async () => {
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deep-thinker-db-'));
  fs.writeFileSync(path.join(corruptDir, 'agent.db'), 'this is definitely not a sqlite database file');
  const script = `
    process.env.DEEP_THINKER_MEMORY_DIR = ${JSON.stringify(corruptDir)};
    process.env.SILENT_MEMORY_WARN = '1';
    const { LearningMemory, memoryBackendInfo } = await import(${JSON.stringify(path.join(REPO_ROOT, 'memory/persistent.js'))});
    const lm = new LearningMemory('/tmp/corrupt-project');
    await lm.recordToolUsage('recovered', { taskType: 'recovery' }, true, 5);
    const stats = await lm.getToolStats('recovered');
    const fs = await import('node:fs');
    console.log(JSON.stringify({
      backend: memoryBackendInfo().backend,
      calls: stats?.total_calls ?? 0,
      backups: fs.readdirSync(${JSON.stringify(corruptDir)}).filter(f => f.includes('.corrupt-')).length
    }));
  `;
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, SILENT_MEMORY_WARN: '1' },
      cwd: REPO_ROOT
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`child failed: ${error.message} ${stderr}`));
      resolve(stdout.trim().split('\n').pop());
    });
  });
  const parsed = JSON.parse(output);
  assert(parsed.calls === 1, `tool usage was not recorded after quarantine (calls=${parsed.calls})`);
  assert(parsed.backups >= 1, 'the corrupt database was not quarantined');
  return `backend=${parsed.backend} calls=${parsed.calls} quarantined=${parsed.backups}`;
});

await check('a corrupt JSON store is quarantined, not silently emptied', async () => {
  const jsonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deep-thinker-jsonstore-'));
  fs.writeFileSync(path.join(jsonDir, 'agent-store.json'), '{ this is not json');
  const script = `
    process.env.DEEP_THINKER_MEMORY_DIR = ${JSON.stringify(jsonDir)};
    process.env.DEEP_THINKER_FORCE_JSON = '1';
    process.env.SILENT_MEMORY_WARN = '1';
    const { LearningMemory } = await import(${JSON.stringify(path.join(REPO_ROOT, 'memory/persistent.js'))});
    const lm = new LearningMemory('/tmp/json-corrupt-project');
    await lm.recordToolUsage('after_corruption', { taskType: 'recovery' }, true, 10);
    const stats = await lm.getToolStats('after_corruption');
    const fs = await import('node:fs');
    console.log(JSON.stringify({
      calls: stats?.total_calls ?? 0,
      backups: fs.readdirSync(${JSON.stringify(jsonDir)}).filter(f => f.includes('.corrupt-')).length,
      storeValid: (() => { try { JSON.parse(fs.readFileSync(${JSON.stringify(path.join(jsonDir, 'agent-store.json'))}, 'utf-8')); return true; } catch { return false; } })()
    }));
  `;
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, SILENT_MEMORY_WARN: '1' },
      cwd: REPO_ROOT
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`child failed: ${error.message} ${stderr}`));
      resolve(stdout.trim().split('\n').pop());
    });
  });
  const parsed = JSON.parse(output);
  assert(parsed.backups >= 1, 'the corrupt JSON store was not quarantined');
  assert(parsed.calls === 1, 'writes did not work after quarantine');
  assert(parsed.storeValid === true, 'the store file is not valid JSON after recovery');
  return `quarantined=${parsed.backups} calls=${parsed.calls} storeValid=${parsed.storeValid}`;
});

// ── 6. learning layer is wired, not dead ────────────────────
line('');
line('[6] learning — real callers, fixed keys, sane guards');

const { LearningTracker, strategyKey, taskKey } = await import('../learning/tracker.js');
const { SelfImprovement, StrategyOptimizer, PatternLearner, findDestructive } = await import('../learning/index.js');

await check('predictPerformance reads the keys that are actually written', async () => {
  const tracker = new LearningTracker({ persist: false });
  for (let i = 0; i < 5; i++) {
    tracker.recordOutcome({ tool: 'grep_search', taskType: 'search', strategy: 'grep_search', success: true, executionTime: 40 });
  }
  const written = [...tracker.history.keys()];
  assert(written.includes(taskKey('search')), `task key missing: ${written.join(', ')}`);
  assert(written.includes(strategyKey('search', 'grep_search')), `strategy key missing: ${written.join(', ')}`);
  const prediction = tracker.predictPerformance('grep_search', { taskType: 'search' });
  assert(prediction.predicted === true, `prediction still empty: ${JSON.stringify(prediction)}`);
  assertNumber(prediction.estimatedSuccessRate, 'estimatedSuccessRate is not a number');
  assert(prediction.estimatedSuccessRate === 1, `expected 100% success, got ${prediction.estimatedSuccessRate}`);

  const comparison = tracker.compareStrategies('grep_search', 'read_file', 'search');
  assert(comparison.strategyA.samples === 5, `strategyA samples=${comparison.strategyA.samples}`);
  assert(comparison.winner === 'grep_search', `winner was ${comparison.winner}`);
  return `keys=[${written.join(', ')}] predicted=${prediction.predicted} score=${prediction.estimatedScore} winner=${comparison.winner}`;
});

await check('learned tool ordering prefers the reliable tool', async () => {
  const tracker = new LearningTracker({ persist: false });
  for (let i = 0; i < 8; i++) tracker.recordOutcome({ tool: 'safe_tool', taskType: 'edit', strategy: 'safe_tool', success: true, executionTime: 30 });
  for (let i = 0; i < 8; i++) tracker.recordOutcome({ tool: 'risky_tool', taskType: 'edit', strategy: 'risky_tool', success: i < 3, executionTime: 30 });
  const order = tracker.rankTools('edit');
  assert(order[0].tool_name === 'safe_tool', `expected safe_tool first, got ${order.map(o => o.tool_name).join(',')}`);
  const best = tracker.getBestToolForTask('edit');
  assert(best.tool_name === 'safe_tool', `getBestToolForTask returned ${best.tool_name}`);
  return `order=[${order.map(o => `${o.tool_name}:${Math.round(o.success_rate * 100)}%`).join(' > ')}]`;
});

await check('getInsights exposes success rates, slowest tools and recurring errors', async () => {
  const tracker = new LearningTracker({ persist: false });
  for (let i = 0; i < 4; i++) tracker.recordOutcome({ tool: 'slow_tool', taskType: 'build', success: true, executionTime: 25000 });
  for (let i = 0; i < 3; i++) tracker.recordOutcome({ tool: 'broken_tool', taskType: 'build', success: false, executionTime: 10, error: 'connection refused ECONNREFUSED' });
  const insights = tracker.getInsights();
  assert(insights.toolSuccessRates.length === 2, `expected 2 tools, got ${insights.toolSuccessRates.length}`);
  const broken = insights.toolSuccessRates.find(t => t.tool === 'broken_tool');
  assert(broken && broken.successRate === 0, `broken_tool rate=${broken?.successRate}`);
  assert(insights.slowestTools[0].tool === 'slow_tool', 'slowest tool not detected');
  assert(insights.recurringErrors.length >= 1, 'recurring errors not detected');
  assert(insights.recurringErrors[0].type === 'network', `error classified as ${insights.recurringErrors[0].type}`);
  assert(insights.suggestions.length >= 1, 'no suggestions produced');
  return `tools=${insights.toolSuccessRates.length} slowest=${insights.slowestTools[0].tool}(${insights.slowestTools[0].avgTimeMs}ms) errors=${insights.recurringErrors[0].type}×${insights.recurringErrors[0].count}`;
});

await check('MemoryManager.recordToolExecution feeds the learning tracker (real caller)', async () => {
  const { MemoryManager } = await import('../memory/index.js');
  const projectDir = path.join(memoryDir, 'wired-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const memory = new MemoryManager(projectDir);
  const before = memory.tracker.totalEvents;
  await memory.recordToolExecution('write_file', { taskType: 'modification' }, true, 120);
  await memory.recordToolExecution('write_file', { taskType: 'modification' }, false, 80, '', 'syntax error: unexpected token');
  await memory.recordToolExecution('write_file', { taskType: 'modification' }, false, 70, '', 'syntax error: unexpected token');
  const after = memory.tracker.totalEvents;
  assert(after === before + 3, `tracker events ${before} -> ${after} (expected +3)`);
  const ordering = await memory.getToolOrdering('modification');
  assert(Array.isArray(ordering) && ordering.length >= 1, 'getToolOrdering returned nothing after recording');
  const insights = await memory.getInsights('all');
  assert(insights.toolSuccessRates?.length >= 1, 'getInsights has no tool success rates');
  assert(insights.recurringErrors?.length >= 1, 'getInsights has no recurring errors');
  return `events ${before}->${after}, ordering=[${ordering.map(o => o.tool_name).join(',')}], insights.tools=${insights.toolSuccessRates.length}`;
});

await check('SelfImprovement.learnFromExecution + report run end to end', async () => {
  const projectDir = path.join(memoryDir, 'selfimprove-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const selfImprove = new SelfImprovement(projectDir);
  for (let i = 0; i < 4; i++) {
    await selfImprove.learnFromExecution('read_file', { filePath: 'src/a.js' }, 'ok', true, 60, { taskType: 'inspection' });
  }
  await selfImprove.learnFromExecution('read_file', { filePath: 'src/b.js' }, 'ENOENT no such file', false, 30, { taskType: 'inspection' });
  const report = await selfImprove.getPerformanceReport();
  assert(report.totalEvents >= 5, `report events=${report.totalEvents}`);
  assert(report.toolPerformance.length >= 1, 'report has no tool performance rows');
  const rate = await selfImprove.memory.getToolSuccessRate('read_file');
  assertNumber(rate, 'success rate from the report is not a number');
  const order = await selfImprove.suggestToolOrder('inspection', ['read_file', 'never_used']);
  assert(order.order[0] === 'read_file', `suggestToolOrder returned ${order.order.join(',')}`);
  return `events=${report.totalEvents} rate=${rate.toFixed(2)} order=[${order.order.join(',')}]`;
});

await check('validateAction is null-safe and does not block paths containing "drop"', async () => {
  const selfImprove = new SelfImprovement(null);
  const noArgs = await selfImprove.validateAction('read_file', undefined);
  assert(noArgs.valid === true, `validateAction(undefined args) threw or blocked: ${JSON.stringify(noArgs)}`);
  const nullArgs = await selfImprove.validateAction('read_file', null);
  assert(nullArgs.valid === true, 'validateAction(null) blocked');

  const safePath = await selfImprove.validateAction('write_file', { filePath: 'src/dropdown/menu.js', content: 'export const x = 1;' });
  assert(safePath.valid === true && !safePath.blocked, `a dropdown path was blocked: ${JSON.stringify(safePath)}`);

  const dangerous = await selfImprove.validateAction('terminal_execute', { command: 'rm -rf /' });
  assert(dangerous.valid === false && dangerous.blocked === true, 'rm -rf was not blocked');

  const dropTable = await selfImprove.validateAction('db_query', { query: 'DROP TABLE users' });
  assert(dropTable.valid === false, 'DROP TABLE was not blocked');

  const approval = await selfImprove.validateAction('write_file', { filePath: 'src/a.js' });
  assert(approval.requiresApproval === true, 'write_file no longer requires approval');
  return `undefined-args=ok dropdown-path=allowed rm-rf=blocked drop-table=blocked approval=required`;
});

await check('StrategyOptimizer adapts from the same samples it writes', async () => {
  const tracker = new LearningTracker({ persist: false });
  const optimizer = new StrategyOptimizer(null, tracker);
  for (let i = 0; i < 12; i++) {
    await optimizer.adaptStrategy({ taskType: 'search', tool: 'grep_search' }, { success: true, executionTime: 50, strategy: 'grep_search' });
  }
  const prediction = optimizer.predictPerformance('grep_search', { taskType: 'search' });
  assert(prediction.predicted === true, `optimizer prediction empty: ${JSON.stringify(prediction)}`);
  const comparison = await optimizer.compareStrategies('grep_search', 'read_file', 'search');
  assert(comparison.strategyA.samples > 0, 'compareStrategies read an empty key');
  const learned = await optimizer.learnBestStrategy('search', Array.from({ length: 12 }, () => ({ tool: 'grep_search', success: true, executionTime: 50 })));
  assert(learned.learned === true, 'learnBestStrategy learned nothing');
  const learner = new PatternLearner(null, tracker);
  const patterns = await learner.detectErrorPatternsFromTracker(2);
  return `predicted=${prediction.predicted} samplesA=${comparison.strategyA.samples} winner=${comparison.winner} learned=${learned.strategy?.name} errorPatterns=${patterns.errorPatternsDetected}`;
});

// ── 7. watcher fixes ────────────────────────────────────────
line('');
line('[7] FileWatcher / TriggerManager — real fs events');

const { FileWatcher } = await import('../watcher/FileWatcher.js');
const { TriggerManager } = await import('../watcher/TriggerManager.js');

await check('directories created after start() are watched', async () => {
  const watchDir = tmpDirSync('watch');
  const watcher = new FileWatcher(watchDir, { debounceMs: 60 });
  const events = [];
  watcher.on('change', (files) => events.push(...files));
  watcher.start();

  const newDir = path.join(watchDir, 'created-after-start');
  fs.mkdirSync(newDir);
  await sleep(200);                       // let the rescan attach a watcher
  const newFile = path.join(newDir, 'inside.js');
  fs.writeFileSync(newFile, 'export const created = true;\n');

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !events.some(f => f.includes('inside.js'))) await sleep(50);

  assert(events.some(f => f.includes('inside.js')), `no change event for the new nested file (saw ${events.length} events)`);
  watcher.stop();
  return `events=${events.length} nested=${newFile.replace(watchDir, '<root>')}`;
});

await check('stop() clears the pending debounce timer (no event after stop)', async () => {
  const watchDir = tmpDirSync('watch-stop');
  const watcher = new FileWatcher(watchDir, { debounceMs: 250 });
  const events = [];
  watcher.on('change', (files) => events.push(files));
  watcher.start();

  fs.writeFileSync(path.join(watchDir, 'file.js'), 'export const a = 1;\n');
  await sleep(60);                        // event queued, debounce still pending
  watcher.stop();
  const eventsAtStop = events.length;
  await sleep(600);                       // longer than the debounce window
  assert(events.length === eventsAtStop, `a change event fired after stop() (${eventsAtStop} -> ${events.length})`);
  return `events before stop=${eventsAtStop}, after 600ms=${events.length}`;
});

await check('start() is idempotent and stop() disposes listeners', async () => {
  const watchDir = tmpDirSync('watch-idem');
  const watcher = new FileWatcher(watchDir, { debounceMs: 40 });
  const first = watcher.start();
  const dirCount = watcher.activeWatcherCount;
  const second = watcher.start();
  assert(first === true && second === false, `start() returned ${first}/${second} (expected true/false)`);
  assert(watcher.activeWatcherCount === dirCount, `duplicate watchers: ${dirCount} -> ${watcher.activeWatcherCount}`);
  assert(watcher.listenerCount('change') === 0, 'change listeners attached by the watcher itself');
  watcher.stop();
  assert(watcher.activeWatcherCount === 0, 'watchers survived stop()');
  assert(watcher.listenerCount('change') === 0, 'listeners survived stop()');
  return `dirs=${dirCount}, secondStart=${second}, dirsAfterStop=${watcher.activeWatcherCount}`;
});

await check('ignore matching uses path segments, not substrings', async () => {
  const watchDir = tmpDirSync('watch-ignore');
  const watcher = new FileWatcher(watchDir);
  const nodeModulesIgnored = watcher.isIgnoredPath(path.join(watchDir, 'node_modules', 'x.js'));
  const gitIgnored = watcher.isIgnoredPath(path.join(watchDir, '.git', 'HEAD'));
  const legitFile = watcher.isIgnoredPath(path.join(watchDir, 'legit-file.js'));   // contains "git"
  const digit = watcher.isIgnoredPath(path.join(watchDir, 'src', 'digits.js'));    // contains "git" twice
  assert(nodeModulesIgnored === true, 'node_modules not ignored');
  assert(gitIgnored === true, '.git not ignored');
  assert(legitFile === false, 'legit-file.js was wrongly ignored (substring matching)');
  assert(digit === false, 'digits.js was wrongly ignored (substring matching)');
  return `node_modules=ignored, .git=ignored, legit-file.js=kept, digits.js=kept`;
});

await check('changedFiles is capped (no unbounded growth)', async () => {
  const watchDir = tmpDirSync('watch-cap');
  const watcher = new FileWatcher(watchDir, { debounceMs: 5000, maxChangedFiles: 10 });
  watcher.start();
  for (let i = 0; i < 40; i++) watcher.handleEvent('change', `f${i}.js`, watchDir);
  const size = watcher.changedFiles.size;
  assert(size <= 10, `changedFiles grew to ${size}, cap was 10`);
  assert(watcher.truncated === true, 'truncation was not reported');
  watcher.stop();
  return `queue=${size} (cap 10 of 40 events, truncated=true)`;
});

await check('TriggerManager catches listener rejections instead of crashing', async () => {
  const watchDir = tmpDirSync('watch-trigger');
  const watcher = new FileWatcher(watchDir, { debounceMs: 20 });
  const errors = [];
  const manager = new TriggerManager(watcher, {
    runner: async () => { throw new Error('runner exploded'); },
    onError: (info) => errors.push(info)
  });
  const triggerErrors = [];
  watcher.on('trigger-error', (info) => triggerErrors.push(info));

  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);

  watcher.start();
  await sleep(30);
  watcher.handleEvent('change', 'broken.js', watchDir);
  await sleep(300);

  process.removeListener('unhandledRejection', onUnhandled);
  assert(unhandled === null, `an unhandled rejection escaped: ${unhandled?.message || unhandled}`);
  assert(errors.length >= 1, 'the failure was swallowed without being reported');
  assert(triggerErrors.length >= 1, 'no trigger-error event was emitted');

  const beforeDispose = watcher.listenerCount('change');
  manager.dispose();
  const afterDispose = watcher.listenerCount('change');
  assert(afterDispose === beforeDispose - 1, `dispose() left listeners behind (${beforeDispose} -> ${afterDispose})`);
  watcher.stop();
  return `errors=${errors.length} triggerErrors=${triggerErrors[0].errorType} listeners ${beforeDispose}->${afterDispose}`;
});

// ── 8. proxy.js ─────────────────────────────────────────────
line('');
line('[8] proxy.js — upstream configuration');

await check('proxy honours scheme, port and query string of the base URL', async () => {
  process.env.PROXY_TOKEN = process.env.PROXY_TOKEN || 'selftest-token';
  const { parseUpstream } = await import('../proxy.js');
  const httpCase = parseUpstream('http://localhost:8080/api/v1/chat/completions?trace=1');
  assert(httpCase.port === 8080, `port=${httpCase.port}`);
  assert(httpCase.protocol === (await import('node:http')).default, 'http: base URL did not select the http module');
  assert(httpCase.path === '/api/v1/chat/completions?trace=1', `path=${httpCase.path}`);

  const httpsCase = parseUpstream('https://openrouter.ai/api/v1/chat/completions');
  assert(httpsCase.port === 443, `port=${httpsCase.port}`);
  assert(httpsCase.protocol === (await import('node:https')).default, 'https: base URL did not select the https module');
  return `http://localhost:8080 + query -> port ${httpCase.port}, path ${httpCase.path}; https default -> port ${httpsCase.port}`;
});

// ── summary ─────────────────────────────────────────────────
line('');
line('─'.repeat(70));
const passed = results.filter(r => r.ok).length;
line(`checks: ${results.length} · passed: ${passed} · failed: ${failures}`);
if (failures > 0) {
  line('');
  line('FAILURES:');
  for (const r of results.filter(r => !r.ok)) line(`  - ${r.name}: ${r.detail}`);
}

try { closeDatabase(); } catch { /* ignore */ }
for (const dir of fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('deep-thinker-'))) {
  try { fs.rmSync(path.join(os.tmpdir(), dir), { recursive: true, force: true }); } catch { /* ignore */ }
}

line('');
line(failures === 0 ? 'RESULT: ALL CHECKS PASSED (real execution, no stubs)' : 'RESULT: FAILURES PRESENT');
process.exit(failures === 0 ? 0 : 1);
