/**
 * Static analysis rules used by the security tools.
 *
 * Every rule is a plain regex with a severity, a CWE and a human explanation.
 * These are HEURISTICS: they find patterns, not proofs. The tools that use them
 * report exactly what matched, in which file and on which line, so a human can
 * verify each hit. Nothing here invents a "clean" verdict.
 */

export const SECRET_RULES = [
  {
    id: 'aws-access-key',
    pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'Hardcoded AWS access key id',
  },
  {
    id: 'private-key-block',
    pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'Private key committed in source',
  },
  {
    id: 'github-token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'GitHub token',
  },
  {
    id: 'slack-token',
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'Slack token',
  },
  {
    id: 'stripe-live-key',
    pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'Stripe live secret key',
  },
  {
    id: 'openai-style-key',
    pattern: /\bsk-[A-Za-z0-9_-]{32,}\b/g,
    severity: 'critical',
    cwe: 'CWE-798',
    message: 'API secret key (sk-...)',
  },
  {
    id: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    severity: 'high',
    cwe: 'CWE-798',
    message: 'Google API key',
  },
  {
    id: 'jwt-token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    severity: 'medium',
    cwe: 'CWE-798',
    message: 'Hardcoded JWT',
  },
  {
    id: 'generic-assignment',
    pattern: /\b(api[_-]?key|apikey|secret|password|passwd|token|access[_-]?token)\b\s*[:=]\s*['"][^'"\s]{8,}['"]/gi,
    severity: 'high',
    cwe: 'CWE-798',
    message: 'Possible hardcoded credential assignment',
  },
];

/** Values that mean "this is a placeholder", not a real secret. */
export const PLACEHOLDER_VALUES = [
  'your_key_here', 'your_api_key', 'your-key', 'changeme', 'change_me', 'placeholder',
  'example', 'dummy', 'test', 'xxxx', 'todo', 'redacted', 'process.env', 'undefined', 'null',
];

