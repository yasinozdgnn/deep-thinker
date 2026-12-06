/**
 * embeddings.js — OPT-IN neural embedding backend.
 *
 * HONESTY NOTE (read this before claiming anything works)
 * ------------------------------------------------------
 *   The DEFAULT search backend of this project remains offline TF-IDF
 *   (`memory/SimpleVectorStore.js`). It needs no package, no model and no
 *   network. This file adds a *second*, strictly opt-in backend:
 *
 *     neural embeddings are opt-in and require ~90MB model download;
 *     the default remains offline TF-IDF.
 *
 *   Nothing here runs unless a caller explicitly asks for
 *   `backend: 'embedding'` AND the optional package
 *   `@huggingface/transformers` is installed. A clean `npm install` does not
 *   download any model; the weights are fetched once, on first `embed()`, into
 *   the HuggingFace cache directory (the same `~/.cache/huggingface` tree the
 *   rest of the toolchain uses).
 *
 * WHAT IT ACTUALLY DOES
 * ---------------------
 *   - dynamic `await import('@huggingface/transformers')` — the package is an
 *     `optionalDependency`, never a hard one, so a base install stays light;
 *   - `pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2')` on
 *     onnxruntime, CPU, fp32;
 *   - mean pooling + L2 normalisation, so a dot product IS the cosine;
 *   - the pipeline instance is cached in module scope: repeated calls do not
 *     reload the model, and one process loads the weights at most once.
 *
 * FAILURE MODE
 * ------------
 *   If the package is missing (or the import fails), `embed()` / `embedBatch()`
 *   reject with ONE clear `EmbeddingsUnavailableError` naming the exact install
 *   command and the download size. The process is never killed and no stack
 *   trace is required to understand it. `isAvailable()` answers the question
 *   synchronously and never throws.
 *
 *   Test hook: `__setEmbeddingModule(specifier)` repoints the dynamic import so
 *   the unavailable path can be exercised without uninstalling anything and
 *   without downloading a model. The test suite only ever uses that hook.
 */

import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/** Multilingual-ish small sentence encoder: 384 dims, ~23M params (~90 MB fp32). */
export const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
/** Documented output dimension of MODEL_ID (verified at runtime on first embed). */
export const MODEL_DIM = 384;
/** Default optional package specifier. */
export const DEFAULT_EMBEDDING_MODULE = '@huggingface/transformers';

const DOWNLOAD_HINT = '~90 MB model download';

let moduleSpecifier = DEFAULT_EMBEDDING_MODULE;
/** @type {any} */
let pipelineInstance = null;
/** @type {Promise<any>|null} */
let pipelinePromise = null;
/** @type {number|null} */
let measuredDim = null;
/** @type {string|null} */
let cacheDirUsed = null;
/** @type {boolean|null} */
let availability = null;

/**
 * One clear, actionable error. No stack-trace archaeology required.
 */
export class EmbeddingsUnavailableError extends Error {
  /** @param {string} [detail] */
  constructor(detail) {
    super(
      'Neural embeddings are unavailable: the optional package ' +
        `"${moduleSpecifier}" could not be loaded.\n` +
        '  → install it once:  npm install @huggingface/transformers\n' +
        `  → the first embed() call then downloads ${MODEL_ID} (${DOWNLOAD_HINT}) into ${resolveModelCacheDir()}\n` +
        '  → without it nothing breaks: deep-thinker keeps using the offline TF-IDF backend (no download, no network).' +
        (detail ? `\n  (details: ${detail})` : '')
    );
    this.name = 'EmbeddingsUnavailableError';
    this.code = 'ERR_EMBEDDINGS_UNAVAILABLE';
    this.installHint = 'npm install @huggingface/transformers';
    this.model = MODEL_ID;
    this.modelDownload = DOWNLOAD_HINT;
  }
}

/**
 * Where the model weights live: the existing HuggingFace cache, honouring the
 * usual environment overrides. Nothing is created here; transformers.js does it
 * on first download.
 */
export function resolveModelCacheDir() {
  const explicit =
    process.env.TRANSFORMERS_CACHE ||
    process.env.HF_HUB_CACHE ||
    (process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : null) ||
    (process.env.XDG_CACHE_HOME ? path.join(process.env.XDG_CACHE_HOME, 'huggingface', 'hub') : null);
  return explicit || path.join(os.homedir(), '.cache', 'huggingface', 'hub');
}

/**
 * Synchronous availability probe. Resolves the module id without importing the
 * (heavy) library, so it is safe to call from a hot path or a handler.
 * Missing package => false. Never throws.
 */
