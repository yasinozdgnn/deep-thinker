/**
 * Mermaid diagram generators.
 *
 * Every generator here is defensive by contract: they NEVER throw. The callers
 * (ArchitectAgent.saveArchitectureDoc / generateArchitectureMarkdown) only log a failure,
 * so a throw meant ARCHITECTURE.md was silently never produced. Real inputs come from the
 * model and look like this:
 *
 *   tables:    [{ table: 'users', columns: [{name, type}], relations: [{type, table}] }]
 *   components:[{ name }] or ['Header', ...]
 *   endpoints: [{ method, path }] or ['GET /users']
 *   steps:     strings, or { name: '...' } / { step: '...' } objects
 *
 * (`BackendDesignerAgent` emits exactly the object shape that used to break the ER
 * generator: columns as objects and relations as objects with `table` instead of a
 * "hasMany X" string.)
 */

const EMPTY_ER = '```mermaid\nerDiagram\n    EMPTY["No tables defined"]\n```';
const EMPTY_GRAPH = '```mermaid\ngraph TD\n    EMPTY["No items defined"]\n```';

/** Any value -> non-empty string. */
function asText(value, fallback = '') {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? fallback : trimmed;
  }
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const named = value.name ?? value.title ?? value.label ?? value.table ?? value.step ??
      value.description ?? value.path ?? value.component ?? value.table_name;
    if (named !== undefined && named !== value) return asText(named, fallback);
  }
  return fallback;
}

/** React-ish name from an arbitrary entity (string or object). */
function entityName(entity, fallback) {
  if (typeof entity === 'string') return asText(entity, fallback);
  return asText(entity, fallback);
}

/** A list from an array, a single value, or an object map of values. */
function asList(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  if (typeof value === 'object') return Object.values(value);
  return [];
}

function normaliseDirection(direction) {
  const dir = typeof direction === 'string' ? direction.trim().toUpperCase() : '';
  const allowed = ['TD', 'TB', 'BT', 'LR', 'RL'];
  return allowed.includes(dir) ? dir : 'TD';
}

export function generateERDiagram(tables) {
  const tableList = asList(tables);
  if (tableList.length === 0) {
    return EMPTY_ER;
  }

  let diagram = '```mermaid\nerDiagram\n';

  const relationMap = new Map();
  const usedNames = new Set();

  tableList.forEach((table, tableIndex) => {
    const fallbackName = `table_${tableIndex + 1}`;
    const rawName = entityName(table, fallbackName) || fallbackName;
    // `sanitizeMermaidId(undefined)` used to throw: table.name was often missing because
    // BackendDesignerAgent emits `table` (not `name`).
    const tableName = uniqueId(sanitizeMermaidId(rawName), usedNames);

    diagram += `    ${tableName} {\n`;

    const columns = asList(table && typeof table === 'object' ? table.columns : null);
    for (const column of columns) {
      const colName = typeof column === 'object' && column !== null
        ? asText(column.name ?? column.column ?? column.field, '')
        : asText(column, '');
      if (!colName) continue;
      const colType = inferColumnType(column);
      diagram += `        ${colType} ${sanitizeMermaidId(colName)}\n`;
    }

    diagram += '    }\n';

    const relations = asList(table && typeof table === 'object' ? table.relations : null);
    for (const relation of relations) {
      const parsed = parseRelation(relation, tableName);
      if (parsed) {
        const key = [parsed.from, parsed.to].sort().join('-');
        if (!relationMap.has(key)) {
          relationMap.set(key, parsed);
        }
      }
    }
  });

  for (const rel of relationMap.values()) {
    diagram += `    ${rel.from} ${rel.cardinality} ${rel.to} : "${rel.label}"\n`;
  }

  diagram += '```';
  return diagram;
}

