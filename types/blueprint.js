export const BlueprintSchema = {
  project_name: { type: 'string', required: true },
  tech_stack: { type: 'array', items: 'string', required: true },
  architecture: {
    type: 'object',
    required: true,
    properties: {
      database: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['relational', 'document', 'graph', 'key-value'] },
          provider: { type: 'string' },
          schema_visual: { type: 'string' },
          tables: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                columns: { type: 'array', items: 'string' },
                relations: { type: 'array', items: 'string' },
                indexes: { type: 'array', items: 'string' }
              }
            }
          }
        }
      },
      backend: {
        type: 'object',
        properties: {
          structure: { type: 'string' },
          framework: { type: 'string' },
          endpoints: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
                purpose: { type: 'string' },
                auth: { type: 'boolean' },
                params: { type: 'array', items: 'string' }
              }
            }
          },
          services: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                responsibility: { type: 'string' },
                dependencies: { type: 'array', items: 'string' }
              }
            }
          }
        }
      },
      frontend: {
        type: 'object',
        properties: {
          framework: { type: 'string' },
          state_management: { type: 'string' },
          styling: { type: 'string' },
          component_tree: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                type: { type: 'string', enum: ['page', 'layout', 'component', 'hook', 'context'] },
                props: { type: 'array', items: 'string' },
                parent: { type: 'string' },
                children: { type: 'array', items: 'string' }
              }
            }
          },
          routes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                component: { type: 'string' },
                auth: { type: 'boolean' }
              }
            }
          }
        }
      }
    }
  },
  execution_steps: { type: 'array', items: 'string', required: true },
  metadata: {
    type: 'object',
    properties: {
      version: { type: 'string' },
      created_at: { type: 'string' },
      author: { type: 'string' }
    }
  }
};

export function createEmptyBlueprint(projectName = 'Untitled Project') {
  return {
    project_name: projectName,
    tech_stack: [],
    architecture: {
      database: {
        type: 'relational',
        provider: 'PostgreSQL',
        schema_visual: '',
        tables: []
      },
      backend: {
        structure: 'API Routes',
        framework: 'Next.js',
        endpoints: [],
        services: []
      },
      frontend: {
        framework: 'Next.js',
        state_management: 'Zustand',
        styling: 'Tailwind CSS',
        component_tree: [],
        routes: []
      }
    },
    execution_steps: [],
    metadata: {
      version: '1.0.0',
      created_at: new Date().toISOString(),
      author: 'Architect Agent'
    }
  };
}

