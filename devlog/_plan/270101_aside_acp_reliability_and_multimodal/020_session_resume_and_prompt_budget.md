# WP3 & WP4: HTTP/Aside Session Affinity, Resume Continuity, and Dynamic Prompt Replay Budget

Parent PRD: [000_prd.md](./000_prd.md)

---

## WP3: Fix Zero-Reuse ACP Sessions on Aside & HTTP Chat Completions

### 3.1 Verified Root Cause Chain

Observed in production (`166` consecutive `antigravity-acp` turns from Aside):
- **`cachedInputTokens: 0` on 100% of turns.**
- **`firstOutputMs: 6,000–8,600 ms` on every turn** (new `agy acp --sandbox` spawn + `initialize` + `session/new` every turn).
- **Root cause in 3 linked gaps:**
  1. `src/clients/config-export.ts` (`PI_DEVELOPER_ROLE_OPTIONS`) sets `{ foldDeveloperRole: true }` for Aside and **omits `sendSessionAffinityHeaders: true`**, whereas Aside's daemon binary natively supports `compat.sendSessionAffinityHeaders: true` (and already uses it on built-in models).
  2. `src/server/responses/request-prepare-subagent.ts:81` reads `inboundOwnThreadId` **only** from `req.headers.get("thread-id")`:
     ```ts
     const inboundOwnThreadId = req.headers.get("thread-id")?.trim() || undefined;
     ```
     OpenAI Chat Completions clients (Aside, Pi, OpenClaw, Hermes) send `session-id` / `x-session-id` / `x-conversation-id` / `prompt_cache_key`, **never** `thread-id`.
  3. `src/server/responses/replay-owner.ts:50-65` (`httpAcpResumeOwner`) returns `undefined` whenever `ownThread` is absent, disabling `keepSession()`, `takeKeptSession()`, and `parked-mcp` completely.
  4. Even once `_acpResumeOwner` is active, Aside injects mid-conversation `<recalled_memories>` `system-message` items (translated to `role: "developer"` by `src/chat/inbound.ts:539`) **between parallel tool results** (e.g., `assistant[call A, call B] -> toolResult[A] -> developer[<recalled_memories>] -> toolResult[B]`).
     - In `src/adapters/acp-core/parked-store.ts` (`readResults`), any message whose role is not `toolResult` or `assistant` sets `mixed = true`, aborting the live parked turn and forcing a cold replay.
     - In `src/adapters/agy-acp/session-store.ts` (`takeKeptSession`), `systemKeyOf(parsed)` hashes the entire system prompt; if a client mutates a dynamic timestamp or trailing metadata in system text, or if `prefixHash` mismatches due to client-side message normalization, the kept session is evicted without diagnostic visibility.

### 3.2 Design & Code Changes

1. **Enable `sendSessionAffinityHeaders: true` for Aside Export (`src/clients/config-export.ts`):**
   - Update Aside's export options to `{ foldDeveloperRole: true, sendSessionAffinityHeaders: true }` (verify against Aside daemon binary which headers it emits when `sendSessionAffinityHeaders: true` is enabled: `session-id`, `x-session-id`, `x-client-request-id`, etc. — verify exact header names before coding!).
   - Keep Prime's options unchanged unless verified separately.

