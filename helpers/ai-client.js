/**
 * Provider-agnostic AI client.
 *
 * Two calling conventions are supported on purpose:
 *   callAI(prompt)                                  -> plain text answer
 *   callAIJson(prompt, { schemaHint })              -> parsed JSON object or a clear error
 *
 * Agent code MUST use callAIJson for structured work. Historically the agents asked
 * for "raw JSON only" while the system prompt demanded prose, which is why most
 * pipelines failed at the parse step.
 */
import { DEEP_THINKING_SYSTEM_PROMPT } from '../prompts/index.js';
import { robustJSONParse } from './json-utils.js';
import {
  getProvider,
  getProviderKey,
  getModel,
  getMaxTokens,
  getLanguage,
  normalizeLanguage,
  loadEnv,
  normalizeProvider,
  DEFAULT_LANGUAGE,
  LANGUAGE_NAMES,
  PROVIDERS,
} from './env.js';
import { callGoRaw, callGoStreaming, readSseStream } from './providers/go.js';
import { callZenRaw, callZenStreaming } from './providers/zen.js';

loadEnv();

function normalizeOptions(optionsOrBoolean) {
  if (typeof optionsOrBoolean === 'boolean') return { useSystemPrompt: optionsOrBoolean };
  return optionsOrBoolean || {};
}

/**
 * One instruction line appended to the system prompt when a non-English language is active.
 *
 * It is deliberately narrow: only the PROSE changes language. Code, identifiers, file paths,
 * commands and JSON keys stay exactly as written, because translating them produces code that
 * does not run and payloads whose keys nobody can parse.
 *
 * @param {string} systemPrompt Base system prompt (may be empty).
 * @param {string} [language] Two-to-three letter code; defaults to AI_LANG.
 */
export function withLanguageInstruction(systemPrompt, language = getLanguage()) {
  const base = typeof systemPrompt === 'string' ? systemPrompt : '';
  const code = normalizeLanguage(language);
  if (code === DEFAULT_LANGUAGE) return base;
  const name = LANGUAGE_NAMES[code] || code;
  const line =
    `Answer all prose in ${name} (${code}). ` +
    `Keep code, identifiers, file paths, commands and JSON keys exactly as written — never translate them.`;
  return base ? `${base}\n\n${line}` : line;
}

/** The system prompt a caller asked for, before any language line is added. */
function resolveBaseSystemPrompt(options) {
  if (typeof options.systemPrompt === 'string' && options.systemPrompt !== '') return options.systemPrompt;
  return options.useSystemPrompt === true ? DEEP_THINKING_SYSTEM_PROMPT : '';
}

/**
 * Add the language line to the resolved system prompt.
 * `langInstruction:false` opts out — that is how structured JSON calls keep English keys.
 * Exported so the opt-out path is testable without a live provider.
 */
export function applyLanguageOptions(options = {}) {
  if (options.langInstruction === false) return options;
  return {
    ...options,
    systemPrompt: withLanguageInstruction(resolveBaseSystemPrompt(options), options.lang || getLanguage()),
  };
}

/** Options that mark a call as structured: no language line, JSON keys stay English. */
export const STRUCTURED_CALL_OPTIONS = Object.freeze({ langInstruction: false });

/**
 * Low-level call. Returns the raw provider response object.
 */
export async function callAIRaw(prompt, optionsOrBoolean = {}) {
  const options = normalizeOptions(optionsOrBoolean);
  const provider = normalizeProvider(options.provider || getProvider());
  const model = options.model || getModel(provider);
  const useSystemPrompt = options.useSystemPrompt === true;
  const systemPrompt = options.systemPrompt || (useSystemPrompt ? DEEP_THINKING_SYSTEM_PROMPT : '');

  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('callAIRaw received an empty prompt');
  }

  switch (provider) {
    case 'go':
      return callGoRaw(prompt, { model, systemPrompt, maxTokens: options.maxTokens, timeout: options.timeout });
    case 'zen':
      return callZenRaw(prompt, { model, systemPrompt, maxTokens: options.maxTokens, timeout: options.timeout });
    case 'openrouter':
      return callOpenRouterRaw(prompt, { model, systemPrompt, timeout: options.timeout });
    case 'gemini':
      return callGeminiRaw(prompt, { model, systemPrompt, timeout: options.timeout });
    default:
      throw new Error(
        `Unknown provider '${provider}'. Supported: ${Object.keys(PROVIDERS).join(', ')}. Set AI_PROVIDER in .env`
      );
  }
}