export function validateBlueprint(blueprint) {
  const errors = [];

  if (!blueprint || typeof blueprint !== 'object') {
    return { valid: false, errors: ['blueprint must be an object'] };
  }

  if (!blueprint.project_name || typeof blueprint.project_name !== 'string') {
    errors.push('project_name is required and must be a string');
  }

  if (!Array.isArray(blueprint.tech_stack)) {
    errors.push('tech_stack must be an array');
  } else {
    // BUG FIX: only "is it an array" was checked, so [{name:'React'}, null, 42] passed and
    // then threw inside prompts/frameworks.js (`s.toLowerCase is not a function`).
    const badEntries = blueprint.tech_stack
      .map((entry, index) => (typeof entry === 'string' && entry.trim() !== '' ? null : index))
      .filter(index => index !== null);
    if (badEntries.length > 0) {
      errors.push(`tech_stack entries must be non-empty strings (invalid at index: ${badEntries.join(', ')})`);
    }
    if (blueprint.tech_stack.length === 0) {
      errors.push('tech_stack must contain at least one entry');
    }
  }

  if (!blueprint.architecture || typeof blueprint.architecture !== 'object') {
    errors.push('architecture is required and must be an object');
  } else {
    if (blueprint.architecture.database) {
      if (blueprint.architecture.database.tables && !Array.isArray(blueprint.architecture.database.tables)) {
        errors.push('architecture.database.tables must be an array');
      }
    }

    if (blueprint.architecture.backend) {
      if (blueprint.architecture.backend.endpoints && !Array.isArray(blueprint.architecture.backend.endpoints)) {
        errors.push('architecture.backend.endpoints must be an array');
      }
    }

    if (blueprint.architecture.frontend) {
      if (blueprint.architecture.frontend.component_tree && !Array.isArray(blueprint.architecture.frontend.component_tree)) {
        errors.push('architecture.frontend.component_tree must be an array');
      }
    }
  }

  if (!Array.isArray(blueprint.execution_steps)) {
    errors.push('execution_steps must be an array');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

export function mergeBlueprints(base, updates) {
  const merged = JSON.parse(JSON.stringify(base));
  const safeUpdates = (updates && typeof updates === 'object') ? updates : {};

  if (safeUpdates.project_name) merged.project_name = safeUpdates.project_name;
  if (safeUpdates.tech_stack) {
    // Spreading a non-array threw "is not iterable".
    const baseStack = Array.isArray(merged.tech_stack) ? merged.tech_stack : [];
    const extraStack = Array.isArray(safeUpdates.tech_stack) ? safeUpdates.tech_stack : [];
    merged.tech_stack = [...new Set([...baseStack, ...extraStack])];
  }

  if (safeUpdates.architecture && typeof safeUpdates.architecture === 'object') {
    const arch = safeUpdates.architecture;
    if (arch.database) {
      merged.architecture.database = { ...merged.architecture.database, ...arch.database };
      if (arch.database.tables) {
        merged.architecture.database.tables = arch.database.tables;
      }
    }

    if (arch.backend) {
      merged.architecture.backend = { ...merged.architecture.backend, ...arch.backend };
      if (arch.backend.endpoints) {
        merged.architecture.backend.endpoints = arch.backend.endpoints;
      }
      if (arch.backend.services) {
        merged.architecture.backend.services = arch.backend.services;
      }
    }

    if (arch.frontend) {
      merged.architecture.frontend = { ...merged.architecture.frontend, ...arch.frontend };
      if (arch.frontend.component_tree) {
        merged.architecture.frontend.component_tree = arch.frontend.component_tree;
      }
      if (arch.frontend.routes) {
        merged.architecture.frontend.routes = arch.frontend.routes;
      }
    }
  }

  if (safeUpdates.execution_steps) {
    merged.execution_steps = safeUpdates.execution_steps;
  }

  merged.metadata = {
    ...merged.metadata,
    ...(safeUpdates.metadata && typeof safeUpdates.metadata === 'object' ? safeUpdates.metadata : {}),
    updated_at: new Date().toISOString()
  };

  return merged;
}

export function blueprintToSummary(blueprint) {
  const safe = (blueprint && typeof blueprint === 'object') ? blueprint : {};
  const { project_name, tech_stack, architecture, execution_steps } = safe;
  const arch = (architecture && typeof architecture === 'object') ? architecture : {};
  // Every one of these used to be dereferenced raw (`tech_stack.join`, `.length`).
  const stack = Array.isArray(tech_stack) ? tech_stack.filter(t => typeof t === 'string') : [];
  const steps = Array.isArray(execution_steps) ? execution_steps : [];
  
  const tableCount = Array.isArray(arch.database?.tables) ? arch.database.tables.length : 0;
  const endpointCount = Array.isArray(arch.backend?.endpoints) ? arch.backend.endpoints.length : 0;
  const componentCount = Array.isArray(arch.frontend?.component_tree) ? arch.frontend.component_tree.length : 0;

  return {
    name: project_name,
    stack: stack.join(', '),
    stats: {
      tables: tableCount,
      endpoints: endpointCount,
      components: componentCount,
      steps: steps.length
    },
    complexity: calculateComplexity(safe)
  };
}

function calculateComplexity(blueprint) {
  const safe = (blueprint && typeof blueprint === 'object') ? blueprint : {};
  const architecture = (safe.architecture && typeof safe.architecture === 'object') ? safe.architecture : {};
  const steps = Array.isArray(safe.execution_steps) ? safe.execution_steps : [];
  
  let score = 0;
  
  score += (Array.isArray(architecture.database?.tables) ? architecture.database.tables.length : 0) * 2;
  score += (Array.isArray(architecture.backend?.endpoints) ? architecture.backend.endpoints.length : 0);
  score += (Array.isArray(architecture.backend?.services) ? architecture.backend.services.length : 0) * 1.5;
  score += (Array.isArray(architecture.frontend?.component_tree) ? architecture.frontend.component_tree.length : 0) * 0.5;
  score += steps.length;

  if (score < 10) return 'simple';
  if (score < 25) return 'medium';
  if (score < 50) return 'complex';
  return 'enterprise';
}
