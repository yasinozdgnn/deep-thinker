/**
 * Code analysis / rewrite handlers.
 *
 * The old contract let `extractCodeFromResponse` fall back to the WHOLE prose answer,
 * so a chatty reply overwrote the real source file. It now returns null when there is
 * no fenced block: every write path below refuses to touch the file and says so, and
 * whenever a write does happen a `<file>.bak` copy is made first.
 */
import fs from 'node:fs/promises';
import {
  callAI,
  extractCodeFromResponse,
  readFileContent,
  writeFileContent,
  searchFiles,
  validateFilePath,
  resolveSafePath,
  getWorkspaceRoot,
} from '../helpers/index.js';

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * Validate the target file once and read it.
 * @returns {{ok:true, root:string, resolved:string, code:string}|{ok:false, result:object}}
 */
async function loadTarget(args = {}, argName = 'filePath') {
  const filePath = args[argName];
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, result: fail(`❌ Error: '${argName}' is required.`) };
  }
  const root = getWorkspaceRoot(args.projectPath || args.rootPath);

  const validation = validateFilePath(filePath, { root });
  if (!validation.valid) return { ok: false, result: validation.error };

  try {
    const code = await readFileContent(filePath, { root });
    return { ok: true, root, resolved: validation.path, code };
  } catch (error) {
    return { ok: false, result: fail(`❌ Could not read ${filePath}: ${error.message}`) };
  }
}

/**
 * Write the rewritten source, keeping a .bak of the previous bytes.
 * @returns {{ok:true, backup:string|null}|{ok:false, error:string}}
 */
async function writeWithBackup(filePath, resolved, content, root) {
  let backup = null;
  try {
    backup = `${resolved}.bak`;
    await fs.copyFile(resolved, backup);
  } catch (error) {
    // A backup we cannot create is a reason not to overwrite the only copy.
    return { ok: false, error: `could not create backup ${resolved}.bak: ${error.message}` };
  }
  try {
    await writeFileContent(filePath, content, { root });
    return { ok: true, backup };
  } catch (error) {
    return { ok: false, error: `write failed: ${error.message}` };
  }
}

function noCodeBlock(label, analysis) {
  return fail(
    `⚠️ ${label}: the model returned no fenced code block, so the file was NOT modified.\n\n` +
      `Nothing was written — re-run with a clearer instruction if you want a rewrite.\n\n` +
      `--- Model answer ---\n${analysis}`
  );
}

