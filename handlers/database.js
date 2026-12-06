/**
 * Database tooling.
 *
 * These four tools (analyze_query, explain_schema, suggest_indexes, review_migration) were
 * declared in tools/database.js with no implementation, so they always failed with
 * `Error: Unknown tool`.
 *
 * Every handler reads the real file/schema the caller points at, runs deterministic
 * pattern checks over it, and then asks the model for the parts that need judgement.
 * The deterministic findings are labelled as such so nobody mistakes model prose for a
 * measurement.
 */
import path from 'node:path';
import { ok, fail, requireString, optionalString, readTarget, ask } from './_util.js';

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** Deterministic SQL smells. Cheap, explainable, and no model involved. */
function staticQueryFindings(query) {
  const findings = [];
  const q = query.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const upper = q.toUpperCase();

  if (/SELECT\s+\*/i.test(q)) {
    findings.push({ severity: 'medium', message: 'SELECT * returns every column: it breaks when the schema changes and blocks index-only scans.' });
  }
  if (/^\s*(UPDATE|DELETE)\b/i.test(q) && !/\bWHERE\b/i.test(q)) {
    findings.push({ severity: 'critical', message: 'UPDATE/DELETE without a WHERE clause rewrites the whole table.' });
  }
  if (/LIKE\s+'%/i.test(q)) {
    findings.push({ severity: 'high', message: "A leading-wildcard LIKE ('%...') cannot use a B-tree index." });
  }
  if (/^\s*SELECT\b/i.test(q) && !/\bLIMIT\b/i.test(q) && !/\bTOP\s+\d+/i.test(q) && !/\bFETCH\s+FIRST\b/i.test(q)) {
    findings.push({ severity: 'medium', message: 'SELECT without LIMIT/TOP/FETCH returns an unbounded row set.' });
  }
  if (/\bNOT\s+IN\s*\(/i.test(q)) {
    findings.push({ severity: 'medium', message: 'NOT IN with a subquery is NULL-sensitive and can be rewritten as NOT EXISTS.' });
  }
  if (/\b(LOWER|UPPER|DATE|CAST)\s*\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\)/i.test(q)) {
    findings.push({ severity: 'medium', message: 'A function wrapped around a column (LOWER/DATE/CAST) prevents ordinary index use.' });
  }
  if (/\bOR\b/i.test(upper) && /\bWHERE\b/i.test(upper)) {
    findings.push({ severity: 'low', message: 'OR predicates are often better served by UNION ALL of two indexed branches.' });
  }
  if (/\bSELECT\b[\s\S]*\bSELECT\b/i.test(q) && /\bIN\s*\(\s*SELECT/i.test(q)) {
    findings.push({ severity: 'low', message: 'IN (subquery) may be rewritten as a JOIN to help the planner.' });
  }
  return findings;
}

function formatFindings(findings) {
  if (findings.length === 0) return '• No deterministic issues detected by the pattern checks.';
  return [...findings]
    .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
    .map((f) => `• [${f.severity.toUpperCase()}] ${f.message}`)
    .join('\n');
}

/** Extract table/column names from a SQL/Prisma schema so index advice is grounded. */
function parseSchemaTables(text) {
  const tables = [];
  const sqlCreate = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`\[]?([\w.]+)["'`\]]?\s*\(([\s\S]*?)\)\s*;/gi;
  let match;
  while ((match = sqlCreate.exec(text)) !== null) {
    const columns = match[2]
      .split('\n')
      .map((line) => line.trim().split(/[\s(,]/)[0].replace(/["'`]/g, ''))
      .filter((name) => name && !/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|KEY)$/i.test(name));
    tables.push({ name: match[1], columns });
  }

  const prismaModel = /model\s+(\w+)\s*\{([\s\S]*?)\}/g;
  while ((match = prismaModel.exec(text)) !== null) {
    const columns = match[2]
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0])
      .filter((name) => name && !name.startsWith('//') && !name.startsWith('@@'));
    tables.push({ name: match[1], columns });
  }

  return tables;
}

