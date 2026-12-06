/**
 * Command execution guard.
 *
 * The single most important property: commands are NEVER handed to a shell.
 * spawn(bin, argv) with shell:false means `;`, `&&`, `|`, backticks and $(...) are
 * plain text arguments — there is nothing to inject into.
 *
 * On top of that, a binary allow-list keeps the model away from the machine itself.
 */

/** Binaries the agent may run without any extra opt-in. */
const DEFAULT_ALLOWED = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun',
  'git',
  'python3', 'pip3', 'php', 'composer', 'go', 'cargo', 'rustc',
  'tsc', 'vitest', 'jest', 'pytest', 'eslint', 'prettier',
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'find', 'which', 'echo', 'pwd',
  'mkdir', 'touch', 'cp', 'mv', 'rm', 'sed', 'awk', 'sort', 'uniq', 'diff',
  'curl', 'wget', 'tar', 'unzip', 'du', 'df',
]);

/** Machine-level operations: allowed only with DEEP_THINKER_ALLOW_DESTRUCTIVE=1. */
const DESTRUCTIVE = new Set([
  'sudo', 'su', 'systemctl', 'service', 'kill', 'pkill', 'killall',
  'reboot', 'shutdown', 'init', 'mkfs', 'fdisk', 'parted', 'dd', 'mount', 'umount',
  'iptables', 'ip6tables', 'ufw', 'chown', 'chmod', 'chgrp',
  'apt', 'apt-get', 'dpkg', 'snap', 'yum', 'dnf', 'pacman',
  'useradd', 'userdel', 'passwd', 'crontab', 'visudo',
]);

/** Shells are blocked unconditionally: they would re-enable injection. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'csh', 'ksh', 'cmd', 'powershell', 'pwsh']);

function flagEnabled(name) {
  return ['1', 'true', 'yes'].includes(String(process.env[name] || '').toLowerCase());
}

export function getExtraAllowedCommands() {
  const raw = process.env.DEEP_THINKER_ALLOWED_COMMANDS || '';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

/**
 * Parse a command string into argv, honouring single and double quotes.
 * A real shell grammar is intentionally NOT supported.
 */
export function parseCommandLine(input) {
  if (typeof input !== 'string') throw new Error('command must be a string');
  const argv = [];
  let current = '';
  let quote = null;
  let hasContent = false;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else if (char === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasContent = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (current !== '' || hasContent) {
        argv.push(current);
        current = '';
        hasContent = false;
      }
      continue;
    }
    current += char;
  }
  if (quote) throw new Error(`Unbalanced quote in command: ${input}`);
  if (current !== '' || hasContent) argv.push(current);
  if (argv.length === 0) throw new Error('command is empty');
  return argv;
}

/**
 * Throw unless this command may run.
 * @returns {{bin: string, args: string[]}}
 */
export function assertCommandAllowed(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error('No command provided');
  }
  const bin = String(argv[0]);
  const base = bin.split('/').pop().toLowerCase();
  const args = argv.slice(1).map(String);

  if (SHELLS.has(base)) {
    throw new Error(
      `Refusing to run a shell interpreter ("${base}"). Commands are executed without a shell; use the explicit binary instead.`
    );
  }

  const extra = getExtraAllowedCommands();
  if (extra.has(base)) return { bin, args };

  if (DESTRUCTIVE.has(base) && !flagEnabled('DEEP_THINKER_ALLOW_DESTRUCTIVE')) {
    throw new Error(
      `"${base}" is a machine-level command. Re-run with DEEP_THINKER_ALLOW_DESTRUCTIVE=1 to permit it.`
    );
  }

  if (!DEFAULT_ALLOWED.has(base) && !DESTRUCTIVE.has(base)) {
    throw new Error(
      `Command "${base}" is not in the allow-list. Add it with DEEP_THINKER_ALLOWED_COMMANDS=${base} if you trust it.`
    );
  }

  return { bin, args };
}

export function listAllowedCommands() {
  return {
    allowed: [...DEFAULT_ALLOWED].sort(),
    destructive: [...DESTRUCTIVE].sort(),
    extra: [...getExtraAllowedCommands()].sort(),
    shellsBlocked: [...SHELLS].sort(),
  };
}
