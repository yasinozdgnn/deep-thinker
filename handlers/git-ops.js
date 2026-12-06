/**
 * Git operation handlers.
 *
 * Every git invocation goes through `runGit(repoPath, argv)` — an argv ARRAY, never a
 * shell string. Model-supplied values (depth, branch names, revisions) can therefore
 * never turn into a second command, and a failing git reports `ok:false` which is
 * surfaced as a real error result instead of being mistaken for a diff.
 */
import { callAI, runGit } from '../helpers/index.js';

function ok(text) {
  return { content: [{ type: 'text', text }] };
}

function fail(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function repoOf(args = {}) {
  const repoPath = args.repoPath || args.projectPath || args.repo || process.cwd();
  return typeof repoPath === 'string' && repoPath.trim() ? repoPath.trim() : process.cwd();
}

/**
 * Cap a diff before it reaches the model.
 * A 548 KB diff used to be sent verbatim: the provider returned an empty content
 * field and the handler reported a meaningless "model failed" error. Truncation is
 * now explicit, so the answer says what part it did not see.
 */
const MAX_DIFF_CHARS = parseInt(process.env.DEEP_THINKER_MAX_DIFF_CHARS || '60000', 10);

function capDiff(text) {
  if (!text || text.length <= MAX_DIFF_CHARS) return { text: text || '', truncated: false };
  const head = text.slice(0, Math.floor(MAX_DIFF_CHARS * 0.7));
  const tail = text.slice(-Math.floor(MAX_DIFF_CHARS * 0.3));
  return {
    text:
      `${head}\n\n... [diff truncated: ${text.length - MAX_DIFF_CHARS} characters omitted] ...\n\n${tail}`,
    truncated: true,
  };
}

/** Run git and return {ok, stdout} or {ok:false, error} — never a fake success. */
async function git(repoPath, argv) {
  const result = await runGit(repoPath, argv);
  if (!result.ok) {
    return {
      ok: false,
      error: `\`git ${argv.join(' ')}\` failed in ${repoPath} (exit ${result.code}): ${
        result.stderr.trim() || '(no stderr)'
      }`,
    };
  }
  const diffLike = argv.includes('diff') || argv.includes('log') || argv.includes('show');
  if (diffLike) {
    const capped = capDiff(result.stdout);
    return { ok: true, stdout: capped.text, truncated: capped.truncated };
  }
  return { ok: true, stdout: result.stdout, truncated: false };
}


/** Prove the directory is a work tree before blaming a later command. */
async function assertRepo(repoPath) {
  const check = await runGit(repoPath, ['rev-parse', '--is-inside-work-tree']);
  if (!check.ok || check.stdout.trim() !== 'true') {
    return `"${repoPath}" is not a git work tree (git said: ${(check.stderr || check.stdout || '').trim() || 'no output'}).`;
  }
  return null;
}

/** Failures here are data, not exceptions: a handler must never reject. */
async function askModel(prompt, label) {
  try {
    const text = await callAI(prompt);
    return { ok: true, text: `[Deep Thinking - ${label}]\n\n${text}` };
  } catch (error) {
    return { ok: false, text: `❌ The model call for ${label} failed: ${error.message}` };
  }
}

export const gitOpsHandlers = {
  git_diff_explain: async (args = {}) => {
    const repoPath = repoOf(args);
    const notRepo = await assertRepo(repoPath);
    if (notRepo) return fail(notRepo);

    const staged = args.staged === true;
    const diff = await git(repoPath, staged ? ['diff', '--staged'] : ['diff']);
    if (!diff.ok) return fail(diff.error);

    if (!diff.stdout.trim()) {
      return ok(
        staged
          ? 'No staged changes to explain. Run `git add` first, or call this tool with staged=false.'
          : 'No unstaged changes to explain. Pass staged=true to explain the staged diff.'
      );
    }

    const answer = await askModel(
      `Explain these git changes in detail. Point out risky edits, missing tests and anything that looks accidental.\n\`\`\`diff\n${diff.stdout}\n\`\`\``,
      'Git Diff Explanation'
    );
    return answer.ok ? ok(answer.text) : fail(answer.text);
  },

  generate_commit_message: async (args = {}) => {
    const repoPath = repoOf(args);
    const notRepo = await assertRepo(repoPath);
    if (notRepo) return fail(notRepo);

    const diff = await git(repoPath, ['diff', '--staged']);
    if (!diff.ok) return fail(diff.error);

    if (!diff.stdout.trim()) {
      return ok("No staged changes. Use 'git add' first.");
    }

    const answer = await askModel(
      `Generate a concise, professional git commit message for these changes. Use conventional commits format (feat:, fix:, refactor:, etc.). Return the message itself, optionally followed by a short body.\n\`\`\`diff\n${diff.stdout}\n\`\`\``,
      'Commit Message'
    );
    return answer.ok ? ok(answer.text) : fail(answer.text);
  },

  resolve_conflicts: async (args = {}) => {
    const repoPath = repoOf(args);
    const notRepo = await assertRepo(repoPath);
    if (notRepo) return fail(notRepo);

    const unmerged = await git(repoPath, ['diff', '--name-only', '--diff-filter=U']);
    if (!unmerged.ok) return fail(unmerged.error);

    const status = await git(repoPath, ['status', '--porcelain']);
    if (!status.ok) return fail(status.error);

    const conflictFiles = unmerged.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const scope = args.conflictFile ? `Focus on: ${args.conflictFile}` : '';
    const noneFound = conflictFiles.length === 0 && !/^(UU|AA|DD|AU|UA|DU|UD)/m.test(status.stdout);

    const prompt =
      `Analyze git merge conflicts and propose resolutions. ${scope}\n\n` +
      `Provide:\n1. Conflict analysis\n2. Resolution per file\n3. A concrete patch where it is unambiguous\n4. Manual steps where it is not\n5. Risk assessment\n\n` +
      `Unmerged files (git diff --diff-filter=U):\n${conflictFiles.length ? conflictFiles.join('\n') : '(none reported)'}\n\n` +
      `git status --porcelain:\n${status.stdout || '(empty)'}`;

    const answer = await askModel(prompt, 'Conflict Resolution');
    const header = noneFound
      ? '✅ No unmerged paths detected — this repository has no conflicts right now. The analysis below is advisory only.\n\n'
      : '';
    return answer.ok ? ok(header + answer.text) : fail(answer.text);
  },

  branch_analyzer: async (args = {}) => {
    const repoPath = repoOf(args);
    const notRepo = await assertRepo(repoPath);
    if (notRepo) return fail(notRepo);

    const branches = await git(repoPath, ['branch', '-a', '-v']);
    if (!branches.ok) return fail(branches.error);

    const merged = await git(repoPath, ['branch', '--merged']);
    if (!merged.ok) return fail(merged.error);

    const targetBranch = typeof args.targetBranch === 'string' ? args.targetBranch : 'main';
    const answer = await askModel(
      `Analyze git branch strategy and give merging recommendations. Target branch: ${targetBranch}\n\n` +
        `Provide:\n1. Divergence analysis for the branches listed\n2. Merge order\n3. Branches that look safe to delete\n4. Risk assessment\n\n` +
        `git branch -a -v:\n${branches.stdout}\n\nAlready merged into HEAD:\n${merged.stdout || '(none)'}`,
      'Branch Strategy'
    );
    return answer.ok ? ok(answer.text) : fail(answer.text);
  },

  pr_review: async (args = {}) => {
    const repoPath = repoOf(args);
    let prDiff = typeof args.prDiff === 'string' ? args.prDiff : '';
    let diffSource = 'caller-supplied prDiff';

    if (!prDiff.trim()) {
      const notRepo = await assertRepo(repoPath);
      if (notRepo) return fail(notRepo);

      // HEAD~1 fails on a single-commit repository; fall back to the staged diff.
      let result = await git(repoPath, ['diff', 'HEAD~1', 'HEAD']);
      diffSource = 'git diff HEAD~1 HEAD';
      if (!result.ok) {
        result = await git(repoPath, ['diff', '--staged']);
        diffSource = 'git diff --staged (HEAD~1 not available)';
        if (!result.ok) return fail(result.error);
      }
      prDiff = result.stdout;
      if (!prDiff.trim()) {
        return fail(
          'No diff to review: pass `prDiff`, or stage changes first (checked `git diff HEAD~1 HEAD` and `git diff --staged`).'
        );
      }
    }

    const reviewType = args.reviewType || 'code_review';
    const answer = await askModel(
      `Generate a comprehensive pull request review. Review type: ${reviewType}\n\n` +
        `Provide:\n1. Code quality comments\n2. Security issues (if any)\n3. Performance concerns (if any)\n4. Best-practice violations\n5. Actionable suggestions\n\n` +
        `Diff source: ${diffSource}\n\`\`\`diff\n${prDiff}\n\`\`\``,
      'PR Review'
    );
    return answer.ok ? ok(answer.text) : fail(answer.text);
  },

  git_history: async (args = {}) => {
    const repoPath = repoOf(args);
    const notRepo = await assertRepo(repoPath);
    if (notRepo) return fail(notRepo);

    // Clamp BEFORE it reaches git: `-n${depth}` is one argv token, so a value like
    // "1 --upload-pack=..." can never split into a second argument.
    const depth = Math.min(Math.max(parseInt(args.depth, 10) || 100, 1), 500);
    const history = await git(repoPath, ['log', `-n${depth}`, '--pretty=format:%h|%an|%ae|%ad|%s']);
    if (!history.ok) return fail(history.error);

    if (!history.stdout.trim()) {
      return ok('The repository has no commits yet, so there is no history to analyse.');
    }

    const commitCount = history.stdout.split('\n').filter(Boolean).length;
    const answer = await askModel(
      `Analyze git commit history and detect patterns. Requested depth: ${depth}, commits returned: ${commitCount}.\n\n` +
        `Provide:\n1. Commit frequency analysis\n2. Common patterns detected\n3. Contributor activity\n4. Bug-introduction tracking\n5. Release timing recommendations\n\n` +
        `History:\n${history.stdout}`,
      'Git History Analysis'
    );
    return answer.ok ? ok(answer.text) : fail(answer.text);
  },
};
