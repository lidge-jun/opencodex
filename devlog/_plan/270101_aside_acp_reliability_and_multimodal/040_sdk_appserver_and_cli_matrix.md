# WP8, WP9 & WP10: All SDK, App-Server, Stream-JSON CLI, Harness & Native Rust Parity Matrix

Parent PRD: [000_prd.md](./000_prd.md)

This specification extends the Aside + ACP audit across **every non-HTTP SDK, App-Server, CLI, local-harness, and native Rust engine** verified on `origin/dev` across 6 parallel read-only forensic audits.

---

## 1. Cross-Cutting P0 Discovery: Loopback HTTP Principal Gate (`replay-owner.ts`)

Beyond the missing `thread-id` header, the 6-lane audit uncovered a **second mandatory gate** blocking ALL keyless loopback HTTP clients (Aside, Pi, Prime, OMO, Gajae, etc.):

- `src/server/auth-cors-admission.ts:111-125` (`resolveContextPrincipal`): when `admission.kind === "loopback"` and the client sends `LOOPBACK_API_KEY_PLACEHOLDER`, `replayPrincipal` is `undefined`.
- `src/server/responses/replay-owner.ts:50-56` (`httpAcpResumeOwner`):
  ```ts
  if (!principal || hasExplicitAcpContinuationSelector(body)) return undefined;
  ```
  Unlike WebSocket `acpResumeOwner` (`replay-owner.ts:10-31`, which has `loopbackScope`), `httpAcpResumeOwner` has **no loopback scope fallback**.
- **Blast radius on Aside/Pi loopback HTTP:**
  - `codex-app-server`: **100% hard 400 `unsupported_capability` on every tool-bearing turn** (`dynamic-tools.ts:120-121`).
  - `agy-acp`, `cursor-acp`, `grok-acp`, `claude-cli`: **0% live/parked/resumed session reuse** (cold spawn + full replay + 180 KB clipping every turn).
  - `step-cli`: `ownedConversationHandle()` (`conversation.ts:35-37`) returns `undefined` → process killed in `finally`, **100% broken multi-turn & tool calling** (`400 step_cli_no_user_text`).
  - `m365-copilot`: rebuilds a fresh ChatHub conversation every turn.
- **Required Fix (Lane A — Shared Core):**
  1. Add a process-local **loopback principal scope** in `httpAcpResumeOwner()` (and `step-cli/conversation.ts`) strictly when `admission.kind === "loopback"` and `principal === undefined`, and only for a request the listener recorded as local (`currentRequestIsLocal()`), because relayed clients also arrive from a loopback peer (still strictly isolated from any API-key principal).
  2. Accept safe Chat session affinity headers (`thread-id` → `session-id` / `session_id` → `x-session-id` → `x-claude-code-session-id` → `x-opencode-session` → `x-conversation-id` → non-shared `prompt_cache_key`) into an HTTP session-thread scope without weakening Codex strict-replay invariants.
  3. Enable `sendSessionAffinityHeaders: true` on Aside export (`src/clients/config-export.ts`).

---

## 2. Complete Registry `inputModalities` Audit (All 132 Providers)

### A. Providers declaring provider-level `inputModalities` (broken by `resolved-model-policy.ts`)
`antigravity-acp`, `codex-app-server`, `grok-acp`, `cursor-acp`, `grok-legacy-oauth`, `m365-copilot` (custom/degraded rows), `mistral-vibe-acp` (`/v1/models` omits `["text"]`), `aistupidlevel` (extra live models).

