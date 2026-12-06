/**
 * SimpleVectorStore — a *real*, purely local vector index.
 *
 * WHAT THIS IS (honest description)
 * --------------------------------
 *   By default: local TF-IDF bag-of-words vectors — not neural embeddings.
 *   Optionally: DENSE neural vectors, when the caller supplies them.
 *
 * This module does NOT call any API and does NOT itself use a neural encoder.
 * For each document it builds a sparse term vector with:
 *   - tokenisation (unicode-aware, camelCase/snake_case splitting, light stemming)
 *   - stop-word removal (en + tr)
 *   - sublinear term frequency:  tf = 1 + log(count)
 *   - smoothed inverse document frequency: idf = log((N + 1) / (df + 1)) + 1
 *   - L2 normalisation, so a dot product IS the cosine similarity
 *
 * What that means in practice: it ranks documents by *lexical* overlap weighted
 * by term rarity. It handles paraphrases that share content words ("prevent
 * data loss" vs "data loss prevention"), not true synonymy ("car" vs
 * "automobile" share nothing unless both appear in the corpus).
 *
 * DENSE (NEURAL) VECTORS — OPT-IN
 * -------------------------------
 *   `upsert(doc, {embedding})` stores a supplied dense vector instead of a
 *   TF-IDF one (`memory/embeddings.js` produces them; that path is opt-in and
 *   needs a ~90 MB model download — the default here stays offline TF-IDF).
 *   The store never encodes text itself, so it has no model dependency.
 *
 *   Two vector kinds can coexist in one file, and they are NEVER compared
 *   against each other: scoring a TF-IDF query against dense documents (or the
 *   reverse) is a category error that would silently return noise, so
 *   `searchWithMeta()` skips the mismatched documents and reports exactly what
 *   happened (`meta.mismatch`, `meta.fellBack`, `meta.skippedDocs`).
 *   `search()` keeps its old array return type and carries that metadata as a
 *   non-enumerable `meta` property.
 *
 * STORAGE
 * -------
 *   - Persistence is a single JSON file (same path as before) written
 *     ATOMICALLY: `<path>.tmp` -> fs.renameSync.
 *   - All writes are serialised through an internal promise chain, so
 *     concurrent `upsert()` calls can never interleave or lose entries.
 *   - A corrupt/unparseable file is QUARANTINED to `<path>.corrupt-<ts>` and
 *     the store starts empty (loudly). History is never silently destroyed.
 *
 * BACK-COMPAT
 * -----------
 *   load() / save() / upsert() / get() / getAll() / calculateHash() keep their
 *   old signatures. Legacy array-shaped files (no `text`/`terms`) are accepted;
 *   their documents simply have no searchable body until they are re-upserted.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const STORE_VERSION = 2;

const STOPWORDS = new Set([
  // english
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'could', 'did',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'him',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'me', 'my',
  'no', 'not', 'of', 'on', 'or', 'our', 'out', 'she', 'should', 'so', 'some',
  'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these',
  'they', 'this', 'those', 'to', 'too', 'up', 'us', 'was', 'we', 'were', 'what',
  'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with', 'would',
  'you', 'your', 'about', 'also', 'only', 'very', 'more', 'most', 'other',
  // turkish
  'acaba', 'ama', 'aslında', 'az', 'bazı', 'belki', 'biri', 'birkaç', 'birşey',
  'biz', 'bu', 'çok', 'çünkü', 'da', 'daha', 'de', 'defa', 'diye', 'eğer',
  'en', 'gibi', 'hem', 'hep', 'hepsi', 'her', 'hiç', 'için', 'ile', 'ise',
  'kez', 'ki', 'kim', 'mı', 'mu', 'nasıl', 'ne', 'neden', 'nerde', 'nerede',
  'nereye', 'niçin', 'niye', 'o', 'sanki', 'şey', 'siz', 'şu', 'tüm', 've',
  'veya', 'ya', 'yani'
]);

const SUFFIXES = [
  'izations', 'ization', 'ationally', 'ation', 'ations', 'ingly', 'ments',
  'ment', 'ness', 'ities', 'ity', 'ies', 'ing', 'ers', 'er', 'ed', 'es', 'ly',
  's', 'e'
];

/**
 * Tokenise arbitrary text into normalised terms.
 * Splits camelCase, snake_case, kebab-case and path separators.
 */