async function callOpenRouterRaw(prompt, options = {}) {
  const apiKey = getProviderKey('openrouter');
  if (!apiKey) throw new Error('No OpenRouter API key. Set OPENROUTER_API_KEY in .env');

  const { default: axios } = await import('axios');
  const messages = [];
  if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
  messages.push({ role: 'user', content: prompt });

  try {
    const response = await axios.post(
      `${PROVIDERS.openrouter.defaultBaseUrl}/chat/completions`,
      { model: options.model || getModel('openrouter'), messages },
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'X-Title': 'Deep Thinker',
          'HTTP-Referer': 'https://github.com/yasinozdgnn/deep-thinker',
        },
        timeout: options.timeout || 300000,
      }
    );
    return response.data;
  } catch (error) {
    const status = error.response?.status;
    if (status === 401) throw new Error('OpenRouter rejected the key (401). Check OPENROUTER_API_KEY.');
    throw new Error(`OpenRouter request failed${status ? ` (${status})` : ''}: ${error.response?.data ? JSON.stringify(error.response.data).slice(0, 300) : error.message}`);
  }
}

async function callGeminiRaw(prompt, options = {}) {
  const apiKey = getProviderKey('gemini');
  if (!apiKey) throw new Error('No Gemini API key. Set GEMINI_API_KEY in .env');

  const { GoogleGenerativeAI } = await import('@google/generative-ai');
  const client = new GoogleGenerativeAI(apiKey);
  const model = client.getGenerativeModel({
    model: options.model || getModel('gemini'),
    ...(options.systemPrompt ? { systemInstruction: options.systemPrompt } : {}),
  });

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text();
    return { choices: [{ message: { role: 'assistant', content: text } }] };
  } catch (error) {
    throw new Error(`Gemini request failed: ${error.message}`);
  }
}

/**
 * Plain text answer.
 *
 * One measured failure mode is handled explicitly: when the model burns the whole
 * `max_tokens` budget on reasoning it returns `finish_reason: "length"` with an EMPTY
 * content field. That is retried once with double the budget instead of surfacing a
 * meaningless "no content" error to every caller.
 */
export async function callAI(prompt, optionsOrBoolean = {}) {
  // The language line is applied here (and in callAIStreaming), never inside callAIRaw, so
  // structured callers can opt out with `langInstruction:false`.
  const options = applyLanguageOptions(normalizeOptions(optionsOrBoolean));
  const first = await callAIRaw(prompt, options);
  const firstContent = first?.choices?.[0]?.message?.content;
  const firstFinish = first?.choices?.[0]?.finish_reason;

  if (typeof firstContent === 'string' && firstContent.trim() !== '') {
    return firstContent;
  }

  const reasoningTokens = first?.usage?.completion_tokens_details?.reasoning_tokens
    ?? first?.usage?.completion_tokens
    ?? null;
  const budget = options.maxTokens || getMaxTokens();

  if (firstFinish === 'length') {
    const retry = await callAIRaw(prompt, { ...options, maxTokens: Math.min(budget * 2, 131072) });
    const retryContent = retry?.choices?.[0]?.message?.content;
    if (typeof retryContent === 'string' && retryContent.trim() !== '') {
      return retryContent;
    }
    throw new Error(
      `Model produced only reasoning and no answer (finish_reason=length, reasoning_tokens=${reasoningTokens ?? '?'}) ` +
        `even after retrying with max_tokens=${Math.min(budget * 2, 131072)}. ` +
        `The prompt is probably too large — reduce the input or raise AI_MAX_TOKENS.`
    );
  }

  const snippet = JSON.stringify(first || {}).slice(0, 240);
  throw new Error(
    `AI returned no usable content (finish_reason=${firstFinish ?? 'unknown'}, reasoning_tokens=${reasoningTokens ?? '?'}): ${snippet}`
  );
}

/**
 * Structured answer. Parses the reply defensively (fences, prose, trailing commas)
 * and throws an error that names the problem instead of returning a half object.
 */