### B. Non-HTTP / CLI / Harness providers missing BOTH `inputModalities` AND `modelInputModalities`
| Provider | Adapter | Models | Current Aside Output | Required Fix |
| --- | --- | --- | --- | --- |
| `kiro` | `kiro` | 31 static (`liveModels: false`) | `["text"]` (despite full `kiro-images.ts`!) | Add `inputModalities` / `modelInputModalities` in `registry.v1.json` |
| `codebuddy`, `codebuddy-cn` | `codebuddy` | 24 / 17 | `["text"]` on static/degraded & bare live IDs | Add `inputModalities: ["text", "image"]` (respect `noVisionModels` on `codebuddy-cn`) |
| `qoder`, `qoder-cn` | `qoder` | 7 / 5 | `["text"]` AND missing `contextWindow` (pins history to 200K chars!) | Add `inputModalities` + `modelContextWindows` in `registry.v1.json` |
| `claude-cli` | `claude-cli` | 15 static (custom IDs uncovered) | Custom IDs fall back to `["text"]` | Add provider-level `inputModalities: ["text", "image"]` |
| `devin` | `devin` | 33 static | Degraded rows & mixed `supportsImages` votes → `["text"]` | Fix mixed-vote resolution in `devin/live-models.ts:411` + fallback seed |
| `step-cli` | `step-cli` | 5 static (`noVisionModels`) | Omitted on `/v1/models` | Explicit `inputModalities: ["text"]` |

---

## 3. WP8: `codex-app-server` & Non-AGY ACP Adapters (`cursor-acp`, `grok-acp`, `vibe-acp`) + Rust `ocx-acp` (Lane B)

### 3.1 `codex-app-server` (`src/adapters/codex-app-server/`)
- **P0 — Allow Chat `role: "tool"` images:** `src/server/chat-completions.ts:495` → `raw-media.ts:80-88` passes `resultIds = undefined` and rejects every Chat `role: "tool"` image with 400. Pass active `resultIds` and allow tool-result images matching `/v1/responses`; accept or safely project historical non-`ocx_cas_*` tool-result images instead of poisoning future turns.
- **P0 — Error transparency & preflight:** Add `codex_app_server_auth_required`, `codex_app_server_rate_limited`, `codex_app_server_unavailable`, `codex_app_server_profile_unavailable`, `codex_app_server_invalid_proxy` to `START_FAILURE_CODES` (`codex-app-server-refusal.ts:52-54`), allowlist all `codex_app_server_*` codes, map context-overflow (`400`) & model-not-found (`404`) in `turn-output.ts:64-80`, and prevent `retryable: false` replay-veto scrubbing on proxy-authored errors.
- **P0/P1 — `isolatedDynamicTools` compatibility & tool names:** Review fail-closed `isolatedDynamicTools: true` gate (`adapter.ts:412-415`) against installed Codex CLI support; ensure `apply_patch` is disabled in lockdown config; send `baseInstructions: ""` on non-tool turns when appropriate.
- **P1 — Prompt budget & media fitting:** Replace hardcoded `MAX_CODEX_PROMPT_BYTES = 180_000` (`input.ts:24`) with model-context-aware budget; validate media only on retained messages (not dropped history, `input.ts:141-142`); add shared image downscaling/fitting before 3 MiB/5 MiB refusal.
- **P1 — Mid-batch `developer` (`<recalled_memories>`) tolerance:** In `dynamic-tools.ts:89-102, 150-156` and `parked-turn.ts:47-49, 298-301`, tolerate benign mid-batch `developer` reminders without triggering 400 `MIXED_INPUT_REFUSAL` / `mismatch()`.
- **P1 — Two custody races:** (1) Transition `CodexTurn` into a dedicated checking state (with `attempt.response` bound) while `checkImageSupport()` runs (`parked-turn.ts:317-320`); (2) buffer early `item/tool/call` frames arriving before `turn/start` response instead of declining them (`adapter.ts:218-222`).
- **P1/P2 — Heartbeats & fixes:** Emit periodic `{ type: "heartbeat" }` during long turns; wrap `getSelectedCodexAppServerProfile()` in `try/catch` (`adapter.ts:121`); read actual profile `authKind` in `vibe-acp-preflight.ts:43`; report `tokenUsage.total` on multi-step tool turns (`protocol.ts:291`).

