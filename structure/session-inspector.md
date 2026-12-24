# Session Inspector

Opt-in local prompt, context, and prompt-cache inspection for active and recent sessions under the **Usage & Logs → Sessions** dashboard tab.

## Capture and privacy boundary

Capture is **off by default** (`DEFAULT_SESSION_INSPECTOR_SETTINGS.enabled = false`). `isSessionInspectorEnabled()` loads settings once per config home. A disabled request skips capture and session hydration. Dashboard reads can still load earlier captures.

Enabling capture from the dashboard (`PUT /api/session-inspector/settings`) or setting `OPENCODEX_SESSION_INSPECTOR=1` records unencrypted diagnostic views of outbound requests or the available inbound fallback so operators can inspect full system prompts, tool definitions, message histories, Anthropic `cache_control` breakpoints, estimated cache cutoffs, and prefix divergences across turns.

- Persistent settings live in `OPENCODEX_HOME/session-inspector/settings.json` (`0o600` in a `0o700` directory registered with `recordOwnedConfigPath`), independent of `config.json`.
- Captured sessions live in memory and (when `persistToDisk` is enabled) under `OPENCODEX_HOME/session-inspector/sessions/<sessionId>.json.gz` (`0o600`), stored as content-deduplicated gzipped envelopes (with automatic on-load migration from legacy uncompressed `.json` files) and bounded progressively by `maxSessions`, `maxTurnsPerSession`, and `maxDiskMb`.
- Both directories are refused when they are symlinks or not directories, and on Windows they get the owner-only, inheritable ACL from `src/lib/windows-secret-acl.ts` (`hardenSecretDir`, required). When hardening fails, nothing is written and captures stay in memory. On load the store reads only the newest `maxSessions` snapshots, skips files larger than the disk budget, and stops inflating at a per-file and a total ceiling.
- When `redactSecrets` is enabled (default), known secret/token patterns are redacted before any length limit applies and authentication headers are excluded; large base64 media payloads are summarized rather than stored verbatim.
- Loading, storage reporting and Clear require real directories at both `session-inspector` and `sessions`. Redirected directories contribute no snapshots or bytes to the dashboard, and Clear reports an error.
- Snapshots are regular files with a 1–80 character stem of ASCII letters, digits, underscores or hyphens followed by `.json` or `.json.gz`. The writer hashes unsupported session IDs into that format. A copy named `session.backup.json.gz` stays outside the store. A file named `backup.json.gz` is still a managed snapshot.
- Clear removes managed files regardless of load limits and counts each stem once across memory and disk. Settings and temporary files stay intact. The dashboard uses `hasStoredSnapshots` to offer Clear even when the loader skipped every file, including empty snapshots. On older servers without that flag, Clear requires a loaded session even on retry.
- Clear enumerates and removes managed entries through the same validated directory. Linux lists through the descriptor under `/proc/self/fd` and macOS enumerates a duplicate descriptor. Both remove single names relative to the open directory.
- On Windows x64 the configured home and inspector need traversal and attribute access. Only the sessions directory requires listing. Clear checks both opened directory identities, enumerates regular files by handle and verifies the opened file ID against the listing. Disposition with POSIX semantics removes the name even with a delete-sharing reader. Native reparse attributes exclude redirected storage from loading, reporting and Clear.
- Loading and storage accounting exclude Windows reparse files when native attributes are available. Clear never falls back to deleting by an absolute path. Unsupported architectures recheck directory identities around the regular-file scan and return HTTP 501 with `session_clear_unsupported` only if managed files remain after clearing memory. The dashboard translates the retained warning in the active locale. A successful x64 Clear cannot verify removal of reparse files that ARM64 may load.
- Clear replaces the initial snapshot load for the current configuration directory. Any files left by a failed removal remain on disk for retry. They stay out of the live store until the next restart or a configuration directory change.
- Clear drops loaded turns and pending completions before touching disk. A directory failure cannot prevent memory cleanup, and a single file failure does not stop removal of other snapshots. Unsafe directories and storage errors return HTTP 500 without file details. A detail refresh cannot dismiss the Clear error or disable retry when no files are visible. A successful Clear dismisses it.

