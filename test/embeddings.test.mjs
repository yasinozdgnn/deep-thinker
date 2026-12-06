/**
 * Dense-vector support + the OPT-IN neural embedding backend.
 *
 * Everything here runs OFFLINE and downloads NO model:
 *   - the TF-IDF path is exercised exactly as before;
 *   - dense cosine maths is exercised with hand-written vectors;
 *   - the "package not installed" path is forced through the
 *     `__setEmbeddingModule()` test hook, so it works whether or not
 *     `@huggingface/transformers` happens to be present in node_modules.
 *
 * Nothing in this file calls `embed()` with the real package installed, so a
 * clean `npm test` never fetches the ~90 MB MiniLM weights.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SimpleVectorStore,
  cosineSimilarity,
  denseCosineSimilarity,
  tokenize
} from '../memory/SimpleVectorStore.js';
import { SemanticSearch } from '../memory/semantic-search.js';
import {
  isAvailable,
  describe as describeEmbeddings,
  embed,
  embedBatch,
  __setEmbeddingModule,
  MODEL_ID,
  MODEL_DIM
} from '../memory/embeddings.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmpDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `dt-${label}-`));

const DOC_A = {
  id: 'memory/persistent.js',
  summary: 'atomic writes without losing history',
  tags: ['storage', 'atomic'],
  text: 'The store writes to a temporary file and renames it, so a crash cannot lose data.'
};
const DOC_B = {
  id: 'watcher/index.js',
  summary: 'file watcher',
  tags: ['watcher'],
  text: 'Watches the directory for file change events and emits them to subscribers.'
};
const DOC_C = {
  id: 'ui/theme.css',
  summary: 'purple gradients',
  tags: ['css'],
  text: 'Purple gradient buttons with rounded corners and soft shadows.'
};

/** A store in a throwaway directory, seeded with `docs`. */
async function makeStore(label, docs = [], options = {}) {
  const indexPath = path.join(tmpDir(label), 'index.json');
  const store = new SimpleVectorStore(indexPath, { onWarning: () => {} , ...options });
  await store.load();
  for (const doc of docs) await store.upsert(doc, { save: false });
  if (docs.length) await store.save();
  return { store, indexPath };
}

// ── 1. TF-IDF is still the default and behaves as before ─────────
test('TF-IDF stays the default: lexical ranking and stats are unchanged', async () => {
  const { store } = await makeStore('tfidf', [DOC_A, DOC_B, DOC_C]);

  assert.equal(store.stats().backend, 'local-tf-idf-bag-of-words');
  assert.deepEqual(store.vectorKinds(), { tfidf: 3, embedding: 0 });
  assert.equal(store.getEmbedding(DOC_A.id), null, 'a TF-IDF doc must not pretend to have a dense vector');

  const hits = store.search('prevent data loss when writing to disk', 3);
  assert.equal(hits[0].id, DOC_A.id, `expected ${DOC_A.id} first, got ${hits.map(h => h.id).join(', ')}`);
  assert.ok(hits[0].score > 0 && hits[0].score <= 1, `cosine out of range: ${hits[0].score}`);
  assert.ok(hits[0].matchedTerms.length > 0, 'TF-IDF hits still carry matched terms');
  assert.equal(hits.meta.effectiveKind, 'tfidf');
  assert.equal(hits.meta.mismatch, false);
});

test('TF-IDF self-similarity is still 1 (L2-normalised sparse vectors)', async () => {
  const { store } = await makeStore('tfidf-self', [DOC_A]);
  const vector = store.getVector(DOC_A.id);
  assert.ok(Object.keys(vector).length > 0, 'document has no terms');
  assert.ok(Math.abs(cosineSimilarity(vector, vector) - 1) < 1e-9);
  assert.ok(tokenize('The store writes atomically, writes writes').includes('writ'));
});

// ── 2. dense cosine maths ────────────────────────────────────────
test('dense cosine: self-similarity is 1.0 and orthogonal vectors are 0.0', async () => {
  const { store } = await makeStore('dense', [
    { id: 'x.js', text: 'axis', embedding: [1, 0, 0] },
    { id: 'y.js', text: 'axis', embedding: [0, 1, 0] }
  ]);

  assert.deepEqual(store.vectorKinds(), { tfidf: 0, embedding: 2 });
  assert.equal(store.getEmbedding('x.js').length, 3);

  // minScore -1 keeps zero-scoring documents visible, so 0.0 is asserted, not inferred.
  const { results, meta } = store.searchWithMeta('axis', 5, { embedding: [1, 0, 0], minScore: -1 });
  const byId = new Map(results.map(r => [r.id, r.score]));

  assert.equal(meta.effectiveKind, 'embedding');
  assert.equal(meta.mismatch, false);
  assert.ok(Math.abs(byId.get('x.js') - 1) < 1e-6, `self-similarity was ${byId.get('x.js')}`);
  assert.equal(byId.get('y.js'), 0, `orthogonal similarity was ${byId.get('y.js')}`);
  assert.equal(results[0].vectorKind, 'embedding');
  assert.deepEqual(results[0].matchedTerms, [], 'dense hits have no lexical matched terms');
});