### 3.2 `acp-core`, `agy-acp`, `cursor-acp`, `grok-acp`, `vibe-acp`
- **P0 — Promote `fitAcpImages()` to `src/adapters/acp-core/images.ts`** and invoke it in `cursor-acp`, `grok-acp`, `agy-acp`, and `parked-mcp.ts` (`acpMcpToolResult` must also enforce `allowsImage` and byte caps).
- **P0 — `grok-acp` client tool bridge:** Wire `parked-mcp` / capture-only MCP + `toolChoice` enforcement in production (`grok-acp/adapter.ts`, `turn-protocol.ts`) instead of hardcoded `mcpServers: []`.
- **P0 — `vibe-acp` explicit contract & prompt fixes:** Extract `part.text` for `document` (stop turning documents into `[document omitted]`); fix `tailBytes(header, headerBudget)` head-clipping of system prompts (`vibe-acp/acp.ts:233`); reject unsupported images/forced `tool_choice` with 400 (or wire advertised image blocks); set `allowLeadingBanners: true`, flush stdout on `close` (`EXIT_DRAIN_MS`), add heartbeats & `mapAcpUsage`.
- **P1 — `acp-core/capture-turn.ts` sibling drop bug:** Stop splicing out `status === "cancelled"` sibling tool calls after the proxy itself sent `session/cancel` (`cursor-acp/turn-protocol.ts:455-461`, `capture-turn.ts:94-106`); emit `required_tool_contract_unsatisfied` when `tools.required` fails.
- **P1 — `acp-core/prompt.ts` & `agy-acp`:** Dynamic context-scaled prompt budget (>180 KB up to verified CLI frame cap); reject `audio`/`video` explicitly (or forward `audio` when `promptCapabilities.audio === true`) instead of silent drop; wire `parked-mcp` into `agy-acp` when `mcpCapabilities.http === true`; keep `search_web` behavior consistent with existing `tests/adapters/agy-acp-builtin-permission.test.ts` (do not regress intentional `search_web` contract unless guarded by explicit client-tool override).
- **P1 — Periodic 15 s keepalive heartbeats** in `acp-core/turn-io.ts` + heartbeat emission on `grok-acp` `usage_update`/`config_option_update`.

### 3.3 Rust `native/ocx-acp` & `native/ocx-child` Parity (Lane B)
- **P0 — JSON-RPC error classification & failover:** Port `classifyAgyPromptError` into `native/ocx-acp/src/protocol.rs` & `turn.rs` (`QuotaExhausted`, `Overloaded`, `TransientTransportDrop`, `CorruptedThinkingSignature`), retire poisoned sessions on RPC signature errors, and trigger `record_429_and_failover` in `native/ocx-child/src/acp_fallback.rs:538-570`.
- **P0 — Streaming output secret redaction:** Apply `goat2-secret-redaction` / cross-chunk redaction to `TextDelta` / `ThinkingDelta` in `native/ocx-acp/src/turn.rs` and `session.rs`.
- **P0 — Prompt byte budgeting:** Add priority-weighted, UTF-8-safe, tool-pair-atomic budgeting to `native/ocx-acp/src/turn_io.rs:349-381`.
- **P0 — Multimodal & `capture_mcp` parity:** Extend `ChatMessage` + `session_prompt_frame` in `native/ocx-acp/src/protocol.rs` & `registry.rs` to carry inline `image` blocks and `document` text (rejecting audio/video cleanly), and wire `capture_mcp` / `mcpServers` + `[Tool]` formatting into `TurnRequest` / `AcpRuntime`.
- **P1 — `ocx-child` session continuity & cancel racing:** Derive `SessionOwnerKey::http` when session header present (`acp_fallback.rs:495`) and race `cancel_rx` across `checkout_keyed_session` / `prepare_turn_process` (`session.rs:215-236`); enforce `maxPatternBytes = 8 KiB` in `capture_catalog.rs`.

---

## 4. WP9: Stream-JSON CLI Family (`coding-agent`, `claude-cli`, `codebuddy`, `qoder`) (Lane C)

