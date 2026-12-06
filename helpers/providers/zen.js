/**
 * OpenCode Zen provider (free tier models).
 * Zen returns 401 `api_key_expired` when the console key ages out — that is surfaced
 * as a clear, actionable error instead of a generic failure.
 */
import { getProviderKey, getProviderBaseUrl, getModel, getTimeout, getMaxTokens } from '../env.js';
import { readSseStream } from './go.js';

export async function callZenRaw(prompt, options = {}) {
  const apiKey = options.apiKey || getProviderKey('zen');
  if (!apiKey) {
    throw new Error(
      'No OpenCode Zen API key. Set ZEN_API_KEY (or OPENCODE_ZEN_API_KEY) in .env — free keys at https://opencode.ai/console'
    );
  }

  const model = options.model || getModel('zen');
  const baseUrl = options.baseUrl || getProviderBaseUrl('zen');
  const messages = [];
  if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const { default: axios } = await import('axios');
  const MAX_RETRIES = 3;
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await axios.post(
        `${baseUrl}/chat/completions`,
        { model, messages, max_tokens: options.maxTokens || getMaxTokens() },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          timeout: options.timeout || getTimeout(),
        }
      );
      return response.data;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const body = error.response?.data;
      const code = body?.error?.code || body?.error?.type;

      if (status === 401) {
        const hint = code === 'api_key_expired'
          ? 'The Zen key has expired — create a new one at https://opencode.ai/console and replace ZEN_API_KEY.'
          : body?.error?.message || 'unauthorized';
        throw new Error(`OpenCode Zen rejected the key (401): ${hint}`);
      }
      const retryable = status === 429 || (status >= 500 && status < 600) || error.code === 'ECONNABORTED';
      if (!retryable || attempt === MAX_RETRIES) break;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }

  const status = lastError?.response?.status;
  const body = lastError?.response?.data;
  const detail = body ? JSON.stringify(body).slice(0, 300) : lastError?.message;
  throw new Error(`Zen API request failed${status ? ` (${status})` : ''}: ${detail}`);
}

export async function callZen(prompt, options = {}) {
  const data = await callZenRaw(prompt, options);
  return data?.choices?.[0]?.message?.content ?? '';
}

export async function callZenStreaming(prompt, onChunk, options = {}) {
  const apiKey = options.apiKey || getProviderKey('zen');
  if (!apiKey) throw new Error('No OpenCode Zen API key. Set ZEN_API_KEY in .env');

  const model = options.model || getModel('zen');
  const baseUrl = options.baseUrl || getProviderBaseUrl('zen');
  const messages = [];
  if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const { default: axios } = await import('axios');
  const response = await axios.post(
    `${baseUrl}/chat/completions`,
    { model, messages, stream: true },
    {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      responseType: 'stream',
      timeout: options.timeout || getTimeout(),
    }
  );
  return readSseStream(response.data, onChunk);
}
