/**
 * Semantic memory handlers.
 *
 * Fixed here: a document without `tags` used to crash the re-ranking prompt
 * (`d.tags.join` on undefined), and `index_codebase` let CodeIndexer.index() reject on an
 * invalid path, which surfaced as a raw exception instead of a tool error.
 */
import path from 'node:path';
import { CodeIndexer } from '../memory/CodeIndexer.js';
import { SemanticSearch, DEFAULT_INDEX_FILE } from '../memory/semantic-search.js';
import { callAI } from '../helpers/index.js';
import { getWorkspaceRoot } from '../helpers/index.js';

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** tags/summary are model output, not guaranteed fields. */
function tagsOf(doc) {
  const tags = doc?.tags;
  if (Array.isArray(tags)) return tags.filter((t) => typeof t === 'string' && t.trim() !== '');
  if (typeof tags === 'string' && tags.trim() !== '') return [tags.trim()];
  return [];
}

function summaryOf(doc) {
  const summary = doc?.summary ?? doc?.description ?? '';
  return typeof summary === 'string' ? summary.slice(0, 200) : '';
}

export const memoryHandlers = {
  index_codebase: async (args = {}) => {
    const projectPath = getWorkspaceRoot(args.projectPath);

    let result;
    try {
      const indexer = new CodeIndexer(projectPath);
      result = await indexer.index();
    } catch (error) {
      if (error.code === 'ENOENT') {
        return fail(`❌ Cannot index ${projectPath}: the directory does not exist.`);
      }
      if (error.code === 'EACCES') {
        return fail(`❌ Cannot index ${projectPath}: permission denied.`);
      }
      return fail(`❌ Indexing ${projectPath} failed: ${error.message}`);
    }

    if (!result || typeof result.total !== 'number') {
      return fail(`❌ Indexing ${projectPath} returned no usable result (got ${JSON.stringify(result)?.slice(0, 200)}).`);
    }

    return ok(
      `🧠 **Local Index Update (TF-IDF vectors)**\n\n` +
        `Project: ${projectPath}\n` +
        `Scanned: ${result.total} files\n` +
        `Updated/Indexed: ${result.updated} files\n` +
        `Unchanged (hash match): ${result.unchanged ?? 'n/a'}\n` +
        `Docs in index: ${result.indexedDocs ?? 'n/a'}\n` +
        `Backend: ${result.backend || 'local-tf-idf-bag-of-words'}\n` +
        `Memory File: ${path.join(projectPath, '.deep-thinker-memory.json')}`
    );
  },

  semantic_search: async (args = {}) => {
    const query = args.query;
    if (typeof query !== 'string' || query.trim() === '') {
      return fail('❌ semantic_search requires a non-empty `query`.');
    }

    const projectPath = getWorkspaceRoot(args.projectPath);
    const searcher = new SemanticSearch(projectPath, {
      indexPath: args.indexPath || path.join(projectPath, DEFAULT_INDEX_FILE),
      // The LLM is only ever an OPT-IN second stage over the cosine candidates.
      llm: args.rerank === true ? callAI : null
    });

    const limit = Math.min(Math.max(parseInt(args.limit, 10) || (parseInt(args.k, 10) || 10), 1), 30);

    let result;
    try {
      result = await searcher.search(args.query, {
        k: limit,
        minScore: typeof args.minScore === 'number' ? args.minScore : 0.01,
        rerank: args.rerank === true
      });
    } catch (error) {
      return fail(`❌ Search over the index failed: ${error.message}`);
    }

    if (result.totalDocs === 0) {
      return fail(
        `⚠️ Memory is empty for ${projectPath}. Nothing to search — run 'index_codebase' first. ` +
          `(An empty result here is not "no matches", it is an unbuilt index.)`
      );
    }

    const hits = result.results || [];

    if (hits.length === 0) {
      return ok(
        `🔍 No document in ${projectPath} matched "${args.query}" (${result.totalDocs} documents indexed). ` +
          `No model call was made — this is the actual cosine-similarity result.`
      );
    }

    const listing = hits
      .map(
        (h, i) =>
          `${i + 1}. ${h.id} — score ${(h.score * 100).toFixed(1)}%` +
          `${tagsOf(h).length ? ` · tags: ${tagsOf(h).join(', ')}` : ''}` +
          `${h.matchedTerms?.length ? ` · matched: ${h.matchedTerms.slice(0, 8).join(', ')}` : ''}` +
          `${summaryOf(h) ? `\n   ${summaryOf(h)}` : ''}`
      )
      .join('\n');

    let explanation = '';
    try {
      explanation = await callAI(
        `A tf-idf search for "${query}" returned these files:
${hits.map((h) => `- ${h.id} (score ${(h.score * 100).toFixed(1)}%): ${summaryOf(h) || '(no summary)'}`).join('\n')}

For a developer, say in at most 5 lines which of these to open first and why. Do not invent files that are not listed.`
      );
    } catch (error) {
      explanation = `_Model commentary unavailable (${error.message}); the ranking above is real._`;
    }

    return ok(
      `🔍 **Semantic Search Results**\n` +
        `Query: "${query}"\n` +
        `Ranking: ${result.backend}\n` +
        `Indexed documents: ${result.totalDocs} · returned: ${hits.length}\n` +
        `${result.rerank ? `LLM rerank (opt-in): ${result.rerank.ok ? 'applied' : `not applied — ${result.rerank.reason}`}` : 'LLM rerank: off (local cosine only)'}\n\n` +
        `${listing}\n\n${explanation}`
    );
  },
};