export const codeAnalysisHandlers = {
  refactor_code: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    const { resolved, code, root } = target;
    if (typeof args.instructions !== 'string' || args.instructions.trim() === '') {
      return fail("❌ Error: 'instructions' is required and must be a non-empty string.");
    }

    let result;
    try {
      result = await callAI(
        `Refactor this code: ${args.instructions}\n\nCode:\n\`\`\`\n${code}\n\`\`\`\n\nReturn the complete refactored file inside a single fenced code block.`
      );
    } catch (error) {
      return fail(`❌ Refactor model call failed, file NOT modified: ${error.message}`);
    }

    const newCode = extractCodeFromResponse(result);
    if (newCode === null) return noCodeBlock('Refactor aborted', result);
    if (newCode.trim() === code.trim()) {
      return ok(`ℹ️ Refactored: ${args.filePath} — the model returned identical code, so nothing was written.`);
    }

    const written = await writeWithBackup(args.filePath, resolved, newCode, root);
    if (!written.ok) return fail(`❌ Refactor NOT saved: ${written.error}`);

    return ok(
      `[Deep Thinking]\n\nRefactored: ${args.filePath}\nBackup: ${written.backup}\n\n${result}`
    );
  },

  explain_code: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    try {
      const result = await callAI(`Explain this code in detail:\n\`\`\`\n${target.code}\n\`\`\``);
      return ok(`[Deep Thinking]\n\n${result}`);
    } catch (error) {
      return fail(`❌ Explanation failed: ${error.message}`);
    }
  },

  add_comments: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    const { resolved, code, root } = target;

    let result;
    try {
      result = await callAI(
        `Add inline comments to this code explaining what each part does:\n\`\`\`\n${code}\n\`\`\`\n\nReturn the complete commented file inside a single fenced code block.`
      );
    } catch (error) {
      return fail(`❌ Comment model call failed, file NOT modified: ${error.message}`);
    }

    const newCode = extractCodeFromResponse(result);
    if (newCode === null) return noCodeBlock('Commenting aborted', result);
    if (newCode.trim() === code.trim()) {
      return ok(`ℹ️ Comments added: ${args.filePath} — output was identical, nothing was written.`);
    }

    const written = await writeWithBackup(args.filePath, resolved, newCode, root);
    if (!written.ok) return fail(`❌ Comments NOT saved: ${written.error}`);

    return ok(`[Deep Thinking]\n\nComments added: ${args.filePath}\nBackup: ${written.backup}`);
  },

  find_bugs: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    const { resolved, code, root } = target;
    const autoFix = args.autoFix !== false;

    const prompt = autoFix
      ? `Analyze this code for bugs and issues. Then FIX all bugs and return the corrected code.

IMPORTANT: Return your response in this format:
1. First, list all bugs found with explanations
2. Then provide the COMPLETE fixed code in a code block

Code:
\`\`\`
${code}
\`\`\``
      : `Analyze this code for bugs, issues, and potential problems. List all findings with severity levels (Critical/High/Medium/Low).

Code:
\`\`\`
${code}
\`\`\``;

    let result;
    try {
      result = await callAI(prompt);
    } catch (error) {
      return fail(`❌ Bug analysis model call failed, file NOT modified: ${error.message}`);
    }

    if (autoFix) {
      const fixedCode = extractCodeFromResponse(result);
      if (fixedCode === null) {
        return fail(
          `⚠️ find_bugs: the model returned an analysis but no fenced code block, so the file was NOT modified.\n\n` +
            `--- Model answer ---\n${result}`
        );
      }
      if (fixedCode.trim() !== code.trim()) {
        const written = await writeWithBackup(args.filePath, resolved, fixedCode, root);
        if (!written.ok) return fail(`❌ Fix NOT saved: ${written.error}`);
        return ok(
          `[Deep Thinking - Bug Analysis & Auto-Fix]\n\n${result}\n\n✅ File updated: ${args.filePath}\nBackup: ${written.backup}`
        );
      }
      return ok(`[Deep Thinking - Bug Analysis]\n\n${result}\n\nℹ️ No changes needed — the model returned identical code, so the file was left untouched.`);
    }

    return ok(`[Deep Thinking - Bug Analysis]\n\n${result}\n\n_autoFix was false: analysis only, the file was not modified._`);
  },

  fix_bugs: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    const { resolved, code, root } = target;
    const specificBug = typeof args.specificBug === 'string' ? args.specificBug.trim() : '';

    const prompt = specificBug
      ? `Fix this specific bug in the code: "${specificBug}"

Return your response in this format:
1. Explain the bug and why it causes issues
2. Explain the fix
3. Provide the COMPLETE fixed code in a code block

Code:
\`\`\`
${code}
\`\`\``
      : `Analyze this code for ALL bugs and issues, then fix them.

Return your response in this format:
1. List all bugs found with explanations
2. Provide the COMPLETE fixed code in a code block (with ALL fixes applied)

Code:
\`\`\`
${code}
\`\`\``;

    let result;
    try {
      result = await callAI(prompt);
    } catch (error) {
      return fail(`❌ Bug-fix model call failed, file NOT modified: ${error.message}`);
    }

    const fixedCode = extractCodeFromResponse(result);
    if (fixedCode === null) return noCodeBlock('Bug fix aborted', result);

    if (fixedCode.trim() === code.trim()) {
      return ok(`[Deep Thinking - Bug Fix]\n\n${result}\n\nℹ️ No changes detected — the file was NOT modified.`);
    }

    const written = await writeWithBackup(args.filePath, resolved, fixedCode, root);
    if (!written.ok) return fail(`❌ Bug fix NOT saved: ${written.error}`);

    return ok(`[Deep Thinking - Bug Fix Applied]\n\n${result}\n\n✅ File saved: ${args.filePath}\nBackup: ${written.backup}`);
  },

  optimize_code: async (args = {}) => {
    const target = await loadTarget(args);
    if (!target.ok) return target.result;

    const { resolved, code, root } = target;

    let result;
    try {
      result = await callAI(
        `Analyze this code for performance issues. Then APPLY all optimizations and return the optimized code.

IMPORTANT: Return your response in this format:
1. First, list all performance issues with explanations
2. Then provide the COMPLETE optimized code in a code block

Code:
\`\`\`
${code}
\`\`\``
      );
    } catch (error) {
      return fail(`❌ Optimization model call failed, file NOT modified: ${error.message}`);
    }

    const optimizedCode = extractCodeFromResponse(result);
    if (optimizedCode === null) return noCodeBlock('Optimization aborted', result);

    if (optimizedCode.trim() === code.trim()) {
      return ok(`[Deep Thinking - Performance Optimization]\n\n${result}\n\nℹ️ The model returned identical code — the file was NOT modified.`);
    }

    const written = await writeWithBackup(args.filePath, resolved, optimizedCode, root);
    if (!written.ok) return fail(`❌ Optimization NOT saved: ${written.error}`);

    return ok(
      `[Deep Thinking - Performance Optimization]\n\n${result}\n\n✅ File updated: ${args.filePath}\nBackup: ${written.backup}`
    );
  },

  find_references: async (args = {}) => {
    const dirPath = args.dirPath || args.directoryPath || '.';
    const symbol = args.symbol;

    if (!symbol || typeof symbol !== 'string') {
      return fail("❌ Error: 'symbol' is required.");
    }

    const root = getWorkspaceRoot(args.projectPath || args.rootPath);
    const resolved = resolveSafePath(dirPath, { root });
    if (!resolved.ok) return fail(`❌ Refusing to search ${dirPath}: ${resolved.reason}`);

    try {
      await fs.stat(resolved.path);
    } catch (error) {
      return fail(`❌ Directory not available for ${dirPath}: ${error.message}`);
    }

    let results;
    try {
      // Escape the symbol so a name like `$foo(` cannot become an invalid/odd regex.
      const pattern = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      results = await searchFiles(resolved.path, pattern, 'js,ts,jsx,tsx,mjs,cjs,py,java,cs', { root });
    } catch (error) {
      return fail(`❌ Reference search failed: ${error.message}`);
    }

    if (results.length === 0) {
      return ok(`No references to "${symbol}" found in ${dirPath}.`);
    }

    const output = results.map((r) => `${r.file}:${r.line} - ${r.content}`).join('\n');
    return ok(`${results.length} reference(s) to "${symbol}" in ${dirPath}:\n\n${output}`);
  },
};