export function tokenize(text) {
  if (!text) return [];
  const raw = String(text)
    // camelCase -> camel Case
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
  const words = raw.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const terms = [];
  for (let word of words) {
    if (word.length < 2) continue;
    if (STOPWORDS.has(word)) continue;
    if (word.length > 3) {
      for (const suffix of SUFFIXES) {
        if (word.length - suffix.length >= 3 && word.endsWith(suffix)) {
          word = word.slice(0, -suffix.length);
          break;
        }
      }
    }
    if (word.length < 2) continue;
    if (STOPWORDS.has(word)) continue;
    terms.push(word);
  }
  return terms;
}

function termFrequencies(terms) {
  const tf = Object.create(null);
  for (const term of terms) tf[term] = (tf[term] || 0) + 1;
  return tf;
}

function sublinearTf(count) {
  return 1 + Math.log(count);
}

function l2Normalize(vector) {
  let sumSquares = 0;
  for (const weight of Object.values(vector)) sumSquares += weight * weight;
  const norm = Math.sqrt(sumSquares);
  if (!norm) return vector;
  for (const term of Object.keys(vector)) vector[term] /= norm;
  return vector;
}

/** Dot product == cosine similarity, because stored vectors are L2-normalised. */
export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const [small, large] = Object.keys(vecA).length <= Object.keys(vecB).length
    ? [vecA, vecB]
    : [vecB, vecA];
  let dot = 0;
  for (const term of Object.keys(small)) {
    const other = large[term];
    if (other !== undefined) dot += small[term] * other;
  }
  return dot;
}

/**
 * Cosine similarity for DENSE vectors (Float32Array / number[]).
 *
 * Stored dense vectors are already L2-normalised, so this is normally a plain
 * dot product. The norms are still computed (they are ~1.0) so the function is
 * correct for raw, un-normalised input too — a self-comparison is 1.0 and
 * orthogonal vectors are 0.0 either way. Different dimensions => 0 (and the
 * caller reports the mismatch; see `searchWithMeta`).
 */
export function denseCosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB) return 0;
  const a = vecA.length !== undefined ? vecA : (vecA.data ?? []);
  const b = vecB.length !== undefined ? vecB : (vecB.data ?? []);
  if (!a.length || !b.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  // Guard against float noise pushing a self-comparison past 1.
  return Math.min(1, Math.max(-1, similarity));
}

/** L2-normalise a dense vector in place (and return it). */
export function normalizeDense(vector) {
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];
  const norm = Math.sqrt(sumSquares);
  if (!norm) return vector;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

/**
 * The text a document is vectorised from: body/content + path + summary + tags.
 * Shared by the TF-IDF path and by callers that embed documents with
 * `memory/embeddings.js`, so both backends see the same words.
 */
export function composeText(fileData) {
  const parts = [];
  if (!fileData) return '';
  if (typeof fileData.text === 'string' && fileData.text.trim()) parts.push(fileData.text);
  if (typeof fileData.content === 'string') parts.push(fileData.content);
  // id (usually a file path) is a strong signal: "memory/persistent.js"
  if (fileData.id) parts.push(String(fileData.id).split(/[\\/]/).join(' '));
  if (fileData.summary) parts.push(String(fileData.summary));
  if (Array.isArray(fileData.tags) && fileData.tags.length) parts.push(fileData.tags.join(' '));
  else if (typeof fileData.tags === 'string' && fileData.tags.trim()) parts.push(fileData.tags);
  return parts.join('\n');
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Accept a dense vector from a caller (or from disk) and return a fresh,
 * L2-normalised Float32Array. Returns null when nothing usable was supplied.
 * Throws only when something *was* supplied but is not a vector of finite
 * numbers — silently degrading that to TF-IDF would hide a caller bug.
 */
function coerceEmbedding(value, { strict = false } = {}) {
  if (value === undefined || value === null) return null;
  const isTyped = value instanceof Float32Array || value instanceof Float64Array;
  if (!isTyped && !Array.isArray(value)) {
    if (strict) throw new TypeError('`embedding` must be a Float32Array or an array of numbers');
    return null;
  }
  if (value.length === 0) {
    if (strict) throw new TypeError('`embedding` must not be empty');
    return null;
  }
  const vector = new Float32Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const n = Number(value[i]);
    if (!Number.isFinite(n)) {
      if (strict) throw new TypeError(`\`embedding\` contains a non-finite value at index ${i}`);
      return null;
    }
    vector[i] = n;
  }
  return normalizeDense(vector);
}


