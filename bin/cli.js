#!/usr/bin/env node

import { callAIStreaming } from '../helpers/ai-client.js';
import { executeToolLogic, detectTool, getAgentModules } from '../index.js';
import readline from 'readline';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  ENV_PATH,
  ensureEnvFile,
  getProvider,
  getProviderKey,
  getModel,
  getLanguage,
  describeLanguage,
  normalizeLanguage,
  listProviderStatus,
  normalizeProvider,
  PROVIDERS,
} from '../helpers/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
ensureEnvFile();

// ─── Color System ──────────────────────────────────────────────
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",

  black:   "\x1b[30m",  red:  "\x1b[31m",  green:  "\x1b[32m",
  yellow:  "\x1b[33m",  blue: "\x1b[34m",  magenta:"\x1b[35m",
  cyan:    "\x1b[36m",  white:"\x1b[37m",

  bg: {
    red:  "\x1b[41m",  green:  "\x1b[42m",
    blue: "\x1b[44m",  yellow: "\x1b[43m",
  },

  fg256(code) { return `\x1b[38;5;${code}m`; },
  g1: "\x1b[38;5;39m",   g2: "\x1b[38;5;45m",   g3: "\x1b[38;5;51m",
  g4: "\x1b[38;5;87m",   g5: "\x1b[38;5;123m",
  gold:"\x1b[38;5;214m",
};

// ─── ENV Helpers ────────────────────────────────────────────────

function parseEnv(text) {
  const lines = text.split('\n');
  const vars = {};
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

function setEnvVar(key, value) {
  ensureEnvFile();
  let text = '';
  try {
    text = fs.readFileSync(ENV_PATH, 'utf-8');
  } catch {
    text = '# Deep Thinker configuration\n';
  }
  const escapedValue = value;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(text)) {
    text = text.replace(regex, `${key}=${escapedValue}`);
  } else {
    if (!text.endsWith('\n')) text += '\n';
    text += `${key}=${escapedValue}\n`;
  }
  fs.writeFileSync(ENV_PATH, text, 'utf-8');
  process.env[key] = value;
}

