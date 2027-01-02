# On-Demand TS File-Editor Worker

`src/workers/` provides a single versioned NDJSON stdio worker (`src/workers/file-editor-worker.ts`) that a host process can spawn on demand to perform client and Codex file edits without duplicating integration logic or touching proxy database state.

## Modules

- `src/workers/file-editor-protocol.ts`: protocol version (`1`), operation allowlist, request/response envelopes, structured error codes, strict parameter validation, bounded regular-file pre-image hashing, and recursive output redaction.
- `src/workers/client-operations.ts`: `client.prepare` and `client.apply` handlers covering registered integration clients (including `restore` and multi-file/redirected clients via shared logical pre-image observation) and direct `file-cas` atomic edits with pre-rename CAS and symlink verification.
- `src/workers/codex-operations.ts`: `routing.restore`, `codex-app.restart`, and `codex-settings.apply` handlers delegating to `src/codex/inject.ts`, `src/codex/app-server-restart-service.ts`, `src/codex/desktop-app-restart.ts`, `src/codex/agent-role-models.ts`, `src/codex/prompt-layers.ts`, and `src/grok/inject.ts` with under-lock CAS and explicit `CONCURRENT_EDIT_CONFLICT` vs `UNCERTAIN_WRITE` reporting.
- `src/workers/index.ts`: request dispatcher routing protocol operations to their handlers.
- `src/workers/file-editor-worker.ts`: standalone stdio entrypoint isolating NDJSON stdout from delegated `console` or `stdout` writes, redacting direct `stderr` writes, handling line-framed stdin requests sequentially, draining cleanly on stdin EOF, and aborting cleanly on `SIGTERM`, `SIGINT`, or stdout write errors.

## Operations

- `worker.ping`: reports protocol version, supported operations, process PID, runtime engine (`ts`), and whether client writes are disabled.
- `client.prepare`: computes planned changes, bounded pre-image SHA-256 digests, and a journal intent payload without mutating target files or any proxy database. Supports registered integration clients (`mode: "integration"`) and direct file CAS edits (`mode: "file-cas"`).
- `client.apply`: applies prepared edits under `withIntegrationWriterLock`, re-verifying logical pre-image existence and SHA-256 digest (plus `planFingerprint` for integration mode and pre-rename `validateBeforeRename` for `file-cas`) before writing. Concurrent target edits fail closed with `CONCURRENT_EDIT_CONFLICT`.
- `routing.restore`: delegates shutdown routing restoration to `restoreNativeCodexAsync` and optionally `stripGrokConfig`, mapping lock/contention refusals to `CONCURRENT_EDIT_CONFLICT` and partial or mid-write failures to `UNCERTAIN_WRITE`.
- `codex-app.restart`: delegates to `performCodexRestart` (`mode: "full"`, accepting an optional `port`) or `restartCodexDesktopAppAsync({ allowHandoff: false })` (`mode: "desktop-app"`).
- `codex-settings.apply`: delegates Codex role-model (rejecting path traversal and unknown roles before acquiring any lock), prompt-layer (with strict schema validation and `"locked"` conflict mapping), and config-inject (with under-lock `beforeClientWrite` CAS and explicit `skipped` handling) edits.

## Safety and Isolation Boundaries

- The worker never opens or writes a proxy SQLite database (`ocx.db`) and never calls `enableCliHomeLease()` or acquires the long-lived proxy home lease; the caller retains lease and journal commit ownership.
- Delegated `console.*`, `process.stdout.write`, and `process.stderr.write` calls are routed through `redactUserPath` and `redactSecretString` to `stderr`, keeping NDJSON `stdout` frames uncorrupted and preventing credential leakage.
- All error messages and `error.details` payloads sanitize paths and credentials before serialization.
