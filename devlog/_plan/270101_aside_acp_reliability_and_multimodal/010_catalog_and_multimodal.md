# WP1 & WP2: Catalog Modality Propagation, Aside Export, and Multimodal E2E

Parent PRD: [000_prd.md](./000_prd.md)

---

## WP1: Provider-Level `inputModalities` Propagation & Live ACP Discovery

### 1.1 Exact Root Causes Verified in `origin/dev`

1. **`src/providers/resolved-model-policy.ts`**
   - `StaticProviderPolicyField` includes `"modelInputModalities"` but omits provider-level `"inputModalities"`.
   - `prepareProviderPolicy()` never copies `provider.inputModalities ?? entry?.inputModalities` into `providerPolicy`.
   - `resolvePreparedModel()` computes:
     ```ts
     capabilityModalities ?? modelValue(providerPolicy.modelInputModalities)
     ```
     with **no fallback to `providerPolicy.inputModalities`**.
   - Impact: Any provider that declares provider-wide `inputModalities: ["text", "image"]` instead of enumerating every model in `modelInputModalities` (specifically `antigravity-acp`, `cursor-acp`, `grok-acp`, `m365-copilot`, and custom operator configs) resolves to `staticPolicy.model.inputModalities === undefined`.

2. **`src/codex/catalog/model-hints.ts`**
   - `applyProviderConfigHints()` resolves `resolvedModalities = staticPolicy.model.inputModalities ?? model.inputModalities ?? azureMetadata`.
   - Because `staticPolicy.model.inputModalities` lacks the provider-level fallback and `prov.inputModalities` is not consulted, live-discovered ACP rows keep `inputModalities: undefined`.

3. **`src/server/management/model-rows.ts`**
   - `declaredModelInputModalities()` checks `enriched.modelCapabilities?.[modelId]?.inputModalities ?? modelRecordValue(enriched.modelInputModalities, modelId)` and omits `enriched.inputModalities`.
   - Consequently, `/api/models`, `/v1/models`, and `toExportModel()` drop `inputModalities`, causing `inputModalitiesForClient("pi", undefined)` in `src/clients/config-export/model-metadata.ts` to emit `["text"]` into Aside's `models.json`.

4. **`src/adapters/agy-acp/live-models.ts` & `src/adapters/cursor-acp/probe.ts` & `src/adapters/grok-acp/`**
   - `readAgyCatalog()` parses the `initialize` response (`expected === 1`) for `sessionCapabilities.delete` only; it discards `agentCapabilities.promptCapabilities` (`image`, `audio`, `embeddedContext`).
   - Live-discovered rows return `{ id, agyThoughtLevels }` without runtime-confirmed `inputModalities`.

5. **`src/generated/model-metadata.ts`**
   - `PROVIDER_ALIASES` maps `"google-antigravity": "google"` and `"antigravity": "google"`, but omits `"antigravity-acp"`.

### 1.2 Design & Code Changes

1. **Add `"inputModalities"` to `ResolvedModelPolicy` (`src/providers/resolved-model-policy.ts`):**
   - Include `"inputModalities"` in `StaticProviderPolicyField`.
   - In `prepareProviderPolicy()`, resolve `putScalar("inputModalities", entry?.inputModalities)` (respecting explicit operator override when set, falling back to registry seed when `transportMatchedRegistry`).
   - In `resolvePreparedModel()`, apply strict precedence:
     1. Exact `input.modelCapabilities?.inputModalities` (`"operator-capability"`)
     2. Exact/family `modelValue(providerPolicy.modelInputModalities)` (`"operator"` / `"registry"`)
     3. Provider-wide `providerPolicy.inputModalities` (`"operator"` / `"registry"`), **unless** the model is in `providerPolicy.noVisionModels` (in which case strip `"image"` and keep remaining modalities or `["text"]`).
   - Update `modelProvenance.inputModalities` using `modelOrProviderSource(...)` so provenance and management capability-source tests remain exact.
   - Verify `routedProviderConfig()` and `captureCatalogModelPolicy()` agree 100% (check `tests/providers/resolved-model-policy*.test.ts` and `tests/codex-integration/`).

2. **Align `declaredModelInputModalities()` (`src/server/management/model-rows.ts`):**
   - Preserve distinction between per-model manual override (`inputModalitiesManual` for GUI "Declared" badge) vs effective inherited provider modality so GUI badges do not falsely mark registry defaults as manual user overrides.
   - Ensure `applyProviderConfigHints()` inherits the resolved `staticPolicy.model.inputModalities` cleanly (already wired once `resolved-model-policy.ts` returns it; verify `noVisionModels` interaction).

