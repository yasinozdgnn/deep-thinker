/**
 * Centralised, crash-proof environment loading.
 *
 * Rules enforced here:
 *  - A missing .env file NEVER throws. It is created from .env.example on first run.
 *  - Provider keys are resolved through aliases, because the same platform ships under
 *    several env names in the wild (OPENCODE_GO_API_KEY vs GO_API_KEY, ...).
 *  - Nothing in this module prints a key. Use describeKey() for safe diagnostics.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const ENV_PATH = path.join(PROJECT_ROOT, '.env');
export const ENV_EXAMPLE_PATH = path.join(PROJECT_ROOT, '.env.example');

let loaded = false;

/** Create .env from .env.example when absent. Returns true when a file was created. */
export function ensureEnvFile() {
  if (fs.existsSync(ENV_PATH)) return false;
  try {
    if (fs.existsSync(ENV_EXAMPLE_PATH)) {
      fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
    } else {
      fs.writeFileSync(ENV_PATH, '# Deep Thinker configuration\nAI_PROVIDER=go\n', { mode: 0o600 });
    }
    return true;
  } catch {
    // Read-only install directory: not fatal, process.env may still carry the values.
    return false;
  }
}

/** Load .env exactly once. Safe to call from anywhere, any number of times. */
export function loadEnv() {
  if (loaded) return;
  ensureEnvFile();
  try {
    dotenv.config({ path: ENV_PATH, quiet: true });
  } catch {
    // dotenv throws on an unreadable path; process.env is still usable.
  }
  loaded = true;
}

/** Values that come from .env.example and must never count as a real credential. */
const PLACEHOLDER_PATTERN = /^(your[_-]?|change[_-]?me|<|\.\.\.|x{4,}|placeholder|example|dummy|sk-xxx|your_)/i;

function looksLikePlaceholder(value) {
  if (!value) return true;
  if (PLACEHOLDER_PATTERN.test(value)) return true;
  // .env.example ships truncated keys such as "your_z...n"
  if (value.includes('...')) return true;
  return value.length < 16; // no real provider key is shorter than this
}

/** First non-empty, non-placeholder value among the given env names. */
function pick(...names) {
  for (const name of names) {
    const value = (process.env[name] || '').trim();
    if (value && !looksLikePlaceholder(value)) return value;
  }
  return '';
}


export const PROVIDERS = {
  go: {
    label: 'OpenCode Go',
    keyNames: ['GO_API_KEY', 'OPENCODE_GO_API_KEY'],
    baseUrlNames: ['GO_API_BASE', 'OPENCODE_GO_BASE_URL'],
    defaultBaseUrl: 'https://opencode.ai/zen/go/v1',
    defaultModel: 'deepseek-v4.1-flash',
  },
  zen: {
    label: 'OpenCode Zen',
    keyNames: ['ZEN_API_KEY', 'OPENCODE_ZEN_API_KEY'],
    baseUrlNames: ['ZEN_API_URL', 'OPENCODE_ZEN_BASE_URL'],
    defaultBaseUrl: 'https://opencode.ai/zen/v1',
    defaultModel: 'deepseek-v4-flash-free',
  },
  openrouter: {
    label: 'OpenRouter',
    keyNames: ['OPENROUTER_API_KEY'],
    baseUrlNames: ['OPENROUTER_BASE_URL'],
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/free',
  },
  gemini: {
    label: 'Google Gemini',
    keyNames: ['GEMINI_API_KEY', 'GEMİNİ_API_KEY'],
    baseUrlNames: ['GEMINI_BASE_URL'],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.0-flash',
  },
};

export function normalizeProvider(name) {
  const value = (name || '').trim().toLowerCase();
  if (['opencode-go', 'opencode_go', 'go', 'zen-go'].includes(value)) return 'go';
  if (['opencode', 'opencode-zen', 'opencode_zen', 'zen'].includes(value)) return 'zen';
  if (['open-router', 'openrouter'].includes(value)) return 'openrouter';
  if (['google', 'gemini'].includes(value)) return 'gemini';
  return value || 'go';
}

