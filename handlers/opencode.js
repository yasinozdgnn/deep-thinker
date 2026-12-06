import axios from 'axios';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { readFileContent, getWorkspaceRoot, resolveSafePath } from '../helpers/index.js';
import fs from 'node:fs/promises';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '../.env'), quiet: true });

const ZEN_API_KEY = (process.env.ZEN_API_KEY || '').trim();
const ZEN_BASE_URL = (process.env.ZEN_API_BASE_URL || 'https://opencode.ai/zen/v1').replace(/\/+$/, '');
const GO_BASE_URL = (process.env.GO_API_BASE_URL || 'https://opencode.ai/zen/go/v1').replace(/\/+$/, '');

const DEFAULT_MODEL = (process.env.ZEN_MODEL || 'deepseek-v4-flash-free').trim();

const MAX_FILE_CHARS = 12000;
const MAX_TOTAL_CHARS = 48000;

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Call OpenCode Zen API (OpenAI-compatible)
 */
async function callOpenCodeAPI(task, options = {}) {
  const {
    model = DEFAULT_MODEL,
    baseUrl = ZEN_BASE_URL,
    systemPrompt = '',
    maxTokens = 2048
  } = options;

  if (!ZEN_API_KEY) {
    return {
      success: false,
      output: 'ZEN_API_KEY is not set! OpenCode API requires a valid API key.',
      error: 'ZEN_API_KEY is not set! OpenCode API requires a valid API key.'
    };
  }

  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  messages.push({ role: 'user', content: task });

  try {
    const response = await axios.post(
      `${baseUrl}/chat/completions`,
      {
        model,
        messages,
        max_tokens: maxTokens
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${ZEN_API_KEY}`
        },
        timeout: 300000 // 5 min
      }
    );

    return {
      success: true,
      output: response.data.choices[0].message.content,
      model: response.data.model || model
    };
  } catch (error) {
    const status = error.response?.status || '';
    const msg = error.response?.data?.error?.message || error.message;
    return {
      success: false,
      output: msg,
      error: `OpenCode API Error (${status}): ${msg}`
    };
  }
}

/**
 * Build a prompt that actually contains the code.
 *
 * Previously `projectPath` was only pasted into the prompt as a string and `files` were
 * joined as bare names, so the model never received the code it was asked to change.
 * This reads the files (confined to the project root) and the project's package.json.
 */
async function buildContext(args = {}) {
  const root = getWorkspaceRoot(args.projectPath);
  const parts = [];
  const warnings = [];
  const readFiles = [];

  const fileArgs = args.files === undefined || args.files === null
    ? []
    : Array.isArray(args.files)
      ? args.files
      : String(args.files).split(',').map((f) => f.trim()).filter(Boolean);

  let total = 0;
  for (const fileArg of fileArgs) {
    if (typeof fileArg !== 'string' || fileArg.trim() === '') continue;
    const resolved = resolveSafePath(fileArg.trim(), { root });
    if (!resolved.ok) {
      warnings.push(`${fileArg}: ${resolved.reason}`);
      continue;
    }
    try {
      const content = await readFileContent(fileArg.trim(), { root });
      const slice = content.slice(0, MAX_FILE_CHARS);
      if (total + slice.length > MAX_TOTAL_CHARS) {
        warnings.push(`${fileArg}: skipped, context budget (${MAX_TOTAL_CHARS} chars) exhausted`);
        continue;
      }
      total += slice.length;
      readFiles.push(fileArg.trim());
      parts.push(`=== FILE: ${fileArg.trim()} ===\n${slice}${content.length > slice.length ? '\n...(truncated)' : ''}`);
    } catch (error) {
      warnings.push(`${fileArg}: ${error.message}`);
    }
  }

  // No explicit files? Give the model the project's shape instead of nothing.
  if (parts.length === 0) {
    try {
      const pkg = await readFileContent('package.json', { root });
      parts.push(`=== FILE: package.json ===\n${pkg.slice(0, 4000)}`);
      readFiles.push('package.json');
    } catch {
      // Not a Node project, or no package.json — fine.
    }
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const listing = entries
        .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
        .slice(0, 100)
        .map((e) => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`)
        .join('\n');
      parts.push(`=== PROJECT ROOT LISTING: ${root} ===\n${listing}`);
    } catch (error) {
      warnings.push(`project listing failed: ${error.message}`);
    }
  }

  const contextBlock = parts.length
    ? `Project path: ${root}\n\n${parts.join('\n\n')}`
    : `Project path: ${root}\n(no file contents could be read)`;

  return { root, contextBlock, readFiles, warnings };
}

function contextNote(context) {
  const lines = [
    `**Context files read (${context.readFiles.length}):** ${context.readFiles.join(', ') || '(none)'}`,
  ];
  if (context.warnings.length) {
    lines.push(`**Context warnings (${context.warnings.length}):** ${context.warnings.slice(0, 10).join(' | ')}`);
  }
  return lines.join('\n');
}

async function runTask(args, { baseUrl, defaultModel, defaultSystemPrompt, title, languageTag }) {
  const { task, model, systemPrompt } = args;

  if (typeof task !== 'string' || task.trim() === '') {
    return fail('❌ Task (görev) parametresi zorunludur.');
  }

  const context = await buildContext(args);
  const prompt = `${context.contextBlock}\n\n=== TASK ===\n${task}`;

  const result = await callOpenCodeAPI(prompt, {
    model: model || defaultModel,
    baseUrl,
    systemPrompt: systemPrompt || defaultSystemPrompt
  });

  if (result.success) {
    return ok(
      `🤖 **${title}**\n\n✅ Task completed.\n**Model:** ${result.model}\n\n${contextNote(context)}\n\n` +
        `**Output:**\n\`\`\`${languageTag || ''}\n${result.output || '(no output)'}\n\`\`\``
    );
  }

  return fail(
    `🤖 **${title}**\n\n❌ Task failed.\n\n${contextNote(context)}\n\n` +
      `**Error:**\n\`\`\`\n${result.error || result.output || '(unknown error)'}\n\`\`\``
  );
}

export const opencodeHandlers = {
  /**
   * Run a coding task via OpenCode Zen API
   */
  opencode_run: async (args = {}) =>
    runTask(args, {
      baseUrl: ZEN_BASE_URL,
      defaultModel: DEFAULT_MODEL,
      defaultSystemPrompt: '',
      title: 'OpenCode Execution Result',
    }),

  /**
   * Run a coding task with thinking/reasoning visible
   */
  opencode_run_with_thinking: async (args = {}) =>
    runTask(args, {
      baseUrl: ZEN_BASE_URL,
      defaultModel: DEFAULT_MODEL,
      defaultSystemPrompt: 'You are an expert coding assistant. Show your reasoning clearly.',
      title: 'OpenCode Execution (With Thinking)',
    }),

  /**
   * Run a Go programming task via OpenCode Go API endpoint
   */
  opencode_go_run: async (args = {}) =>
    runTask(
      { ...args, task: typeof args.task === 'string' ? `[Go Programming Task]\n${args.task}` : args.task },
      {
        baseUrl: GO_BASE_URL,
        // Go endpoint uses minimax-m3 by default for code tasks
        defaultModel: 'minimax-m3',
        defaultSystemPrompt:
          'You are an expert Go (Golang) programmer. Write clean, idiomatic Go code with proper error handling.',
        title: 'OpenCode Go Execution Result',
        languageTag: 'go',
      }
    ),
};
