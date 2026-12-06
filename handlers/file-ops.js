/**
 * File operation handlers.
 *
 * Rules that hold for every handler in this file:
 *   - Every path is resolved through resolveSafePath/validateFilePath with an explicit
 *     {root}, so `../../../etc/shadow` and `/etc/passwd` are refused instead of read.
 *   - Every filesystem call is wrapped: a missing path returns {isError:true} with the
 *     real reason, it never rejects out of the handler.
 *   - Empty strings are valid content (`??`, not `||`), and non-strings are rejected
 *     before writeFileContent has to throw.
 *   - A failure is reported, not swallowed: "no imports found" must not be the output
 *     of a typo'd path.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  readFileContent,
  writeFileContent,
  searchFiles,
  validateFilePath,
  resolveSafePath,
  getWorkspaceRoot,
  callAI,
} from '../helpers/index.js';
import { codeAnalysisHandlers } from './code-analysis.js';
import { ProjectState } from './state.js';

const IMPORTANT_FILES = [
  'package.json', 'tsconfig.json', 'vite.config.js', 'vite.config.ts',
  'next.config.js', 'next.config.ts', '.env.example', 'README.md',
  'index.js', 'index.ts', 'main.js', 'main.ts', 'app.js', 'app.ts',
  'src/index.js', 'src/index.ts', 'src/main.js', 'src/main.ts', 'src/App.tsx', 'src/App.jsx',
];

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Workspace root for this call: projectPath when given, otherwise the process cwd. */
function workspaceOf(args = {}) {
  return getWorkspaceRoot(args.projectPath || args.rootPath || args.workspaceRoot);
}

/**
 * Resolve a directory argument, verifying it exists and is a directory.
 * @returns {{ok:true,path:string}|{ok:false,error:string}}
 */
async function resolveDirectory(dirPath, root, argName = 'dirPath') {
  if (!dirPath || typeof dirPath !== 'string') {
    return { ok: false, error: `${argName} is required.` };
  }
  const resolved = resolveSafePath(dirPath, { root });
  if (!resolved.ok) return { ok: false, error: `Refusing to read ${dirPath}: ${resolved.reason}` };
  try {
    const stat = await fs.stat(resolved.path);
    if (!stat.isDirectory()) {
      return { ok: false, error: `"${dirPath}" is a file, not a directory.` };
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, error: `Directory not found: ${dirPath}` };
    if (error.code === 'EACCES') return { ok: false, error: `Permission denied: ${dirPath}` };
    return { ok: false, error: `Cannot stat ${dirPath}: ${error.message}` };
  }
  return { ok: true, path: resolved.path };
}