export class SimpleVectorStore {
  /**
   * @param {string} storagePath Path to the JSON index file.
   * @param {object} [options]
   * @param {number} [options.maxVectorTerms] Cap terms kept per document vector.
   * @param {(msg: string) => void} [options.onWarning] Override warning sink.
   */
  constructor(storagePath, options = {}) {
    this.storagePath = storagePath;
    this.options = { maxVectorTerms: 4000, ...options };
    /** @type {Array<object>} */
    this.data = [];
    /** term -> document frequency */
    this.df = new Map();
    /** bumped whenever df changes; vectors are recomputed lazily */
    this.dfVersion = 0;
    this.loaded = false;
    this.lastLoadWarning = null;
    this.writeCount = 0;
    this._writeChain = Promise.resolve();
  }

  // ─── diagnostics ───────────────────────────────────────────────
  _warn(message) {
    this.lastLoadWarning = message;
    if (typeof this.options.onWarning === 'function') {
      this.options.onWarning(message);
    } else {
      console.error(`[VectorStore] ${message}`);
    }
  }

  // ─── persistence ───────────────────────────────────────────────
  async load() {
    let raw;
    try {
      raw = await fsp.readFile(this.storagePath, 'utf-8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        this.data = [];
        this._rebuildStats();
        this.loaded = true;
        return this;
      }
      this._warn(`Cannot read index ${this.storagePath}: ${err.message}. Starting empty.`);
      this.data = [];
      this._rebuildStats();
      this.loaded = true;
      return this;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const backup = await this._quarantine(`index file is not valid JSON (${err.message})`);
      this.data = [];
      this._rebuildStats();
      this.loaded = true;
      this.lastQuarantine = backup;
      return this;
    }

    const docs = Array.isArray(parsed)
      ? parsed                       // legacy v1 format: plain array
      : Array.isArray(parsed?.docs) ? parsed.docs : null;

    if (docs === null) {
      const backup = await this._quarantine('index file has an unrecognised shape');
      this.data = [];
      this._rebuildStats();
      this.loaded = true;
      this.lastQuarantine = backup;
      return this;
    }

    this.data = docs.filter(d => d && typeof d.id === 'string').map(d => {
      const tf = d.tf && typeof d.tf === 'object' ? d.tf : termFrequencies(tokenize(d.text || ''));
      const embedding = coerceEmbedding(d.embedding);
      return {
        id: d.id,
        content_hash: d.content_hash || null,
        summary: d.summary || '',
        tags: Array.isArray(d.tags) ? d.tags : [],
        text: typeof d.text === 'string' ? d.text : '',
        tf,
        length: typeof d.length === 'number' ? d.length : Object.values(tf).reduce((a, b) => a + b, 0),
        vector_kind: embedding ? 'embedding' : 'tfidf',
        embedding,
        last_updated: d.last_updated || Date.now(),
        _vector: null,
        _vectorVersion: -1
      };
    });

    this._rebuildStats();
    this.loaded = true;
    return this;
  }

  _rebuildStats() {
    this.df = new Map();
    for (const doc of this.data) {
      for (const term of Object.keys(doc.tf || {})) {
        this.df.set(term, (this.df.get(term) || 0) + 1);
      }
    }
    this.dfVersion++;
    for (const doc of this.data) {
      doc._vector = null;
      doc._vectorVersion = -1;
    }
  }

  /** Move a corrupt index aside; never delete user data silently. */
  async _quarantine(reason) {
    const backup = `${this.storagePath}.corrupt-${nowStamp()}`;
    this._warn(`CORRUPT INDEX (${reason}). Quarantining to ${backup} and starting a fresh index.`);
    try {
      await fsp.rename(this.storagePath, backup);
    } catch (err) {
      this._warn(`Failed to quarantine index (${err.message}); leaving file in place.`);
      return null;
    }
    return backup;
  }

  /** Serialise every disk write so concurrent upserts cannot interleave. */
  async save() {
    const run = () => this._writeAtomic();
    this._writeChain = this._writeChain.then(run, run);
    return this._writeChain;
  }

