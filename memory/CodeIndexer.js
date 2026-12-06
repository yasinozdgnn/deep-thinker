/**
 * CodeIndexer — walks a project and feeds file text into the local vector
 * store (`SimpleVectorStore`). No API call is required to index; the optional
 * AI summary is opt-in because a network outage must not make the index
 * unusable (that was the old behaviour: one failed call per file).
 *
 * TWO BACKENDS, ONE DEFAULT
 * -------------------------
 *   - `backend: 'tfidf'` (DEFAULT): offline TF-IDF vectors. No package, no
 *     model, no network. This is what a clean checkout gives you.
 *   - `backend: 'embedding'` (OPT-IN): real neural vectors from
 *     `memory/embeddings.js` (Xenova/all-MiniLM-L6-v2, 384 dims, local ONNX).
 *     Requires `npm install @huggingface/transformers` and downloads ~90 MB of
 *     weights once. If the package is missing, indexing still succeeds with
 *     TF-IDF and the result says so instead of pretending.
 *
 * What is stored per file: id (relative path), content_hash, extension,
 * summary (opt-in AI, otherwise first non-empty comment/line), tags, and the
 * truncated body text the vectors are built from (plus the dense vector when
 * the embedding backend is used).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { SimpleVectorStore, composeText } from './SimpleVectorStore.js';
import { isAvailable, embedBatch, describe as describeEmbeddings } from './embeddings.js';
import { DEFAULT_INDEX_FILE } from './semantic-search.js';


const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '.cache', '.turbo', 'vendor', '__pycache__', '.venv',
  'venv', '.memory', '.plan', 'tmp', 'logs'
]);

const DEFAULT_IGNORED_FILES = new Set([
  DEFAULT_INDEX_FILE,
  `${DEFAULT_INDEX_FILE}.tmp`,
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'
]);

export class CodeIndexer {
  constructor(projectPath, options = {}) {
    this.projectPath = projectPath || process.cwd();
    this.options = {
      maxFileBytes: 512 * 1024,       // skip bigger files outright
      maxIndexedChars: 20000,         // truncate before vectorising
      maxDepth: 25,                   // symlink-cycle safety net
      maxFiles: 5000,
      useAI: false,                   // opt-in: AI summaries per file
      backend: 'tfidf',               // 'tfidf' (default, offline) | 'embedding' (opt-in, ~90 MB model)
      embedBatchSize: 16,             // files per embedding call when backend === 'embedding'
      ...options
    };
    this.ignoredDirs = new Set([...DEFAULT_IGNORED_DIRS, ...(options.ignoredDirs || [])]);
    this.ignoredFiles = new Set([...DEFAULT_IGNORED_FILES, ...(options.ignoredFiles || [])]);
    this.extensions = options.extensions || [
      '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.py', '.java', '.go', '.rs',
      '.rb', '.php', '.cs', '.c', '.h', '.cpp', '.hpp', '.md', '.txt', '.json',
      '.yml', '.yaml', '.toml', '.sh', '.sql', '.css', '.scss', '.html'
    ];
    this.storePath = options.indexPath || path.join(this.projectPath, DEFAULT_INDEX_FILE);
    this.store = new SimpleVectorStore(this.storePath, { onWarning: options.onWarning });
    this.scanErrors = [];
  }

  async index() {
    await this.store.load();
    this.scanErrors = [];

    const backendRequested = this.options.backend === 'embedding' ? 'embedding' : 'tfidf';
    let backendNote = null;
    let embedder = null;

    if (backendRequested === 'embedding') {
      if (!isAvailable()) {
        backendNote =
          'backend "embedding" was requested but the optional package "@huggingface/transformers" is not ' +
          'installed (npm install @huggingface/transformers — ~90 MB model on first use); indexed with TF-IDF';
      } else {
        embedder = { model: describeEmbeddings().model };
      }
    }

    const files = await this.scanDir(this.projectPath);
    let updated = 0;
    let unchanged = 0;
    let skipped = 0;
    const errors = [];
    /** Docs queued for upsert (flush once at the end — the store serialises writes). */
    const pending = [];

    console.log(`[Indexer] Found ${files.length} candidate files.`);

    for (const file of files) {
      try {
        let stat;
        try {
          stat = await fs.stat(file);
        } catch (err) {
          // File deleted between scan and read — not fatal.
          skipped++;
          continue;
        }
        if (!stat.isFile()) {
          skipped++;
          continue;
        }
        if (stat.size > this.options.maxFileBytes) {
          skipped++;
          continue;
        }

        const raw = await fs.readFile(file, 'utf-8');
        const content = raw.length > this.options.maxIndexedChars
          ? raw.slice(0, this.options.maxIndexedChars)
          : raw;
        const hash = this.store.calculateHash(raw);
        const relativePath = path.relative(this.projectPath, file) || path.basename(file);

        // Unchanged means: same bytes AND already stored in the vector kind we
        // are being asked for. Switching backend re-vectorises the file.
        const desiredKind = embedder ? 'embedding' : 'tfidf';
        const existing = this.store.get(relativePath);
        if (existing && existing.content_hash === hash && existing.vector_kind === desiredKind) {
          unchanged++;
          continue;
        }

        console.log(`[Indexer] Indexing: ${relativePath}...`);
        const meta = await this.describeFile(relativePath, content);

        pending.push({
          id: relativePath,
          content_hash: hash,
          summary: meta.summary,
          tags: meta.tags,
          text: content,
          extension: path.extname(relativePath)
        });
        updated++;
      } catch (err) {
        errors.push({ file: path.relative(this.projectPath, file), error: err.message });
        console.error(`[Indexer] Failed to index ${file}: ${err.message}`);
      }
    }

    // ── optional neural embeddings, in batches, never fatal ─────
    let embeddingDim = null;
    if (embedder && pending.length > 0) {
      const vectors = new Map();
      const size = Math.max(1, Number(this.options.embedBatchSize) || 16);
      try {
        for (let i = 0; i < pending.length; i += size) {
          const chunk = pending.slice(i, i + size);
          const textsForChunk = chunk.map((doc) => composeText(doc));
          const embedded = await embedBatch(textsForChunk);
          for (let j = 0; j < chunk.length; j++) {
            vectors.set(chunk[j].id, embedded[j]);
            embeddingDim = embedded[j].length;
          }
          console.log(`[Indexer] Embedded ${Math.min(i + size, pending.length)}/${pending.length} files.`);
        }
      } catch (err) {
        // A failed model download must not destroy the index: fall back to
        // TF-IDF for everything in this run and report it.
        embedder = null;
        backendNote = `neural embeddings failed (${err.message}); this run indexed with TF-IDF instead`;
        vectors.clear();
      }
      for (const doc of pending) {
        const vector = vectors.get(doc.id);
        if (vector) doc.embedding = vector;
      }
    }

    for (const doc of pending) {
      try {
        await this.store.upsert(doc, { save: false });
      } catch (err) {
        errors.push({ file: doc.id, error: err.message });
        console.error(`[Indexer] Failed to store ${doc.id}: ${err.message}`);
      }
    }

    if (pending.length > 0) {
      await this.store.save();
    }

    const kinds = this.store.vectorKinds();
    const modelName = embedder?.model || describeEmbeddings().model;
    const dim = embeddingDim || describeEmbeddings().dim;
    const backendLabel = kinds.embedding === 0
      ? 'local-tf-idf-bag-of-words'
      : (kinds.tfidf === 0
        ? `neural-embeddings (${modelName}, ${dim}-d, local ONNX)`
        : `mixed (${kinds.embedding} neural + ${kinds.tfidf} tf-idf docs)`);
    return {
      total: files.length,
      updated,
      unchanged,
      skipped,
      errors,
      scanErrors: this.scanErrors,
      indexedDocs: this.store.size(),
      storePath: this.storePath,
      backendRequested,
      backend: backendLabel,
      embeddingModel: kinds.embedding > 0 ? modelName : null,
      embeddingDim: kinds.embedding > 0 ? dim : null,
      vectorKinds: kinds,
      note: backendNote
    };
  }

  /**
   * Breadth-free recursive scan. Every directory is guarded individually:
   * a permission error, a deleted directory or a symlink cycle aborts only
   * that subtree, never the whole index.
   */
  async scanDir(dir, state = null, depth = 0) {
    const shared = state || { seen: new Set(), results: [], counter: { files: 0 } };
    const results = shared.results;

    if (depth > this.options.maxDepth) {
      this.scanErrors.push({ dir, error: `max depth ${this.options.maxDepth} exceeded` });
      return results;
    }
    if (shared.counter.files >= this.options.maxFiles) return results;

    let realDir;
    try {
      realDir = await fs.realpath(dir);
    } catch (err) {
      this.scanErrors.push({ dir, error: `realpath failed: ${err.message}` });
      return results;
    }
    if (shared.seen.has(realDir)) {
      this.scanErrors.push({ dir, error: 'symlink cycle / already visited' });
      return results;
    }
    shared.seen.add(realDir);

    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      this.scanErrors.push({ dir, error: `readdir failed: ${err.message}` });
      return results;
    }

    for (const entry of list) {
      if (shared.counter.files >= this.options.maxFiles) break;
      const fullPath = path.join(dir, entry.name);

      try {
        if (entry.isDirectory()) {
          if (this.ignoredDirs.has(entry.name)) continue;
          await this.scanDir(fullPath, shared, depth + 1);
        } else if (entry.isSymbolicLink()) {
          const target = await fs.stat(fullPath).catch(() => null);
          if (!target) continue;
          if (target.isDirectory()) {
            if (this.ignoredDirs.has(entry.name)) continue;
            await this.scanDir(fullPath, shared, depth + 1);
          } else if (this.extensions.includes(path.extname(entry.name))) {
            results.push(fullPath);
            shared.counter.files++;
          }
        } else {
          if (this.ignoredFiles.has(entry.name)) continue;
          if (this.extensions.includes(path.extname(entry.name))) {
            results.push(fullPath);
            shared.counter.files++;
          }
        }
      } catch (err) {
        this.scanErrors.push({ dir: fullPath, error: err.message });
      }
    }

    return results;
  }

  /**
   * Local metadata by default. `useAI: true` opts into a single LLM call per
   * changed file; failures degrade to the local summary instead of throwing.
   */
  async describeFile(relativePath, content) {
    const local = this.localSummary(relativePath, content);
    if (!this.options.useAI) return local;

    try {
      const { callAI } = await import('../helpers/index.js');
      const analysis = await this.analyzeFile(relativePath, content, callAI);
      if (analysis && analysis.summary) {
        return {
          summary: analysis.summary,
          tags: Array.isArray(analysis.tags) && analysis.tags.length ? analysis.tags : local.tags
        };
      }
    } catch (err) {
      console.error(`[Indexer] AI summary unavailable for ${relativePath} (${err.message}); using local summary.`);
    }
    return local;
  }

  localSummary(relativePath, content) {
    const ext = path.extname(relativePath).replace('.', '') || 'file';
    const lines = String(content).split('\n');
    let hint = '';
    for (const line of lines.slice(0, 40)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        hint = trimmed.replace(/^[/*#\s]+/, '').replace(/\*\/$/, '').trim();
        if (hint.length > 8) break;
      }
    }
    const declared = [];
    for (const line of lines.slice(0, 200)) {
      const m = line.match(/(?:export\s+)?(?:async\s+)?(?:function|class|const|let|def)\s+([A-Za-z_$][\w$]*)/);
      if (m) declared.push(m[1]);
      if (declared.length >= 6) break;
    }
    const dirTags = relativePath.split(/[\\/]/).slice(0, -1).filter(Boolean);
    const tags = [...new Set([
      ext,
      ...dirTags,
      ...declared.map(d => d.toLowerCase())
    ])].slice(0, 12);

    const summary = hint
      ? hint.slice(0, 200)
      : `${ext} file with ${declared.length ? declared.slice(0, 4).join(', ') : 'no detected declarations'}`;

    return { summary, tags };
  }

  async analyzeFile(filePath, content, callAI) {
    const truncatedContent = String(content).slice(0, 10000);
    const prompt = `Analyze this code file.
File: ${filePath}
Content:
\`\`\`
${truncatedContent}
\`\`\`

Return a JSON object with:
1. "summary": A concise single-sentence summary of what this file does.
2. "tags": An array of 5-10 technical keywords (e.g., "auth", "middleware", "utils").

JSON:`;

    const response = await callAI(prompt);
    try {
      const match = String(response || '').match(/\{[\s\S]*\}/);
      if (match) return JSON.parse(match[0]);
    } catch { /* fall through */ }
    return { summary: 'Could not analyze', tags: [] };
  }
}

export default CodeIndexer;