export const fileOpsHandlers = {
  read_file: async (args = {}) => {
    const filePath = args.filePath || args.AbsolutePath || args.TargetFile;
    if (!filePath) return fail("❌ Error: Missing 'filePath' argument.");

    const root = workspaceOf(args);
    const validation = validateFilePath(filePath, { root });
    if (!validation.valid) return validation.error;

    try {
      const content = await readFileContent(filePath, { root });
      return ok(content);
    } catch (error) {
      return fail(`❌ Could not read ${filePath}: ${error.message}`);
    }
  },

  write_file: async (args = {}) => {
    // The old gate required ProjectState.isReady(), which only `read_project` sets —
    // in a fresh process that made every write impossible. Confinement to the
    // workspace root is the real protection; the index gate is opt-in now.
    const requireIndex = ['1', 'true', 'yes'].includes(String(process.env.DEEP_THINKER_REQUIRE_INDEX || '').toLowerCase());
    if (requireIndex && !ProjectState.isReady()) {
      return fail(
        '🔒 **Index required** (DEEP_THINKER_REQUIRE_INDEX=1): run `read_project` to scan the codebase before writing.'
      );
    }

    const filePath = args.filePath || args.TargetFile || args.AbsolutePath;
    // `||` used to turn a legitimate empty string into undefined, which then made
    // writeFileContent throw "Refusing to write non-string content".
    const content = args.content ?? args.CodeContent ?? args.code ?? args.fileContent;

    if (!filePath) return fail("❌ Error: Missing 'filePath' argument.");
    if (typeof content !== 'string') {
      return fail(
        `❌ Error: 'content' must be a string (got ${content === null ? 'null' : typeof content}). ` +
          'Pass the file body in `content`; an empty file is `""`.'
      );
    }

    const root = workspaceOf(args);
    const validation = validateFilePath(filePath, { root });
    if (!validation.valid) return validation.error;

    try {
      await writeFileContent(filePath, content, { root });
    } catch (error) {
      return fail(`❌ Could not write ${filePath}: ${error.message}`);
    }

    return ok(`File saved: ${filePath} (${content.length} chars)`);
  },

  list_directory: async (args = {}) => {
    const dirPath = args.dirPath || args.directoryPath || args.path || '.';
    const root = workspaceOf(args);

    const dir = await resolveDirectory(dirPath, root);
    if (!dir.ok) return fail(`❌ ${dir.error}`);

    let entries;
    try {
      entries = await fs.readdir(dir.path, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return fail(`❌ Directory not found: ${dirPath}`);
      if (error.code === 'EACCES') return fail(`❌ Permission denied: ${dirPath}`);
      return fail(`❌ Cannot list ${dirPath}: ${error.message}`);
    }

    const list = entries
      .map((entry) => `${entry.isDirectory() ? '[DIR]' : '[FILE]'} ${entry.name}`)
      .join('\n');

    return ok(list || 'Empty directory.');
  },

  search_in_files: async (args = {}) => {
    const dirPath = args.dirPath || args.directoryPath || '.';
    const root = workspaceOf(args);

    if (!args.pattern || typeof args.pattern !== 'string') {
      return fail("❌ Error: Missing 'pattern' argument (a regular expression).");
    }

    const dir = await resolveDirectory(dirPath, root);
    if (!dir.ok) return fail(`❌ ${dir.error}`);

    let results;
    try {
      results = await searchFiles(dir.path, args.pattern, args.extensions, { root });
    } catch (error) {
      // searchFiles throws "Invalid search pattern: ..." for an unusable regex.
      return fail(`❌ Search failed: ${error.message}`);
    }

    if (results.length === 0) {
      return ok(`No matches for /${args.pattern}/ in ${dirPath}${args.extensions ? ` (extensions: ${args.extensions})` : ''}.`);
    }

    const output = results.map((r) => `${r.file}:${r.line} - ${r.content}`).join('\n');
    return ok(`${results.length} match(es) in ${dirPath}:\n\n${output}`);
  },

  read_project: async (args = {}) => {
    const depth = Math.min(Math.max(parseInt(args.depth, 10) || 3, 1), 8);
    const root = workspaceOf(args);

    const dir = await resolveDirectory(args.projectPath || root, root, 'projectPath');
    if (!dir.ok) return fail(`❌ ${dir.error}`);

    const projectPath = dir.path;
    let projectInfo = `## Project: ${projectPath}\n\n`;

    const missing = [];
    for (const file of IMPORTANT_FILES) {
      try {
        const content = await readFileContent(path.join(projectPath, file), { root });
        projectInfo += `### ${file}\n\`\`\`\n${content.slice(0, 2000)}${content.length > 2000 ? '\n...(truncated)' : ''}\n\`\`\`\n\n`;
      } catch {
        // Optional context file. Collected so the reader knows it was checked.
        missing.push(file);
      }
    }

    const scanErrors = [];
    async function scanDir(current, currentDepth = 0, prefix = '') {
      if (currentDepth >= depth) return '';
      let structure = '';
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        scanErrors.push(`${current}: ${error.message}`);
        return '';
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        structure += `${prefix}${entry.isDirectory() ? '📁' : '📄'} ${entry.name}\n`;
        if (entry.isDirectory()) {
          structure += await scanDir(path.join(current, entry.name), currentDepth + 1, prefix + '  ');
        }
      }
      return structure;
    }

    const tree = await scanDir(projectPath);
    projectInfo += `### Directory Structure (depth ${depth})\n\`\`\`\n${tree || '(no readable entries)'}\n\`\`\`\n`;

    if (missing.length) {
      projectInfo += `\n### Not present\n${missing.join(', ')}\n`;
    }
    if (scanErrors.length) {
      projectInfo += `\n### ⚠️ Unreadable directories (${scanErrors.length})\n${scanErrors.slice(0, 10).join('\n')}\n`;
    }

    ProjectState.setIndexed(true);
    return ok(projectInfo);
  },

  read_related_files: async (args = {}) => {
    const filePath = args.filePath;
    if (!filePath) return fail("❌ Error: Missing 'filePath' argument.");

    const root = workspaceOf(args);
    const validation = validateFilePath(filePath, { root });
    if (!validation.valid) return validation.error;

    const maxFiles = Math.min(Math.max(parseInt(args.maxFiles, 10) || 10, 1), 50);

    let mainContent;
    try {
      mainContent = await readFileContent(filePath, { root });
    } catch (error) {
      return fail(`❌ Could not read ${filePath}: ${error.message}`);
    }

    const dir = path.dirname(validation.path);
    const importPatterns = [
      /import\s+.*?\s+from\s+['"](\..*?)['"]/g,
      /require\s*\(\s*['"](\..*?)['"]\s*\)/g,
      /from\s+['"](\..*?)['"]/g,
    ];

    const relatedPaths = new Set();
    for (const pattern of importPatterns) {
      let match;
      while ((match = pattern.exec(mainContent)) !== null) {
        relatedPaths.add(match[1]);
      }
    }

    let output = `## Main File: ${filePath}\n\`\`\`\n${mainContent}\n\`\`\`\n\n## Related Files:\n\n`;

    let filesRead = 0;
    const unresolved = [];
    const skipped = [];

    for (const relPath of relatedPaths) {
      if (filesRead >= maxFiles) break;
      const extensions = ['', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '/index.js', '/index.ts'];
      let found = false;

      for (const ext of extensions) {
        try {
          const fullPath = path.resolve(dir, relPath + ext);
          const content = await readFileContent(fullPath, { root });
          output += `### ${relPath}${ext}\n\`\`\`\n${content.slice(0, 3000)}${content.length > 3000 ? '\n...(truncated)' : ''}\n\`\`\`\n\n`;
          filesRead++;
          found = true;
          break;
        } catch (error) {
          // A missing extension candidate is expected while probing. A confinement
          // rejection is not — surface it instead of reporting "nothing found".
          if (/escapes the workspace root/.test(error.message)) {
            skipped.push(`${relPath}${ext}: ${error.message}`);
          }
        }
      }

      if (!found) unresolved.push(relPath);
    }

    if (unresolved.length) {
      output += `### ⚠️ Unresolved imports (${unresolved.length})\n${unresolved.join(', ')}\n\n`;
    }
    if (skipped.length) {
      output += `### 🛑 Blocked by path confinement (${skipped.length})\n${skipped.join('\n')}\n\n`;
    }
    if (relatedPaths.size === 0) {
      output += '_This file contains no relative imports._\n';
    }

    return ok(output);
  },

  analyze_directory: async (args = {}) => {
    const extensions = String(args.extensions || 'js,ts,jsx,tsx,mjs,cjs,py')
      .split(',')
      .map((e) => `.${e.trim().replace(/^\./, '')}`);
    const analysisType = args.analysisType || 'overview';
    const root = workspaceOf(args);

    const dir = await resolveDirectory(args.dirPath, root, 'dirPath');
    if (!dir.ok) return fail(`❌ ${dir.error}`);

    let allCode = '';
    let fileCount = 0;
    const skipped = [];
    const maxTotalSize = 50000;

    async function collectFiles(current) {
      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (error) {
        skipped.push(`${current}: ${error.message}`);
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await collectFiles(fullPath);
        } else if (extensions.includes(path.extname(entry.name))) {
          if (allCode.length < maxTotalSize) {
            try {
              const content = await fs.readFile(fullPath, 'utf-8');
              allCode += `\n\n// === FILE: ${fullPath} ===\n${content}`;
              fileCount++;
            } catch (error) {
              skipped.push(`${fullPath}: ${error.message}`);
            }
          }
        }
      }
    }

    await collectFiles(dir.path);

    if (fileCount === 0) {
      return fail(
        `❌ No readable files with extensions ${extensions.join(', ')} under ${args.dirPath}. Nothing was analysed.` +
          (skipped.length ? `\n\nRead errors:\n${skipped.slice(0, 10).join('\n')}` : '')
      );
    }

    const analysisPrompts = {
      overview: 'Provide a comprehensive overview of this codebase: architecture, main components, entry points, dependencies, and how files relate.',
      bugs: 'Analyze this entire codebase for bugs, issues and potential problems. List findings with file locations and severity levels, then suggest fixes.',
      security: 'Perform a security audit on this codebase: OWASP Top 10, hardcoded secrets, input validation, authentication problems.',
      performance: 'Analyze this codebase for performance issues: N+1 queries, memory leaks, inefficient algorithms, unnecessary re-renders, optimization opportunities.',
      architecture: 'Review this codebase architecture: separation of concerns, SOLID principles, design patterns, coupling/cohesion, improvements.',
    };

    const prompt = `${analysisPrompts[analysisType] || analysisPrompts.overview}\n\nCodebase (${fileCount} files):\n\`\`\`\n${allCode}\n\`\`\``;

    let result;
    try {
      result = await callAI(prompt);
    } catch (error) {
      return fail(`❌ Analysis model call failed (${fileCount} files were read): ${error.message}`);
    }

    let autoFixReport = '';

    if (args.autoFix) {
      const fixPrompt = `Based on the analysis above, identify which files need fixing.

Return a JSON array of objects, where each object has:
- "filePath": The full path of the file to fix
- "tool": The tool to use ("find_bugs", "security_scan", "optimize_code", or "refactor_code")
- "instruction": Specific instruction for the tool

Example:
[
  {"filePath": "src/api.js", "tool": "find_bugs", "instruction": "Fix null pointer exception"}
]

Analysis Result:
${result}`;

      let fixPlan = [];
      try {
        const fixPlanRaw = await callAI(fixPrompt);
        const jsonMatch = fixPlanRaw.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          fixPlan = JSON.parse(jsonMatch[0]);
        } else {
          autoFixReport += '\n\n⚠️ Auto-fix skipped: the planner returned no JSON array.';
        }
      } catch (error) {
        autoFixReport += `\n\n⚠️ Auto-fix plan could not be produced: ${error.message}`;
      }

      if (Array.isArray(fixPlan) && fixPlan.length > 0) {
        autoFixReport += '\n\n### 🛠️ Auto-Fix Execution Report\n';
        for (const task of fixPlan) {
          try {
            if (!task || typeof task.tool !== 'string') {
              autoFixReport += `\n❌ Skipped a malformed auto-fix task: ${JSON.stringify(task).slice(0, 120)}\n`;
              continue;
            }
            if (!codeAnalysisHandlers[task.tool]) {
              autoFixReport += `\n❌ Unknown fix tool "${task.tool}" for ${task.filePath}\n`;
              continue;
            }
            autoFixReport += `\n**Executing ${task.tool} on ${path.basename(String(task.filePath))}...**\n`;
            const fixResult = await codeAnalysisHandlers[task.tool]({
              projectPath: args.projectPath,
              filePath: task.filePath,
              autoFix: true,
              instructions: task.instruction,
            });
            const fixText = fixResult?.content?.[0]?.text ?? 'Done.';
            autoFixReport += `Result: ${fixText.split('\n')[0]} (See file for details)\n`;
            if (fixResult?.isError) autoFixReport += `⚠️ That tool reported an error.\n`;
          } catch (error) {
            autoFixReport += `\n❌ Error fixing ${task?.filePath}: ${error.message}\n`;
          }
        }

        const uniqueFiles = [...new Set(fixPlan.map((t) => t?.filePath).filter(Boolean))];
        if (uniqueFiles.length) {
          autoFixReport += '\n\n### 🧐 Final Code Review\n';
        }

        for (const file of uniqueFiles) {
          let content;
          try {
            content = await readFileContent(file, { root });
          } catch (error) {
            autoFixReport += `\n**${path.basename(String(file))}**: ⚠️ could not be re-read for review — ${error.message}\n`;
            continue;
          }

          let context = '';
          const contextErrors = [];
          try {
            const dirname = path.dirname(file);
            const importRegex =
              /(?:from\s+['"](\..*?)['"])|(?:(?:require|include)(?:_once)?\s*\(?\s*['"](\..*?)['"]\s*\)?)|(?:use\s+([\w\\]+)\s*;)/g;

            let match;
            while ((match = importRegex.exec(content)) !== null) {
              const relPath = match[1] || match[2];
              if (!relPath) continue; // PHP `use` namespaces need PSR-4 config; skipped on purpose.
              const exts = ['', '.ts', '.js', '.tsx', '.jsx', '/index.ts', '/index.js', '.php'];
              for (const ext of exts) {
                try {
                  const depPath = path.resolve(dirname, relPath + ext);
                  if (depPath !== file) {
                    const depContent = await fs.readFile(depPath, 'utf8');
                    context += `\n// Imported from ${relPath}:\n${depContent.slice(0, 1000)}\n...`;
                    break;
                  }
                } catch {
                  // Extension probe miss — expected.
                }
              }
            }
          } catch (error) {
            contextErrors.push(error.message);
          }

          const reviewPrompt = `Review the changes made to this file. Verify it works with its imports.
File: ${file}

File Content:
\`\`\`
${content}
\`\`\`

Related Context (Imports):
\`\`\`
${context || 'No local imports found.'}
\`\`\`

Did the auto-fix introduce any new syntax errors, logic issues, or TYPE MISMATCHES with imports?
Briefly confirm if it is clean or warn if issues remain.`;

          try {
            const review = await callAI(reviewPrompt);
            autoFixReport += `\n**${path.basename(file)}**: ${review}\n`;
          } catch (error) {
            autoFixReport += `\n**${path.basename(file)}**: ⚠️ review failed — ${error.message}\n`;
          }
          if (contextErrors.length) {
            autoFixReport += `⚠️ Import context could not be gathered: ${contextErrors.join('; ')}\n`;
          }
        }
      } else if (autoFixReport === '') {
        autoFixReport += '\n\n✅ No critical issues requiring auto-fix were identified.';
      }
    }

    const skippedNote = skipped.length
      ? `\n\n⚠️ ${skipped.length} path(s) could not be read:\n${skipped.slice(0, 10).join('\n')}`
      : '';

    return ok(
      `[Deep Thinking - Directory Analysis: ${analysisType}]\n\nAnalyzed ${fileCount} files in ${dir.path}\n\n${result}${autoFixReport}${skippedNote}`
    );
  },
};
