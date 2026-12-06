/**
 * OpenCode Go provider.
 *
 * The Go endpoint rejects requests without a session header:
 *   400 {"type":"error","error":{"type":"MissingSessionID", ...}}
 * `x-opencode-session` (alias `x-session-id`) is required for the request to be
 * routed. Verified live: 200 with the header, 400 without it.
 */
import { getProviderKey, getProviderBaseUrl, getModel, getTimeout, getMaxTokens } from '../env.js';

let sessionId = null;

/** One stable session id per process, so follow-up calls stay in the same route. */
export function getSessionId() {
  if (!sessionId) {
    const crypto = globalThis.crypto;
    const uuid = crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    sessionId = `deep-thinker-${uuid}`;
  }
  return sessionId;
}

export function resetSessionId() {
  sessionId = null;
}

function sessionHeaders() {
  return { 'x-opencode-session': getSessionId() };
}

export async function callGoRaw(prompt, options = {}) {
  const apiKey = options.apiKey || getProviderKey('go');
  if (!apiKey) {
    throw new Error(
      'No OpenCode Go API key. Set GO_API_KEY (or OPENCODE_GO_API_KEY) in .env — keys are created at https://opencode.ai/console'
    );
  }

  const model = options.model || getModel('go');
  const baseUrl = options.baseUrl || getProviderBaseUrl('go');
  const timeout = options.timeout || getTimeout();
  const maxTokens = options.maxTokens || (process.env.GO_MAX_TOKENS ? parseInt(process.env.GO_MAX_TOKENS, 10) : getMaxTokens());
  const temperature = options.temperature ?? (process.env.GO_TEMPERATURE ? parseFloat(process.env.GO_TEMPERATURE) : 0.7);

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
        { model, messages, max_tokens: maxTokens, temperature },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...sessionHeaders() },
          timeout,
        }
      );
      return response.data;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const body = error.response?.data;
      const retryable = status === 429 || (status >= 500 && status < 600) || error.code === 'ECONNABORTED';

      if (status === 401) {
        const detail = body?.error?.message || body?.error || 'unauthorized';
        throw new Error(`OpenCode Go rejected the key (401): ${detail}. Check GO_API_KEY in .env.`);
      }
      if (status === 400 && JSON.stringify(body || '').includes('MissingSessionID')) {
        // Should not happen with the header above; surface it rather than looping.
        throw new Error('OpenCode Go requires a session header (x-opencode-session). Report this as a bug.');
      }
      if (!retryable || attempt === MAX_RETRIES) break;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }

  const status = lastError?.response?.status;
  const body = lastError?.response?.data;
  const detail = body ? JSON.stringify(body).slice(0, 300) : lastError?.message;
  throw new Error(`Go API request failed${status ? ` (${status})` : ''}: ${detail}`);
}

export async function callGo(prompt, options = {}) {
  const data = await callGoRaw(prompt, options);
  return data?.choices?.[0]?.message?.content ?? '';
}

export async function callGoStreaming(prompt, onChunk, options = {}) {
  const apiKey = options.apiKey || getProviderKey('go');
  if (!apiKey) throw new Error('No OpenCode Go API key. Set GO_API_KEY in .env');

  const model = options.model || getModel('go');
  const baseUrl = options.baseUrl || getProviderBaseUrl('go');
  const messages = [];
  if (options.systemPrompt) messages.push({ role: 'system', content: options.systemPrompt });
  messages.push({ role: 'user', content: prompt });

  const { default: axios } = await import('axios');
  const response = await axios.post(
    `${baseUrl}/chat/completions`,
    { model, messages, stream: true },
    {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...sessionHeaders() },
      responseType: 'stream',
      timeout: options.timeout || getTimeout(),
    }
  );

  return readSseStream(response.data, onChunk);
}

/** Shared SSE reader: buffers partial lines, tolerates malformed chunks. */
export function readSseStream(stream, onChunk) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let thinking = '';
    let content = '';

    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let data;
        try {
          data = JSON.parse(payload);
        } catch {
          continue;
        }
        const delta = data?.choices?.[0]?.delta || {};
        const reasoning = delta.reasoning_content || delta.reasoning || delta.thinking || '';
        const text = delta.content || '';
        if (reasoning) {
          thinking += reasoning;
          onChunk?.({ type: 'reasoning', chunk: reasoning });
        }
        if (text) {
          content += text;
          onChunk?.({ type: 'content', chunk: text });
        }
      }
    });

    stream.on('end', () => resolve({ thinking, content }));
    stream.on('error', reject);
  });
}
