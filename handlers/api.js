/**
 * API artifact handlers.
 *
 * These four tools used to return strings such as
 * `📄 OpenAPI Spec (Mock): Generated spec for X in yaml format.` without reading a single
 * byte — the same class of fabrication the security handlers were rewritten to remove.
 *
 * They are now model-backed generators that read the real input (the API source directory,
 * the spec file, the database schema), write the artifact to a real path, and back up any
 * file they overwrite. A model answer with no fenced block is an error, not an empty file.
 */
import path from 'node:path';
import { ok, fail, requireString, optionalString, readTarget, writeArtifact, extractFence, ask } from './_util.js';
import { collectFiles } from '../security/scanner.js';

const MAX_SOURCE_CHARS = 24000;

function packFiles(files, budget = MAX_SOURCE_CHARS) {
  let text = '';
  const used = [];
  for (const file of files) {
    const chunk = `\n// === FILE: ${file.path} ===\n${file.content}`;
    if (text.length + chunk.length > budget) continue;
    text += chunk;
    used.push(file.path);
  }
  return { text, used };
}

export const apiHandlers = {
  openapi_spec: async (args = {}) => {
    const codePath = requireString(args, 'codePath', 'codePath');
    if (!codePath.ok) return codePath.result;
    const outputFormat = optionalString(args, 'outputFormat', 'yaml').toLowerCase();
    const version = optionalString(args, 'version', '3.0');

    let collected;
    try {
      collected = await collectFiles(codePath.value);
    } catch (error) {
      return fail(`❌ Cannot read "${codePath.value}": ${error.message}`);
    }
    if (collected.files.length === 0) {
      return fail(`❌ No readable source files at ${codePath.value}. Nothing was analysed, so no spec was produced.`);
    }

    const packed = packFiles(collected.files);
    const answer = await ask(
      `Derive an OpenAPI ${version} document (${outputFormat}) from this source code.

Rules:
- Only document routes that actually appear in the code. Do not invent endpoints, parameters or schemas.
- Where a response shape cannot be inferred, use a generic object schema and add a comment in the description.
- Include a servers entry pointing at http://localhost:3000 and note it must be changed.

Return ONLY one fenced code block containing the complete document.

Source files read (${packed.used.length}): ${packed.used.join(', ')}
\`\`\`
${packed.text}
\`\`\``,
      'OpenAPI generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const spec = extractFence(answer.text);
    if (spec === null) return fail('⚠️ The model returned no fenced code block, so no spec file was written.');

    const outPath = optionalString(args, 'outputPath') || `openapi.${outputFormat === 'json' ? 'json' : 'yaml'}`;
    const written = await writeArtifact(outPath, spec, optionalString(args, 'projectPath', '') || process.cwd());
    if (!written.ok) return fail(`❌ Spec generated but could not be written: ${written.error}`);

    return ok(
      `📄 **OpenAPI ${version} spec generated** (${outputFormat})\n\n` +
        `Source: ${codePath.value} — ${collected.files.length} file(s) read, ${packed.used.length} included in the prompt\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n` +
        `${spec}`
    );
  },

  api_client_generator: async (args = {}) => {
    const openapiSpec = requireString(args, 'openapiSpec', 'openapiSpec');
    if (!openapiSpec.ok) return openapiSpec.result;
    const targetLanguage = optionalString(args, 'targetLanguage', 'typescript').toLowerCase();
    const clientType = optionalString(args, 'clientType', 'fetch').toLowerCase();

    const read = await readTarget(openapiSpec.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read the OpenAPI spec ${openapiSpec.value}: ${read.error}`);

    const answer = await ask(
      `Generate a ${targetLanguage} API client (style: ${clientType}) from this OpenAPI document.

Rules:
- One typed function per operationId/path in the spec. No invented endpoints.
- ${clientType === 'axios' ? 'Use axios.' : clientType === 'fetch' ? 'Use the platform fetch API, no dependencies.' : `Use ${clientType}.`}
- Include request/response types, a base-URL parameter and error handling that surfaces status + body.
- Return ONLY one fenced code block with the complete client file.

\`\`\`
${read.content.slice(0, 30000)}
\`\`\``,
      'API client generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const client = extractFence(answer.text);
    if (client === null) return fail('⚠️ The model returned no fenced code block, so no client file was written.');

    const ext = { typescript: '.ts', python: '.py', go: '.go', rust: '.rs', java: '.java' }[targetLanguage] || '.ts';
    const outPath =
      optionalString(args, 'outputPath') || path.join('clients', `${path.basename(openapiSpec.value, path.extname(openapiSpec.value))}-client${ext}`);
    const written = await writeArtifact(outPath, client, optionalString(args, 'projectPath', '') || process.cwd());
    if (!written.ok) return fail(`❌ Client generated but could not be written: ${written.error}`);

    return ok(
      `💻 **API client generated** (${targetLanguage}, ${clientType})\n\n` +
        `Spec: ${openapiSpec.value} (${read.content.length} chars read)\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n${client}`
    );
  },

  graphql_schema: async (args = {}) => {
    const databaseSchema = requireString(args, 'databaseSchema', 'databaseSchema');
    if (!databaseSchema.ok) return databaseSchema.result;
    const useCase = optionalString(args, 'useCase', 'rest_to_graphql');

    const read = await readTarget(databaseSchema.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read the database schema ${databaseSchema.value}: ${read.error}`);

    const answer = await ask(
      `Design a GraphQL SDL schema from this database schema (use case: ${useCase}).

Rules:
- One GraphQL type per, and only per, table/model present in the source.
- Map primary/foreign keys to relationships; mark required columns non-nullable only when the DB says so.
- Add Query fields for single fetch and a connection-style list, plus Mutation inputs for create/update.
- Flag in a comment any table that should NOT be exposed.
- Return ONLY one fenced code block containing the SDL.

\`\`\`
${read.content.slice(0, 30000)}
\`\`\``,
      'GraphQL schema generation'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    const sdl = extractFence(answer.text);
    if (sdl === null) return fail('⚠️ The model returned no fenced code block, so no schema file was written.');

    const outPath =
      optionalString(args, 'outputPath') || `${path.basename(databaseSchema.value, path.extname(databaseSchema.value))}.graphql`;
    const written = await writeArtifact(outPath, sdl, optionalString(args, 'projectPath', '') || process.cwd());
    if (!written.ok) return fail(`❌ Schema generated but could not be written: ${written.error}`);

    return ok(
      `🕸️ **GraphQL schema generated** (${useCase})\n\nDatabase schema read: ${databaseSchema.value}\n` +
        `Written: ${written.path}${written.backup ? `\nPrevious version kept at: ${written.backup}` : ''}\n\n${sdl}`
    );
  },

  api_migration: async (args = {}) => {
    const openapiSpec = requireString(args, 'openapiSpec', 'openapiSpec');
    if (!openapiSpec.ok) return openapiSpec.result;
    const migrationStrategy = optionalString(args, 'migrationStrategy', 'incremental');

    const read = await readTarget(openapiSpec.value, args.projectPath);
    if (!read.ok) return fail(`❌ Cannot read the API spec ${openapiSpec.value}: ${read.error}`);

    const answer = await ask(
      `Plan a migration of this REST API to GraphQL using the "${migrationStrategy}" strategy.

Use only the operations present in the spec below. Provide:
1. Operation-by-operation mapping table (REST endpoint → GraphQL field), marking any REST-only behaviour that has no clean GraphQL equivalent.
2. Phased rollout with what ships at the end of each phase and how clients stay working.
3. Dual-running strategy and when to retire the REST endpoints.
4. Risks, plus how to verify parity between the two APIs.

Do not claim any endpoint exists that is not in the spec.`,
      'API migration plan'
    );

    if (!answer.ok) return fail(`❌ ${answer.error}`);

    return ok(
      `🔄 **API migration plan** (${migrationStrategy})\n\nSpec read: ${openapiSpec.value} (${read.content.length} chars)\n\n` +
        `${answer.text}\n\n_This is a plan only: no code was generated or modified._`
    );
  },
};