test('dense vectors are L2-normalised on upsert, so parallel input still scores 1.0', async () => {
  const { store } = await makeStore('dense-norm', [
    { id: 'raw.js', text: 'anything', embedding: [3, 4, 0] }   // norm 5, not a unit vector
  ]);
  const vector = store.getEmbedding('raw.js');
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, `stored vector is not unit length: ${norm}`);
  assert.ok(Math.abs(denseCosineSimilarity(vector, [1, 0, 0]) - 0.6) < 1e-6);
  assert.ok(Math.abs(denseCosineSimilarity([3, 4, 0], [6, 8, 0]) - 1) < 1e-6);
});

test('a non-vector embedding is refused instead of silently degrading to TF-IDF', async () => {
  const { store } = await makeStore('dense-bad', []);
  await assert.rejects(
    () => store.upsert({ id: 'bad.js', text: 'x', embedding: 'not a vector' }),
    /embedding/
  );
  await assert.rejects(
    () => store.upsert({ id: 'bad.js', text: 'x', embedding: [1, Number.NaN] }),
    /non-finite/
  );
  assert.equal(store.size(), 0);
});

// ── 3. mismatch detection: never compare across vector kinds ─────
test('mismatch: an embedding query over a TF-IDF-only corpus is reported, not silently scored', async () => {
  const { store } = await makeStore('mismatch-a', [DOC_A, DOC_B, DOC_C]);

  const { results, meta } = store.searchWithMeta('prevent data loss when writing to disk', 3, {
    embedding: [1, 0, 0]
  });

  assert.equal(meta.mismatch, true, 'the mismatch was not reported');
  assert.equal(meta.fellBack, 'tfidf', 'no fallback flag');
  assert.match(meta.note, /TF-IDF vectors only/);
  assert.equal(meta.queryKind, 'embedding');
  assert.equal(meta.effectiveKind, 'tfidf');
  // The fallback ranking is real TF-IDF, not a bogus cross-backend score.
  assert.equal(results[0].id, DOC_A.id);
  assert.equal(results[0].vectorKind, 'tfidf');
});

test('mismatch: a TF-IDF query over an embeddings-only corpus returns no hits and says why', async () => {
  const { store } = await makeStore('mismatch-b', [
    { id: 'a.js', text: 'data loss prevention', embedding: [1, 0, 0] },
    { id: 'b.js', text: 'purple gradient buttons', embedding: [0, 1, 0] }
  ]);

  const { results, meta } = store.searchWithMeta('data loss prevention', 5);

  assert.deepEqual(results, [], 'cross-backend scores were invented');
  assert.equal(meta.mismatch, true);
  assert.equal(meta.effectiveKind, 'tfidf');
  assert.equal(meta.note !== null, true, 'no explanation was reported');
  assert.match(meta.note, /dense|embedding/);
});

test('a mixed corpus scores only same-kind documents and counts the rest as skipped', async () => {
  const { store } = await makeStore('mixed', [
    { id: 'dense.js', text: 'nothing lexical here', embedding: [1, 0, 0] },
    { id: 'lexical.js', text: 'data loss prevention on write', embedding: [0, 1, 0] },
    { id: 'sparse.js', text: 'data loss prevention for the watcher directory' }
  ]);

  assert.deepEqual(store.vectorKinds(), { tfidf: 1, embedding: 2 });

  const dense = store.searchWithMeta('data loss prevention', 5, { embedding: [1, 0, 0], minScore: -1 });
  assert.deepEqual(dense.results.map(r => r.id).sort(), ['dense.js', 'lexical.js']);
  assert.equal(dense.meta.mismatch, true);
  assert.equal(dense.meta.skippedDocs, 1, 'the TF-IDF document was silently included');

  const lexical = store.searchWithMeta('data loss prevention', 5);
  assert.deepEqual(lexical.results.map(r => r.id), ['sparse.js']);
  assert.equal(lexical.meta.skippedDocs, 2);
});

test('dense vectors survive a save/load round trip with the same scores', async () => {
  const { store, indexPath } = await makeStore('dense-persist', [
    { id: 'a.js', text: 'alpha', embedding: [0.6, 0.8, 0] },
    { id: 'b.js', text: 'beta', embedding: [0, 0, 1] }
  ]);
  const before = store.searchWithMeta('alpha', 2, { embedding: [0.6, 0.8, 0] }).results;

  const raw = fs.readFileSync(indexPath, 'utf-8');
  assert.match(raw, /"vector_kind": "embedding"/);

  const reloaded = new SimpleVectorStore(indexPath, { onWarning: () => {} });
  await reloaded.load();
  assert.equal(reloaded.vectorKinds().embedding, 2, 'dense vectors were lost on reload');

  const after = reloaded.searchWithMeta('alpha', 2, { embedding: [0.6, 0.8, 0] }).results;
  assert.deepEqual(after.map(r => r.id), before.map(r => r.id));
  for (let i = 0; i < before.length; i++) {
    assert.ok(Math.abs(after[i].score - before[i].score) < 1e-6, `score drifted for ${before[i].id}`);
  }
});