export function generateFlowchart(steps, direction = 'TD') {
  const stepList = asList(steps);
  if (stepList.length === 0) {
    return '```mermaid\ngraph TD\n    EMPTY["No steps defined"]\n```';
  }

  let diagram = `\`\`\`mermaid\ngraph ${normaliseDirection(direction)}\n`;

  for (let i = 0; i < stepList.length; i++) {
    const stepId = `S${i}`;
    // Non-string steps used to throw inside .toLowerCase(); objects/paths are stringified.
    const stepText = sanitizeMermaidLabel(asText(stepList[i], `Step ${i + 1}`));
    const shape = determineStepShape(stepText);
    diagram += `    ${stepId}${shape.open}"${stepText}"${shape.close}\n`;
  }

  for (let i = 0; i < stepList.length - 1; i++) {
    diagram += `    S${i} --> S${i + 1}\n`;
  }

  diagram += '```';
  return diagram;
}

export function generateComponentTree(components) {
  const componentList = asList(components);
  if (componentList.length === 0) {
    return EMPTY_GRAPH;
  }

  let diagram = '```mermaid\ngraph TD\n';
  const usedIds = new Set();
  const idByName = new Map();

  const idFor = (name) => {
    const key = String(name);
    if (idByName.has(key)) return idByName.get(key);
    const id = uniqueId(sanitizeMermaidId(key), usedIds);
    idByName.set(key, id);
    return id;
  };

  for (const comp of componentList) {
    const name = entityName(comp, '');
    if (!name) continue;
    const compId = idFor(name);
    const shape = getComponentShape(typeof comp === 'object' && comp !== null ? comp.type : null);
    diagram += `    ${compId}${shape.open}"${sanitizeMermaidLabel(name)}"${shape.close}\n`;
  }

  for (const comp of componentList) {
    const name = entityName(comp, '');
    if (!name || typeof comp !== 'object' || comp === null) continue;
    const compId = idFor(name);

    const parentName = asText(comp.parent, '');
    if (parentName) {
      diagram += `    ${idFor(parentName)} --> ${compId}\n`;
    }

    for (const child of asList(comp.children)) {
      const childName = entityName(child, '');
      if (!childName) continue;
      diagram += `    ${compId} --> ${idFor(childName)}\n`;
    }
  }

  diagram += '```';
  return diagram;
}

export function generateEndpointDiagram(endpoints) {
  const endpointList = asList(endpoints);
  if (endpointList.length === 0) {
    return '```mermaid\ngraph LR\n    EMPTY["No endpoints defined"]\n```';
  }

  let diagram = '```mermaid\ngraph LR\n';

  diagram += '    CLIENT[("Client")]\n';
  diagram += '    API["API Gateway"]\n';
  diagram += '    CLIENT --> API\n\n';

  const groupedEndpoints = groupEndpointsByResource(endpointList);

  for (const [resource, eps] of Object.entries(groupedEndpoints)) {
    const resourceId = sanitizeMermaidId(resource);
    diagram += `    subgraph ${resourceId}["${sanitizeMermaidLabel(resource)}"]\n`;

    for (let i = 0; i < eps.length; i++) {
      const ep = eps[i];
      const epId = `${resourceId}_${i}`;
      // `ep.path.split('/')` used to throw when an endpoint had no path.
      const method = (asText(ep && typeof ep === 'object' ? ep.method : '', 'GET') || 'GET').toUpperCase();
      const pathText = asText(ep && typeof ep === 'object' ? ep.path ?? ep.route ?? ep.url : ep, '/');
      diagram += `        ${epId}["${sanitizeMermaidLabel(`${method} ${pathText}`)}"]\n`;
    }

    diagram += '    end\n';
    diagram += `    API --> ${resourceId}\n`;
  }

  diagram += '```';
  return diagram;
}

