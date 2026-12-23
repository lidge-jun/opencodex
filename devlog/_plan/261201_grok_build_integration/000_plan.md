# Grok Build (`3.32.24` Desktop / `2.0.6` CLI) integration & quota routing notes

Date: 2026-12-01. Branch `docs/261201-grok-build-integration`, base `origin/dev` `740109d34e`.

## Context

Cursor's desktop application and CLI have converged into **Grok Build**:

- **Desktop app (`Grok Build.app` `3.32.24`):** In-place display rebrand over the existing Cursor desktop app identity, keeping existing local data directory compatibility while introducing `grok-build` CLI shims alongside `cursor`.
- **Unified CLI (`grok 2.0.6 [unified]`, public `1.0.97`):** Unified channel serving `grok`, `agent`, `cursor-agent`, and `cursor agent` through a shared unified agent-host runtime.
- **Open-source repository (`xai-org/grok-build`):** Public `main` remains at `1.0.45` (`2026-09-29`), while the shipped `2.0.x [unified]` CLI has moved to the unified agent-host architecture rather than the legacy standalone execution loop.

## Subscription & quota routing behavior

### 1. Account states and quota pools

| Account state | Quota / billing model | Notes |
|---|---|---|
| **Unmerged Cursor subscription** (`Pro`, `Pro+`, `Ultra`, `Express`, `Enterprise`) | Split buckets: **Cursor Models** (Auto, Cursor Grok, Composer) + **Other Models** (named third-party models) | Usage beyond Cursor Models limits spills over to Other Models quota or on-demand spend (`Express` is restricted to Cursor Models). |
| **Unified subscription** (`Plus`, `Premium`, `Super`, `Ultra`) | **Single unified pool** (`total` usage) + prepaid credits + banked usage resets | Replaces the split Cursor Models / Other Models buckets once account unification is completed. |
| **Unmerged Grok / SuperGrok subscription** | Legacy xAI CLI proxy quota + `grok.com` reset credits until unified | Signing in with an unmerged SuperGrok / X Premium+ account on the unified CLI prompts the user either to unify accounts or to keep using the legacy `1.0.x` CLI until unified. |

### 2. Dual-subscription users (unmerged Cursor + Grok)

Before account unification, neither the desktop app nor the unified CLI combines or alternates between two separate subscriptions automatically — only the currently signed-in account is billed:

- **`Grok Build.app`:** Uses Cursor sign-in and deducts exclusively from the **Cursor** subscription pool (showing a merge prompt to settle duplicate Cursor billing).
- **Unified CLI (`grok 2.0.6`):**
  - Signing in with Cursor deducts exclusively from the **Cursor** subscription pool.
  - Signing in with an unmerged Grok account prompts account unification or switching back to the legacy `1.0.x` CLI to spend the standalone Grok subscription.
- **OpenCodex upstream providers:**
  - `cursor` provider (`src/oauth/cursor.ts`, `src/adapters/cursor.ts`) deducts from the **Cursor** subscription pool.
  - `xai` provider (`src/providers/xai-transport.ts`, `src/grok/reset-coupons.ts`) routes via `cli-chat-proxy.grok.com/v1` and deducts from the **Grok** subscription pool.

After completing account unification, existing Cursor balances and standalone plans are settled into a single unified account and shared quota pool.

## Coexisting Cursor models and OpenCodex custom models

In both the unified CLI (`2.0.6`) and desktop app (`Grok Build.app` `3.32.24`), the hosted Cursor model catalog and Private Inference (`config.toml` / `private-inference.toml`) are **mutually exclusive by design**:

- Normal mode loads only the hosted Cursor catalog and does not mix in local `[model_providers.*]` entries from `~/.grok/config.toml`.
- Private Inference mode loads only the configured TOML catalog and intentionally fails closed rather than falling back to hosted Cursor models.

### Practical options for showing both model sets together

#### CLI (`grok`)

1. **OpenCodex as single hub (recommended for one unified picker):**
   - Authenticate both `cursor` and `xai` (plus any other providers) inside OpenCodex, and expose `cursor/*` models alongside other models in the `[model_providers.opencodex]` block injected into `~/.grok/config.toml` (`src/grok/inject.ts`).
   - Works on legacy `1.0.x` CLI directly, and on `2.0.6` when running through the Private Inference TOML config path.
2. **Dual-binary workflow (zero feature loss):**
   - Use unified `grok` (`2.0.6`) for native Cursor models and full agent-host features.
   - Keep a separate alias for legacy `1.0.x` CLI when routing through OpenCodex `[model_providers.opencodex]`.

#### Desktop app (`Grok Build.app` / `Cursor Private Inference.app`)

1. **Regular `Grok Build.app` + BYOK (`Override OpenAI Base URL` + `Add Custom Model`):**
   - Keeping Claude/Gemini BYOK keys off leaves `claude-*` and `gemini-*` on the Cursor subscription while routing custom-added models (and `gpt-*`) through the overridden OpenAI Base URL to OpenCodex.
   - **Constraint:** BYOK base URL requests are sent from Cursor's backend rather than from localhost, so `127.0.0.1` will not work; OpenCodex must be reachable over a public HTTPS tunnel (with admission token).
2. **Private Inference (`Cursor Private Inference.app` or `private-inference.toml`) + OpenCodex hub:**
   - Supports direct `http://127.0.0.1:10100/v1` loopback without a tunnel.
   - When OpenCodex serves `cursor/*`, `xai/*`, and third-party models together, all of them appear in a single picker (Cursor models route through OpenCodex's `cursor` adapter rather than the native cloud agent loop).
3. **Dual-app side-by-side:**
   - Run `Grok Build.app` for native Cursor models and `Cursor Private Inference.app` for local loopback OpenCodex models.

## OpenCodex follow-up backlog

| Item | Area | Goal |
|---|---|---|
| 1 | `src/integrations/cursor-detect.ts` & `src/cli/integration-cursor.ts` | Detect `Grok Build.app` alongside `Cursor.app` and `Cursor Private Inference.app` without breaking existing installs. |
| 2 | `src/grok/inject.ts` | Verify whether OpenCodex-managed `cursor/*` models are included cleanly in injected `[model.*]` blocks and document `2.0.6` vs legacy `1.0.x` CLI behavior. |
| 3 | `src/oauth/cursor.ts` | Track key-bound / DPoP auth requirements on the `cursor` OAuth path so token refresh stays resilient if enforced upstream. |
| 4 | `src/grok/reset-coupons.ts` | Track unified account banked-reset parity alongside existing `grok.com` reset-credit queries for users who complete account unification. |
| 5 | Live verification (isolated `GROK_HOME`) | Re-verify `xai` provider (`cli-chat-proxy.grok.com/v1`) quota behavior for unified vs unmerged accounts without touching user credentials. |