// ── 4. the optional package: unavailable by construction, never a crash ──
test('isAvailable() is false and embed() throws ONE clear error when the package is missing', async (t) => {
  __setEmbeddingModule('@deep-thinker/definitely-not-installed-embeddings');
  t.after(() => __setEmbeddingModule(null));

  assert.equal(isAvailable(), false);
  assert.equal(typeof isAvailable(), 'boolean', 'isAvailable() must not throw or return a promise');

  const described = describeEmbeddings();
  assert.equal(described.kind, 'neural');
  assert.equal(described.model, MODEL_ID);
  assert.equal(described.dim, MODEL_DIM);
  assert.equal(described.offline, true);
  assert.equal(described.available, false);

  await assert.rejects(
    () => embed('anything'),
    (err) => {
      assert.equal(err.code, 'ERR_EMBEDDINGS_UNAVAILABLE');
      assert.match(err.message, /npm install @huggingface\/transformers/);
      assert.match(err.message, /90 MB/);
      assert.match(err.message, /TF-IDF/, 'the error must say what still works');
      return true;
    }
  );

  await assert.rejects(() => embedBatch(['a', 'b']), /ERR_EMBEDDINGS_UNAVAILABLE|huggingface/);
});

test('the embedding package is optional, not a required dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
  assert.equal(
    Object.prototype.hasOwnProperty.call(pkg.dependencies || {}, '@huggingface/transformers'),
    false,
    'the embedding package must not be a hard dependency — a base install has to stay light'
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(pkg.optionalDependencies || {}, '@huggingface/transformers'),
    true,
    'the embedding package must be declared in optionalDependencies'
  );
});

// ── 5. backend selection and honest reporting ────────────────────
test('SemanticSearch reports tfidf when nothing else was asked for', async () => {
  const dir = tmpDir('sem-default');
  const indexPath = path.join(dir, 'index.json');
  const seeder = new SimpleVectorStore(indexPath, { onWarning: () => {} });
  await seeder.load();
  for (const doc of [DOC_A, DOC_B, DOC_C]) await seeder.upsert(doc, { save: false });
  await seeder.save();

  const result = await new SemanticSearch(dir, { indexPath }).search('prevent data loss', { k: 2 });

  assert.match(result.backend, /tf-idf/);
  assert.equal(result.backendRequested, 'tfidf');
  assert.equal(result.embedding, null);
  assert.equal(result.results[0].id, DOC_A.id);
});

test('SemanticSearch refuses to score a text query against a neural-only index, and says why', async () => {
  const dir = tmpDir('sem-neural-only');
  const indexPath = path.join(dir, 'index.json');
  // Hand-written dense vectors: no model, no download — the store never encodes text.
  const seeder = new SimpleVectorStore(indexPath, { onWarning: () => {} });
  await seeder.load();
  await seeder.upsert({ id: 'a.js', text: DOC_A.text, embedding: [1, 0, 0] }, { save: false });
  await seeder.upsert({ id: 'b.js', text: DOC_B.text, embedding: [0, 1, 0] }, { save: false });
  await seeder.save();

  const result = await new SemanticSearch(dir, { indexPath }).search('data loss prevention', { k: 2 });

  assert.deepEqual(result.results, [], 'a text query was silently scored against dense vectors');
  assert.equal(result.mismatch, true);
  assert.match(result.backend, /different vector kinds/);
  assert.match(result.note, /dense|neural/);
  assert.equal(result.totalDocs, 2);
});

test('backend "embedding" falls back to TF-IDF and says so when the package is unavailable', async (t) => {
  __setEmbeddingModule('@deep-thinker/definitely-not-installed-embeddings');
  t.after(() => __setEmbeddingModule(null));

  const dir = tmpDir('sem-fallback');
  const indexPath = path.join(dir, 'index.json');
  const seeder = new SimpleVectorStore(indexPath, { onWarning: () => {} });
  await seeder.load();
  for (const doc of [DOC_A, DOC_B, DOC_C]) await seeder.upsert(doc, { save: false });
  await seeder.save();

  const result = await new SemanticSearch(dir, { indexPath }).search('prevent data loss', {
    k: 2,
    backend: 'embedding'
  });

  assert.equal(result.backendRequested, 'embedding');
  assert.match(result.backend, /tf-idf/, 'the result must state the backend that actually ran');
  assert.match(result.backend, /huggingface\/transformers/, 'the fallback reason must name the package');
  assert.equal(result.embedding, null, 'no model was used, so no model may be reported');
  assert.equal(result.results.length > 0, true, 'the fallback produced no ranking at all');
  assert.equal(result.results[0].vectorKind, 'tfidf');
});
