export const executionTools = [
  {
    name: "run_in_sandbox",
    description: "Safely execute a code snippet in an isolated sandbox environment. Supported languages: javascript, python, bash, typescript, php, go (golang).",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "The source code to execute"
        },
        language: {
          type: "string",
          description: "Programming language (javascript, python, bash, typescript)",
          default: "javascript"
        },
        dependencies: {
          type: "array",
          items: { type: "string" },
          description: "List of dependencies (experimental)"
        }
      },
      required: ["code"]
    }
  },
  {
    name: "execute_command",
    description:
      "Run one allow-listed command in the workspace. No shell is involved: the binary is checked against an allow-list and arguments are passed as an array, so shell metacharacters have no effect. Use list_allowed_commands to see what is permitted.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Command to run, e.g. \"npm test\" or just \"git\". Parsed without a shell."
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit argument list; when present, `command` is treated as the binary only."
        },
        cwd: {
          type: "string",
          description: "Working directory, confined to the workspace root (default: DEEP_THINKER_ROOT or process cwd)"
        }
      },
      required: ["command"]
    }
  },
  {
    name: "list_allowed_commands",
    description:
      "List the binaries this runtime may execute, which ones additionally require DEEP_THINKER_ALLOW_DESTRUCTIVE=1, and which shells are always blocked.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  }
];
