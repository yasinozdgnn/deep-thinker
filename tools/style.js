export const styleTools = [
  {
    name: "analyze_style",
    description:
      "Measure the coding conventions this project actually uses (indent, quotes, semicolons, module system, naming case, line width, test framework, import order) by reading its real source files. Returns the measured profile together with the evidence and sample size behind each value. This is measurement, not learning.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: {
          type: "string",
          description: "Root path of the project (optional; defaults to the workspace root)",
        },
        refresh: {
          type: "boolean",
          description: "Ignore the cached profile and measure again (optional; defaults to false)",
        },
      },
    },
  },
];