export async function callAIJson(prompt, optionsOrBoolean = {}) {
  const options = normalizeOptions(optionsOrBoolean);
  const instruction = `${prompt}

Return ONLY one JSON object. No prose, no markdown fence, no explanation.`;

  // Structured calls deliberately ignore AI_LANG / --lang: the reply is data, and its keys
  // and enum values must stay English so every parser and prompt that reads them still works.
  const text = await callAI(instruction, {
    ...options,
    useSystemPrompt: options.useSystemPrompt === true,
    ...STRUCTURED_CALL_OPTIONS,
  });
  const parsed = robustJSONParse(text);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Expected a JSON object from the model, got: ${text.slice(0, 240).replace(/\s+/g, ' ')}`);
  }
  return parsed;
}

/** Answer with the reasoning section separated, when the provider exposes it. */
export async function callAIWithThinking(prompt, optionsOrBoolean = {}) {
  const data = await callAIRaw(prompt, optionsOrBoolean);
  const message = data?.choices?.[0]?.message || {};
  const thinking =
    message.reasoning_content || message.thinking_content || message.reasoning || message.thinking || null;
  const content = message.content || '';

  let formatted = '';
  if (thinking) {
    formatted += '## Thinking Process\n\n<details>\n<summary>Click to expand thinking process...</summary>\n\n';
    formatted += typeof thinking === 'string' ? thinking : JSON.stringify(thinking);
    formatted += '\n\n</details>\n\n---\n\n';
  }
  formatted += `## Response\n\n${content}`;

  return { thinking, content, formatted };
}

/** Streaming call used by the interactive CLI. */
export async function callAIStreaming(prompt, onChunk, optionsOrBoolean = {}) {
  const options = normalizeOptions(optionsOrBoolean);
  const provider = normalizeProvider(options.provider || getProvider());
  const baseSystemPrompt =
    options.systemPrompt !== undefined
      ? options.systemPrompt
      : options.useSystemPrompt === false
        ? ''
        : DEEP_THINKING_SYSTEM_PROMPT;
  const systemPrompt =
    options.langInstruction === false
      ? baseSystemPrompt
      : withLanguageInstruction(baseSystemPrompt, options.lang || getLanguage());

  const model = options.model || getModel(provider);

  if (provider === 'go') return callGoStreaming(prompt, onChunk, { model, systemPrompt, timeout: options.timeout });
  if (provider === 'zen') return callZenStreaming(prompt, onChunk, { model, systemPrompt, timeout: options.timeout });

  // OpenRouter / Gemini streaming
  if (provider === 'gemini') {
    const apiKey = getProviderKey('gemini');
    if (!apiKey) throw new Error('No Gemini API key. Set GEMINI_API_KEY in .env');
    const { GoogleGenerativeAI } = await import('@google/generative-ai');
    const client = new GoogleGenerativeAI(apiKey);
    const genModel = client.getGenerativeModel({
      model,
      ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
    });
    const result = await genModel.generateContentStream(prompt);
    let content = '';
    for await (const chunk of result.stream) {
      const text = chunk.text();
      content += text;
      onChunk?.({ type: 'content', chunk: text });
    }
    return { thinking: '', content };
  }

  const apiKey = getProviderKey('openrouter');
  if (!apiKey) throw new Error('No OpenRouter API key. Set OPENROUTER_API_KEY in .env');
  const { default: axios } = await import('axios');
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const response = await axios.post(
    `${PROVIDERS.openrouter.defaultBaseUrl}/chat/completions`,
    { model, messages, stream: true },
    {
      headers: { Authorization: `Bearer ${apiKey}`, 'X-Title': 'Deep Thinker' },
      responseType: 'stream',
      timeout: options.timeout || 300000,
    }
  );
  return readSseStream(response.data, onChunk);
}

/**
 * Extract a code block from a model answer.
 * Returns null when there is no fenced block — callers must not treat the whole
 * prose answer as source code (that used to overwrite real files with chatter).
 */
export function extractCodeFromResponse(response) {
  if (!response || typeof response !== 'string') return null;
  const matches = [...response.matchAll(/```[a-zA-Z0-9+#._-]*\n([\s\S]*?)```/g)];
  if (matches.length === 0) return null;
  return matches.map((m) => m[1]).join('\n\n');
}

/** Same as extractCodeFromResponse but falls back to the input when no fence exists. */
export function extractCodeOrOriginal(response) {
  return extractCodeFromResponse(response) ?? (typeof response === 'string' ? response : '');
}