1. **`coding-agent/protocol.ts` & shared stream-json runtime (P0/P1):**
   - Add image resize/re-encode/MIME guard (via `anthropic-image-normalize.ts`) before stdin framing.
   - Fix audio mislabeling (`"[video]"` at `protocol.ts:904,982,1005` and `"[image]"` at `protocol.ts:875`); reject unsupported audio/video cleanly or mark accurately; handle PDF `document` cleanly.
   - Replace mid-record `historyText.slice(...)` (`protocol.ts:1022-1025`) with whole-message truncation that drops `historyImageBlocks` of omitted turns and preserves tool pairs.
   - Rename `tool_call_required` → `required_tool_contract_unsatisfied` (`headless-turn-message.ts:74`, `session-turn-frame.ts:112`).
   - Emit throttled `{ type: "heartbeat" }` during `input_json_delta` buffering (prevents stall on 35 KB REPL args).
2. **`claude-cli` (P0/P1):**
   - Normalize/fit user & `toolResult` images before framing; convert invalid image ref throws (`stable-replay.ts:148`) from 502 to 400 `unsupported_input_modality`.
   - Fix `stable-replay.ts:94-96`: charge fixed image-equivalent char cost (~4,800 chars) instead of raw base64 `imageUrl.length` so screenshots never trigger premature 413 `refuseLossyClaudeReplay`.
   - Remove `toolChoice` from `toolsKey` (`session-replay.ts:87-92`) and avoid letting trailing mid-batch `developer` messages bust `systemKey` (`adapter.ts:458-468`).
   - Add 1 bounded retry on transient fresh `initialize` timeout/EOF before physical send (`sdk-session.ts:200-235`); reject `tool_choice: "required"` with `tools: []` as 400 (`adapter.ts:446`).
3. **`codebuddy` (P1):**
   - Enable `projectHistoryToolNames: true` and `acceptWireToolNames: true` (plus wire-name map prompt) in `codebuddy/adapter.ts:112-120` to stop 502 `undeclared_tool_call`.
   - Wire child-kill callback into `guardCodeBuddyScaffolding` (`adapter.ts:157`, `scaffold-guard.ts:318-330`) so refused turns kill the CLI immediately.
4. **`qoder` (P0/P1):**
   - Mitigate `QODER_APPEND_SYSTEM_PROMPT` `E2BIG` (`adapter.ts:229-235`) by staging/bounding prompts over 64 KiB safely.
   - Fix `qoder/adapter.ts:474`: `tool_choice: "required"` with `tools: []` must return 400 (not 500 `tool_bridge_empty`).
   - Wire child-kill callback into `guardQoderScaffolding` (`adapter.ts:271-281, 505`).
   - Add PNG downscaling toward ≤1 MiB in `qoder/image-input.ts` where lossless/safe before refusing 400.

---

## 5. WP10: SDK / Local-Harness Adapters (`step-cli`, `m365-copilot`, `devin`, `cursor`, `command-code`) (Lane C)

1. **`step-cli` (P0/P1):**
   - Support loopback/prefix conversation continuity + `x-session-id` in `conversation.ts:8-46` so Aside multi-turn & tool turns don't kill the CLI in `finally` (`adapter.ts:175`).
   - Subscribe to `session.onExit()` inside `driveTurn()` (`adapter.ts:351-357`) to eliminate the 10-minute hang on mid-turn child crash; emit periodic heartbeats.
   - Support parallel held tool calls (map/queue in `session-pool.ts` instead of single scalar `heldTool`, defer `endTurn` until batch settles) and enforce `tools.requireToolCall`.
   - Resolve `hasImageInput()` (`projection.ts:168-172`) vs dead `projectToolResultContent()` image code; expand `classifyStepChildError()` (`errors.ts:27-72`).