2. **Expand HTTP ACP Resume Thread Identity (`src/server/responses/request-prepare-subagent.ts` & `src/server/responses/replay-owner.ts`):**
   - Introduce a dedicated helper `httpAcpSessionThreadId(req, originalBody)` (separate from strict Codex `inboundOwnThreadId = thread-id` so Codex WebSocket/strict-replay invariants are untouched!):
     - Precedence:
       1. `req.headers.get("thread-id")`
       2. `req.headers.get("session-id")`
       3. `req.headers.get("x-session-id")`
       4. `req.headers.get("x-conversation-id")`
       5. Non-shared `prompt_cache_key` (only when `promptCacheKeyIsSharedCohort !== true` and non-blank, bounded length <= 256 chars, no control chars).
   - Security invariant: `httpAcpResumeOwner()` **must** keep binding the key to `principal` (`responseReplayOwnerKey(principal, JSON.stringify(["http", thread]))`), so two different API keys or principals can never collide or hijack each other's kept ACP session even if they send the same `session-id`.
   - When `options.inboundWire === "chat"` and a loopback client sends no session header at all, evaluate a safe opt-in fallback scoped strictly to `(principal, first-user-message + system-prompt prefix hash)` vs requiring explicit header — **prefer explicit `sendSessionAffinityHeaders: true` header as primary**, and only consider prefix-keyed loopback fallback if clearly isolated per principal + `model` + `prefixHash` with strict single-flight locking so concurrent tabs cannot collide.

