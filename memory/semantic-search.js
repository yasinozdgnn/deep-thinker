/**
 * semantic-search.js — project-aware search over the indexed codebase.
 *
 * HONEST DESCRIPTION OF THE RANKING
 * ---------------------------------
 * Backend `tfidf` (the DEFAULT, no package, no network, no API key) is a
 * **local TF-IDF bag-of-words cosine ranking** performed by
 * `SimpleVectorStore`. It is genuine vector maths over real vectors, but the
 * vectors are lexical, not neural: it matches shared/stemmed vocabulary
 * weighted by rarity. It is NOT an embedding model and it will not link "car"
 * to "automobile" unless both words appear in the corpus.
 *
 * Backend `embedding` (OPT-IN, `{ backend: 'embedding' }`) ranks with real
 * neural sentence embeddings — `memory/embeddings.js`, Xenova/all-MiniLM-L6-v2,
 * 384 dense dims, onnxruntime, fully local (no API call). It requires the
 * optional package `@huggingface/transformers` and a ~90 MB model download on
 * first use; if it is unavailable the search FALLS BACK to TF-IDF and says so.
 *
 * The `backend` field of every result states which backend actually produced
 * the ranking, never what was requested. `backendRequested` keeps the request.
 *
 * Stage 2 (opt-in only, `{ rerank: true }`) sends the top-N stage-1 candidates
 * to an LLM for re-ordering. It never *finds* anything new; it can only
 * permute/annotate what stage 1 retrieved, and if the LLM call fails the
 * stage-1 ordering is returned unchanged with `degraded: true`.
 */

import path from 'node:path';
import { SimpleVectorStore } from './SimpleVectorStore.js';
import { isAvailable, embed, describe as describeEmbeddings } from './embeddings.js';

export const DEFAULT_INDEX_FILE = '.deep-thinker-memory.json';
export const BACKENDS = Object.freeze(['tfidf', 'embedding']);

const TFIDF_LABEL = 'tf-idf-cosine (local, bag-of-words)';


export class SemanticSearch {
  /**
   * @param {string} projectPath
   * @param {object} [options]
   * @param {string} [options.indexPath]           override the index file path
   * @param {(prompt:string)=>Promise<string>} [options.llm] LLM call used only for optional rerank
   * @param {(msg:string)=>void} [options.onWarning]
   */
  constructor(projectPath, options = {}) {
    this.projectPath = projectPath || process.cwd();
    this.indexPath = options.indexPath || path.join(this.projectPath, DEFAULT_INDEX_FILE);
    this.llm = options.llm || null;
    this.onWarning = options.onWarning || null;
    this.store = new SimpleVectorStore(this.indexPath, { onWarning: this.onWarning || undefined });
    this.loaded = false;
  }

  async load() {
    if (!this.loaded) {
      await this.store.load();
      this.loaded = true;
    }
    return this;
  }

  get documentCount() {
    return this.store.size();
  }