2. **`m365-copilot` (P0/P1):**
   - Fix `proseDocument()` (`m365-copilot/tools.ts:245`): remove blanket `if (parsed.toolCalls.length >= 4) return true;` that silently suppresses ≥4 legitimate parallel tool calls into raw text.
   - Allow principal-scoped prefix fallback key in `m365-copilot.ts:41-46` so Aside reuses the ChatHub conversation instead of rebuilding every turn.
   - Preserve structured status/codes in `M365CopilotTurnError` instead of collapsing all failures into opaque 502.
3. **`devin` (P1):**
   - Enforce `tool_choice: "none"` (omit `tools`) and named/`allowed_tools` filtering in `mapOcxToolsToDevin()` (`devin.ts:470-477, 633`).
   - Replace shared `"default"` `cascadeId` key (`devin.ts:578`) with principal+first-user-turn digest and bind `claimDevinTrajectory()` to it (`devin.ts:622-629`).
   - Add image size/compression guard before proto `#10` encoding (`devin.ts:319-341`); fix mixed `supportsImages` vote drop (`live-models.ts:411`).
4. **`cursor` (Protobuf) & `command-code` (P1/P2):**
   - `cursor/request-builder.ts:242-244`: allow principal-scoped `lookupPrefixSnapshot()` when thread headers are absent; preserve structured status/code on `emitCursorTurnError`.
   - `command-code.ts:54,155`: fix audio mislabeling (`"[image]"` / `"[video]"`).

---

## 6. Three-Lane Disjoint Execution Plan (Zero Merge Conflicts)

| Lane | Engine / Model (`full-access`, isolated `worktree` on `origin/dev`) | Owned Scope (Disjoint Files) | Work Packages |
| --- | --- | --- | --- |
| **Lane A** | **Opus** (`claudeAgent` / `claude-opus-5-6`, `effort: "high"`) | `data/providers/registry.v1.json`, `src/providers/resolved-model-policy.ts`, `src/providers/derive.ts`, `src/codex/catalog/*`, `src/server/management/model-rows*.ts`, `src/clients/config-export.ts`, `src/server/responses/replay-owner.ts`, `src/server/responses/request-prepare*.ts`, `src/server/responses/run-turn-execution.ts`, `src/lib/client-error-body.ts`, `src/bridge/*`, `src/chat/*`, `src/adapters/input-media-guard.ts` | WP1 + WP3 (Shared Core) + WP6 (Shared Error/SSE/Stall) |
| **Lane B** | **Codex** (`codex` / `gpt-6.3-astra`, `serviceTier: "default"`, `reasoningEffort: "high"`) | `src/adapters/codex-app-server/*`, `src/server/responses/codex-app-server-refusal.ts`, `src/server/responses/vibe-acp-preflight.ts`, `src/adapters/acp-core/*`, `src/adapters/agy-acp/*`, `src/adapters/cursor-acp/*`, `src/adapters/grok-acp/*`, `src/adapters/vibe-acp/*`, `native/ocx-acp/*`, `native/ocx-child/src/acp_fallback*.rs` | WP2 + WP3/WP4/WP5/WP6/WP7/WP8 (Codex App-Server + All ACP + Rust `ocx-acp`) |
| **Lane C** | **Antigravity Neon** (`antigravity-3` / `gemini-4-neon`, `thought_level: "high"`) | `src/adapters/coding-agent/*`, `src/adapters/claude-cli/*`, `src/adapters/codebuddy/*`, `src/adapters/qoder/*`, `src/adapters/step-cli/*`, `src/adapters/m365-copilot*`, `src/adapters/devin*`, `src/adapters/cursor/*`, `src/adapters/command-code.ts` | WP9 + WP10 (Stream-JSON CLI Family + SDK/Harness Adapters) |

Each lane runs full `$cxc-loop` (`P → A → B → C + C-Gate → D`) using internal subagents for parallel research/implementation/independent C-Gate review, opens a PR targeting `dev` with green required CI (`gates` + `test changed`), and reports `READY_TO_MERGE`. The coordinator merges serially (Lane A → Lane B → Lane C), runs batched `gh workflow run ci.yml --ref dev` (`lane=all`), and dispatches `release.yml` once green.