3. **Handle Benign Mid-Batch `developer` Reminders in `parked-store.ts` & `agy-acp/tool-wait.ts`:**
   - In `src/adapters/acp-core/parked-store.ts` (`readResults`):
     - When `messages` after the last assistant tool-call batch contains `toolResult` messages for all `callIds` **plus** trailing/interleaved `developer` messages (such as Aside's `<recalled_memories>` playbooks):
       - Do **not** blindly discard the live parked turn as `mixed` if every expected `callId` has a matching `toolResult` and there is no new substantive `user` turn.
       - Either fold the mid-batch `developer` note into a non-destructive appendix on the final tool result (labelled `[context note]`) OR cleanly transition via `resume-delta` (preserving the live ACP child and sessionId rather than killing the process and triggering full replay!).
       - Prefer **preserving the live session via `resume-delta`** when a new `developer`/`user` message arrives alongside tool results, and **direct `parked-mcp` delivery** when only `toolResult`s arrive (or when `<recalled_memories>` can be attached safely without losing tool semantics).
   - In `src/adapters/agy-acp/tool-wait.ts` (`toolContinuation`): ensure interleaved `developer` items do not cause false "incomplete call batch" 400 errors!

4. **Session Continuity Telemetry (`usage.jsonl` / `debugProviderDiagnostic`):**
   - Emit structured diagnostic fields (non-sensitive enum only: `resumeMode: "parked-mcp" | "live-resume" | "cold-resume" | "full-replay"`, `missReason?: "no_owner" | "ttl_expired" | "prefix_mismatch" | "system_changed" | "tools_changed" | "resume_rejected"`) so future regressions are immediately visible in diagnostics without exposing prompt text.

### 3.3 Acceptance Criteria (WP3)
- Aside `models.json` exports `compat.sendSessionAffinityHeaders: true` alongside `compat.supportsDeveloperRole: false`.
- Multi-turn `POST /v1/chat/completions` with `session-id` header targeting `antigravity-acp`, `cursor-acp`, or `grok-acp` reuses the live kept ACP process on turns 2..N (`full-replay` count = 1, `resume-delta` / `parked-mcp` count = N-1).
- Parallel tool calls with an interleaved `developer` (`<recalled_memories>`) message neither return 400 nor force a cold clipped full replay.
- Cross-principal isolation test confirms API key A and API key B sending identical `session-id` never share a kept session.

---

## WP4: Eliminate 180 KB Full-Replay Amnesia (Dynamic ACP Prompt Budget)

### 4.1 Verified Root Cause

- `src/adapters/acp-core/prompt.ts`:
  ```ts
  export const MAX_ACP_PROMPT_BYTES = 180_000;
  ```
- `src/adapters/agy-acp/prompt-budget.ts` uses `MAX_ACP_PROMPT_BYTES` (180 KB) for all models regardless of context window.
- Meanwhile `MAX_ACP_LINE_BYTES = 8 * 1024 * 1024` (8 MiB) and `gemini-4-neon` / `claude-opus-5-5` have **1,000,000–1,048,576 token** context windows (~3–4 MB of UTF-8 text!).
- Observed production impact:
  - Aside multi-tool sessions quickly reach 300–570 KB (`wireBytes: 343,143 .. 570,267`).
  - Whenever a turn hits `full-replay` (turn 1 after sleep/restart, resume fallback, or session miss), `buildAcpPrompt()` clips away >50% of the conversation — specifically deleting earlier `SKILL.md` and playbook `toolResult` blocks.
  - Because `ACP_TRUNCATION_NOTICE` does not tell the model *which* earlier tool calls/skills were dropped, the model hallucinates stale API endpoints, wastes 2+ minutes writing huge failing scripts, and re-reads files it already read.

### 4.2 Design & Code Changes

1. **Dynamic Replay Budget Scaling (`src/adapters/acp-core/prompt.ts`, `src/adapters/agy-acp/prompt-budget.ts`, `src/adapters/cursor-acp/acp.ts`, `src/adapters/vibe-acp/acp.ts`):**
   - Replace the static 180 KB ceiling with a helper `resolveAcpPromptBudgetBytes(options)`:
     - Derive text budget from the resolved model's `contextWindow` (when known) minus reserved output headroom and image/frame overhead:
       - Default floor (unknown or <= 200k context): **256 KB** (up from 180 KB, preserving backward safety on smaller models).
       - Large-context models (>= 500k context, e.g., 1M Gemini/Claude): **1,024 KB (1 MiB)** default text budget, configurable via `OPENCODEX_ACP_MAX_PROMPT_BYTES` (clamped safely to `[64 KB, 2 MiB]`).
     - Always enforce the hard wire invariant: `promptTextBytes + imageBytes + jsonOverhead <= MAX_ACP_LINE_BYTES` (8 MiB) before sending `session/prompt`, shrinking text budget proportionally if inline images consume part of the 8 MiB line cap.
   - Check whether `agy acp` stdio pipe or JSON-RPC reader imposes a smaller line limit (run a live probe against local `agy 1.6.7` with 256 KB, 512 KB, and 1 MiB prompts during implementation before finalizing the upper clamp!).

2. **Smarter Priority Preservation Under Clipping (`src/adapters/agy-acp/prompt-budget.ts`):**
   - When clipping still triggers (e.g., >1 MiB transcript):
     - Keep `latestUser`, `priorUser`, `priorReply`, paired `toolCall`+`toolResult` of the final turn, **and** preserve compact summaries/headers of dropped tool results (e.g., `[dropped earlier tool result: read_file / execute_code — re-read if needed]`) instead of silently erasing all trace of earlier steps.
     - Keep `systemPrompt` deduplicated when `systemOnSession === true` (already done on `session/new`, ensure `full-replay` does not double-count system text against the body budget).
     - Guarantee a large single `toolCall` argument (e.g., 35–50 KB REPL code) in the immediately preceding turn is never corrupted mid-JSON when clipped.

3. **Observability:**
   - Record `promptClipped: true`, `ingressBytes`, `promptBytes`, `blocksDropped` in diagnostic telemetry whenever clipping activates so operators can detect truncation immediately.

### 4.3 Acceptance Criteria (WP4)
- Live probe confirms `agy acp` accepts the chosen budget ceiling (e.g., 1 MiB) cleanly without stdio/JSON-RPC error.
- Replaying a 400 KB Aside multi-tool conversation into `antigravity-acp/gemini-4-neon` preserves 100% of earlier skill/playbook tool results with `blocksDropped === 0` and no `ACP_TRUNCATION_NOTICE`.
- Replaying an intentionally oversized (>2 MiB) conversation clips cleanly under `MAX_ACP_LINE_BYTES`, keeps tool-call pairs atomic, preserves all inline image markers, and leaves an explicit omitted-block index.
- All existing tests in `tests/adapters/agy-acp-prompt-budget.test.ts` pass (updated only where assertions explicitly pinned the old 180 KB constant, with explicit tests for both default and large-context tiers).
