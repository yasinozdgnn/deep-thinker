# Deep Thinker

**An autonomous CLI coding agent with a multi-agent swarm, a real static security scanner,
and an explicit security model.** Node.js 18+, no build step.

```bash
git clone https://github.com/yasinozdgnn/deep-thinker.git
cd deep-thinker && npm install
node bin/cli.js "explain what this project does"
```

---

## What this is

A terminal agent that plans, writes and audits code. It ships 91 tools, a swarm pipeline
(architect → task splitter → coder → QA), a project-aware local search index, and a static
security scanner. It runs against OpenCode Go, OpenCode Zen, OpenRouter or Gemini.

**This document only claims what the code measurably does.** Every limit under
[Honest limitations](#honest-limitations) is backed by a test in `test/`.

---

## Install

```bash
git clone https://github.com/yasinozdgnn/deep-thinker.git
cd deep-thinker
npm install
npm link          # optional: puts `deep-think` on your PATH
```

On first run the CLI creates `.env` from `.env.example`. Fill in one provider key:

```bash
deep-think config set GO_API_KEY=<your-key>       # opencode.ai/console
deep-think config set provider=go
deep-think status
```

| Provider | Base URL | Notes |
|---|---|---|
| `go` | `https://opencode.ai/zen/go/v1` | OpenCode Go plan. The API requires an `x-opencode-session` header; the client sends one automatically. |
| `zen` | `https://opencode.ai/zen/v1` | Free tier. Keys expire — an expired key produces a clear `401 api_key_expired` message. |
| `openrouter` | `https://openrouter.ai/api/v1` | |
| `gemini` | Google Generative AI SDK | |

Keys are also recognised under their platform aliases (`OPENCODE_GO_API_KEY`,
`OPENCODE_ZEN_API_KEY`), so an existing OpenCode environment works without renaming anything.
Placeholder values such as `your_key_here` are never treated as credentials.

---

## Usage

```bash
deep-think                                    # interactive REPL
deep-think "build a REST endpoint for users"  # one-shot task
deep-think --provider zen --model mimo-v2.5-free "summarise this repo"
deep-think status | models | config list
deep-think config set model=deepseek-v4.1-flash
```

### As an MCP server

```json
{
  "mcpServers": {
    "deep-thinker": {
      "command": "node",
      "args": ["/absolute/path/to/deep-thinker/index.js"]
    }
  }
}
```

---

## What actually works

| Capability | Status | How it works |
|---|---|---|
| **Swarm pipeline** | Real | architect → shard → `TODO.md` → coder → QA, with a **bounded re-audit loop** (max 2 rounds) and a final integrity gate. Unparseable QA output is reported as `UNKNOWN`, never as PASS. |
| **91 tools** | Real | Every declared tool has an implementation and vice versa — enforced by `npm run test:parity`. |
| **Static security scanner** | Real | 29 rules over files that are actually read; each finding carries file, line, CWE and severity. Dependency advisories come from a real `npm audit`. |
| **Project search (RAG)** | Real, lexical by default | Local TF-IDF vectors with cosine similarity: no network call, no API cost. Opt-in `backend: "embedding"` swaps in real neural embeddings (`Xenova/all-MiniLM-L6-v2`, 384-d, local ONNX) — needs `npm install @huggingface/transformers` and a ~90 MB one-time model download; without it the search falls back to TF-IDF and says so. |
| **Execution sandbox** | Real, optional OS isolation | `normal` mode: own process group, hard SIGTERM→SIGKILL escalation, no inherited secrets, capped output. `strict` mode (`DEEP_THINKER_SANDBOX_MODE=strict`) adds **real filesystem denial** (Node's `--permission`, verified `ERR_ACCESS_DENIED`) and a **fresh network namespace** (`unshare -n`, verified `EAI_AGAIN`). `describeIsolation()` reports exactly what is active. |
| **Neural embeddings (opt-in)** | Real | `npm install @huggingface/transformers` (~90 MB, once) and pass `backend: "embedding"` to `index_codebase` / `semantic_search`. Local ONNX MiniLM, no API call. The default stays offline TF-IDF. |
| **Coding-convention detection** | Real | `analyze_style` measures indent, quotes, semicolons, module system, naming, line width, test framework from real files and injects the measured block into the coder prompt. |
| **Changelog generation** | Real | `generate_changelog` reads real history via `git log`, groups by conventional-commit type, refuses to invent an empty range. |
| **Command execution** | Real, guarded | Binary allow-list, **never** through a shell (`spawn` + argv array). Shells are blocked outright. |
| **Filesystem access** | Real, confined | Every path is resolved and proven to stay inside the workspace root, symlinks included. |
| **Learning / telemetry** | Real | Tool success rates, durations and error classes are recorded and feed tool ranking. |
| **Style profiling** | Measured | `analyze_style` counts indentation, quotes, semicolons, module system, naming case, line width and test framework over the project's real source files; each value reports its own sample size. The coder agent's prompt carries the resulting block when a project path is available (`context.projectPath` or `setProjectPath`). Measurement, not learning. |
| **File watcher** | Real | Watches directories created after start, idempotent start, clean teardown. |
| **Local proxy** | Real | Honours scheme/port/query, keeps the caller's model, requires `PROXY_TOKEN`, binds `127.0.0.1`. |

---

## Security model

Read this before pointing the agent at a repository you care about.

**1. No shell, ever.** Commands run through `spawn(bin, argv, { shell: false })`. `;`, `&&`,
`|`, backticks and `$(...)` are plain characters inside an argument, not syntax.

**2. Binary allow-list.** `execute_command` only runs binaries from a fixed list.
Machine-level operations (`sudo`, `systemctl`, `kill`, `chmod`, …) additionally require
`DEEP_THINKER_ALLOW_DESTRUCTIVE=1`. Shell interpreters are refused unconditionally.

**3. Path confinement.** `read_file`, `write_file`, `search_in_files` and the swarm's file
writer resolve every path and refuse anything outside the workspace root — including a
`symlink → /etc`. Absolute paths require `DEEP_THINKER_UNRESTRICTED_FS=1`.

**4. Model output is repaired, not trusted.** JSON parsing is tolerant and string-aware, so a
URL inside a payload is never mistaken for a comment, and code is only written when a real
code block was returned (a prose answer can no longer overwrite a file).

**5. Git without interpolation.** `git` runs through `execFile` with an argv array; revisions
and branch names can never become a second command.

### Sandbox isolation: two modes

`normal` (default) is process isolation only. Code executed there **can** write outside its temp
directory and reach the network — Node has no built-in namespace isolation.

`strict` mode (``DEEP_THINKER_SANDBOX_MODE=strict``) uses the operating system:

```bash
DEEP_THINKER_SANDBOX_MODE=strict node bin/cli.js "run this snippet"
```

| Layer | How | Verified on this platform |
|---|---|---|
| Filesystem | Node `--permission --allow-fs-read/write=<run dir>` | an escape write returns `ERR_ACCESS_DENIED` |
| Child process / workers | the same permission model | `child_process` is `ERR_ACCESS_DENIED` |
| Network | `unshare -n` (fresh network namespace) | an outbound request returns `EAI_AGAIN` |

Honest limits of strict mode: Node permission flags only apply to the Node interpreter. Python,
PHP and Bash get the network namespace but **not** filesystem denial — `describeIsolation()`
says so in the result of every run instead of implying otherwise. `unshare -n` needs root;
without it the report says the network is open.

A test (`test/sandbox.test.mjs`) asserts both the enforced behaviour and the remaining gap, so
this documentation cannot drift from reality.

---

## Tools (91)

| Category | Count | Examples |
|---|---|---|
| Agent, memory & watcher | 19 | `plan_task`, `execute_plan`, `delegate_to_swarm`, `index_codebase`, `semantic_search`, `start_watcher` |
| Security | 9 | `security_scan`, `secrets_scanner`, `dependency_audit`, `api_security`, `security_capabilities` |
| Files | 7 | `read_file`, `write_file`, `search_in_files`, `analyze_directory`, `read_related_files` |
| Code analysis | 7 | `explain_code`, `find_bugs`, `fix_bugs`, `refactor_code`, `optimize_code`, `find_references` |
| Testing | 7 | `generate_tests`, `generate_docs`, `create_readme`, `generate_e2e_tests`, `mock_generator` |
| Git | 7 | `generate_changelog`, `git_history`, `git_diff_explain`, `pr_review`, `generate_commit_message`, `resolve_conflicts` |
| Project | 6 | `create_project`, `add_dependency`, `architecture_review`, `tech_stack_migration` |
| Architect | 5 | `design_system`, `analyze_architecture`, `generate_blueprint`, `visualize_architecture` |
| API | 4 | `openapi_spec`, `api_client_generator`, `graphql_schema`, `api_migration` |
| Database | 4 | `analyze_query`, `explain_schema`, `suggest_indexes`, `review_migration` |
| DevOps | 5 | `generate_dockerfile`, `generate_github_actions`, `k8s_manifest`, `terraform_module`, `docker_build_image` |
| Core / chat | 4 | `deep_think_chat`, `deep_think_code`, `deep_think_verbose`, `auto_detect` |
| Execution | 3 | `run_in_sandbox`, `execute_command`, `list_allowed_commands` |
| OpenCode | 3 | `opencode_run`, `opencode_run_with_thinking`, `opencode_go_run` |
| Style | 1 | `analyze_style` |

From inside the agent, `list_allowed_commands` and `security_capabilities` print the live
policy and the exact limits of the scanner.


---

## Architecture

```
bin/cli.js          interactive CLI, subcommands, provider overrides
index.js            MCP server + tool dispatcher
tools/              JSON schemas for every tool        (91 declarations)
handlers/           tool implementations               (91 implementations)
agents/swarm/       architect, coder, QA and design agents
decomposer/         task → subtasks (bounded, no recursion)
orchestrator/       tool orchestration, retries, approvals
helpers/            env, AI client, path confinement, command guard, JSON repair
security/           scanner rules, scanner engine, capability statement
sandbox/            hardened child-process runner
memory/             TF-IDF vector store, semantic search, SQLite/JSON persistence, measured style profile
learning/           execution statistics that actually feed tool ranking
watcher/            file watcher + trigger manager
test/               104 tests (node:test), no network required
```

---

## Testing

```bash
npm test              # 104 tests, ~4s, no API key needed
npm run test:parity   # tool schema ↔ handler parity (fails if drift appears)
npm run test:claims   # every factual claim in this README, checked against the code
npm run test:memory   # memory / learning / watcher / proxy self-test
npm run selftest      # parity + README claims + tests
```

The suite covers the security invariants specifically: path-escape attempts, shell and
injection payloads, allow-list enforcement, sandbox kill escalation, placeholder credentials
not being flagged, and the guarantee that no handler rejects instead of returning a result.

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `AI_PROVIDER` | `go` | `go`, `zen`, `openrouter`, `gemini` |
| `AI_MAX_TOKENS` | `32000` | Output budget. **Covers reasoning + answer together** — too small and the model spends everything thinking and returns an empty answer (the client then retries once at double budget). |
| `AI_TIMEOUT` | `300000` | Per-request timeout (ms) |
| `DEEP_THINKER_UNRESTRICTED_FS` | `0` | Allow absolute paths outside the workspace root |
| `DEEP_THINKER_ALLOW_DESTRUCTIVE` | `0` | Allow `sudo`/`systemctl`/`kill`-class binaries |
| `DEEP_THINKER_ALLOWED_COMMANDS` | *(empty)* | Extra binaries, comma separated |
| `DEEP_THINKER_REQUIRE_INDEX` | `0` | Refuse `write_file` until `read_project` has run |
| `DEEP_THINKER_MAX_DIFF_CHARS` | `60000` | Cap applied before a diff is sent to the model |
| `DEEP_THINKER_SANDBOX_MODE` | `normal` | `strict` enables OS-level sandbox isolation (filesystem denial + network namespace) where the platform supports it |
| `DEEP_THINKER_ALLOW_DOCKER` | `0` | Required before `docker_build_image` will actually run `docker build` |
| `AI_LANG` | `en` | Prose language for answers (`--lang tr`, `config set lang=tr`). Code, identifiers and JSON keys stay unchanged |
| `PROXY_TOKEN` | *(empty)* | Required before the local proxy will spend your key |

---

## Honest limitations

Real, tested constraints — not disclaimers:

- **Neural embeddings are opt-in.** The default search is TF-IDF over shared/stemmed
  vocabulary, so a paraphrase with no shared words will not match — zero cost, zero
  network, fully offline. Real embeddings are available behind `backend: "embedding"`
  but they require `npm install @huggingface/transformers` and a ~90 MB model download;
  a clean install intentionally does neither.
- **The sandbox is only a jail in `strict` mode, and only partly.** In `normal` mode it stops
  runaway loops and env-secret leakage but not filesystem or network access. In `strict` mode
  Node code loses the filesystem and the network, while Python/PHP/Bash lose only the network.
  Every run reports which layers were actually enforced.
- **The security scanner is heuristic.** It finds patterns, not proofs. A clean run means
  "no pattern matched". It cannot see logic flaws, authorization mistakes or business-rule
  bugs, and it does no taint analysis.
- **Generated infrastructure is not executed.** `generate_dockerfile`, `terraform_module`,
  `k8s_manifest` and `load_test_script` write files from real project state; they do not run
  `docker build`, `terraform plan` or a load test.
- **A confident wrong answer is still wrong.** Parsing is tolerant and diffs are capped, but
  review before you commit.
- **The QA loop is capped at 2 re-audits.** It will not iterate forever on a hard bug.
- **Style profiling is measurement, not learning.** It counts indentation, quotes, semicolons,
  module system and naming case over the files it actually reads (up to 400, regex literals are
  not tokenised, comment syntax is understood for the common languages only). Anything it cannot
  measure is reported as `null` with the sample size — never guessed.

---

## License

MIT — see [LICENSE](LICENSE).
