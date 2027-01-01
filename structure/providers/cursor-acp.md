# Cursor CLI (ACP) Provider

`src/adapters/cursor-acp/` drives the official Cursor CLI (`cursor-agent --disable-auto-update acp`)
over the Agent Client Protocol (ACP v1) as the legacy `cursor-acp` provider preset
(`data/providers/registry.v1.json`), leaving the existing Connect/protobuf
`src/adapters/cursor/` adapter untouched. The preset stores its `deprecated` text directly in
`data/providers/registry.v1.json`. `CURSOR_ACP_MIGRATION_METADATA` in
`src/adapters/grok-acp/metadata.ts` describes the migration separately. New installs select
`grok-acp` (unified Grok Build ACP) or `cursor` (Cursor OAuth) while saved `cursor-acp` configs
continue resolving and routing without breakage.

## Launch, Environment, and Grok Build Refusal

- `binary.ts` resolves an explicit absolute `OPENCODEX_CURSOR_ACP_BIN` override or `cursor-agent` on
  `PATH` (never bare `agent`). Version verdicts are cached per executable identity
  (`realpath + dev/ino/size/mtime/ctime`); unreadable probes are not cached.
- **Grok Build refusal**: because the unified Grok Build installer can shadow `cursor-agent`,
  `binary.ts` rejects any binary whose `--version` output contains `grok` (distinguishing the
  unified binary via canonical path or SHA-256 against `grok` binaries on `PATH`, `~/.grok/bin`, and
  `~/.local/bin` without executing them) and `adapter.ts` rejects any ACP `initialize` response
  whose `agentInfo.name`, `agentInfo.title`, or `agentInfo.version` contains `grok`.
- `env.ts` builds a scoped environment from `baseScopedEnv()` with `NO_COLOR=1`, scrubs unrelated
  provider credentials (`OPENAI_*`, `ANTHROPIC_*`, `GEMINI_*`, `XAI_*`, `GOAT_*`, `OPENCODEX_*`,
  etc.), allows only `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN`, validates optional `proxy`/`noProxy`
  egress, and prepares a private `0o700` `<profileHome>/cursor` directory when a profile home is
  configured — refusing symbolic links and pinning `CURSOR_CONFIG_DIR` last.

## ACP Protocol, Extensions, and Capture-Only Client Tools

- `acp.ts` sends `initialize` with `clientCapabilities._meta = { parameterizedModelPicker: true,
  subagents: {} }` and no unserved `fs` or `terminal` capabilities, selects `agent` / `plan` (with
  `ask` fallback) / `ask` session modes via `session/set_mode`, validates/selects requested models
  via `session/set_config_option`, and folds `cachedRead` / `cachedWrite` into inclusive
  `OcxUsage.inputTokens`.
- `ext.ts` handles `cursor/update_todos` (per-session merge/replace/cancel with `toolCallId ->
  sessionId` tracking), `cursor/ask_question`, `cursor/create_plan`, and unknown `cursor/*`
  requests immediately so the JSON-RPC loop never hangs.
- `mcp-identity.ts` normalizes Cursor's MCP tool shape (`rawInput: { providerIdentifier, toolName,
  args }`) and `session/request_permission` fenced JSON blocks before `client-tools.ts` captures
  calls for OpenCodex's capture-only MCP server (`src/adapters/codebuddy/mcp-server.ts`). Emitted
  tool call IDs are always 37-character `call_<32hex>` strings so clients with 40-char ID limits
  never rewrite them. During cancellation the adapter drains late sibling calls and keeps proxy-cancelled
  siblings while discarding explicit failures. It fits retained images before projecting the prompt and
  checks media against the capabilities of the current session.
- `probe.ts` parses `cursor-agent --version`, `status`, and `--list-models` (`<id> - <label>`,
  stripping `(default)` / `(current)`), classifies 401/auth errors into an actionable
  `cursor-agent login` / `CURSOR_API_KEY` hint, and backs live model discovery in
  `src/codex/catalog/provider-models.ts`. The ACP initialization probe supplies observed input modalities.

## Zero Prompt-Cache Breakage and Process Cleanup

- `session-cache.ts` keeps initialized `cursor-agent acp` children alive across turns (15-minute
  live TTL, 30-minute resume TTL, capped at 8 live and 64 kept sessions), keyed by
  `parsed._acpResumeOwner`.
- Before reusing a live child or issuing `session/resume` / `session/load`, `takeKeptCursorSession`
  verifies the full canonical history prefix hash (including assistant `toolCall` IDs/names/args and
  `toolResult` `toolCallId`/`isError`), requested model, system prompt hash, canonical tool catalog
  hash, executable identity, and profile key. Any compaction, edit, or drift retires the stale
  session and starts a fresh `session/new`.
- `process.ts` and `shutdown.ts` isolate each session in a private `0o700` workspace outside the
  OpenCodex home (reused across resumed turns of that session, with per-turn tool-catalog
  subdirectories only when a fresh process stages client tools), reap detached POSIX process groups
  (`-pid`) and Windows process trees (`taskkill /PID <pid> /T /F`), and register async teardown plus
  synchronous fallback in `src/lib/optional-shutdown-hooks.ts`.
  On Windows the release of a kept session ends the input after the tree kill, because `taskkill` needs a live leader.
  A `cursor-agent.cmd` starts as described under [Windows batch launchers](../home-lease.md#windows-batch-launchers).

Tests: tests/adapters/cursor-acp-protocol.test.ts, tests/adapters/cursor-acp-adapter.test.ts.
