---
title: Antigravity Task Delegation
description: Opt-in local task delegation from Codex to the official Antigravity CLI (`agy acp --sandbox`) via MCP or `ocx agy-task`.
---

OpenCodex can delegate complete local engineering tasks from Codex to the unmodified official Antigravity CLI (`agy acp --sandbox`). Antigravity runs as an independent agent in an authorized workspace or worktree using its own reasoning, tools, sign-in, and permission engine, and returns a structured summary with independently observed git changes for Codex to review.

This workflow is **separate from the `antigravity-acp` model-routing provider**. The provider has its own restrictions (`agy_acp_interactive_only` and `agy_acp_local_only`), including a refusal for recognized automatic compaction.

Codex calls the MCP tool explicitly. This integration does not intercept or replace Codex's native subagent tool. The delegated prompt contains the task and its requested constraints, and Antigravity owns execution inside its session. Google permits calling the unmodified harness as a tool or subagent through supported interfaces under its [terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/). Account enforcement outcomes are not guaranteed.

## Route automatic compaction separately

To route recognized automatic Codex compaction requests to an available, separately authenticated OpenAI provider, configure the existing `compactionRouting` setting in OpenCodex's `config.json`. Replace the example model with one your configured `openai` provider actually supports.

```json
{
  "compactionRouting": {
    "model": "openai/gpt-6.2-sol",
    "triggers": ["auto"]
  }
}
```

This setting applies to recognized automatic compaction requests. It does not change ordinary task routing and requires a working OpenAI provider and quota. Compaction transmits conversation context to the selected provider. For trigger detection, scope, and native endpoint limitations, see [compaction routing](/reference/configuration/server/#compaction-routing).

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
