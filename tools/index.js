import { coreTools } from './core.js';
import { fileOpsTools } from './file-ops.js';
import { codeAnalysisTools } from './code-analysis.js';
import { gitOpsTools } from './git-ops.js';
import { testingTools } from './testing.js';
import { databaseTools } from './database.js';
import { devopsTools } from './devops.js';
import { securityTools } from './security.js';
import { apiTools } from './api.js';
import { projectTools } from './project.js';
import { agentTools } from './agent.js';
import { executionTools } from './execution.js';
import { architectTools } from './architect.js';
import { opencodeTools } from './opencode.js';
import { styleTools } from './style.js';

const swarmTools = [
  {
    name: "delegate_to_swarm",
    description: "Delegate a complex task to a swarm of specialized AI agents (Architect, Coder, QA). Best for full feature implementation.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "The complex task description"
        },
        projectPath: {
          type: "string",
          description: "Root path of the project (optional)"
        }
      },
      required: ["task"]
    }
  }
];

const memoryTools = [
  {
    name: "index_codebase",
    description: "Scan the project and build a memory index (summaries + tags + vectors) for the codebase. Run this periodically or after major changes. Default backend is offline TF-IDF; backend 'embedding' uses opt-in neural embeddings (requires npm install @huggingface/transformers and a ~90MB model download).",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: {
          type: "string",
          description: "Root path of the project (optional)"
        },
        backend: {
          type: "string",
          enum: ["tfidf", "embedding"],
          description: "Vector backend: 'tfidf' (default, offline, no dependencies) or 'embedding' (opt-in neural embeddings; needs the optional @huggingface/transformers package, ~90MB model on first use). Falls back to TF-IDF with a note if unavailable."
        }
      }
    }
  },
  {
    name: "semantic_search",
    description: "Search the indexed codebase with a natural-language query (e.g., 'find the authentication logic'). Default ranking is tf-idf cosine similarity over the memory index; pass backend 'embedding' for opt-in neural-embedding ranking (requires the optional @huggingface/transformers package). The response always states which backend actually ran.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The natural language query"
        },
        projectPath: {
          type: "string",
          description: "Root path of the project (optional)"
        },
        limit: {
          type: "number",
          description: "Maximum number of documents to return (default: 10, max: 30)"
        },
        backend: {
          type: "string",
          enum: ["tfidf", "embedding"],
          description: "Ranking backend: 'tfidf' (default, offline bag-of-words cosine) or 'embedding' (opt-in real neural embeddings; needs the optional @huggingface/transformers package and a ~90MB model download, falls back to TF-IDF with a note if unavailable)."
        }
      },
      required: ["query"]
    }
  }
];

const watcherTools = [
  {
    name: "start_watcher",
    description: "Start the Proactive File Watcher. It will monitor the project for changes and trigger auto-actions (like syntax checks) in the background.",
    inputSchema: {
      type: "object",
      properties: {
        projectPath: {
          type: "string",
          description: "Root path of the project (optional)"
        }
      }
    }
  },
  {
    name: "stop_watcher",
    description: "Stop the Proactive File Watcher.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "watcher_status",
    description: "Check if the Proactive Watcher is currently running.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

export const tools = [
  ...coreTools,
  ...fileOpsTools,
  ...codeAnalysisTools,
  ...gitOpsTools,
  ...testingTools,
  ...databaseTools,
  ...devopsTools,
  ...securityTools,
  ...apiTools,
  ...projectTools,
  ...agentTools,
  ...executionTools,
  ...swarmTools,
  ...memoryTools,
  ...watcherTools,
  ...architectTools,
  ...opencodeTools,
  ...styleTools
];

export {
  coreTools,
  fileOpsTools,
  codeAnalysisTools,
  gitOpsTools,
  testingTools,
  databaseTools,
  devopsTools,
  securityTools,
  apiTools,
  projectTools,
  agentTools,
  executionTools,
  swarmTools,
  memoryTools,
  watcherTools,
  architectTools,
  opencodeTools,
  styleTools
};
