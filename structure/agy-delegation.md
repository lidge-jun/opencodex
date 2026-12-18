# Explicit Antigravity Task Delegation

`src/agy-delegation/` implements opt-in, local-only task delegation from Codex (via stdio MCP or `ocx agy-task`) to the unmodified official Antigravity CLI (`agy acp --sandbox`). It is separate from the `antigravity-acp` model-inference provider (`src/adapters/agy-acp/adapter.ts`) and leaves `agy_acp_interactive_only` and `agy_acp_local_only` (`src/adapters/agy-acp/policy.ts`) unchanged.

## Opt-in configuration and consent boundary

- `config.agyDelegation` (`src/types/config.ts`, `src/agy-delegation/config.ts`) defaults to disabled (`enabled: false`, empty `allowedWorkspaces`, `defaultTimeoutMs: 300_000`, `maxConcurrentTasks: 2`, `executionMode: "default"`).
- `src/config/schema/config-schema.ts` uses `.optional().catch(undefined)` so a malformed hand-edit disables delegation rather than discarding unrelated provider configuration; `src/config/diagnostics.ts` rejects invalid `agyDelegation` writes via `validateAgyDelegationConfigCandidate`, and `src/config/live-reconcile.ts` keeps `agyDelegation` rebaseable so an initial CLI opt-in is preserved across unrelated live proxy saves.
- `src/cli/agy-task-command.ts` enforces `isAgentDriven()` (`src/cli/agent-driven.ts`) on stored-config mutations (`enable`, `disable`, `config`) and on `mcp` startup overrides (`--allow-workspace`, `--agy-bin`): agent-driven and CI runs are refused with `agent_consent_required` so coding agents cannot self-enable delegation, widen `allowedWorkspaces`, or override `binaryPath` (plain `ocx agy-task mcp` remains allowed). `ocx agy-task run` never accepts a `--agy-bin` flag, and `src/cli/config-command.ts` refuses `agyDelegation` on `set`/`unset` and ignores/preserves persisted `agyDelegation` on `import`.
- `src/cli/dispatch.ts` dynamically imports `agy-task` without adding lines to `src/cli/index.ts`; `src/cli/preflight-exemptions.ts` exempts `agy-task` from Codex shim auto-restore.

## Workspace authorization and process lifecycle

- `src/agy-delegation/workspace.ts` (`validateAuthorizedWorkspace`) requires an absolute path without control characters, resolves symlinks and Windows NTFS junctions (`realpath`), confirms a directory, rejects filesystem roots and paths inside `OPENCODEX_HOME` (`getConfigDir()`), and requires containment within at least one canonicalized entry of `allowedWorkspaces`. On `win32`, `isPathWithinRoot` compares paths case-insensitively and rejects cross-drive paths.
- `src/agy-delegation/runner.ts` (`runAgyDelegatedTask`) reuses leaf helpers from `src/adapters/agy-acp/` (`binary.ts`, `env.ts`, `process.ts`, `shutdown.ts`, `stderr.ts`, `output-redaction.ts`, `quota-banner.ts`, `error-envelope.ts`, `acp.ts`, `options.ts`):
  - Verifies `agy --version >= 1.5.3` offline in a private temp directory (`createTurnWorkspace` + `agyAcpProbeEnv`).
  - Launches `agy acp --sandbox` directly (`shell: false`, never `--dangerously-skip-permissions`) with `cwd` set to the canonical authorized workspace, `clientCapabilities: {}`, and `mcpServers: []`.
  - Antigravity owns its complete execution loop inside `session/prompt`; `tool_call` updates are counted only as progress heartbeats (`observed.toolCallsObserved`) and never captured as Codex tool calls.
  - Every `session/request_permission` request is answered with `permissionCancelledFrame`; turns with permission refusals never report `completed` (they return `permission_refused` when blocked or `partial` when partial output/edits occurred), and `completion` explicitly separates `protocolCompleted`, `permissionRefused`, `partialExecution`, `agentReportedOutcome`, and `independentlyVerified: false`.
  - Enforces `maxConcurrentTasks` and per-workspace overlap locking via an OS-backed SQLite mutex and 3-state cross-process lock registry (`src/agy-delegation/lock.ts`: `admitted`, `child_launched`, `unconfirmed_cleanup`) with atomic state writes, fail-closed unknown-epoch local tainting, pending-release reconciliation (`lockReleaseFailed`), and `ClearDelegationLocksResult` retention reporting (with optional `expectedEntries` targeting). Enforces `executionMode` privilege ceiling (`plan` < `default` < `accept-edits` < `auto`) via official ACP `mode` config option, TOCTOU workspace re-validation before spawn, `timeoutMs`, `AbortSignal` (`session/cancel` + 1.5s grace), `MAX_ACP_PROMPT_BYTES` UTF-8 prompt cap, pre-prompt mode/model confirmation, bounded output (`MAX_OUTPUT_CHARS`), secret redaction (`AcpTurnOutput`), and fail-closed process-tree cleanup (`reapProcessTree` + `trackAgyChild`, keeping Windows workspaces locked whenever process-tree termination is not confirmed even if the leader exited).
  - Captures bounded read-only pre/post workspace snapshots (`src/agy-delegation/git-evidence.ts`: `HEAD`, staged index blobs, and SHA-256 digests of dirty/untracked worktree files) to detect content edits on already-dirty files and separate independently observed `changedFiles` (`attribution: "workspace_delta_not_process_isolated"`) from `agentReported` claims.

## Local stdio MCP surface

- `src/agy-delegation/mcp-server.ts` (`serveAgyDelegationMcp`, `ocx agy-task mcp`) exposes `delegate_antigravity_task` over stdio using `@modelcontextprotocol/sdk`. It is inert at import and startup, re-reads live `config.agyDelegation` on each call, emits `notifications/progress` when a progress token is supplied, and aborts in-flight tasks on client disconnect or signal.

## Verification boundaries

- `tests/adapters/agy-delegation-runner.test.ts` covers successful delegation, disabled refusal, workspace/symlink/Windows path boundaries, missing/old CLI, permission refusal, cancellation, timeout, concurrency limits, quota banners, and secret redaction with deterministic fake ACP child streams.
- `tests/cli/cli-agy-task.test.ts` covers CLI argument parsing, `agent_consent_required` enforcement, human enable/status/disable flow, and MCP `delegate_antigravity_task` handshake/invocation.
- `tests/config/agy-delegation-config.test.ts` covers load-time degradation, write-time validation, Windows `binaryPath`, and preservation of `agy_acp_interactive_only` and `agy_acp_local_only`.