export function generateArchitectureDiagram(blueprint) {
  const arch = (blueprint && typeof blueprint === 'object' && blueprint.architecture && typeof blueprint.architecture === 'object')
    ? blueprint.architecture
    : {};

  let diagram = '```mermaid\ngraph TB\n';

  const frontend = (arch.frontend && typeof arch.frontend === 'object') ? arch.frontend : {};
  diagram += '    subgraph Frontend["🖥️ Frontend"]\n';
  diagram += `        FW["${sanitizeMermaidLabel(asText(frontend.framework, 'Framework'))}"]\n`;
  diagram += `        SM["${sanitizeMermaidLabel(asText(frontend.state_management, 'State'))}"]\n`;
  diagram += `        ST["${sanitizeMermaidLabel(asText(frontend.styling, 'Styles'))}"]\n`;
  diagram += '    end\n\n';

  const backend = (arch.backend && typeof arch.backend === 'object') ? arch.backend : {};
  diagram += '    subgraph Backend["⚙️ Backend"]\n';
  diagram += `        API["${sanitizeMermaidLabel(asText(backend.framework, 'API'))}"]\n`;
  const usedServiceIds = new Set();
  for (const service of asList(backend.services)) {
    const svcName = entityName(service, '');
    if (!svcName) continue;
    const svcId = uniqueId(sanitizeMermaidId(svcName), usedServiceIds);
    diagram += `        ${svcId}["${sanitizeMermaidLabel(svcName)}"]\n`;
  }
  diagram += '    end\n\n';

  const database = (arch.database && typeof arch.database === 'object') ? arch.database : {};
  diagram += '    subgraph Database["🗄️ Database"]\n';
  diagram += `        DB[("${sanitizeMermaidLabel(asText(database.provider ?? database.type, 'Database'))}")]\n`;
  diagram += '    end\n\n';

  diagram += '    Frontend --> Backend\n';
  diagram += '    Backend --> Database\n';

  diagram += '```';
  return diagram;
}

/** Make an id unique inside one diagram (mermaid rejects duplicate node ids). */
function uniqueId(baseId, usedIds) {
  const base = baseId || 'node';
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = 2;
  while (usedIds.has(`${base}_${suffix}`)) suffix++;
  const id = `${base}_${suffix}`;
  usedIds.add(id);
  return id;
}

function sanitizeMermaidId(str) {
  // `str.replace(...)` on undefined/null was a hard TypeError.
  const text = asText(str, 'node');
  const cleaned = text.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^[0-9]/, '_$&');
  return cleaned === '' ? 'node' : cleaned;
}