  _writeAtomic() {
    const payload = JSON.stringify({
      version: STORE_VERSION,
      savedAt: new Date().toISOString(),
      docs: this.data.map(d => {
        const row = {
          id: d.id,
          content_hash: d.content_hash,
          summary: d.summary,
          tags: d.tags,
          text: d.text || '',
          tf: d.tf,
          length: d.length,
          vector_kind: d.vector_kind || 'tfidf',
          last_updated: d.last_updated
        };
        // Dense vectors are persisted as plain arrays (JSON has no Float32Array).
        if (d.vector_kind === 'embedding' && d.embedding) row.embedding = Array.from(d.embedding);
        return row;
      })
    }, null, 2);

    const dir = path.dirname(this.storagePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.storagePath}.tmp`;
    fs.writeFileSync(tmpPath, payload, 'utf-8');
    fs.renameSync(tmpPath, this.storagePath);   // atomic on POSIX, replaces target
    this.writeCount++;
  }

  // ─── write API ─────────────────────────────────────────────────
  /**
   * Insert or update a document.
   * @param {{id:string, embedding?:Float32Array|number[], [key:string]:any}} fileData
   * @param {{save?:boolean}} [options] pass `{save:false}` to batch writes.
   */
  async upsert(fileData, options = {}) {
    if (!fileData || typeof fileData.id !== 'string') {
      throw new TypeError('upsert() requires an object with a string `id`');
    }
    const { save = true } = options;
    const index = this.data.findIndex(d => d.id === fileData.id);
    const previous = index >= 0 ? this.data[index] : null;

    // A supplied dense vector wins; otherwise the TF-IDF path runs exactly as before.
    const embedding = coerceEmbedding(fileData.embedding, { strict: true });

    const text = this._composeText(fileData);
    const tags = Array.isArray(fileData.tags)
      ? fileData.tags
      : (typeof fileData.tags === 'string' ? fileData.tags.split(',').map(t => t.trim()).filter(Boolean) : []);

    const doc = {
      id: fileData.id,
      content_hash: fileData.content_hash || (previous?.content_hash ?? null),
      summary: fileData.summary || previous?.summary || '',
      tags,
      text,
      tf: termFrequencies(tokenize(text)),
      length: 0,
      vector_kind: embedding ? 'embedding' : 'tfidf',
      embedding,
      last_updated: Date.now(),
      _vector: null,
      _vectorVersion: -1
    };
    doc.length = Object.values(doc.tf).reduce((a, b) => a + b, 0);

    // Incremental idf maintenance: only the terms that appear/disappear change df.
    if (previous) {
      this._decrementDf(previous.tf);
      this.data[index] = doc;
    } else {
      this.data.push(doc);
    }
    this._incrementDf(doc.tf);
    this.dfVersion++;   // lazily invalidates every cached vector

    if (save) await this.save();
    return doc.id;
  }

  _composeText(fileData) {
    return composeText(fileData);
  }

  _incrementDf(tf) {
    for (const term of Object.keys(tf || {})) {
      this.df.set(term, (this.df.get(term) || 0) + 1);
    }
  }

  _decrementDf(tf) {
    for (const term of Object.keys(tf || {})) {
      const next = (this.df.get(term) || 0) - 1;
      if (next <= 0) this.df.delete(term);
      else this.df.set(term, next);
    }
  }

  /** Remove a document and correct the idf statistics. */
  async remove(id, options = {}) {
    const { save = true } = options;
    const index = this.data.findIndex(d => d.id === id);
    if (index < 0) return false;
    this._decrementDf(this.data[index].tf);
    this.data.splice(index, 1);
    this.dfVersion++;
    if (save) await this.save();
    return true;
  }

  // ─── read API ──────────────────────────────────────────────────
  get(id) {
    const doc = this.data.find(d => d.id === id);
    if (!doc) return undefined;
    return {
      id: doc.id,
      content_hash: doc.content_hash,
      summary: doc.summary,
      tags: doc.tags,
      text: doc.text,
      length: doc.length,
      vector_kind: this._kindOf(doc),
      embedding_dim: doc.embedding ? doc.embedding.length : null,
      last_updated: doc.last_updated
    };
  }

  getAll() {
    return this.data.map(d => ({
      id: d.id,
      content_hash: d.content_hash,
      summary: d.summary,
      tags: d.tags,
      text: d.text,
      length: d.length,
      vector_kind: this._kindOf(d),
      embedding_dim: d.embedding ? d.embedding.length : null,
      last_updated: d.last_updated
    }));
  }

  size() {
    return this.data.length;
  }

  calculateHash(content) {
    return crypto.createHash('md5').update(String(content)).digest('hex');
  }

  idf(term) {
    if (this.data.length === 0) return 1;
    const df = this.df.get(term) || 0;
    return Math.log((this.data.length + 1) / (df + 1)) + 1;
  }

  /** tf-idf vector for a document, recomputed only when the idf table moved. */
  getVector(id) {
    const doc = this.data.find(d => d.id === id);
    if (!doc) return null;
    return this._vectorFor(doc);
  }

  /** Dense vector for a document (null when it was indexed with TF-IDF). */
  getEmbedding(id) {
    const doc = this.data.find(d => d.id === id);
    if (!doc || doc.vector_kind !== 'embedding' || !doc.embedding) return null;
    return doc.embedding;
  }

  /** How many documents carry each vector kind. */
  vectorKinds() {
    const counts = { tfidf: 0, embedding: 0 };
    for (const doc of this.data) {
      if (doc.vector_kind === 'embedding' && doc.embedding) counts.embedding++;
      else counts.tfidf++;
    }
    return counts;
  }

  _kindOf(doc) {
    return doc.vector_kind === 'embedding' && doc.embedding ? 'embedding' : 'tfidf';
  }

  _vectorFor(doc) {
    if (doc._vector && doc._vectorVersion === this.dfVersion) return doc._vector;
    const entries = Object.entries(doc.tf)
      .map(([term, count]) => [term, sublinearTf(count) * this.idf(term)])
      .sort((a, b) => b[1] - a[1])
      .slice(0, this.options.maxVectorTerms);
    const vector = Object.create(null);
    for (const [term, weight] of entries) vector[term] = weight;
    doc._vector = l2Normalize(vector);
    doc._vectorVersion = this.dfVersion;
    return doc._vector;
  }

  /** tf-idf vector for a free-text query (same idf table as documents). */
  embedQuery(query) {
    const tf = termFrequencies(tokenize(query));
    const vector = Object.create(null);
    for (const [term, count] of Object.entries(tf)) {
      vector[term] = sublinearTf(count) * this.idf(term);
    }
    return l2Normalize(vector);
  }

  /**
   * Cosine-similarity search.
   *
   * Same signature and same array return value as before; the extra detail
   * (which vector kind was used, whether a mismatch was detected) rides along
   * as a non-enumerable `meta` property and on `this.lastSearchMeta`.
   *
   * @param {string} query
   * @param {number} [k=5]
   * @param {{minScore?:number, filter?:(doc:object)=>boolean, embedding?:Float32Array|number[], fallbackToTfidf?:boolean}} [options]
   * @returns {Array<{id:string, score:number, summary:string, tags:string[], matchedTerms:string[]}>}
   */
  search(query, k = 5, options = {}) {
    const { results, meta } = this.searchWithMeta(query, k, options);
    Object.defineProperty(results, 'meta', { value: meta, enumerable: false, configurable: true });
    this.lastSearchMeta = meta;
    return results;
  }

  /**
   * Like `search()`, but returns the ranking AND the provenance.
   *
   * Dense and sparse vectors are never compared: a mismatched document is
   * skipped and counted, never silently scored as zero-and-therefore-irrelevant.
   * When an embedding query hits a TF-IDF-only corpus (no embeddings were ever
   * indexed) the query text is used to fall back to TF-IDF *and* the fallback is
   * reported (`meta.fellBack === 'tfidf'`). The reverse case cannot be fixed
   * locally — a text query cannot be turned into a dense vector without the
   * model — so it returns no hits with an explanatory `meta.note`.
   *
   * @param {string} query
   * @param {number} [k=5]
   * @param {object} [options]
   * @returns {{results:Array<object>, meta:object}}
   */
  searchWithMeta(query, k = 5, options = {}) {
    const {
      minScore = 1e-9,
      filter = null,
      embedding = null,
      fallbackToTfidf = true
    } = options;

    const queryEmbedding = coerceEmbedding(embedding);
    const queryKind = queryEmbedding ? 'embedding' : 'tfidf';
    const corpusKinds = this.vectorKinds();
    const meta = {
      queryKind,
      effectiveKind: queryKind,
      corpusKinds,
      totalDocs: this.data.length,
      mismatch: false,
      fellBack: null,
      skippedDocs: 0,
      dimMismatches: 0,
      queryDim: queryEmbedding ? queryEmbedding.length : null,
      note: null
    };

    if (this.data.length === 0) {
      return { results: [], meta };
    }

    const sameKindDocs = this.data.filter((doc) => this._kindOf(doc) === queryKind);
    const scoreable = filter ? sameKindDocs.filter((doc) => filter(doc)) : sameKindDocs;

    // ── mismatch handling: never compare across vector kinds ──────
    if (sameKindDocs.length < this.data.length) {
      meta.mismatch = true;
      meta.skippedDocs = this.data.length - sameKindDocs.length;
    }

    if (scoreable.length === 0) {
      const hasText = typeof query === 'string' && tokenize(query).length > 0;

      if (queryKind === 'embedding' && fallbackToTfidf && hasText && corpusKinds.tfidf > 0) {
        // Nothing in this index was ever embedded: rank lexically instead, and
        // say so in the result. This is the "package installed, index built with
        // TF-IDF" case — reporting it is the whole point.
        meta.effectiveKind = 'tfidf';
        meta.fellBack = 'tfidf';
        meta.skippedDocs = 0;
        meta.note =
          'The index holds TF-IDF vectors only, so the query embedding was NOT used and no ' +
          'cross-backend score was computed. Ranked with offline TF-IDF instead; re-run ' +
          'index_codebase with backend "embedding" for true neural ranking.';
        const fallback = this.searchWithMeta(query, k, {
          minScore,
          filter,
          embedding: null,
          fallbackToTfidf: false
        });
        meta.corpusKinds = fallback.meta.corpusKinds;
        return { results: fallback.results, meta };
      }

      if (queryKind === 'tfidf' && corpusKinds.embedding > 0 && !hasText) {
        meta.note = 'No query text and no query embedding: nothing to rank with.';
        return { results: [], meta };
      }

      if (queryKind === 'tfidf' && corpusKinds.embedding > 0) {
        meta.note =
          'Every indexed document carries a dense (neural) vector, so the TF-IDF query was NOT compared ' +
          'against them — cross-backend scores would be meaningless. Pass `{embedding}` (from ' +
          'memory/embeddings.js) or re-index with backend "tfidf".';
        return { results: [], meta };
      }

      return { results: [], meta };
    }

    // ── scoring: like-with-like only ─────────────────────────────
    const queryVector = queryKind === 'tfidf' ? this.embedQuery(query) : null;
    const queryTerms = queryVector ? Object.keys(queryVector) : [];
    if (queryKind === 'tfidf' && queryTerms.length === 0) return { results: [], meta };

    const hits = [];
    for (const doc of scoreable) {
      let score;
      let matchedTerms = [];
      if (queryKind === 'embedding') {
        if (doc.embedding.length !== queryEmbedding.length) {
          meta.dimMismatches++;
          meta.mismatch = true;
          continue;
        }
        score = denseCosineSimilarity(queryEmbedding, doc.embedding);
      } else {
        const vector = this._vectorFor(doc);
        score = cosineSimilarity(queryVector, vector);
        matchedTerms = queryTerms.filter(t => vector[t] !== undefined);
      }
      if (score <= minScore) continue;
      hits.push({
        id: doc.id,
        score,
        vectorKind: queryKind,
        summary: doc.summary,
        tags: doc.tags,
        matchedTerms
      });
    }

    if (meta.mismatch && !meta.note) {
      meta.note =
        `Skipped ${meta.skippedDocs} document(s) holding the other vector kind` +
        (meta.dimMismatches ? ` and ${meta.dimMismatches} with a different embedding dimension` : '') +
        ' — dense and TF-IDF vectors are never compared.';
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return { results: hits.slice(0, k), meta };
  }

  /** Debug/inspection helper. */
  stats() {
    return {
      docs: this.data.length,
      terms: this.df.size,
      dfVersion: this.dfVersion,
      storagePath: this.storagePath,
      writes: this.writeCount,
      backend: 'local-tf-idf-bag-of-words',
      vectorKinds: this.vectorKinds(),
      embeddingDim: this.data.find(d => d.vector_kind === 'embedding' && d.embedding)?.embedding.length ?? null
    };
  }
}

export default SimpleVectorStore;
