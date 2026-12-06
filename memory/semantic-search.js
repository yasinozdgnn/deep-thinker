/**
 * semantic-search.js — project-aware search over the indexed codebase.
 *
 * HONEST DESCRIPTION OF THE RANKING
 * ---------------------------------
 * Stage 1 (always on, no network, no API key) is a **local TF-IDF
 * bag-of-words cosine ranking** performed by `SimpleVectorStore`. It is
 * genuine vector maths over real vectors, but the vectors are lexical, not
 * neural: it matches shared/stemmed vocabulary weighted by rarity. It is NOT
 * an embedding model and it will not link "car" to "automobile" unless both
 * words appear in the corpus.
 *
 * Stage 2 (opt-in only, `{ rerank: true }`) sends the top-N stage-1 candidates
 * to an LLM for re-ordering. It never *finds* anything new; it can only
 * permute/annotate what stage 1 retrieved, and if the LLM call fails the
 * stage-1 ordering is returned unchanged with `degraded: true`.
 *
 * `backend` in the result always states which stages actually ran.
 */

import path from 'node:path';
import { SimpleVectorStore } from './SimpleVectorStore.js';

export const DEFAULT_INDEX_FILE = '.deep-thinker-memory.json';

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
   * @param {boolean} [options.rerank=false] opt-in LLM second stage
   * @param {number} [options.rerankPool=8] how many stage-1 hits the LLM sees
   * @returns {Promise<{query:string, backend:string, totalDocs:number, results:Array<object>, rerank:object|null}>}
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

    await this.load();

    const totalDocs = this.store.size();
    const hits = this.store.search(query, Math.max(k, rerank ? rerankPool : k), { minScore });

    const result = {
      query,
      backend: 'tf-idf-cosine (local, bag-of-words)',
      totalDocs,
      results: hits.map(hit => ({
        id: hit.id,
        score: Number(hit.score.toFixed(4)),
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
