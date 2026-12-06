# Roadmap

Tracked work for Deep Thinker. Everything under **Done** is implemented and covered by
`npm test`.

## Done (2.0.0)

- [x] Provider layer rewritten: OpenCode Go session header, key aliases, placeholder
      rejection, actionable 401 messages, `finish_reason: length` retry
- [x] Tool/handler parity: 88 declarations ↔ 88 implementations, enforced by
      `npm run test:parity`
- [x] Security handlers replaced with a real scanner (30+ rules, file/line/CWE)
- [x] Path confinement for every filesystem tool (symlinks included)
- [x] Command layer: no shell, binary allow-list, destructive opt-in
- [x] Git helpers moved to `execFile` with argv arrays
- [x] Sandbox: process-group kill, SIGKILL escalation, guaranteed settle, env scrub,
      output caps
- [x] Swarm: bounded QA re-audit loop, blueprint normalisation, design output preserved,
      real write accounting, guarded file entries
- [x] Decomposer recursion replaced with a bounded retry + pattern fallback
- [x] Memory: real TF-IDF vector store with atomic writes, corrupt-file quarantine,
      snake_case stats fix, correct running average
- [x] Learning layer wired to real callers
- [x] Watcher: new-directory watching, timer cleanup, idempotent start
- [x] Proxy: scheme/port/query handling, caller's model preserved, token required,
      localhost bind
- [x] 66 tests + parity check + memory self-test

## Next

- [ ] Streaming output for the swarm (currently printed per batch)
- [ ] `--json` output mode for CI use
- [ ] Per-project policy file (`.deep-thinker.json`) for safety settings
- [ ] Optional neural embeddings behind an explicit flag, keeping the offline default
- [ ] `deep-think doctor`: validate provider/model names before a long run
- [ ] Windows path-confinement test coverage

## Not planned

- A web UI. This is a terminal tool.
- Automatically running generated Docker/Terraform artifacts. Too much blast radius for an
  agent; the tools emit files and say so.
- Anything that sends source code to a third party by default.
