/**
 * proxy.js — local OpenRouter-compatible proxy for deep-thinker.
 *
 * Fixed here (each was a real defect):
 *  - the upstream port was hardcoded to 443 and only `pathname` was forwarded,
 *    so a `http://` base URL or a base URL with a query string broke silently
 *    -> protocol, port and `search` now come from the parsed base URL
 *  - the client's `model` was replaced with "openrouter/free" -> preserved
 *  - it listened on every interface -> 127.0.0.1 by default (HOST env override)
 *  - anyone could spend the upstream key -> PROXY_TOKEN required
 *  - unbounded request body -> capped (413)
 *  - the request body was logged twice -> logged once, and only when verbose
 */

import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const UPSTREAM_BASE = process.env.OPENROUTER_BASE_URL
  || 'https://openrouter.ai/api/v1/chat/completions';
const API_KEY = process.env.OPENROUTER_API_KEY || '';
const PORT = Number(process.env.PROXY_PORT || 3456);
const HOST = process.env.PROXY_HOST || '127.0.0.1';
const TOKEN = process.env.PROXY_TOKEN || '';
const ALLOW_UNAUTHENTICATED = process.env.PROXY_ALLOW_UNAUTHENTICATED === '1';
const MAX_BODY_BYTES = Number(process.env.PROXY_MAX_BODY_BYTES || 1024 * 1024);
const VERBOSE = process.env.PROXY_VERBOSE === '1';
const DEFAULT_MODEL = process.env.PROXY_DEFAULT_MODEL || 'openrouter/free';

function parseUpstream(rawUrl) {
  const url = new URL(rawUrl);
  const protocol = url.protocol === 'http:' ? http : https;
  const port = url.port ? Number(url.port) : (url.protocol === 'http:' ? 80 : 443);
  const pathWithQuery = `${url.pathname}${url.search || ''}`;
  return { url, protocol, port, path: pathWithQuery };
}

const upstream = parseUpstream(UPSTREAM_BASE);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function tokenFromRequest(req) {
  const auth = req.headers['authorization'] || '';
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const header = req.headers['x-proxy-token'];
  if (typeof header === 'string') return header.trim();
  return '';
}

function authorised(req) {
  if (!TOKEN) return ALLOW_UNAUTHENTICATED;
  return tokenFromRequest(req) === TOKEN;
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Proxy-Token');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    return sendJson(res, 200, {
      ok: true,
      upstream: UPSTREAM_BASE,
      authRequired: Boolean(TOKEN),
      host: HOST,
      port: PORT
    });
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Only POST is supported' });
  }

  // Authenticate BEFORE spending the upstream key or buffering anything.
  if (!authorised(req)) {
    return sendJson(res, 401, {
      error: TOKEN
        ? 'Invalid or missing proxy token. Send Authorization: Bearer <PROXY_TOKEN>.'
        : 'Proxy is not configured with PROXY_TOKEN; refusing to spend the upstream key.'
    });
  }

  if (!API_KEY) {
    return sendJson(res, 500, { error: 'OPENROUTER_API_KEY is not set on the proxy' });
  }

  let body = '';
  let bodyBytes = 0;
  let aborted = false;

  req.on('data', (chunk) => {
    if (aborted) return;
    bodyBytes += chunk.length;
    if (bodyBytes > MAX_BODY_BYTES) {
      aborted = true;
      sendJson(res, 413, { error: `Request body exceeds ${MAX_BODY_BYTES} bytes` });
      req.destroy();
      return;
    }
    body += chunk.toString('utf-8');
  });

  req.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 400, { error: `Request stream error: ${err.message}` });
  });

  req.on('end', () => {
    if (aborted) return;

    let incomingData;
    try {
      incomingData = JSON.parse(body);
    } catch (err) {
      return sendJson(res, 400, { error: `Invalid JSON body: ${err.message}` });
    }

    // Log once, and only in verbose mode (prompts contain user data).
    if (VERBOSE) {
      console.log('[Proxy] Incoming request body:', body.slice(0, 2000));
    } else {
      console.log(`[Proxy] ${req.method} ${req.url} model=${incomingData?.model || '(default)'} bytes=${bodyBytes}`);
    }

    // Preserve the client's model: the whole point of a pass-through proxy.
    const requestData = {
      model: incomingData.model || DEFAULT_MODEL,
      messages: Array.isArray(incomingData.messages) ? incomingData.messages : []
    };

    // Pass through only what the client actually asked for.
    for (const key of [
      'temperature', 'max_tokens', 'top_p', 'stop', 'stream', 'tools',
      'tool_choice', 'response_format', 'seed', 'presence_penalty',
      'frequency_penalty', 'reasoning', 'thinking', 'provider', 'transforms',
      'route', 'models'
    ]) {
      if (incomingData[key] !== undefined) requestData[key] = incomingData[key];
    }

    // Opt-in reasoning injection, never forced on top of the client's choice.
    if (process.env.PROXY_FORCE_REASONING === '1') {
      requestData.reasoning = requestData.reasoning || { enabled: true };
      requestData.thinking = requestData.thinking || { type: 'enabled' };
    }

    const postData = JSON.stringify(requestData);

    const options = {
      hostname: upstream.url.hostname,
      port: upstream.port,
      path: upstream.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
        Authorization: `Bearer ${API_KEY}`,
        'X-Title': 'Deep Thinker Proxy',
        'HTTP-Referer': 'https://github.com/yasinozdgnn/deep-thinker'
      }
    };

    const proxyReq = upstream.protocol.request(options, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    });

    proxyReq.setTimeout(Number(process.env.PROXY_TIMEOUT_MS || 600000), () => {
      proxyReq.destroy(new Error('upstream timeout'));
    });

    proxyReq.on('error', (err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 502, { error: `Upstream request failed: ${err.message}` });
    });

    proxyReq.write(postData);
    proxyReq.end();
  });
});

// Binding: loopback by default. A proxy that spends an API key must not be
// reachable from the network unless the operator says so explicitly.
export function assertProxyConfig() {
  if (!TOKEN && !ALLOW_UNAUTHENTICATED) {
    throw new Error(
      'PROXY_TOKEN is not set. Set PROXY_TOKEN=<secret> and send "Authorization: Bearer <secret>", ' +
      'or set PROXY_ALLOW_UNAUTHENTICATED=1 to accept unauthenticated local calls.'
    );
  }
}

export function startProxy() {
  assertProxyConfig();
  server.listen(PORT, HOST, () => {
    console.log(`Deep Thinker proxy listening on http://${HOST}:${PORT}`);
    console.log(`  upstream: ${UPSTREAM_BASE} (${upstream.url.protocol}//${upstream.url.hostname}:${upstream.port}${upstream.path})`);
    console.log(`  auth: ${TOKEN ? 'PROXY_TOKEN required' : 'UNAUTHENTICATED (explicitly allowed)'}`);
    console.log(`  max body: ${MAX_BODY_BYTES} bytes`);
  });
  server.on('error', (err) => {
    console.error(`[Proxy] Server error: ${err.message}`);
    process.exit(1);
  });
  return server;
}

// Auto-start only when executed directly (`node proxy.js`).
const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    startProxy();
  } catch (err) {
    console.error(`[Proxy] Refusing to start: ${err.message}`);
    process.exit(1);
  }
}

export { server, parseUpstream, authorised };
