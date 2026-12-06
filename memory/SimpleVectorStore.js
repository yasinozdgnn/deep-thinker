/**
 * SimpleVectorStore — a *real*, purely local vector index.
 *
 * WHAT THIS IS (honest description)
 * --------------------------------
 *   local TF-IDF bag-of-words vectors — not neural embeddings.
 *
 * This module does NOT call any API and does NOT use a neural encoder. For each
 * document it builds a sparse term vector with:
 *   - tokenisation (unicode-aware, camelCase/snake_case splitting, light stemming)
 *   - stop-word removal (en + tr)
 *   - sublinear term frequency:  tf = 1 + log(count)
 *   - smoothed inverse document frequency: idf = log((N + 1) / (df + 1)) + 1
 *   - L2 normalisation, so a dot product IS the cosine similarity
 *
 * What that means in practice: it ranks documents by *lexical* overlap weighted
 * by term rarity. It handles paraphrases that share content words ("prevent
 * data loss" vs "data loss prevention"), not true synonymy ("car" vs
 * "automobile" share nothing unless both appear in the corpus). Any claim that
 * this is a neural/semantic embedding model would be false; a real embedding
 * backend can be plugged in later behind the same `search()` contract.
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

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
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
      return {
        id: d.id,
        content_hash: d.content_hash || null,
        summary: d.summary || '',
        tags: Array.isArray(d.tags) ? d.tags : [],
        text: typeof d.text === 'string' ? d.text : '',
        tf,
        length: typeof d.length === 'number' ? d.length : Object.values(tf).reduce((a, b) => a + b, 0),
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
      docs: this.data.map(d => ({
        id: d.id,
        content_hash: d.content_hash,
        summary: d.summary,
        tags: d.tags,
        text: d.text || '',
        tf: d.tf,
        length: d.length,
        last_updated: d.last_updated
      }))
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
   * @param {{id:string, [key:string]:any}} fileData
   * @param {{save?:boolean}} [options] pass `{save:false}` to batch writes.
   */
  async upsert(fileData, options = {}) {
    if (!fileData || typeof fileData.id !== 'string') {
      throw new TypeError('upsert() requires an object with a string `id`');
    }
    const { save = true } = options;
    const index = this.data.findIndex(d => d.id === fileData.id);
    const previous = index >= 0 ? this.data[index] : null;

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
    const parts = [];
    if (typeof fileData.text === 'string' && fileData.text.trim()) parts.push(fileData.text);
    if (typeof fileData.content === 'string') parts.push(fileData.content);
    // id (usually a file path) is a strong signal: "memory/persistent.js"
    if (fileData.id) parts.push(String(fileData.id).split(/[\\/]/).join(' '));
    if (fileData.summary) parts.push(String(fileData.summary));
    if (Array.isArray(fileData.tags) && fileData.tags.length) parts.push(fileData.tags.join(' '));
    else if (typeof fileData.tags === 'string' && fileData.tags.trim()) parts.push(fileData.tags);
    return parts.join('\n');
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
   * @param {string} query
   * @param {number} [k=5]
   * @param {{minScore?:number, filter?:(doc:object)=>boolean}} [options]
   * @returns {Array<{id:string, score:number, summary:string, tags:string[], matchedTerms:string[]}>}
   */
  search(query, k = 5, options = {}) {
    const { minScore = 1e-9, filter = null } = options;
    const queryVector = this.embedQuery(query);
    const queryTerms = Object.keys(queryVector);
    if (queryTerms.length === 0) return [];

    const hits = [];
    for (const doc of this.data) {
      if (filter && !filter(doc)) continue;
      const vector = this._vectorFor(doc);
      const score = cosineSimilarity(queryVector, vector);
      if (score <= minScore) continue;
      const matchedTerms = queryTerms.filter(t => vector[t] !== undefined);
      hits.push({
        id: doc.id,
        score,
        summary: doc.summary,
        tags: doc.tags,
        matchedTerms
      });
    }

    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return hits.slice(0, k);
  }

  /** Debug/inspection helper. */
  stats() {
    return {
      docs: this.data.length,
      terms: this.df.size,
      dfVersion: this.dfVersion,
      storagePath: this.storagePath,
      writes: this.writeCount,
      backend: 'local-tf-idf-bag-of-words'
    };
  }
}

export default SimpleVectorStore;