export function isAvailable() {
  if (availability !== null) return availability;
  try {
    createRequire(import.meta.url).resolve(moduleSpecifier);
    availability = true;
  } catch {
    availability = false;
  }
  return availability;
}

/**
 * What backend a caller would get, honestly. `offline: true` means "no API call,
 * fully local inference"; the weights themselves are a one-time download.
 */
export function describe() {
  return {
    kind: 'neural',
    model: MODEL_ID,
    dim: measuredDim || MODEL_DIM,
    offline: true,
    available: isAvailable(),
    engine: 'onnxruntime (CPU) via @huggingface/transformers',
    pooling: 'mean + L2-normalised',
    cacheDir: cacheDirUsed || resolveModelCacheDir(),
    modelDownload: DOWNLOAD_HINT
  };
}

async function createPipeline() {
  if (!isAvailable()) throw new EmbeddingsUnavailableError();

  let mod;
  try {
    mod = await import(moduleSpecifier);
  } catch (err) {
    throw new EmbeddingsUnavailableError(`dynamic import failed: ${err.message}`);
  }

  const { pipeline, env } = mod || {};
  if (typeof pipeline !== 'function') {
    throw new EmbeddingsUnavailableError('the module exports no pipeline() function');
  }

  // Keep the weights in the shared HuggingFace cache instead of a package-local one.
  if (env && typeof env === 'object') {
    cacheDirUsed = resolveModelCacheDir();
    try {
      env.cacheDir = cacheDirUsed;
    } catch {
      /* read-only env object — the library default is used instead */
    }
  }

  const instance = await pipeline('feature-extraction', MODEL_ID);
  pipelineInstance = instance;
  return instance;
}

/**
 * Load (once) and return the feature-extraction pipeline.
 * Concurrent callers share a single load; a failed load is retried next call.
 */
export async function getPipeline() {
  if (pipelineInstance) return pipelineInstance;
  if (!pipelinePromise) {
    pipelinePromise = createPipeline().catch((err) => {
      pipelinePromise = null;
      throw err;
    });
  }
  return pipelinePromise;
}

function l2NormalizeDense(vector) {
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];
  const norm = Math.sqrt(sumSquares);
  if (!norm) return vector;
  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

/**
 * Embed a batch of texts. Returns one L2-normalised Float32Array per input.
 * @param {string[]} texts
 * @returns {Promise<Float32Array[]>}
 */
export async function embedBatch(texts) {
  if (!Array.isArray(texts)) throw new TypeError('embedBatch() requires an array of strings');
  if (texts.length === 0) return [];

  const pipe = await getPipeline();
  const inputs = texts.map((t) => (typeof t === 'string' ? t : String(t ?? '')));

  let output;
  try {
    output = await pipe(inputs, { pooling: 'mean', normalize: true });
  } catch (err) {
    throw new Error(
      `Embedding inference failed (${err.message}). The model ${MODEL_ID} is ${DOWNLOAD_HINT}; ` +
        'a failed first download is the usual cause — retry once with network access, or stay on the TF-IDF backend.'
    );
  }

  const dims = Array.isArray(output?.dims) ? output.dims : [];
  const dim = dims.length ? dims[dims.length - 1] : (output?.data?.length / inputs.length || MODEL_DIM);
  const data = output?.data;
  if (!data || typeof data.length !== 'number' || data.length !== dim * inputs.length) {
    throw new Error('Embedding pipeline returned an unexpected tensor shape');
  }

  measuredDim = dim;
  const vectors = [];
  for (let row = 0; row < inputs.length; row++) {
    const vector = new Float32Array(dim);
    for (let d = 0; d < dim; d++) vector[d] = data[row * dim + d];
    vectors.push(l2NormalizeDense(vector));   // idempotent: pipeline already normalises
  }
  return vectors;
}

/**
 * Embed a single text into a 384-dim L2-normalised Float32Array.
 * @param {string} text
 * @returns {Promise<Float32Array>}
 */
export async function embed(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TypeError('embed() requires a non-empty string');
  }
  const [vector] = await embedBatch([text]);
  return vector;
}

/**
 * TEST HOOK — repoint the dynamic import. Used to prove the "package missing"
 * path without uninstalling anything or downloading a model. Pass `null` to
 * restore the real package specifier.
 * @param {string|null} specifier
 */
export function __setEmbeddingModule(specifier) {
  moduleSpecifier = specifier || DEFAULT_EMBEDDING_MODULE;
  pipelineInstance = null;
  pipelinePromise = null;
  measuredDim = null;
  cacheDirUsed = null;
  availability = null;
}

export default { isAvailable, embed, embedBatch, describe, resolveModelCacheDir, MODEL_ID, MODEL_DIM };
