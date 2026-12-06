# Changelog

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com/),
versioning: [SemVer](https://semver.org/).

## [2.0.0] — 2026-12-06

A full audit-and-repair pass. The 1.x tree advertised features it did not implement and
contained four command-injection paths. This release makes the code match the documentation
and adds a 66-test suite so it cannot drift back.

### Fixed — correctness

- **Provider layer**: OpenCode Go rejected every request with `400 MissingSessionID` because
  the required `x-opencode-session` header was never sent. Requests now carry a stable
  per-process session id.
- **`max_tokens` exhausted by reasoning**: a large prompt made the model spend the entire
  output budget on reasoning and return `finish_reason: "length"` with an empty answer. The
  default budget is now 32 000 and the client retries once at double budget, then raises a
  descriptive error instead of a bare "no content".
- **Key resolution**: the Go provider checked the *Zen* key and vice versa. Keys are now
  resolved through documented alias names (`OPENCODE_GO_API_KEY`, `OPENCODE_ZEN_API_KEY`)
  and `.env.example` placeholders are never treated as credentials.
- **Missing `.env`**: `status` and `config` crashed with `ENOENT`. The file is created on
  first run and every read is guarded.
- **Tool/handler drift**: 83 declared tools, 67 implementations, 19 tools that always failed
  with `Unknown tool`. Now 88 ↔ 88, enforced by `npm run test:parity`.
- **Swarm pipeline**: decomposer infinite recursion removed; the design phase no longer
  discards its own output; the QA fix→re-audit loop actually exists (bounded at 2); an
  unparseable audit is reported as `UNKNOWN` instead of `PASS 10/10`; failed file writes are
  no longer counted as successes; `TODO.md` is only ticked for tasks that really wrote files.
- **Blueprint safety**: every model-supplied array/object is validated before use
  (`execution_steps`, `files`, `fileName`, `tech_stack` entries).
- **Memory**: real TF-IDF vector store with cosine ranking (the old "vector store" had no
  vectors); atomic writes; corrupt state is quarantined instead of silently emptying the
  store; `getSuccessRate` no longer returns `NaN`; the running average is now mathematically
  correct.
- **Watcher**: directories created after `start()` are watched; `stop()` clears its debounce
  timer; `start()` is idempotent.
- **Proxy**: honours scheme/port/query from the base URL, preserves the caller's model,
  requires `PROXY_TOKEN`, binds `127.0.0.1`, caps body size.

### Fixed — security

- **Command injection (4 paths)** — `git` helpers interpolated strings into `exec`; the
  project scaffolder and `add_dependency` used `shell: true` with a raw name; an undeclared
  `execute_command` handler ran arbitrary commands. All execution now uses `execFile`/
  `spawn` with argv arrays and **no shell**, plus a binary allow-list.
- **Path traversal** — `validateFilePath` accepted `/etc/passwd` and `../../../etc/shadow`.
  Every filesystem tool now resolves the path and refuses anything outside the workspace
  root, symlinks included.
- **Fabricated security results** — all eight security handlers returned canned strings such
  as "No critical vulnerabilities found" *without opening the file*. Replaced with a real
  scanner (30+ rules, CWE/severity, `npm audit` for dependencies) and an explicit
  `security_capabilities` statement of what it cannot do.
- **Silent file destruction** — four code-analysis handlers wrote the entire prose answer
  over the target file when the model returned no code block. A missing code block is now an
  error and every write keeps a `.bak`.
- **Sandbox**: process-group kill with SIGKILL escalation (a child ignoring SIGTERM used to
  hang the caller forever), guaranteed settle, parent environment no longer inherited,
  output caps are explicit. Documented honestly: it is not a filesystem/network jail.

### Added

- 69 tests (`node:test`) covering paths, shells, injection payloads, sandbox kill escalation,
  JSON repair, scanner accuracy, placeholder handling and handler result shape.
- `scripts/check-tool-parity.mjs`, `scripts/selftest-memory.mjs` and
  `scripts/verify-readme-claims.mjs` — the last one checks all 50 factual claims in the README
  against the code, so the documentation cannot drift from the implementation again.
- `helpers/env.js`, `helpers/command-guard.js`, `security/rules.js`, `security/scanner.js`,
  `security/capabilities.js`, `memory/semantic-search.js`, `learning/tracker.js`.
- 21 new tools completing the advertised surface (docker/terraform/k8s generators, test
  generators, database advisors, architecture review).
- `LICENSE` (MIT), rewritten `README.md` / `README.tr.md` / `TODO.md`.

### Changed

- `extractCodeFromResponse` returns `null` when there is no fenced code block; use
  `extractCodeOrOriginal` for the old permissive behaviour.
- `runGitCommand(repoPath, argvArray)` — the second argument is an argv array, not a string.
- `callAI` no longer injects the deep-thinking prose system prompt into programmatic calls;
  agents use `callAIJson` for structured output.
- `write_file` no longer requires `read_project` first (path confinement is the real
  protection); set `DEEP_THINKER_REQUIRE_INDEX=1` for the old behaviour.

### Removed

- Nine ad-hoc `test_*.js` probe scripts at the repository root, replaced by the test suite.