export const CODE_RULES = [
  {
    id: 'eval-use',
    pattern: /\beval\s*\(/g,
    severity: 'high',
    cwe: 'CWE-95',
    message: 'eval() executes arbitrary code from a string',
    languages: ['js', 'ts'],
  },
  {
    id: 'new-function',
    pattern: /new\s+Function\s*\(/g,
    severity: 'high',
    cwe: 'CWE-95',
    message: 'new Function() is equivalent to eval',
    languages: ['js', 'ts'],
  },
  {
    id: 'child-process-interpolation',
    pattern: /\b(exec|execSync)\s*\(\s*`[^`]*\$\{/g,
    severity: 'critical',
    cwe: 'CWE-78',
    message: 'Shell command built with string interpolation (command injection)',
    languages: ['js', 'ts'],
  },
  {
    id: 'shell-true',
    pattern: /shell\s*:\s*true/g,
    severity: 'high',
    cwe: 'CWE-78',
    message: 'spawn/exec with shell:true — arguments can be interpreted by the shell',
    languages: ['js', 'ts'],
  },
  {
    id: 'sql-string-concat',
    pattern: /(SELECT|INSERT|UPDATE|DELETE)[^;'"`]{0,80}['"`]\s*\+\s*[A-Za-z_$]/gi,
    severity: 'high',
    cwe: 'CWE-89',
    message: 'SQL query assembled by string concatenation (SQL injection)',
    languages: ['js', 'ts', 'py', 'php'],
  },
  {
    id: 'python-shell-true',
    pattern: /shell\s*=\s*True/g,
    severity: 'high',
    cwe: 'CWE-78',
    message: 'subprocess with shell=True',
    languages: ['py'],
  },
  {
    id: 'python-eval',
    pattern: /\b(eval|exec)\s*\(/g,
    severity: 'high',
    cwe: 'CWE-95',
    message: 'eval/exec of dynamic input',
    languages: ['py'],
  },
  {
    id: 'weak-hash',
    pattern: /\b(md5|sha1)\s*\(/gi,
    severity: 'medium',
    cwe: 'CWE-328',
    message: 'Weak hash algorithm',
  },
  {
    id: 'math-random-secret',
    pattern: /(\b(token|key|secret|password|session|salt|nonce|otp|code)\b[^\n]{0,60}Math\.random\s*\(\s*\))|(Math\.random\s*\(\s*\)[^\n]{0,60}\b(token|key|secret|password|session|salt|nonce|otp|code)\b)/gi,
    severity: 'high',
    cwe: 'CWE-338',
    message: 'Math.random() used to generate a security value',
  },
  {
    id: 'credential-in-url',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:[^/\s@'"]{3,}@/gi,
    severity: 'high',
    cwe: 'CWE-798',
    message: 'Connection string with an embedded password',
  },
  {
    id: 'cors-wildcard',
    pattern: /Access-Control-Allow-Origin['"]?\s*[,:]\s*['"]\*/g,
    severity: 'medium',
    cwe: 'CWE-942',
    message: 'CORS allows any origin',
  },
  {
    id: 'tls-verify-off',
    pattern: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/g,
    severity: 'high',
    cwe: 'CWE-295',
    message: 'TLS certificate validation disabled',
  },
  {
    id: 'innerhtml',
    pattern: /\.innerHTML\s*=/g,
    severity: 'medium',
    cwe: 'CWE-79',
    message: 'innerHTML assignment (XSS risk if the value is user-controlled)',
    languages: ['js', 'ts', 'jsx', 'tsx'],
  },
  {
    id: 'dangerously-set-innerhtml',
    pattern: /dangerouslySetInnerHTML/g,
    severity: 'medium',
    cwe: 'CWE-79',
    message: 'dangerouslySetInnerHTML (verify the source is sanitized)',
    languages: ['js', 'ts', 'jsx', 'tsx'],
  },
  {
    id: 'path-join-user-input',
    pattern: /path\.(join|resolve)\s*\([^)]*\b(req|request|params|query|body)\./g,
    severity: 'medium',
    cwe: 'CWE-22',
    message: 'Filesystem path built from request data (path traversal)',
    languages: ['js', 'ts'],
  },
  {
    id: 'open-redirect',
    pattern: /res\.redirect\s*\(\s*(req\.|request\.)/g,
    severity: 'medium',
    cwe: 'CWE-601',
    message: 'Redirect target taken from the request (open redirect)',
    languages: ['js', 'ts'],
  },
  {
    id: 'debug-true',
    pattern: /\bDEBUG\s*[:=]\s*(true|True|1)\b/g,
    severity: 'low',
    cwe: 'CWE-489',
    message: 'Debug mode enabled',
  },
];

export const MEMORY_RULES = [
  {
    id: 'interval-no-clear',
    pattern: /setInterval\s*\(/g,
    severity: 'medium',
    cwe: 'CWE-401',
    message: 'setInterval without a matching clearInterval keeps the closure alive',
    languages: ['js', 'ts'],
  },
  {
    id: 'listener-no-remove',
    pattern: /addEventListener\s*\(/g,
    severity: 'low',
    cwe: 'CWE-401',
    message: 'addEventListener without removeEventListener (check the teardown path)',
    languages: ['js', 'ts'],
  },
  {
    id: 'global-cache',
    pattern: /^(const|let|var)\s+\w*(cache|Cache|store|Store|map|Map)\w*\s*=\s*new\s+(Map|Set|WeakMap)?/gm,
    severity: 'low',
    cwe: 'CWE-401',
    message: 'Module-level growing collection (unbounded growth if never pruned)',
    languages: ['js', 'ts'],
  },
];

/** Extensions each language bucket covers. */
export const LANGUAGE_EXTENSIONS = {
  js: ['.js', '.mjs', '.cjs'],
  ts: ['.ts', '.mts', '.cts'],
  jsx: ['.jsx'],
  tsx: ['.tsx'],
  py: ['.py'],
  php: ['.php'],
  go: ['.go'],
  rb: ['.rb'],
  java: ['.java'],
};

export function languageFromPath(filePath) {
  const ext = String(filePath).slice(String(filePath).lastIndexOf('.')).toLowerCase();
  for (const [lang, extensions] of Object.entries(LANGUAGE_EXTENSIONS)) {
    if (extensions.includes(ext)) return lang;
  }
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx') return 'jsx';
  return 'other';
}

/** Shannon entropy in bits per character — used to spot random-looking secrets. */
export function shannonEntropy(value) {
  if (!value) return 0;
  const counts = new Map();
  for (const char of value) counts.set(char, (counts.get(char) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function isPlaceholder(value) {
  const lower = String(value).toLowerCase();
  return PLACEHOLDER_VALUES.some((p) => lower.includes(p));
}

/**
 * Mask anything that looks like a live credential before it reaches a report.
 * A scanner that prints the secret it found is the leak, not the detector.
 */
export function redactSecret(value) {
  const text = String(value);
  if (text.length <= 8) return '***';
  return `${text.slice(0, 4)}${'*'.repeat(Math.min(24, Math.max(4, text.length - 8)))}${text.slice(-4)}`;
}

/** Redact long alphanumeric runs inside a line, keeping the surrounding code readable. */
function redactLine(line) {
  return line
    .replace(/(['"`])([A-Za-z0-9+/=_-]{16,})\1/g, (_m, q, v) => `${q}${redactSecret(v)}${q}`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:)([^/\s@'"]{3,})@/gi, (_m, prefix, pw) => `${prefix}${redactSecret(pw)}@`);
}

/**
 * Run a rule set against one file's content.
 * @returns {Array<{ruleId, severity, cwe, message, line, column, excerpt}>}
 */
export function applyRules(content, rules, language = 'other', options = {}) {
  const findings = [];
  const lines = content.split('\n');
  const maxFindingsPerRule = options.maxFindingsPerRule ?? 50;

  for (const rule of rules) {
    if (rule.languages && !rule.languages.includes(language)) continue;
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      if (count >= maxFindingsPerRule) break;
      const line = lines[i];
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(line);
      if (!match) continue;

      const matchedText = match[0];
      if (rule.severity === 'high' && rule.id === 'generic-assignment' && isPlaceholder(matchedText)) continue;

      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        cwe: rule.cwe,
        message: rule.message,
        line: i + 1,
        column: match.index + 1,
        excerpt: redactLine(line.trim()).slice(0, 200),
      });
      count++;
    }
  }
  return findings;
}