const MIGRATION_RISKS = [
  { re: /DROP\s+TABLE/i, severity: 'critical', message: 'DROP TABLE destroys data and cannot be rolled back on most engines.' },
  { re: /DROP\s+COLUMN/i, severity: 'critical', message: 'DROP COLUMN destroys data; old application instances will also break.' },
  { re: /ALTER\s+COLUMN[\s\S]{0,80}(TYPE|SET\s+DATA\s+TYPE)/i, severity: 'high', message: 'A column type change can rewrite the table and break readers.' },
  { re: /ADD\s+COLUMN[\s\S]{0,80}NOT\s+NULL(?![\s\S]{0,40}DEFAULT)/i, severity: 'high', message: 'Adding a NOT NULL column without a DEFAULT fails on a non-empty table.' },
  { re: /RENAME\s+(TABLE|COLUMN)/i, severity: 'high', message: 'A rename breaks every running instance that still uses the old name.' },
  { re: /CREATE\s+(UNIQUE\s+)?INDEX(?!\s+CONCURRENTLY)/i, severity: 'medium', message: 'Non-concurrent index creation locks writes for the duration of the build.' },
  { re: /TRUNCATE/i, severity: 'critical', message: 'TRUNCATE removes every row immediately.' },
  { re: /UPDATE\s+[\w."']+\s+SET(?![^;]*\bWHERE\b)/i, severity: 'critical', message: 'A data-migration UPDATE without WHERE touches every row.' },
  { re: /SET\s+NOT\s+NULL/i, severity: 'medium', message: 'SET NOT NULL requires a full table scan and fails on existing NULLs.' },
];

export const databaseHandlers = {
  analyze_query: async (args = {}) => {
    const query = requireString(args, 'query');
    if (!query.ok) return query.result;
    const dbType = optionalString(args, 'dbType', 'postgres');

    const findings = staticQueryFindings(query.value);

    const answer = await ask(
      `Analyze this ${dbType} query for performance and correctness. Refer only to the SQL below and assume nothing about indexes that are not stated.

Query:
\`\`\`sql
${query.value}
\`\`\`

Explain: likely execution plan shape, the indexes it would benefit from, and the rewrites you would make. Keep it under 30 lines.`,
      'Query analysis'
    );

    return ok(
      `🧮 **SQL query analysis** (${dbType})\n\n` +
        `Query:\n\`\`\`sql\n${query.value}\n\`\`\`\n\n` +
        `**Deterministic pattern checks (measured on the text)**\n${formatFindings(findings)}\n\n` +
        (answer.ok
          ? `**Model analysis**\n${answer.text}\n\n_No EXPLAIN was executed: this is a static analysis of the query text._`
          : `⚠️ ${answer.error}`)
    );
  },

  explain_schema: async (args = {}) => {
    const schemaFile = requireString(args, 'schemaFile');
    if (!schemaFile.ok) return schemaFile.result;
    const outputFormat = optionalString(args, 'outputFormat', 'markdown').toLowerCase();

    const read = await readTarget(schemaFile.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read schema file ${schemaFile.value}: ${read.error}`);

    const tables = parseSchemaTables(read.content);

    const formatInstruction =
      outputFormat === 'plantuml'
        ? 'Output a PlantUML ER diagram (entity blocks and relationships).'
        : outputFormat === 'json'
          ? 'Output a JSON object with {tables:[{name, columns, notes}], relationships:[...]}.'
          : 'Output Markdown with a table-by-table description followed by a Mermaid erDiagram block.';

    const answer = await ask(
      `Document this database schema. ${formatInstruction}

Base it strictly on the schema text below. Do not invent tables or columns.

\`\`\`
${read.content.slice(0, 20000)}
\`\`\``,
      'Schema documentation'
    );

    return ok(
      `🗄️ **Schema documentation** (${outputFormat})\n\nFile: ${schemaFile.value}\n` +
        `Tables parsed from the file: ${tables.length}${tables.length ? ` (${tables.map((t) => t.name).join(', ')})` : ''}\n\n` +
        (answer.ok ? answer.text : `⚠️ ${answer.error}`)
    );
  },

  suggest_indexes: async (args = {}) => {
    const schemaFile = requireString(args, 'schemaFile');
    if (!schemaFile.ok) return schemaFile.result;
    const dbType = optionalString(args, 'dbType', 'postgres');
    const queryPatterns = optionalString(args, 'queryPatterns', '');

    const read = await readTarget(schemaFile.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read schema file ${schemaFile.value}: ${read.error}`);

    const tables = parseSchemaTables(read.content);
    const hasIndexStatements = /CREATE\s+(UNIQUE\s+)?INDEX/i.test(read.content);
    const primaryKeys = tables.map((t) => {
      const names = t.columns.filter(Boolean).map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (names.length === 0) return { table: t.name, pk: null };
      try {
        const pkMatch = new RegExp(`PRIMARY\\s+KEY[\\s\\S]{0,120}?\\b(${names.join('|')})\\b`, 'i').exec(read.content);
        return { table: t.name, pk: pkMatch ? pkMatch[1] : null };
      } catch {
        return { table: t.name, pk: null };
      }
    });

    const answer = await ask(
      `Suggest indexes for this ${dbType} schema. For each suggestion give: the exact CREATE INDEX statement, the table, the columns, and the query shape that justifies it.

Rules:
- Only suggest indexes justified by the schema and the query patterns below.
- Say explicitly which tables have no evidence for an extra index.
- Mention write-amplification cost for each suggestion.

Tables found: ${tables.map((t) => `${t.name}(${t.columns.slice(0, 12).join(', ')})`).join('; ') || '(none parsed)'}
Schema already declares CREATE INDEX statements: ${hasIndexStatements ? 'yes' : 'no'}

Known query patterns (may be empty):
${queryPatterns || '(none supplied)'}

Schema:
\`\`\`
${read.content.slice(0, 15000)}
\`\`\``,
      'Index suggestion'
    );

    return ok(
      `📇 **Index suggestions** (${dbType})\n\nSchema: ${schemaFile.value}\nTables parsed: ${tables.length}\n` +
        `Existing CREATE INDEX statements in the schema: ${hasIndexStatements ? 'yes' : 'no'}\n` +
        `Primary keys found: ${primaryKeys.filter((p) => p.pk).map((p) => `${p.table}.${p.pk}`).join(', ') || '(none parsed)'}\n\n` +
        (answer.ok ? answer.text : `⚠️ ${answer.error}`)
    );
  },

  review_migration: async (args = {}) => {
    const migrationFile = requireString(args, 'migrationFile');
    if (!migrationFile.ok) return migrationFile.result;
    const dbType = optionalString(args, 'dbType', 'postgres');
    const context = optionalString(args, 'context', '');

    const read = await readTarget(migrationFile.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read migration file ${migrationFile.value}: ${read.error}`);

    const risks = MIGRATION_RISKS.filter((r) => r.re.test(read.content)).map((r) => ({
      severity: r.severity,
      message: r.message,
    }));
    const isDownMigration = /\/\/\s*down|--\s*down|exports\.down|def\s+down/i.test(read.content);

    const answer = await ask(
      `Review this ${dbType} migration for safety and best practice.

Report: (1) locking / downtime risk, (2) data-loss risk, (3) whether it is reversible, (4) a safer step-by-step version if the risky statement is avoidable, (5) anything that must be coordinated with application deploys.

${context ? `Previous migration context: ${context}\n` : ''}
Migration:
\`\`\`
${read.content.slice(0, 20000)}
\`\`\``,
      'Migration review'
    );

    return ok(
      `🧱 **Migration review** (${dbType})\n\nFile: ${migrationFile.value}\n` +
        `Contains a down/rollback section: ${isDownMigration ? 'yes' : 'no'}\n\n` +
        `**Deterministic risk scan**\n${formatFindings(risks)}\n\n` +
        (answer.ok ? `**Model review**\n${answer.text}` : `⚠️ ${answer.error}`) +
        `\n\n_Static review only: the migration was not executed against a database._`
    );
  },
};
