import { coreHandlers } from './core.js';
import { fileOpsHandlers } from './file-ops.js';
import { codeAnalysisHandlers } from './code-analysis.js';
import { gitOpsHandlers } from './git-ops.js';
import { executionHandlers } from './execution.js';
import { swarmHandlers } from './swarm.js';
import { memoryHandlers } from './memory.js';
import { watcherHandlers } from './watcher.js';
import { projectHandlers } from './project.js';
import { architectHandlers } from './architect.js';
import { securityHandlers } from './security.js';
import { apiHandlers } from './api.js';
import { agentHandlers } from './agent.js';
import { opencodeHandlers } from './opencode.js';
import { testingHandlers } from './testing.js';
import { databaseHandlers } from './database.js';
import { devopsHandlers } from './devops.js';
import { advisoryHandlers } from './advisory.js';
import { styleHandlers } from './style.js';

export const handlers = {
  ...coreHandlers,
  ...fileOpsHandlers,
  ...codeAnalysisHandlers,
  ...gitOpsHandlers,
  ...executionHandlers,
  ...swarmHandlers,
  ...memoryHandlers,
  ...watcherHandlers,
  ...projectHandlers,
  ...architectHandlers,
  ...agentHandlers,
  ...securityHandlers,
  ...apiHandlers,
  ...opencodeHandlers,
  ...testingHandlers,
  ...databaseHandlers,
  ...devopsHandlers,
  ...advisoryHandlers,
  ...styleHandlers,
};

export {
  coreHandlers,
  fileOpsHandlers,
  codeAnalysisHandlers,
  gitOpsHandlers,
  executionHandlers,
  swarmHandlers,
  memoryHandlers,
  watcherHandlers,
  projectHandlers,
  architectHandlers,
  agentHandlers,
  securityHandlers,
  apiHandlers,
  opencodeHandlers,
  testingHandlers,
  databaseHandlers,
  devopsHandlers,
  advisoryHandlers,
  styleHandlers,
};
