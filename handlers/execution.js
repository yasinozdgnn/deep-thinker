import { SandboxManager } from '../sandbox/index.js';
import { parseCommandLine, assertCommandAllowed } from '../helpers/command-guard.js';
import { getWorkspaceRoot } from '../helpers/file-utils.js';

const sandbox = new SandboxManager();

function text(value) {
  return { content: [{ type: 'text', text: value }] };
}

export const executionHandlers = {
  run_in_sandbox: async (args = {}) => {
    const { code, language = 'javascript', dependencies = [] } = args;

    if (typeof code !== 'string' || code.trim() === '') {
      return { ...text('❌ run_in_sandbox requires non-empty `code`.'), isError: true };
    }

    const result = await sandbox.execute(code, language, Array.isArray(dependencies) ? dependencies : []);
    const iso = result.isolation || sandbox.describeIsolation(language);

    const body =
      `📦 **Sandbox Execution Result**\n\n` +
      `Status: ${result.success ? '✅ Success' : '❌ Failed'}\n` +
      `Time: ${result.executionTime}ms\n` +
      `Mode: ${iso.mode}\n` +
      `Isolation — filesystem: ${iso.filesystem} · child process: ${iso.childProcess} · network: ${iso.network}\n` +
      (iso.note ? `Note: ${iso.note}\n` : '') +
      `\n**Stdout:**\n\`\`\`text\n${result.stdout || '(empty)'}\n\`\`\`\n\n` +
      `**Stderr:**\n\`\`\`text\n${result.stderr || '(empty)'}\n\`\`\``;

    return { ...text(body), isError: !result.success };
  },

  /**
   * Run a command in the workspace.
   * Never goes through a shell; the binary must pass the allow-list.
   */
  execute_command: async (args = {}) => {
    const { command, args: cmdArgs, cwd } = args;

    if (!command || typeof command !== 'string') {
      return { ...text('❌ execute_command requires `command`.'), isError: true };
    }

    let argv;
    try {
      argv = Array.isArray(cmdArgs) && cmdArgs.length > 0
        ? [command, ...cmdArgs.map(String)]
        : parseCommandLine(command);
    } catch (error) {
      return { ...text(`❌ ${error.message}`), isError: true };
    }

    let safe;
    try {
      safe = assertCommandAllowed(argv);
    } catch (error) {
      return {
        ...text(`🛑 Blocked: ${error.message}\n\nRun list_allowed_commands to see what is permitted.`),
        isError: true,
      };
    }

    const workdir = getWorkspaceRoot(cwd);
    const result = await sandbox.executeCommand(safe.bin, safe.args, workdir);

    const body =
      `💻 **Terminal Execution**\n\n` +
      `Command: \`${safe.bin} ${safe.args.join(' ')}\`\n` +
      `Working dir: ${workdir}\n` +
      `Status: ${result.success ? '✅ Success' : '❌ Failed'}\n\n` +
      `**Stdout:**\n\`\`\`text\n${result.stdout || '(no output)'}\n\`\`\`\n\n` +
      `**Stderr:**\n\`\`\`text\n${result.stderr || '(no error)'}\n\`\`\``;

    return { ...text(body), isError: !result.success };
  },

  list_allowed_commands: async () => {
    const { listAllowedCommands } = await import('../helpers/command-guard.js');
    const info = listAllowedCommands();
    const body =
      `🔐 **Command allow-list**\n\n` +
      `**Allowed:** ${info.allowed.join(', ')}\n\n` +
      `**Needs DEEP_THINKER_ALLOW_DESTRUCTIVE=1:** ${info.destructive.join(', ')}\n\n` +
      `**Extra (DEEP_THINKER_ALLOWED_COMMANDS):** ${info.extra.length ? info.extra.join(', ') : '(none)'}\n\n` +
      `**Always blocked:** ${info.shellsBlocked.join(', ')}`;
    return text(body);
  },
};