function sanitizeMermaidLabel(str) {
  const text = asText(str, 'unnamed');
  return text.replace(/"/g, "'").replace(/[[\]{}]/g, '').substring(0, 50) || 'unnamed';
}

function inferColumnType(column) {
  // `column` may be a string ("id") or an object ({ name, type, primary_key }).
  const explicitType = typeof column === 'object' && column !== null
    ? asText(column.type ?? column.data_type ?? column.datatype, '')
    : '';
  if (explicitType) {
    const type = explicitType.toLowerCase();
    if (['uuid', 'int', 'integer', 'bigint', 'smallint'].some(t => type.includes(t))) {
      return type.includes('uuid') ? 'uuid' : 'int';
    }
    if (['bool', 'boolean'].some(t => type.includes(t))) return 'boolean';
    if (['decimal', 'numeric', 'float', 'double', 'money'].some(t => type.includes(t))) return 'decimal';
    if (['date', 'time', 'timestamp'].some(t => type.includes(t))) return 'datetime';
    if (['json', 'jsonb'].some(t => type.includes(t))) return 'json';
    return 'string';
  }

  const lowerName = asText(typeof column === 'object' && column !== null ? column.name ?? column.column : column, '').toLowerCase();
  if (!lowerName) return 'string';

  if (lowerName === 'id' || lowerName.endsWith('_id')) return 'int';
  if (lowerName.includes('email')) return 'string';
  if (lowerName.includes('password') || lowerName.includes('hash')) return 'string';
  if (lowerName.includes('date') || lowerName.includes('_at')) return 'datetime';
  if (lowerName.includes('is_') || lowerName.includes('has_')) return 'boolean';
  if (lowerName.includes('price') || lowerName.includes('amount')) return 'decimal';
  if (lowerName.includes('count') || lowerName.includes('quantity')) return 'int';

  return 'string';
}

/**
 * Relation may be:
 *   "hasMany posts"                                  (string, legacy)
 *   { type: 'belongs_to', table: 'users' }           (BackendDesignerAgent shape)
 *   { relation: 'has_many', target: 'posts' }
 */
function parseRelation(relation, fromTable) {
  if (relation === null || relation === undefined) return null;

  const stringPatterns = [
    { regex: /hasMany\s+(\w+)/i, cardinality: '||--o{', label: 'has many' },
    { regex: /hasOne\s+(\w+)/i, cardinality: '||--||', label: 'has one' },
    { regex: /belongsTo\s+(\w+)/i, cardinality: '}o--||', label: 'belongs to' },
    { regex: /manyToMany\s+(\w+)/i, cardinality: '}o--o{', label: 'many to many' }
  ];

  if (typeof relation === 'string') {
    for (const pattern of stringPatterns) {
      const match = relation.match(pattern.regex);
      if (match) {
        return {
          from: sanitizeMermaidId(fromTable),
          to: sanitizeMermaidId(match[1]),
          cardinality: pattern.cardinality,
          label: pattern.label
        };
      }
    }
    // Plain "users" -> belongs to, so the edge is still drawn.
    const plain = relation.trim().split(/\s+/).pop();
    if (plain && /^[\w.-]+$/.test(plain)) {
      return {
        from: sanitizeMermaidId(fromTable),
        to: sanitizeMermaidId(plain),
        cardinality: '}o--||',
        label: 'relates to'
      };
    }
    return null;
  }

  if (typeof relation !== 'object') return null;

  const rawType = asText(relation.type ?? relation.relation ?? relation.kind ?? relation.cardinality, '');
  const type = rawType.toLowerCase().replace(/[\s-]+/g, '_');
  const target = asText(relation.table ?? relation.target ?? relation.to ?? relation.model ?? relation.references, '');
  if (!target) return null;

  let cardinality = '}o--||';
  let label = 'relates to';
  if (type.includes('many_to_many') || type.includes('manytomany') || type.includes('m2m')) {
    cardinality = '}o--o{';
    label = 'many to many';
  } else if (type.includes('has_many') || type.includes('hasmany') || type.includes('one_to_many')) {
    cardinality = '||--o{';
    label = 'has many';
  } else if (type.includes('has_one') || type.includes('hasone') || type.includes('one_to_one')) {
    cardinality = '||--||';
    label = 'has one';
  } else if (type.includes('belongs') || type.includes('many_to_one')) {
    cardinality = '}o--||';
    label = 'belongs to';
  }

  return {
    from: sanitizeMermaidId(fromTable),
    to: sanitizeMermaidId(target),
    cardinality,
    label
  };
}

function determineStepShape(stepText) {
  const lower = asText(stepText, '').toLowerCase();
  
  if (lower.includes('if') || lower.includes('check') || lower.includes('validate')) {
    return { open: '{', close: '}' };
  }
  if (lower.includes('start') || lower.includes('begin')) {
    return { open: '([', close: '])' };
  }
  if (lower.includes('end') || lower.includes('finish') || lower.includes('complete')) {
    return { open: '([', close: '])' };
  }
  if (lower.includes('database') || lower.includes('db') || lower.includes('store')) {
    return { open: '[(', close: ')]' };
  }
  
  return { open: '[', close: ']' };
}

function getComponentShape(type) {
  switch (asText(type, '').toLowerCase()) {
    case 'page': return { open: '([', close: '])' };
    case 'layout': return { open: '[[', close: ']]' };
    case 'hook': return { open: '{{', close: '}}' };
    case 'context': return { open: '[(', close: ')]' };
    default: return { open: '[', close: ']' };
  }
}

function groupEndpointsByResource(endpoints) {
  const groups = {};
  
  for (const ep of asList(endpoints)) {
    const pathText = asText(ep && typeof ep === 'object' ? ep.path ?? ep.route ?? ep.url : ep, '/');
    const pathParts = String(pathText).split('/').filter(Boolean);
    const resource = pathParts[1] || pathParts[0] || 'root';
    
    if (!groups[resource]) {
      groups[resource] = [];
    }
    groups[resource].push(ep);
  }
  
  return groups;
}