  /**
   * @param {string} query
   * @param {object} [options]
   * @param {number} [options.k=5] number of hits returned
   * @param {number} [options.minScore=0.01] cosine floor
   * @param {'tfidf'|'embedding'} [options.backend='tfidf'] ranking backend; 'embedding' is opt-in
   * @param {boolean} [options.rerank=false] opt-in LLM second stage
   * @param {number} [options.rerankPool=8] how many stage-1 hits the LLM sees
   * @returns {Promise<{query:string, backend:string, backendRequested:string, embedding:object|null, totalDocs:number, results:Array<object>, rerank:object|null}>}
   */
  async search(query, options = {}) {
    const {
      k = 5,
      minScore = 0.01,
      rerank = false,
      rerankPool = 8
    } = options;

    if (!query || typeof query !== 'string') {
      throw new TypeError('search() requires a non-empty query string');
    }

    const requested = options.backend === 'embedding' ? 'embedding' : 'tfidf';

    await this.load();

    // ── backend selection: opt-in neural, honest fallback ────────
    let queryEmbedding = null;
    let embeddingInfo = null;
    let backendNote = null;

    if (requested === 'embedding') {
      if (!isAvailable()) {
        backendNote =
          'neural embeddings requested but the optional package "@huggingface/transformers" is not ' +
          'installed (npm install @huggingface/transformers — ~90 MB model on first use); fell back to TF-IDF';
      } else {
        try {
          queryEmbedding = await embed(query);
          const described = describeEmbeddings();
          embeddingInfo = { model: described.model, dim: queryEmbedding.length };
        } catch (err) {
          backendNote = `neural embedding backend failed (${err.message}); fell back to TF-IDF`;
        }
      }
    }

    const poolSize = Math.max(k, rerank ? rerankPool : k);
    const { results: hits, meta } = this.store.searchWithMeta(query, poolSize, {
      minScore,
      embedding: queryEmbedding,
      fallbackToTfidf: true
    });

    const usedEmbedding = meta.effectiveKind === 'embedding';
    let backend = usedEmbedding
      ? `neural-embeddings (${embeddingInfo?.model || describeEmbeddings().model}, ${meta.queryDim}-d, local ONNX — no API call)`
      : TFIDF_LABEL;

    if (backendNote) backend += ` — ${backendNote}`;
    if (meta.fellBack) backend += ' — fell back to TF-IDF for this index';
    // Nothing was scored because the query and the index disagree on vector kind:
    // say that instead of labelling an empty list with a ranking method.
    if (hits.length === 0 && meta.mismatch && !usedEmbedding && !meta.fellBack) {
      backend = `${TFIDF_LABEL} — no ranking: query and index use different vector kinds (see note)`;
    }
    const totalDocs = this.store.size();

    const result = {
      query,
      backend,
      backendRequested: requested,
      embedding: usedEmbedding ? embeddingInfo : null,
      totalDocs,
      mismatch: meta.mismatch,
      skippedDocs: meta.skippedDocs,
      note: meta.note,
      results: hits.map(hit => ({
        id: hit.id,
        score: Number(hit.score.toFixed(4)),
        vectorKind: hit.vectorKind,
        summary: hit.summary,
        tags: hit.tags,
        matchedTerms: hit.matchedTerms.slice(0, 12)
      })),
      rerank: null
    };

    if (rerank) {
      const applied = await this._rerank(query, result.results, k);
      result.results = applied.results;
      result.rerank = applied.meta;
      result.backend += applied.meta.ok
        ? ' + llm-rerank (opt-in, second stage)'
        : ' (llm-rerank requested but unavailable)';
    } else {
      result.results = result.results.slice(0, k);
    }

    return result;
  }

  /**
   * Optional second stage. Can only reorder the candidates stage 1 produced.
   */
  async _rerank(query, candidates, k) {
    const meta = {
      ok: false,
      reason: null,
      model: null,
      candidates: candidates.length
    };

    if (candidates.length === 0) {
      meta.reason = 'no candidates to rerank';
      return { results: [], meta };
    }
    if (!this.llm) {
      meta.reason = 'no llm function injected; stage-1 order preserved';
      return { results: candidates.slice(0, k), meta };
    }

    const prompt =
      `A local TF-IDF retrieval step already returned these candidate files for the query: "${query}".\n` +
      `Reorder ONLY these candidates by usefulness; do not invent ids.\n\n` +
      candidates.map((c, i) => `${i}. [${c.id}] score=${c.score} tags=${(c.tags || []).join(', ')} summary=${c.summary || '(none)'}`).join('\n') +
      `\n\nReply with a JSON array of candidate ids, most relevant first, max ${k} entries.`;

    try {
      const raw = await this.llm(prompt);
      const match = String(raw || '').match(/\[[\s\S]*\]/);
      if (!match) {
        meta.reason = 'llm reply contained no JSON array; stage-1 order preserved';
        return { results: candidates.slice(0, k), meta };
      }
      const order = JSON.parse(match[0]);
      const byId = new Map(candidates.map(c => [c.id, c]));
      const reordered = [];
      for (const id of Array.isArray(order) ? order : []) {
        const hit = byId.get(String(id));
        if (hit && !reordered.includes(hit)) reordered.push({ ...hit, reranked: true });
      }
      for (const hit of candidates) {
        if (reordered.length >= k) break;
        if (!reordered.some(r => r.id === hit.id)) reordered.push(hit);
      }
      meta.ok = true;
      return { results: reordered.slice(0, k), meta };
    } catch (err) {
      meta.reason = `llm rerank failed (${err.message}); stage-1 order preserved`;
      return { results: candidates.slice(0, k), meta };
    }
  }

  /** Convenience: search and return a compact text block. */
  async searchAsText(query, options = {}) {
    const result = await this.search(query, options);
    if (result.totalDocs === 0) {
      return { ...result, text: 'Index is empty. Run index_codebase first.' };
    }
    if (result.results.length === 0) {
      return { ...result, text: `No indexed file scored above the similarity floor for "${query}".` };
    }
    const lines = result.results.map((r, i) =>
      `${i + 1}. ${r.id} (cosine ${r.score})` +
      (r.matchedTerms?.length ? ` — matched: ${r.matchedTerms.join(', ')}` : '') +
      (r.summary ? `\n   ${r.summary}` : '')
    );
    return { ...result, text: lines.join('\n') };
  }
}

export default SemanticSearch;