3. **Capture `promptCapabilities` during ACP live discovery:**
   - `src/adapters/agy-acp/live-models.ts`: Read `result.agentCapabilities.promptCapabilities` (`image`, `audio`) from the `initialize` reply and attach observed capabilities to `AgyDiscoveryResult` so `src/codex/catalog/provider-models.ts` records accurate `inputModalities` (`["text", ...(image ? ["image"] : []), ...(audio ? ["audio"] : [])]`).
   - Apply the same capability capture to `cursor-acp/probe.ts` and `grok-acp` discovery so a CLI build that disables image input never advertises a false `"image"` modality, while one that supports it always advertises `"image"`.

4. **Check `PROVIDER_ALIASES` & Registry Seeds:**
   - Audit every ACP registry entry (`antigravity-acp`, `cursor-acp`, `grok-acp`, `mistral-vibe-acp`) on `origin/dev` to confirm `inputModalities` matches actual runtime wire support.
   - Verify `m365-copilot`, `aistupidlevel`, and any other provider declaring provider-wide `inputModalities` behaves identically without regressing existing catalog tests.

5. **Aside Export Schema Guardrail (`src/clients/config-export/model-metadata.ts`):**
   - Keep `CLIENT_INPUT_MODALITIES.pi = new Set(["text", "image"])` unchanged because Aside validates `models.json` `input` against `enum(["text", "image"])`.
   - Ensure `["text", "image", "audio"]` projects cleanly to `["text", "image"]` (not dropped, not rejected).

### 1.3 Acceptance Criteria (WP1)
- `GET /v1/models` returns `capabilities.input_modalities` including `"image"` for every `antigravity-acp/*`, `cursor-acp/*`, and image-capable `grok-acp/*` model even when `~/.opencodex/config.json` has no `inputModalities` field.
- `buildAsideContribution()` emits `"input": ["text", "image"]` for those models in Aside `models.json`.
- A model listed in `noVisionModels` or with explicit `modelCapabilities[id].inputModalities = ["text"]` still overrides the provider-wide default and emits `["text"]`.
- Existing policy/provenance/catalog-enum tests pass with zero regressions.

---

## WP2: Multimodal E2E Across ACP (Image, Audio, Document, Video, and `parked-mcp`)

### 2.1 Current Multimodal Audit Matrix (`origin/dev`)

| Modality | Aside Inbound | OpenCodex Chat Inbound | `agy-acp` (TS) | `cursor-acp` (TS) | `grok-acp` (TS) | `vibe-acp` (TS) | `native/ocx-acp` (Rust) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Image (user)** | Sends `image_url` iff `input.includes("image")` | Supported (`input_image`) | Supported (`fitAcpImages` + `image` block) | Supported (`acpPromptBlocks`) | Supported (`acp-core`) | **Dropped** (`[image omitted]`) | **Missing** (text-only frame) |
| **Image (`toolResult`)** | Sends via trailing `user` message (Chat) or `tool` content | Supported (`role: "tool"` keeps `input_image`) | Supported on prompt replay; **`parked-mcp` skips `fitAcpImages` & `allowsImage`** | Supported on prompt replay | Supported | **Dropped** | **Missing** |
| **Audio** | Blocked by Aside (`isUnsupportedAttachment`) | Supported if `allowInlineAudio` | **Missing** (even though `agy` advertises `audio: true`!) | Not wired | Not wired | **Dropped** | **Missing** |
| **Document / PDF** | Text/file extraction or `input_file` | Supported for inline base64 `file` | Text-flattened only (`document.text`); `embeddedContext` unused | Text-flattened only | Text-flattened only | **Dropped** | Text-only |
| **Video** | Blocked by Aside (`models.json` enum + `isUnsupportedAttachment`) | Parsed on `user`/`developer`; blocked on `tool` | **Blocked 400** (`video-input-carrier.ts`) + `agy` has no `video` capability | **Blocked 400** | **Blocked 400** | **Blocked 400** | **Missing** |

### 2.2 Design & Code Changes