export function getProvider() {
  loadEnv();
  return normalizeProvider(process.env.AI_PROVIDER || 'go');
}

export function getProviderKey(provider = getProvider()) {
  loadEnv();
  const meta = PROVIDERS[normalizeProvider(provider)];
  if (!meta) return '';
  return pick(...meta.keyNames);
}

export function getProviderBaseUrl(provider = getProvider()) {
  loadEnv();
  const meta = PROVIDERS[normalizeProvider(provider)];
  if (!meta) return '';
  return pick(...meta.baseUrlNames) || meta.defaultBaseUrl;
}

/** Model for a provider. Explicit override -> provider-specific var -> default. */
export function getModel(provider = getProvider(), override = null) {
  loadEnv();
  const id = normalizeProvider(provider);
  const meta = PROVIDERS[id];
  if (override) return override;
  const names = {
    go: ['GO_MODEL'],
    zen: ['ZEN_MODEL'],
    openrouter: ['OPENROUTER_MODEL'],
    gemini: ['GEMINI_MODEL'],
  }[id] || [];
  return pick(...names) || meta?.defaultModel || '';
}

export function getTimeout() {
  loadEnv();
  const raw = parseInt(process.env.AI_TIMEOUT || process.env.ZEN_API_TIMEOUT || '300000', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 300000;
}

/**
 * Output token budget.
 *
 * MEASURED: on this provider `max_tokens` covers reasoning + content together. With
 * 8192 and a large prompt the model spent all 8192 on reasoning and returned
 * `finish_reason: "length"` with an EMPTY content field. The default is therefore
 * generous, and ai-client retries once with double the budget when it sees that shape.
 */
export function getMaxTokens() {
  loadEnv();
  const raw = parseInt(process.env.AI_MAX_TOKENS || '32000', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 32000;
}


/**
 * Language of the PROSE the model answers in.
 *
 * Only prose is affected: code, identifiers, file paths, commands and JSON keys always stay
 * as written (see withLanguageInstruction in ai-client.js). Structured JSON calls opt out
 * entirely, so a translated question can never break a parser that expects English keys.
 */
export const DEFAULT_LANGUAGE = 'en';

export const LANGUAGE_NAMES = {
  en: 'English',
  tr: 'Turkish',
  de: 'German',
  fr: 'French',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  pl: 'Polish',
  ru: 'Russian',
  uk: 'Ukrainian',
  ar: 'Arabic',
  fa: 'Persian',
  hi: 'Hindi',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
};

/** Normalise "TR", "tr-TR", "tr_TR" to "tr". Empty/garbage falls back to the default. */
export function normalizeLanguage(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return DEFAULT_LANGUAGE;
  const code = raw.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(code) ? code : DEFAULT_LANGUAGE;
}

/** Active answer language (AI_LANG, default "en"). */
export function getLanguage() {
  loadEnv();
  return normalizeLanguage(process.env.AI_LANG);
}

/** Human-readable label, e.g. "Turkish (tr)". */
export function describeLanguage(language = getLanguage()) {
  const code = normalizeLanguage(language);
  return LANGUAGE_NAMES[code] ? `${LANGUAGE_NAMES[code]} (${code})` : code;
}

/** Safe diagnostic string — never exposes the key itself. */
export function describeKey(provider = getProvider()) {
  const key = getProviderKey(provider);
  if (!key) return 'missing';
  return `set (${key.length} chars)`;
}

export function listProviderStatus() {
  loadEnv();
  return Object.keys(PROVIDERS).map((id) => ({
    id,
    label: PROVIDERS[id].label,
    model: getModel(id),
    baseUrl: getProviderBaseUrl(id),
    keyStatus: describeKey(id),
    active: id === getProvider(),
  }));
}
