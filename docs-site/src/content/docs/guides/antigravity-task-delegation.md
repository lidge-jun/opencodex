---
title: Antigravity Task Delegation
description: Opt-in local task delegation from Codex to the official Antigravity CLI (`agy acp --sandbox`) via MCP or `ocx agy-task`.
---

OpenCodex can delegate complete local engineering tasks from Codex to the unmodified official Antigravity CLI (`agy acp --sandbox`). Antigravity runs as an independent agent in an authorized workspace or worktree using its own reasoning, tools, sign-in, and permission engine, and returns a structured summary with independently observed git changes for Codex to review.

This workflow is **separate from the `antigravity-acp` model-routing provider**. OpenCodex's existing `antigravity-acp` restrictions (`agy_acp_interactive_only` and `agy_acp_local_only`) remain unchanged.

## Prerequisites and policy

- **Antigravity CLI version:** `agy` **1.5.3 or newer** (`1.5.28` or newer recommended), signed in locally via `agy acp --login` or `agy`.
- **Google terms and docs:** See the [Antigravity CLI (ACP, local)](/guides/api-key-catalog/#antigravity-cli-acp-local) policy summary and the official [ACP docs](https://antigravity.google/docs/cli/acp/), [Headless mode](https://antigravity.google/docs/cli/headless/), [CLI sandbox](https://antigravity.google/docs/cli-sandbox/), and [Agent permissions](https://antigravity.google/docs/agent-permissions/).
- **Opt-in and human-controlled:** Delegation is disabled by default (`config.agyDelegation.enabled` is `false`). `ocx agy-task enable`, `ocx agy-task disable`, and `ocx agy-task config` refuse agent-driven and CI runs (`agent_consent_required`) so coding agents cannot authorize new directories or change binary paths on your behalf.

## Enable and authorize workspaces

Run `ocx agy-task enable` in your own terminal to opt in and authorize one or more workspace directories:

```bash
ocx agy-task enable --workspace /path/to/your/worktree
ocx agy-task status
```

On Windows, you can specify a custom `agy.exe` path during setup (or set `OPENCODEX_AGY_BIN` to an absolute `.exe` path):

```powershell
ocx agy-task enable --workspace D:\Worktrees\my-repo --agy-bin "C:\Users\you\AppData\Local\agy\bin\agy.exe"
```

## Connect Codex via stdio MCP

Add the local stdio MCP server to your Codex `config.toml`:

```toml
[mcp_servers.opencodex_agy_task]
command = "ocx"
args = ["agy-task", "mcp"]
```

In a Codex chat, ask Codex to delegate a bounded task:

> "Use `delegate_antigravity_task` in `/path/to/your/worktree` to fix the parser bug and run its unit tests, then review the changed files and test evidence."

Codex invokes `delegate_antigravity_task` with `{ task, workspace, constraints?, acceptanceCriteria?, model?, reasoningEffort?, timeoutMs?, mode? }`. OpenCodex validates the request, launches `agy acp --sandbox` in that canonical workspace, and returns:

- `status`: `completed`, `partial`, `failed`, `cancelled`, `timed_out`, `permission_refused`, `unavailable`, `login_required`, `quota_exhausted`, `invalid_request`, or `busy`
- `changedFiles` and `observed`: workspace-relative changes captured from pre/post git `HEAD`, staged index blobs, and worktree file SHA-256 digests (`attribution: "workspace_delta_not_process_isolated"`, `verificationExecutedByOpenCodex: false`)
- `completion`: separates `protocolCompleted`, `permissionRefused`, `partialExecution`, `agentReportedOutcome`, and `independentlyVerified: false`
- `agentReported`: redacted summary, claimed files, and verification claims from Antigravity
- `diagnostics`: sanitized status code, message, CLI version, `executionMode`, and truncation flag

## Workspace boundaries, permissions, and cancellation

- **Workspace selection.** Add the specific project directory you intend to use. Choose a directory separate from `OPENCODEX_HOME` so neither contains the other. OpenCodex ignores overlapping entries in existing allowlists. It resolves symlinks and Windows junctions, checks the workspace again before launch, rejects filesystem roots, and blocks concurrent tasks in overlapping workspaces (`workspace_busy`).
- **Native ACP execution modes and permissions:** OpenCodex never passes `--dangerously-skip-permissions` and always refuses interactive `session/request_permission` prompts with `cancelled`. `executionMode` defaults to `"default"`. A human operator can authorize Antigravity's native ACP `accept-edits` or `auto` mode (`ocx agy-task enable --workspace ... --mode auto`); per-task `mode` requests can narrow privileges (for example to `plan` or `default`) but cannot exceed the configured ceiling. Any run with a permission refusal returns `permission_refused` or `partial`, never `completed`.
- **Timeout and cancellation:** Tasks are bounded by `defaultTimeoutMs` (default `300000` ms, max `1800000` ms) during ACP execution (startup checks the deadline between operations, so individual pre-spawn steps such as binary validation or Git capture can exceed it), and by `maxConcurrentTasks` (default `2`, max `4`). Pre-run Git capture, post-execution Git capture/diffing, and mandatory cleanup can extend total task duration beyond `defaultTimeoutMs`. Caller aborts or timeouts attempt to send `session/cancel` when a prompt is active (earlier cancellations finish without sending `session/cancel`) and attempt process-tree cleanup, but a `cancelled` or `timed_out` result does not guarantee all descendant processes stopped. If cleanup is unconfirmed (`cleanupUnconfirmed: true`, including on Windows if the `agy` leader process exits before process-tree termination is confirmed), the workspace remains locked until a human verifies that no lingering processes remain and runs `ocx agy-task enable` (or `ocx agy-task disable` followed by `ocx agy-task enable` when keeping delegation enabled). Those reset commands clear all currently recorded `unconfirmed_cleanup` locks and dead-owner `child_launched` locks while preserving live active tasks (pause new task launches and wait for all active tasks to finish before verifying affected workspaces and resetting). If an MCP host could not persist an unconfirmed cleanup, retrying through that host while lock storage is still unavailable returns `delegation_lock_unavailable`, and retrying once lock storage recovers publishes the taint durably and returns `workspace_busy`: restore lock storage, verify the workspace, run `ocx agy-task enable` (or `ocx agy-task disable` followed by `ocx agy-task enable`) to reset locks, and then retry (or stop that MCP process and reset). Separately, if cleanup was confirmed but releasing the shared lock failed (`lockReleaseFailed: true`), the shared entry can remain `child_launched`: for an MCP host, another operation in that same owning host reconciles and clears the pending release once storage recovers; for one-shot `ocx agy-task run` CLI invocations (or after stopping the MCP process), verify the workspace and run `ocx agy-task enable` (or `ocx agy-task disable`).
- **Direct CLI invocation:** You can also run a single task directly from a terminal:

```bash
ocx agy-task run --workspace /path/to/your/worktree --task "Fix the parser bug and run bun test" --json
```

## Policy boundary: AGY inside `combos` (task delegation only) vs raw proxy blocking

Antigravity Terms of Service Section 6(b) permits calling the unmodified Antigravity harness as a tool or subagent, while prohibiting repurposing it as a raw model proxy for an external agent loop or inference backend.

- **AGY as a `config.combos` target executes via official task delegation only:** You can include `antigravity-acp` models in standard `config.combos` using any strategy (`failover`, `round-robin`, `random`, `least-used`, `reset-window`, or `jev`) without being forced into GPT-first ordering. When a strategy selects an `antigravity-acp` target, OpenCodex intercepts it and delegates through `agy acp --sandbox` (`AgyDelegationSessionPool`) — never through the turn-level raw model proxy (`src/adapters/agy-acp/adapter.ts`). Combo `decisionModel`, Mistral Vibe combo targets, unattended selectors (`memoryModels`, `shadowCallIntercept`), and automatic compaction remain blocked for `antigravity-acp`.
- **Direct Codex subagent execution (`isThreadSpawnRequest`):** When `agyDelegation.enabled` is `true`, Codex subagent settings (`subagentModels`, `subagentModelFallback`, `subagentModelFallbackByModel`, managed `injectionModel`, and role TOML pins) accept `antigravity-acp/*` and AGY-containing `combo/<id>`. Spawned subagent turns targeting `antigravity-acp` (directly or via fallback) are intercepted before raw-proxy preflight and executed via `AgyDelegationSessionPool` (`agy acp --sandbox`) with the same multi-layer workspace/session checks and same-task follow-up reuse. When `agyDelegation.enabled` is `false`, stock `403 agy_acp_interactive_only` remains in effect. Unreadable encrypted Codex V2 `agent_message` tasks fail closed with `400 agy_encrypted_task_unreadable`.
- **Safe mid-session switch boundaries and multi-layer workspace auth:** Mid-session auto-switching is allowed only at 0-byte task entry, after confirmed tool execution (`function_call_output`), or for same-task follow-ups bound to an active AGY session; it aborts immediately on mid-stream output, compaction turns, or uncertain/dangling/mutating tool outcomes. Handoff sends only a structured 3-part summary (last completed work, confirmed tool results, remaining goal) and never replays full conversation history. Requested `cwd` hints must pass `agyDelegation.enabled`, real directory checks, `realpath` symlink guards, `allowedWorkspaces` containment, `executionMode` ceilings, and session owner/workspace binding checks.
- **Automatic compaction (`triggers: ["auto"]`) remains blocked for `antigravity-acp`:** Automatic compaction is unconditionally refused on Antigravity (even when `OCX_AGY_ACP_DELEGATION=1` is set) and excluded from combo recovery eligibility. When an automatic compaction request targets `agy-acp` (directly, via an AGY-containing combo, or on a lane switched to AGY), it is locked strictly to `openai/gpt-6-luna` (never falling back to another GPT model or Antigravity). If `openai/gpt-6-luna` is unconfigured, disabled, quota-exhausted, or errors, automatic compaction aborts with `auto_compaction_manual_required` instructing you to run `/compact` manually. Non-AGY `compactionRouting` behavior (GPT models, `combo/<id>`, aliases, and bare GPT-only Combo IDs) and manual `/compact` remain intact.
- **Whole-task `config.taskDelegationCombos` (`delegate_task_combo`):** Operates strictly at task granularity, separate from turn-level model combos. In standalone MCP processes, GPT quota headroom is read passively from the local proxy's `/api/quota-pool` endpoint with on-disk cache fallback (and `codexAccountId` forwarding for account-pinned targets). All available GPT targets are tried in priority order with public `timeoutMs` (`5000..1800000`) enforced via internal remaining budgets across GPT, JEV, and AGY (local execution errors, aborts, and timeouts never fall back). Explicit unknown `sessionId` returns `session_not_found` instead of starting a new task; one-shot `ocx agy-task run` rejects `--session` with exit code `64`. If all GPT targets are exhausted or fail, OpenCodex runs a single task-entry JEV decision (wiring the routed model invoker when `decisionModel` is set) to pick an `agy-acp` model (omitting `thought_level` for Orchestrator models) and delegates the entire task to unmodified `agy acp --sandbox`. Subsequent follow-ups carrying `sessionId` over MCP reuse the active ACP session without per-turn proxy calls or replaying full conversation history.
- **Session pool guards:** Enforces cross-process concurrency `1` (and `1` prompt per session) via `acquireCrossProcessSlot`, pins and re-validates workspaces before spawn, verifies `markChildLaunched()` before launch/follow-up, runs `applyModeOrProceed()` on live follow-ups, sends `session/delete` and temporarily excludes models on `agy_model_not_offered`, opens a circuit breaker on `401`/`403`, applies cooldown backoff on `429` and consecutive failures, blocks recursive delegation (`OCX_AGY_DELEGATION_ACTIVE`/`OCX_AGY_DELEGATION_DEPTH`), preserves `retryable: false` / `doNotRetry: true` whenever `permission_refused` is observed (including `agy_acp_cancelled`), and retains workspace blocks when process-tree cleanup cannot be confirmed across any pool lifecycle path.
