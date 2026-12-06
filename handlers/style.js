/**
 * `analyze_style` handler — prints the measured style profile plus the evidence
 * behind every value, so the numbers can be checked instead of trusted.
 *
 * Never rejects: a handler failure is returned as an isError result.
 */
import fs from 'node:fs';
import { getWorkspaceRoot } from '../helpers/index.js';
import { getStyleProfileSync, stylePromptSection } from '../memory/style-profile.js';

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function percent(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}

function indentValue(indent) {
  if (!indent || indent.style === null) return 'unknown';
  return indent.style === 'tab' ? 'tabs' : `${indent.width}-space`;
}

function renderValues(profile) {
  const lines = ['Values (each with the sample size it came from):'];

  lines.push(`- Indent: ${indentValue(profile.indent)} (${profile.indent.samples} indented line(s))`);
  lines.push(
    profile.quotes.style === null
      ? '- Quotes: unknown (no string literal found)'
      : `- Quotes: ${profile.quotes.style} (${profile.quotes.samples} string literal(s); `
        + `${profile.quotes.single} single, ${profile.quotes.double} double, ${profile.quotes.template} template excluded)`
  );
  lines.push(
    profile.semicolons.required === null
      ? '- Semicolons: unknown (no statement line found)'
      : `- Semicolons: ${profile.semicolons.required ? 'required' : 'omitted'} `
        + `(${percent(profile.semicolons.ratio)} of ${profile.semicolons.samples} statement line(s) end with ";")`
  );
  lines.push(
    profile.moduleSystem.style === null
      ? '- Module system: unknown (no import/export/require found)'
      : `- Module system: ${profile.moduleSystem.style} (${profile.moduleSystem.esmDeclarations} import/export vs `
        + `${profile.moduleSystem.cjsDeclarations} require/module.exports)`
  );

  const naming = profile.naming || {};
  const namingParts = [];
  for (const kind of ['functions', 'variables', 'classes']) {
    const field = naming[kind];
    if (!field) continue;
    namingParts.push(
      field.case === null
        ? `${kind}: no case signal`
        : `${kind}: ${field.case} (${field.counts[field.case]}/${field.samples} name(s))`
    );
  }
  lines.push(`- Naming: ${namingParts.join(', ')}`);

  lines.push(
    profile.maxLineWidth.p95 === null
      ? '- Line width: unknown (no lines measured)'
      : `- Line width: p95 ${profile.maxLineWidth.p95} char(s), longest ${profile.maxLineWidth.max} `
        + `(${profile.maxLineWidth.samples} line(s))`
  );
  lines.push(
    profile.trailingNewline.value === null
      ? '- Trailing newline: unknown (no file read)'
      : `- Trailing newline: ${profile.trailingNewline.value ? 'yes' : 'no'} `
        + `(${profile.trailingNewline.withNewline}/${profile.trailingNewline.samples} file(s))`
  );
  lines.push(`- Test framework: ${profile.testFramework.name} (${profile.testFramework.samples} signal(s))`);
  lines.push(
    profile.importOrder.style === null
      ? '- Import order: unknown (no file has two or more leading imports)'
      : `- Import order: ${profile.importOrder.style} (${Math.round(profile.importOrder.confidence * 100)}% of `
        + `${profile.importOrder.samples} file(s) with import blocks)`
  );

  return lines.join('\n');
}

function renderEvidence(evidence) {
  const lines = ['Evidence:'];
  for (const [field, text] of Object.entries(evidence || {})) {
    lines.push(`- ${field}: ${text}`);
  }
  return lines.join('\n');
}

export const styleHandlers = {
  analyze_style: async (args = {}) => {
    try {
      const requested = typeof args?.projectPath === 'string' && args.projectPath.trim() !== ''
        ? args.projectPath.trim()
        : '';
      const root = getWorkspaceRoot(requested || undefined);

      if (!fs.existsSync(root)) {
        return fail(`❌ analyze_style: "${root}" does not exist, so nothing can be measured.`);
      }

      const result = getStyleProfileSync(root, { refresh: args?.refresh === true });
      const { profile } = result;

      if (result.filesAnalyzed === 0) {
        return fail(
          `⚠️ analyze_style: no source files were found under ${root}, so NO conventions were measured.\n` +
          'Nothing is reported as a value here because there is no evidence for one — only text source files ' +
          '(.js, .mjs, .ts, .py, .php, …) outside node_modules/.git/dist/build are read.\n' +
          `Cache: ${result.fromCache ? 'used' : 'not used'}`
        );
      }

      const header =
        `🧭 Measured coding conventions — ${root}\n` +
        `Confidence: ${profile.confidence} · ${result.filesAnalyzed} source file(s) read · ` +
        `cache: ${result.fromCache ? 'used' : 'written'}`;

      const body = [
        header,
        '',
        renderValues(profile),
        '',
        renderEvidence(result.evidence),
        '',
        'Measured, not learned: every value is a count over files that were really read.',
        result.cachePath ? `Cache file: ${result.cachePath}` : '',
        '',
        'Prompt block injected into the coder agent:',
        stylePromptSection(result),
        '',
        'Notes / limits:',
        ...(result.notes || []).map((note) => `- ${note}`),
      ].filter((line) => line !== null && line !== undefined).join('\n');

      return ok(body);
    } catch (error) {
      return fail(`❌ analyze_style failed: ${error.message}`);
    }
  },
};