1. **Harden `parked-mcp` Tool-Result Media (`src/adapters/acp-core/parked-mcp.ts` + `parked-store.ts`):**
   - Run `fitAcpImages()` (using the shared `AcpImageWorkBudget`) on `OcxToolResultMessage` images **before** converting to `AcpMcpToolResult`, so a >4 MiB screenshot returned from a client tool is deterministically resized instead of exceeding frame caps or failing upstream.
   - Gate tool-result image emission on `allowsImage` (when `allowsImage === false`, refuse cleanly with `UnsupportedAcpMediaError` rather than sending unadvertised image blocks).
   - Explicitly handle `part.type === "audio"` (emit MCP `{ type: "audio", data, mimeType }` when `allowsAudio` is true, or reject/describe deterministically — never silently drop) and `part.type === "video"` (reject explicitly via `UnsupportedAcpMediaError` so it surfaces as 400 `unsupported_input_modality` rather than vanishing silently).

2. **Add ACP `audio` Prompt Block Support (`src/adapters/acp-core/framing.ts`, `acp-core/prompt.ts`, `agy-acp/`):**
   - Extend `parseAcpAgentCapabilities()` to capture `allowsAudio: promptCapabilities?.audio === true` and `allowsEmbeddedContext: promptCapabilities?.embeddedContext === true`.
   - Extend `AcpPromptBlock` with `{ type: "audio"; data: string; mimeType: string }` (with strict MIME allowlist `^audio/[a-z0-9.+-]+$`, base64 validation, per-clip & aggregate byte caps mirroring images).
   - Update `src/responses/input-media.ts` / `src/server/chat-completions.ts` audio admission so routes targeting an audio-capable ACP adapter admit inline audio instead of rejecting at Chat ingress.
   - Gate `session/prompt` dispatch on `allowsAudio`: if the session did not advertise `promptCapabilities.audio: true`, return 400 `unsupported_input_modality`.

3. **Add `vibe-acp` Image Support When Advertised (`src/adapters/vibe-acp/`):**
   - Parse `promptCapabilities.image` from `vibe-acp` `initialize` reply.
   - Reuse `acp-core/prompt.ts` (`acpPromptBlocks`) instead of unconditionally flattening non-text parts to `[image omitted]`.
   - Keep `mistral-vibe-acp` registry default honest (`["text"]` unless live/config confirms image, or update when verified with `vibe-acp` binary).

4. **Support `embeddedContext` (`resource`) for Inline Documents on `agy-acp` (Optional Enhancement within WP2):**
   - Keep existing `document` text extraction for text/markdown/decoded PDFs so behavior stays backward-compatible, and add an explicit `resource` block helper in `acp-core/prompt.ts` for binary/structured embedded resources when `allowsEmbeddedContext === true`, bounded by `MAX_ACP_LINE_BYTES`.

5. **Video Boundary & Actionable Diagnostics (`src/adapters/video-input-carrier.ts`):**
   - Do **not** fake native video support on ACP adapters that cannot carry video bytes (`agy acp` has no `video` capability and `read_file` is disabled).
   - Replace the generic refusal message on ACP wires with a clear, fixed-vocabulary actionable message explaining that ACP sessions do not accept native video blocks and recommending either routing to a video-capable provider (`google` / video-enabled `openai-chat`) or extracting key frames as images.
   - Document Aside's client-side boundary (`isUnsupportedAttachment` + `enum(["text", "image"])`) in `docs-site` / `skills/ocx` so operators know why video requires frame-extraction tools (`ffmpeg` -> image frames -> `Read`) in Aside.

### 2.3 Verification Tests (WP2)
- New domain test file `tests/adapters/acp-multimodal-e2e.test.ts` (registered in `scripts/test-layout/` & `tests/fixtures/test-layout-expected*.json`):
  - Chat Completions request with `role: "user"` `image_url` and Aside-style `tool` + trailing `user` `image_url` -> `agy-acp` receives ordered `text` + `image` blocks and resizes >4 MiB PNGs.
  - `parked-mcp` `acpMcpToolResult` with oversized >4 MiB image -> fitted within `MAX_ACP_IMAGE_ENCODED_BYTES`; `allowsImage: false` -> refuses cleanly; `video` part -> explicit error (zero silent drop).
  - `agy-acp` with `promptCapabilities: { image: true, audio: true }` -> forwards `{ type: "audio", data, mimeType }`; with `audio: false` -> returns 400 `unsupported_input_modality`.
  - `vibe-acp` with `promptCapabilities: { image: true }` -> forwards image blocks instead of `[image omitted]`.
  - `video_url` routed to `antigravity-acp` -> deterministic 400 `unsupported_input_modality` with clear fixed message.