/** Read .env as a map without ever throwing on a missing file. */
function readEnvMap() {
  ensureEnvFile();
  try {
    return parseEnv(fs.readFileSync(ENV_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

// ─── Helpers ────────────────────────────────────────────────────

function gradient(text, colors) {
  return [...text].map((ch, i) => colors[i % colors.length] + ch).join('') + c.reset;
}

function box(title, content, titleColor = c.g1, borderColor = c.dim) {
  const w = process.stdout.columns || 72;
  const inner = w - 4;
  const lines = content.split('\n');
  const mid = lines.map(l =>
    borderColor + '│ ' + c.reset + (l || ' ').padEnd(inner, ' ') + borderColor + ' │' + c.reset
  ).join('\n');
  const bot = borderColor + '└' + '─'.repeat(inner) + '┘' + c.reset;

  const titleLen = title.length + 2;
  const titleStr = ' ' + titleColor + c.bold + title + c.reset + ' ';
  const leftPad = Math.floor((inner - titleLen) / 2);
  const topWithTitle = borderColor + '┌' + '─'.repeat(Math.max(0, leftPad)) +
    c.reset + titleStr + borderColor + '─'.repeat(Math.max(0, inner - leftPad - titleLen)) + '┘' + c.reset;

  return '\n' + topWithTitle + '\n' + mid + '\n' + bot + '\n';
}

/**
 * Spinners are tracked at module level: an un-stopped one keeps writing to stdout
 * forever (an early error used to print ~85 KB of animation frames after the failure).
 */
const activeSpinners = new Set();

function stopAllSpinners() {
  for (const stop of activeSpinners) stop();
  activeSpinners.clear();
}

function spinner(text = 'Processing') {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  const timer = setInterval(() => {
    process.stdout.write(`\r${c.dim}${frames[i]} ${text}...${c.reset}`);
    i = (i + 1) % frames.length;
  }, 80);

  const stop = () => clearInterval(timer);
  const handle = {
    done(msg = '') {
      stop();
      activeSpinners.delete(stop);
      process.stdout.write(`\r${c.green}●${c.reset} ${msg || text + ' '}`);
      if (msg) process.stdout.write('\n');
    },
    fail(msg = '') {
      stop();
      activeSpinners.delete(stop);
      process.stdout.write(`\r${c.red}●${c.reset} ${msg || text + ' failed'}\n`);
    },
    stop,
  };
  activeSpinners.add(stop);
  return handle;
}


function divider(char = '─', color = c.dim) {
  const w = process.stdout.columns || 72;
  console.log('  ' + color + char.repeat(Math.min(w - 2, 36)) + c.reset);
}

// ─── Model/Provider helpers ──────────────────────────────────────
// Provider/model/key resolution lives in helpers/env.js so the CLI, the agent and
// the tools always agree (and so OPENCODE_GO_API_KEY-style aliases are honoured).

const AVAILABLE_PROVIDERS = Object.entries(PROVIDERS).map(([id, meta]) => ({
  id,
  name: meta.label,
  desc:
    id === 'zen'
      ? 'Free models (deepseek, mimo, nemotron)'
      : id === 'go'
        ? 'OpenCode Go plan (paid, larger context)'
        : id === 'openrouter'
          ? 'Multi-provider gateway (GPT, Claude, Gemini)'
          : 'Direct Google Gemini SDK',
  defaultModel: meta.defaultModel,
}));

const ZEN_FREE_MODELS = [
  'deepseek-v4-flash-free',
  'mimo-v2.5-free',
  'nemotron-3-ultra-free',
  'nemotron-3-super-free',
];

function statusBar() {
  const provider = getProvider();
  const model = getModel(provider);
  const right = `${c.dim}⚡ ${c.cyan}${provider}${c.dim}/${c.green}${model}${c.reset}`;
  const dots = c.dim + '·'.repeat(Math.max(2, (process.stdout.columns || 72) - right.length + 8)) + c.reset;
  return c.dim + '▸ ' + c.bold + 'deep-thinker' + c.reset + ' ' + dots + ' ' + right;
}


// ─── ASCII Banner ──────────────────────────────────────────────

function showBanner() {
  const w = process.stdout.columns || 72;

  const art = [
    `             ██████╗ ███████╗███████╗██████╗`,
    `             ██╔══██╗██╔════╝██╔════╝██╔══██╗`,
    `             ██║  ██║█████╗  █████╗  ██████╔╝`,
    `             ██║  ██║██╔══╝  ██╔══╝  ██╔═══╝`,
    `             ██████╔╝███████╗███████╗██║`,
    `             ╚═════╝ ╚══════╝╚══════╝╚═╝`,
    `  ╔══════════════════════════════════════════════════════╗`,
    `  ║     Autonomous AI Agent — Multi-Model Swarm CLI     ║`,
    `  ╚══════════════════════════════════════════════════════╝`
  ];

  const gradColors = [c.g1, c.g2, c.g3, c.g4, c.g5, c.g4, c.g3, c.g2];
  const gradLine = (line) => {
    return [...line].map((ch, i) => gradColors[i % gradColors.length] + ch).join('') + c.reset;
  };

  console.log('');
  art.forEach(line => {
    const padded = line.padStart(Math.floor((w + line.length) / 2));
    console.log(gradLine(padded));
  });
  console.log('');
  console.log('  ' + statusBar());
  divider('━', `\x1b[38;5;237m`);
}

// ─── HELP ────────────────────────────────────────────────────────

function showHelp() {
  console.log(`
  ${c.bold}${c.g1}DEEP THINKER${c.reset} ${c.dim}— Autonomous AI Agent CLI${c.reset}

  ${c.dim}Kullanım:${c.reset}  ${c.bold}deep-think${c.reset} ${c.cyan}<komut>${c.reset} ${c.green}[seçenekler]${c.reset}

  ${c.dim}══════════════════════════════════════════${c.reset}

  ${c.bold}${c.gold}🔧 ALT KOMUTLAR${c.reset}

    ${c.cyan}config set <key>=<value>${c.reset}   Kalıcı ayar değiştir
                           ${c.dim}Örn: provider=zen, model=deepseek-v4-flash-free${c.reset}
    ${c.cyan}config get <key>${c.reset}            Bir ayarı göster
    ${c.cyan}config list${c.reset}                 Tüm ayarları listele
    ${c.cyan}status${c.reset}                      API ve model durumunu göster
    ${c.cyan}models${c.reset}                      Kullanılabilir modelleri listele
    ${c.cyan}providers${c.reset}                   Desteklenen provider'ları listele

  ${c.bold}${c.gold}⚡ GEÇİCİ OVERRIDE${c.reset}

    ${c.cyan}--provider <id>${c.reset}             Provider'ı geçici değiştir
    ${c.cyan}--model <name>${c.reset}              Model'i geçici değiştir
    ${c.cyan}--lang <code>${c.reset}               Answer prose in this language (en, tr, de, ...)
                           ${c.dim}Code, identifiers and JSON keys stay unchanged.${c.reset}
                           ${c.dim}Persist it with: config set lang=tr${c.reset}
                           ${c.dim}Geçici override sadece bu çalıştırma içindir.${c.reset}
                           ${c.dim}Kalıcı yapmak için: config set provider=...${c.reset}

  ${c.bold}${c.gold}💬 SORU / GÖREV${c.reset}

    ${c.cyan}deep-think "bir login sayfası yap"${c.reset}    Doğrudan soru sor
    ${c.cyan}deep-think --provider zen "kod yaz"${c.reset}   Provider seçerek

  ${c.bold}${c.gold}📋 DİĞER${c.reset}

    ${c.cyan}--help, -h${c.reset}                  Bu yardımı göster
    ${c.cyan}--version, -v${c.reset}               Versiyon bilgisi

  ${c.dim}══════════════════════════════════════════${c.reset}

  ${c.dim}İnteraktif mod: sadece ${c.reset}${c.bold}deep-think${c.reset}${c.dim} yazın, prompt ile kullanın.
  ${c.dim}Çıkmak için: ${c.reset}${c.bold}exit${c.reset}${c.dim} veya ${c.reset}${c.bold}Ctrl+C${c.reset}
`);
}

// ─── MODELS LIST ────────────────────────────────────────────────

function showModels() {
  const activeProvider = getProvider();
  const activeModel = getModel(activeProvider);

  console.log(`\n  ${c.bold}${c.g1}📦 Known free models (zen)${c.reset}`);
  console.log(`  ${c.dim}${'─'.repeat(36)}${c.reset}`);
  for (const m of ZEN_FREE_MODELS) {
    const active = m === activeModel && activeProvider === 'zen';
    console.log(`  ${active ? c.green + '●' : c.dim + '○'}${c.reset} ${active ? c.bold : ''}${m}${c.reset}${active ? c.green + ' ← active' : ''}${c.reset}`);
  }

  console.log(`\n  ${c.bold}${c.g1}🔌 Providers${c.reset}`);
  console.log(`  ${c.dim}${'─'.repeat(36)}${c.reset}`);
  for (const info of listProviderStatus()) {
    const mark = info.active ? `${c.green}●` : `${c.dim}○`;
    const keyLabel = info.keyStatus === 'missing' ? `${c.red}✗ no key` : `${c.green}✓ ${info.keyStatus}`;
    console.log(
      `  ${mark}${c.reset} ${info.active ? c.bold : ''}${info.id}${c.reset}  ${c.dim}${PROVIDERS[info.id].label}${c.reset}\n` +
        `      ${c.dim}model:${c.reset} ${c.white}${info.model}${c.reset}  ${keyLabel}${c.reset}`
    );
  }
  console.log('');
}

// ─── STATUS ──────────────────────────────────────────────────────

function showStatus() {
  const provider = getProvider();
  const model = getModel(provider);
  const env = readEnvMap();
  const statuses = listProviderStatus();
  const active = statuses.find((s) => s.id === provider);

  const rows = [
    ['Provider', provider],
    ['Model', model],
    ['Language', describeLanguage(getLanguage())],
    ['API key', active?.keyStatus === 'missing' ? '✗ missing' : `✓ ${active?.keyStatus ?? 'unknown'}`],
    ['Base URL', active?.baseUrl || '—'],
    ['Env file', fs.existsSync(ENV_PATH) ? ENV_PATH : '— (not created yet)'],
    ['Proxy port', env.PROXY_PORT || '—'],
    ['OpenCode path', env.OPENCODE_PATH || '—'],
    ['Node', process.version],
    ['Platform', process.platform],
    ['CWD', process.cwd()],
  ];

  const keyW = Math.max(...rows.map((r) => r[0].length));
  const valW = Math.max(...rows.map((r) => r[1].length));
  const boxW = keyW + valW + 7;

  console.log(`\n  ${c.bold}${c.g1}📊 Deep Thinker Status${c.reset}`);
  console.log(`  ${c.dim}┌${'─'.repeat(boxW)}┐${c.reset}`);
  for (const [key, val] of rows) {
    const coloredVal = val.includes('✓')
      ? c.green + val + c.reset
      : val.includes('✗')
        ? c.red + val + c.reset
        : c.white + val + c.reset;
    console.log(`  ${c.dim}│${c.reset} ${c.cyan}${key.padEnd(keyW)}${c.reset} ${c.dim}:${c.reset} ${coloredVal}${' '.repeat(Math.max(0, valW - val.length))} ${c.dim}│${c.reset}`);
  }
  console.log(`  ${c.dim}└${'─'.repeat(boxW)}┘${c.reset}\n`);

  if (active?.keyStatus === 'missing') {
    console.log(`  ${c.yellow}!${c.reset} No key for provider "${provider}". Set it with: ${c.cyan}deep-think config set ${provider === 'go' ? 'GO_API_KEY' : provider.toUpperCase() + '_API_KEY'}=...${c.reset}\n`);
  }
}


// ─── CONFIG COMMANDS ─────────────────────────────────────────────

function handleConfig(args) {
  const sub = args[0];
  if (!sub || sub === 'list') {
    const env = readEnvMap();
    const keys = ['AI_PROVIDER', 'AI_LANG', 'ZEN_MODEL', 'GO_MODEL', 'OPENROUTER_MODEL', 'GEMINI_MODEL', 'AI_MAX_TOKENS', 'PROXY_PORT', 'OPENCODE_PATH', 'ZEN_API_KEY', 'GO_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY'];
    console.log(`\n  ${c.bold}${c.g1}⚙️  Config${c.reset}  ${c.dim}(${ENV_PATH})${c.reset}\n`);
    let shown = 0;
    for (const key of keys) {
      const val = env[key];
      if (!val) continue;
      const masked = key.includes('API_KEY') || key.includes('SECRET')
        ? val.slice(0, 4) + '****' + val.slice(-4)
        : val;
      console.log(`  ${c.cyan}${key.padEnd(22)}${c.reset} ${c.dim}=${c.reset} ${c.white}${masked}${c.reset}`);
      shown++;
    }
    if (shown === 0) console.log(`  ${c.yellow}No values set yet.${c.reset} ${c.dim}Run: deep-think config set GO_API_KEY=...${c.reset}`);
    console.log('');
    return;
  }

  if (sub === 'get') {
    const key = args[1];
    if (!key) { console.log(`  ${c.red}✗ Usage: config get <KEY>${c.reset}`); return; }
    const env = readEnvMap();
    const val = env[key.toUpperCase()];
    if (val === undefined) {
      console.log(`  ${c.yellow}! ${key} not found${c.reset}`);
    } else {
      const masked = key.toUpperCase().includes('API_KEY') ? val.slice(0, 4) + '****' + val.slice(-4) : val;
      console.log(`  ${c.cyan}${key.toUpperCase()}${c.reset} ${c.dim}=${c.reset} ${c.white}${masked}${c.reset}`);
    }
    return;
  }

  if (sub === 'set') {
    const pair = args[1];
    if (!pair || !pair.includes('=')) {
      console.log(`  ${c.red}✗ Usage: config set <KEY>=<value>${c.reset}`);
      console.log(`  ${c.dim}  e.g. config set provider=go${c.reset}`);
      console.log(`  ${c.dim}  e.g. config set model=deepseek-v4.1-flash${c.reset}`);
      console.log(`  ${c.dim}  e.g. config set lang=tr${c.reset}`);
      console.log(`  ${c.dim}  e.g. config set GO_API_KEY=...${c.reset}`);
      return;
    }
    const eqIdx = pair.indexOf('=');
    let key = pair.slice(0, eqIdx).trim().toUpperCase();
    let value = pair.slice(eqIdx + 1).trim();

    // Friendly aliases map onto the variable the active provider actually reads.
    if (key === 'PROVIDER') {
      key = 'AI_PROVIDER';
      value = normalizeProvider(value);
    } else if (key === 'MODEL') {
      const provider = normalizeProvider(args[2] || getProvider());
      key = { go: 'GO_MODEL', zen: 'ZEN_MODEL', openrouter: 'OPENROUTER_MODEL', gemini: 'GEMINI_MODEL' }[provider] || 'GO_MODEL';
    } else if (key === 'LANG' || key === 'LANGUAGE') {
      // Persisted as AI_LANG; only the prose language changes, never code or JSON keys.
      key = 'AI_LANG';
      const requested = value.trim().toLowerCase().split(/[-_]/)[0];
      if (!/^[a-z]{2,3}$/.test(requested)) {
        console.log(`  ${c.red}✗ Unsupported language code "${value}". Use an ISO 639-1 code such as en, tr, de.${c.reset}`);
        return;
      }
      value = normalizeLanguage(requested);
    }

    setEnvVar(key, value);
    console.log(`  ${c.green}✓ ${c.cyan}${key}${c.reset} ${c.dim}=${c.reset} ${c.white}${key.includes('API_KEY') ? value.slice(0, 4) + '****' : value}${c.reset}`);
    console.log(`  ${c.dim}  Saved to ${ENV_PATH}${c.reset}`);
    return;
  }

  console.log(`  ${c.red}✗ Unknown config subcommand: ${sub}${c.reset}`);
  console.log(`  ${c.dim}  Usage: config list | get <key> | set <key>=<value>${c.reset}`);
}


// ─── ASK QUESTION ────────────────────────────────────────────────

async function askQuestion(query, options = {}) {
  const provider = normalizeProvider(options.provider || getProvider());
  const hasApiKey = getProviderKey(provider);
  if (!hasApiKey) {
    process.stderr.write(`\n${c.red}${c.bold}✖ ERROR:${c.reset} ${c.white}No API key for provider "${provider}".${c.reset}`);
    process.stderr.write(`\n${c.dim}  Set it with: deep-think config set ${provider === 'go' ? 'GO_API_KEY' : provider.toUpperCase() + '_API_KEY'}=<your-key>${c.reset}\n`);
    return;
  }

  // Temporary provider/model override
  const origProvider = process.env.AI_PROVIDER;
  const origZenModel = process.env.ZEN_MODEL;
  const origORModel = process.env.OPENROUTER_MODEL;
  if (options.lang) process.env.AI_LANG = normalizeLanguage(options.lang);
  if (options.provider) process.env.AI_PROVIDER = options.provider;
  if (options.model) {
    const prov = options.provider || origProvider || 'zen';
    if (prov === 'zen' || options.model.includes('free')) {
      process.env.ZEN_MODEL = options.model;
    } else {
      process.env.OPENROUTER_MODEL = options.model;
    }
  }

  try {
    const sp = spinner(`${c.dim}Analyzing request`);
    const toolDetection = await detectTool(query);

    if (toolDetection && toolDetection.tool && toolDetection.confidence > 0.6) {
      sp.done(`${c.green}${c.bold}Tool selected:${c.reset} ${c.cyan}${toolDetection.tool}${c.reset} ${c.dim}(${Math.round(toolDetection.confidence * 100)}% confidence)${c.reset}`);

      if (toolDetection.reasoning) {
        console.log(`  ${c.dim}└─ ${toolDetection.reasoning}${c.reset}`);
      }

      divider('─', `\x1b[38;5;240m`);
      const sp2 = spinner(`${c.yellow}Executing ${c.bold}${toolDetection.tool}${c.reset}${c.dim}`);

      const safeParams = toolDetection.parameters || {};
      const result = await executeToolLogic(toolDetection.tool, {
        ...safeParams,
        task: query,
        projectPath: process.cwd()
      });

      sp2.done(`${c.green}${c.bold}✓ Execution complete${c.reset}`);

      if (result.content && result.content[0]) {
        const text = result.content[0].text || '';
        console.log('\n' + text + '\n');
      }

      divider('━', `\x1b[38;5;237m`);
      return;
    }

    sp.done(`${c.magenta}${c.bold}Deep Thinking mode${c.reset}`);
    divider('─', `\x1b[38;5;240m`);

    let currentPhase = 'none';
    await callAIStreaming(query, (chunkObj) => {
      if (chunkObj.type === 'reasoning') {
        if (currentPhase !== 'reasoning') {
          console.log(`\n  ${c.yellow}${c.bold}🧠 Thinking Process${c.reset}`);
          console.log(`  ${c.dim}${'─'.repeat(28)}${c.reset}`);
          currentPhase = 'reasoning';
        }
        process.stdout.write(`${c.dim}${c.italic}${chunkObj.chunk}${c.reset}`);
      } else if (chunkObj.type === 'content') {
        if (currentPhase !== 'content') {
          process.stdout.write(`\n\n  ${c.green}${c.bold}💬 Response${c.reset}`);
          console.log(`\n  ${c.dim}${'─'.repeat(28)}${c.reset}`);
          currentPhase = 'content';
        }
        process.stdout.write(`${c.white}${chunkObj.chunk}${c.reset}`);
      }
    });

    process.stdout.write('\n');
    divider('━', `\x1b[38;5;237m`);

  } catch (error) {
    stopAllSpinners();
    console.error(`\n  ${c.red}${c.bold}✖ Error:${c.reset} ${c.white}${error.message}${c.reset}`);
    divider('━', `\x1b[38;5;237m`);
  } finally {
    stopAllSpinners();
    if (options.provider) process.env.AI_PROVIDER = origProvider;
    if (options.model) {
      if (origZenModel !== undefined) process.env.ZEN_MODEL = origZenModel;
      if (origORModel !== undefined) process.env.OPENROUTER_MODEL = origORModel;
    }
  }
}

// ─── Interactive Mode ──────────────────────────────────────────

function startInteractiveMode() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${c.bold}${c.g1}deep-think >${c.reset} `
  });

  showBanner();
  console.log(`  ${c.dim}${c.bold}Commands:${c.reset}  ${c.green}exit${c.reset}${c.dim}, ${c.green}quit${c.reset}${c.dim} to leave  │  ${c.gold}/help${c.reset}${c.dim} for help  │  ${c.gold}/status${c.reset}${c.dim} for status${c.reset}`);
  console.log(`  ${c.dim}Type anything to start — I'll auto-detect the right tool.${c.reset}\n`);

  rl.prompt();

  rl.on('line', async (line) => {
    const query = line.trim();
    if (!query) { rl.prompt(); return; }
    if (query.toLowerCase() === 'exit' || query.toLowerCase() === 'quit') {
      rl.close();
      return;
    }
    if (query === '?' || ['help', '/help'].includes(query.toLowerCase())) {
      showHelp();
      rl.prompt();
      return;
    }
    if (['/status', 'status'].includes(query.toLowerCase())) {
      showStatus();
      rl.prompt();
      return;
    }
    if (['models', '/models', 'providers'].includes(query.toLowerCase())) {
      showModels();
      rl.prompt();
      return;
    }

    await askQuestion(query);
    rl.prompt();
  }).on('close', () => {
    console.log(`\n  ${c.gold}${c.bold}✦${c.reset} ${c.dim}See you later!${c.reset} ${c.gold}✦${c.reset} ${c.dim}— Deep Thinker${c.reset}\n`);
    process.exit(0);
  });
}

// ─── Entry Point ────────────────────────────────────────────────

async function main() {
  getAgentModules(process.cwd());

  const args = process.argv.slice(2);

  // Hiç argüman yoksa interaktif mod
  if (args.length === 0) {
    startInteractiveMode();
    return;
  }

  // ─── Argümanları parse et ──────────────────────────────────────

  let providerOverride = null;
  let modelOverride = null;
  let languageOverride = null;
  let positionalArgs = [];
  let i = 0;

  while (i < args.length) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      showBanner();
      showHelp();
      process.exit(0);
    } else if (arg === '--version' || arg === '-v') {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf-8'));
      console.log(`Deep Thinker v${pkg.version}`);
      process.exit(0);
    } else if (arg === '--provider') {
      providerOverride = args[++i];
      if (!providerOverride) {
        console.error(`${c.red}✗ --provider <name> required${c.reset}`);
        process.exit(1);
      }
    } else if (arg === '--model') {
      modelOverride = args[++i];
      if (!modelOverride) {
        console.error(`${c.red}✗ --model <name> required${c.reset}`);
        process.exit(1);
      }
    } else if (arg === '--lang') {
      const requested = args[++i];
      if (!requested) {
        console.error(`${c.red}✗ --lang <code> required (e.g. en, tr, de)${c.reset}`);
        process.exit(1);
      }
      // Same validation as `config set lang=...`: a real 2-3 letter code or nothing.
      if (!/^[a-z]{2,3}$/i.test(String(requested).trim().split(/[-_]/)[0])) {
        console.error(`${c.red}✗ Unsupported language code "${requested}". Use an ISO 639-1 code such as en, tr, de.${c.reset}`);
        process.exit(1);
      }
      languageOverride = normalizeLanguage(requested);
      // Temporary override for THIS process only; persisted value lives in .env as AI_LANG.
      process.env.AI_LANG = languageOverride;
    } else {
      positionalArgs.push(arg);
    }
    i++;
  }

  // ─── Alt komutları işle ──────────────────────────────────────────

  const cmd = positionalArgs[0];

  if (cmd === 'help') {
    showBanner();
    showHelp();
    process.exit(0);
  }

  if (cmd === 'version') {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf-8'));
    console.log(`Deep Thinker v${pkg.version}`);
    process.exit(0);
  }

  if (cmd === 'status') {
    showBanner();
    showStatus();
    process.exit(0);
  }

  if (cmd === 'models' || cmd === 'model' || cmd === 'providers' || cmd === 'provider') {
    showBanner();
    showModels();
    process.exit(0);
  }

  if (cmd === 'config') {
    showBanner();
    handleConfig(positionalArgs.slice(1));
    process.exit(0);
  }

  // ─── Soru / görev ────────────────────────────────────────────────

  showBanner();
  await askQuestion(cmd || positionalArgs.join(' '), {
    provider: providerOverride,
    model: modelOverride,
    lang: languageOverride,
  });
}

// ─── Global failure handling ────────────────────────────────────
// Without this an unexpected rejection leaves a spinner running and prints a raw stack.

process.on('uncaughtException', (error) => {
  stopAllSpinners();
  console.error(`\n  ${c.red}${c.bold}✖ Uncaught error:${c.reset} ${c.white}${error?.message || error}${c.reset}`);
  if (process.env.DEEP_THINKER_DEBUG) console.error(error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  stopAllSpinners();
  const message = reason?.message || String(reason);
  console.error(`\n  ${c.red}${c.bold}✖ Unhandled rejection:${c.reset} ${c.white}${message}${c.reset}`);
  if (process.env.DEEP_THINKER_DEBUG) console.error(reason);
  process.exit(1);
});

main().catch((error) => {
  stopAllSpinners();
  console.error(`\n  ${c.red}${c.bold}✖ ${error?.message || error}${c.reset}\n`);
  if (process.env.DEEP_THINKER_DEBUG) console.error(error);
  process.exit(1);
});