If a single compressed session exceeds the disk budget, the store drops raw copies and older turns first. A newest turn too large to fit remains available in memory only. Logs links use the unique stored conversation ID from matching rows. The search string stays out of the session URL.

## Module ownership

- `src/session-inspector/types.ts` — Shared DTOs for wire-ordered prompt blocks, cache cutoffs, prefix divergence, tree placement, and settings.
- `src/session-inspector/parser.ts` — Decomposes Anthropic Messages (`tools → system → messages`), OpenAI Responses (`instructions → tools → input`), OpenAI Chat (`system → tools → messages`), and Google Gemini payloads into structured blocks with markdown heading anchors, tool call/result name resolution, and `cache_control` preservation.
- `src/session-inspector/analyzer.ts` — Content-only prefix comparison (ignoring moving `cache_control` markers), token-calibrated cache cutoff estimation, and tree placement. A resolved continuation overrides prefix similarity. Unresolved deltas start a disconnected path. Full prompts still use prefix and compaction heuristics.
- `src/session-inspector/response-capture.ts` — Streaming SSE and non-streaming JSON response extractors across Anthropic Messages, OpenAI Responses, and OpenAI Chat Completions so every turn captures thinking, assistant text, tool calls, and upstream message/response IDs.
- `src/session-inspector/thread-reconstruct.ts` — Normalizes volatile per-turn billing headers (`x-anthropic-billing-header`) and reconstructs full wire-ordered context for server-side thread/delta continuations (`thread.continue` / `previous_response_id`) with automatic repair for legacy stored sessions.
- `src/session-inspector/store.ts` — Settings persistence, session grouping, deduplicated gzip persistence, bounded retention, and request/response capture lifecycle hooks wired via `src/session-inspector/request-log-hook.ts`.
- `src/session-inspector/snapshot-removal.ts`, `src/session-inspector/snapshot-removal-darwin.ts` and `src/session-inspector/snapshot-removal-windows.ts` — Snapshot directory identity checks, enumeration and handle lifetime for Clear.
- `src/server/management/session-inspector-routes.ts` — Lazy-loaded `/api/session-inspector/*` management endpoints registered in `src/server/management/route-registry.ts`.
- `gui/src/pages/Sessions.tsx` & `gui/src/components/session-inspector/` — Overview list and 4-column inspector (collapsible sessions rail, turn timeline/tree, structured prompt + model response view with markdown/code/XML formatting options & smart scroll memory, right-hand scroll-spy outline) under the `usage-logs` navigation group.

## Correlation and context boundaries

- `src/session-inspector/lineage.ts` reads session and thread identities for diagnostics only. `src/session-inspector/request-log-hook.ts` remembers ingress identity before request translation. Claude Code uses the [agent and parent-agent headers](https://code.claude.com/docs/en/llm-gateway-protocol) within the session. Codex uses the own thread and parent or shared session. A shared prompt cache key alone does not establish a parent. The inspector never forwards these hints. A request body marked by `src/responses/state/body-policy.ts` and its adapter projection are excluded from capture.
- The inspector taps JSON and SSE from a single stream so response rewrapping preserves client bytes. JSON capture stops at 8,388,608 UTF-16 code units. A larger response still reaches the client in full.
- A retry or outbound replacement keeps one turn and can correct its session. An explicit previous ID must match a unique earlier response on the same provider and wire protocol. A leading tool result can identify a missing predecessor through a unique captured tool call. Headerless inferred links expire after 30 minutes. A capability header alone establishes no continuation.
- The [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) chains message history. Top-level instructions and tools come from the current request. [Anthropic threads](https://platform.claude.com/docs/en/build-with-claude/message-threads) can inherit the initial system and tools. Reconstructed blocks are diagnostic only. The raw capture stays separate, and the proxy never inserts inspector history into inference.
- The dashboard keeps agent timelines separate and links immediate relatives. Missing parents and cycles cannot hide sessions. List and detail polling serialize reads per resource and abort obsolete selections. A pinned turn evicted by retention falls back to the latest available turn.

## Verification

- Backend parser, divergence, cutoff, tree placement, persistence, and management API coverage: `tests/server/session-inspector.test.ts`.
- GUI navigation and Session Manager rendering coverage: `gui/tests/sidebar-rows.test.ts` and `gui/tests/sessions-page.test.tsx`.
