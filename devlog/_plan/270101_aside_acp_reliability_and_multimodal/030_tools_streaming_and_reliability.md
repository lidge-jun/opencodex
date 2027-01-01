# WP5, WP6 & WP7: Tool Bridge Reliability, Streaming Keepalive, 502 Transparency, and Rust Parity

Parent PRD: [000_prd.md](./000_prd.md)

---

## WP5: ACP Tool Bridge Reliability (`disabledTools`, `parked-mcp` Wiring, Prompt Hygiene)

### 5.1 Verified Root Causes

1. **Built-in Tool Restriction Surface (`AGY_CLIENT_TOOL_DISABLED_BUILTINS`):**
   - `src/adapters/agy-acp/acp.ts` disables 15 built-in tools (`read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `run_workflow`, `define_subagent`, `invoke_subagent`, `manage_subagents`, `send_message`, `ask_question`, `update_steps`, `swarm`, `list_resources`, `read_resource`) plus `schedule`, while intentionally keeping `search_web` enabled by default (`tests/adapters/agy-acp-builtin-permission.test.ts:28-38` explicitly asserts `search_web` stays enabled).
   - Do **not** break `agy-acp-builtin-permission.test.ts` by unconditionally disabling `search_web`. Instead, audit `agy 1.6.7`'s built-in tool list for any other newly added local filesystem/execution built-ins that violate `restrictLocalBuiltins`, and keep `native/ocx-acp/src/protocol.rs` strictly aligned with TypeScript's authoritative `AGY_CLIENT_TOOL_DISABLED_BUILTINS`.

2. **`agy-acp` still cancels every tool-call prompt instead of using `acp-core/parked-mcp`:**
   - `origin/dev` landed `src/adapters/acp-core/parked-mcp.ts` + `parked-store.ts` + `parked-turn.ts` (commit `e26d6de9500`), and live `agy 1.6.7` advertises `mcpCapabilities: { http: true }`.
   - Yet `agy-acp/turn-driver.ts` / `turn-protocol.ts` still uses capture-only stdio MCP (`codebuddy/mcp-server.ts`) + `session/cancel` on every tool call.
   - Consequences:
     - Every tool call cancels the in-flight `session/prompt`, risking dropped sibling tool calls arriving after the cancelled prompt reply (`CANCEL_SETTLE_MS` race documented in `adapter.ts`).
     - Resuming after cancel injects synthetic transcript formatting instead of returning native MCP `tools/call` results to the exact tool invocation inside `agy`'s model context.
     - Prompt cache stability degrades whenever `session/cancel` invalidates the agent's internal tool-call turn state.

3. **Thinking churn from heavy `tools.instruction` collision:**
   - Observed in live thinking logs (multi-turn Notion workflow): every turn the model spends hundreds of reasoning tokens reconciling OpenCodex's injected MCP tool routing instruction against Antigravity CLI's built-in tool system prompt.

### 5.2 Design & Code Changes

1. **Audit & Align `AGY_CLIENT_TOOL_DISABLED_BUILTINS` (TS + Rust):**
   - Keep `"search_web"` enabled by default per `tests/adapters/agy-acp-builtin-permission.test.ts:28-38`.
   - Audit `agy 1.6.7`'s full built-in tool list to ensure no newly added local filesystem/execution built-ins are left un-disabled when `restrictLocalBuiltins === true`, and ensure `native/ocx-acp/src/protocol.rs` matches `src/adapters/agy-acp/acp.ts` exactly.

2. **Wire `acp-core/parked-mcp` into `agy-acp` (with clean fallback to `capture-turn`):**
   - When `acpAgentSupportsHttpMcp(agentCapabilities)` is `true` and the turn has client tools + a valid `_acpResumeOwner`:
     - Start loopback `openAcpToolBridge()` for the session and pass its HTTP MCP server spec on `session/new`.
     - Approve `session/request_permission` **only** for calls matching `acpToolPermissionReply(id, params, bridge, identity)` (every non-bridge permission remains unconditionally `cancelled`).
     - When the model issues one or more client tool calls, park the open HTTP MCP call(s) and return `stopReason: "tool_use"` to the client **without sending `session/cancel`**.
     - On the follow-up request carrying the matching `toolResult`(s), deliver fitted results (`fitAcpImages` + `acpMcpToolResult`, WP2) directly into the parked MCP response so the model continues the exact same turn seamlessly (preserving parallel tool batches and prompt cache!).
     - Handle WP3's mid-batch `developer` reminder safely (either attach as context note or cleanly settle and resume without dropping state).
   - Keep `capture-turn` (`codebuddy/mcp-server.ts`) as the automatic fallback when `mcpCapabilities.http !== true`, `parked-mcp` is disabled via feature flag, or the parked entry expires/disconnects.

3. **Tighten `tools.instruction` Wording (`src/adapters/codebuddy/tool-bridge.ts` / `agy-acp/client-tools.ts`):**
   - Audit the exact instruction appended to `session/new` `systemPrompt` and streamline repetitive/alarmist phrasing so the model calls `mcp_opencodex_*` directly without burning reasoning tokens re-litigating built-in tool restrictions on every turn.
   - Ensure the instruction explicitly clarifies that host tools execute in the **client's** runtime environment (e.g., browser REPL / host filesystem), not `agy`'s empty sandbox cwd.

4. **Check `capture-turn` Sibling Coalescing Margin:**
   - For the `capture-turn` fallback path, verify `capture-turn.ts` collects same-step parallel tool calls reliably (bounded short coalesce window or drain through cancel reply) without dropping sibling calls when a model emits 2–3 parallel tool calls.

### 5.3 Acceptance Criteria (WP5)
- `agyDisabledTools(_, true)` matches between TS and Rust while preserving `tests/adapters/agy-acp-builtin-permission.test.ts` (`search_web` stays enabled).
- Multi-step tool loop (including parallel 2-tool batches and `Read` returning an image) completes over `parked-mcp` on `agy-acp` without `session/cancel` and with zero sibling tool drops.
- Non-bridge permission requests (any built-in or external MCP tool) remain unconditionally `cancelled`.
- Turning off `parked-mcp` via feature flag falls back cleanly to `capture-turn`.

---

## WP6: Streaming Keepalive, 502 Diagnostic Transparency & Wake Recovery

### 6.1 Verified Root Causes

1. **SSE Keepalive vs OpenAI SDK `StreamStall` (Aside `firstEventMs: 90s`, `idleMs: 300s`):**
   - `src/chat/responses-chat-stream.ts:233-235` translates `response.heartbeat` into SSE comment frames (`: opencodex heartbeat\n\n`).
   - OpenAI-compatible client SDKs (including Aside's stream reader) discard SSE comment lines inside the SSE parser and only yield `data: {...}` JSON chunks to the consumer loop where the `StreamStall` timer resets.
   - During long silent thinking or 35 KB tool-argument generation phases on `agy-acp`, the client sees no yielded chunks and can hit `StreamStall` even while the ACP subprocess is alive and emitting heartbeat/tool-progress updates.

2. **Opaque 502 `upstream_server_error` Masking:**
   - In `src/lib/client-error-body.ts`, `agy_acp_*` codes are not allowlisted for the client-facing error envelope, so `agy_acp_unavailable`, `agy_acp_protocol`, `agy_acp_cancelled`, `agy_acp_turn_limit`, etc. all collapse into `{"code":"upstream_server_error","message":"The provider failed to complete the request."}`.
   - In observed client logs, 12 consecutive 502 failures took 179–1314 ms with `sendCount: 0` (`protocol-prelude`), and neither Aside nor `usage.jsonl` recorded which specific `agy_acp_*` code triggered them.

3. **Laptop Sleep / DarkWake Transient Retry Burn:**
   - When a laptop wakes from sleep (`Wake` / `DarkWake` before Wi-Fi associates), the first `agy acp` startup/probe fails within ~200 ms, returning immediate 502 and causing Aside to burn all 3 retries within 13 seconds before network connectivity returns.

### 6.2 Design & Code Changes

1. **SDK-Visible Chat SSE Keepalive (`src/chat/responses-chat-stream.ts` + `src/lib/sse-idle-keepalive.ts`):**
   - While keeping `: opencodex heartbeat\n\n` for Responses/Anthropic wires, verify whether emitting a valid OpenAI Chat Completions no-op chunk (`data: {"id":...,"object":"chat.completion.chunk","created":...,"model":...,"choices":[{"index":0,"delta":{},"finish_reason":null}]}\n\n`) on periodic heartbeats (e.g., every 25 s of silence after stream start, throttled so it never floods) safely resets Aside's `StreamStall` timer without creating empty assistant messages or corrupting tool-call deltas!
   - **Verification requirement:** Test against real OpenAI SDK (`openai` npm package) and Aside's stream consumer logic (check `delta: {}` handling in Aside daemon binary before enabling by default; gate safely if any client rejects empty-delta chunks).

2. **Safe Fixed-Code ACP Error Surfacing (`src/lib/client-error-body.ts` + `usage.jsonl` telemetry):**
   - Record the exact internal `agy_acp_*` / `cursor_acp_*` / `grok_acp_*` / `vibe_acp_*` failure code in `usage.jsonl` `attempts[].providerErrorCode` (or `errorCode` / diagnostic metadata) while keeping zero raw subprocess stderr leakage.
   - Allowlist the safe fixed-text ACP error codes (`agy_login_required`, `agy_acp_unavailable`, `agy_acp_protocol`, `agy_acp_cancelled`, `agy_acp_turn_limit`, `agy_acp_model_unproven`, `agy_acp_model_switched`, `agy_acp_tool_catalog`, `agy_acp_quota_exhausted`) in `client-error-body.ts` so clients and logs show actionable failure reasons instead of generic `upstream_server_error`.

3. **Bounded Transient Startup Retry (`src/adapters/agy-acp/adapter.ts` / `turn-driver.ts`):**
   - Distinguish pre-dispatch (`sendCount === 0`) transient child/network startup errors (e.g., `initialize` / `session/new` failure right after system wake) from permanent errors (`agy_login_required`, `too_old`, invalid request).
   - Apply one bounded local backoff retry (e.g., 1.5–3 s, abort-aware, respecting `sendBudget` and caller `abortSignal`) before emitting 502/503, and emit `Retry-After` header on 503 `agy_acp_unavailable` so clients back off cleanly instead of burning 3 retries in 10 seconds.

### 6.3 Acceptance Criteria (WP6)
- Long silent ACP turn (>95 s before first text/tool chunk, with periodic ACP updates/heartbeats) does not trip a 90 s client chunk-idle timeout.
- Every `agy-acp` failure records its exact fixed `agy_acp_*` code in `usage.jsonl` and returns the allowlisted fixed message (still zero raw child stderr leakage).
- Transient `initialize`/`session/new` failure that succeeds on retry 2 completes transparently as HTTP 200.

---

## WP7: Rust `native/ocx-acp` Parity & End-to-End Verification Matrix

### 7.1 Verified Gaps in `native/ocx-acp`
- `native/ocx-acp/src/protocol.rs`:
  - `session_prompt_frame(id, session_id, prompt_text: &str)` only builds `[{ "type": "text", "text": prompt_text }]`.
  - Ensure `AGY_CLIENT_TOOL_DISABLED_BUILTINS` matches TypeScript (`src/adapters/agy-acp/acp.ts`) exactly while preserving `search_web` behavior.
  - No `AcpPromptBlock` enum (`Text`, `Image`, `Audio`), no `promptCapabilities` (`image`, `audio`) parsing from `initialize` reply, no image byte-cap enforcement matching TS (`MAX_ACP_IMAGE_ENCODED_BYTES`, `MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES`, `MAX_ACP_IMAGES`).

### 7.2 Design & Code Changes
- Follow `AGENTS.md` Rust guidelines: keep TypeScript authoritative, add shared regression cases, respect the 1,000-line file-size ratchet (target 300–600 lines per module), run `bun scripts/rust-preflight.mjs` before `cargo test`.
- Add `native/ocx-acp/src/prompt_blocks.rs` (new focused module):
  - `AcpPromptBlock::{Text, Image, Audio}` serialization matching ACP v1 wire schema.
  - MIME + base64 validation and encoded byte cap checks matching `src/adapters/acp-core/prompt.ts`.
  - `parse_prompt_capabilities(agent_capabilities)` extracting `image`, `audio`, `embedded_context`.
- Update `native/ocx-acp/src/protocol.rs`:
  - Keep `AGY_CLIENT_TOOL_DISABLED_BUILTINS` aligned with TypeScript (`src/adapters/agy-acp/acp.ts`).
  - Add `session_prompt_blocks_frame(id, session_id, blocks: &[AcpPromptBlock])` (keep `session_prompt_frame` as a thin wrapper so existing callers/tests compile cleanly).
- Update `native/ocx-acp/src/turn.rs` / `turn_io.rs` to enforce `allows_image` / `allows_audio` before dispatching `session/prompt`.

### 7.3 End-to-End Verification Matrix (Final Release Gate)

| # | Scenario | Automated Test | Live Smoke |
| --- | --- | --- | --- |
| 1 | `/v1/models` & Aside `models.json` emit `input: ["text", "image"]` + `compat.sendSessionAffinityHeaders: true` for `antigravity-acp`, `cursor-acp`, `grok-acp` | `tests/clients/aside-profiles.test.ts` + new `tests/providers/acp-catalog-modalities.test.ts` | `curl /v1/models` + Aside profile refresh check |
| 2 | User image + Aside `Read` tool-result image (>4 MiB PNG) over `POST /v1/chat/completions` -> `agy-acp` | `tests/adapters/acp-multimodal-e2e.test.ts` | Live `agy 1.6.7` turn with PNG |
| 3 | `parked-mcp` tool-result image fitting + `allowsImage: false` refusal + non-image media safety | `tests/adapters/acp-multimodal-e2e.test.ts` | Live `agy 1.6.7` HTTP MCP tool loop |
| 4 | Multi-turn Aside `POST /v1/chat/completions` with `session-id` reuses live ACP process (no cold respawn, no 180 KB amnesia) | `tests/adapters/agy-acp-session-resume.test.ts` + new `tests/adapters/acp-http-affinity.test.ts` | 3-turn live `agy 1.6.7` smoke verifying `resumeMode !== "full-replay"` on turns 2–3 |
| 5 | 400 KB multi-tool conversation replay on `gemini-4-neon` preserves early skill/playbook tool results (`blocksDropped === 0`) | `tests/adapters/agy-acp-prompt-budget.test.ts` | Live `agy 1.6.7` 350 KB+ prompt probe |
| 6 | Parallel 2-tool batch + interleaved `developer` (`<recalled_memories>`) reminder completes without 400 or session eviction | `tests/adapters/acp-http-affinity.test.ts` | Mock + live `agy 1.6.7` |
| 7 | `AGY_CLIENT_TOOL_DISABLED_BUILTINS` parity between TS and Rust (preserving `search_web` test contract) | `tests/adapters/agy-acp-protocol.test.ts` + `tests/adapters/agy-acp-builtin-permission.test.ts` + `native/ocx-acp` tests | Wire frame assertion |
| 8 | Audio block forwarded when `promptCapabilities.audio === true`, rejected 400 when `false`; Video rejected 400 with actionable fixed message | `tests/adapters/acp-multimodal-e2e.test.ts` | Wire frame assertion |
| 9 | Long silent ACP turn emits SDK-safe keepalive; ACP 502s surface allowlisted fixed codes; transient startup failure recovers on bounded retry | `tests/adapters/acp-streaming-errors.test.ts` | Simulated stall & prelude fault |
| 10 | Repo gates: `typecheck`, `structure:check`, `skill:surface:check`, `privacy:scan`, `test-layout`, `file-size-ratchet`, `repo-hygiene`, `cargo test` | Full CI gate commands | Zero failures |
