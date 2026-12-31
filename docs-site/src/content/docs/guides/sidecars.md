---
title: "Sidecars: Web Search & Vision"
description: Give routed models real web search and text-only models image understanding through native ChatGPT sidecars.
---

Routed models do not all expose hosted **web search** or native **image input**. opencodex backfills
those capabilities with two sidecars. Both support a ChatGPT-login (`forward`) provider or stored
Anthropic OAuth provider; web search can additionally use stored Grok OAuth through the explicit
`xai` backend. Sidecar errors become bounded tool results or image markers instead of failing the
whole turn.

:::note[Automatic backend selection]
Explicit `backend` configuration wins. When it is unset, each sidecar has its own default:
**Web search** defaults to `openai`; `anthropic` and `xai` run only when explicitly configured.
The web-search `xai` backend requires a usable stored Grok OAuth account and does not fall back.
**Vision** defaults to `anthropic` when an enabled Anthropic OAuth provider has an active account
not marked `needsReauth`, otherwise `openai`. Explicit `anthropic` without that credential fails
closed. Vision accepts only `openai`, `anthropic` and `routed`; eligible xAI vision models use
`routed`. For either sidecar, `openai` requires ChatGPT login auth and an enabled `forward` provider.
:::

On file load, a retired OpenCode Free model target in global or `claudeCode` overrides of
`visionSidecar` or `webSearchSidecar` is removed and that sidecar is explicitly disabled, retaining
its other settings. Select a supported target before re-enabling it. Healthy targets and the defaults
for absent sidecar sections are unchanged.

## Additional web-search backends (explicit-only)

Three more web-search backends exist beyond the ChatGPT and Claude paths. Each is
**explicit-only** — it never activates from credential presence — and **fails closed**:
a missing credential produces no sidecar plan and the request takes the normal routed path.

| Backend | Runs | Credential | Notes |
| --- | --- | --- | --- |
| `xai` | Grok hosted `web_search` (+ opt-in `x_search`) on `api.x.ai` Responses | Stored Grok OAuth (`ocx login xai`) | `webSearchSidecar.xSearch` enables X search with `allowedXHandles`/`excludedXHandles` (max 20, mutually exclusive) and ISO `fromDate`/`toDate`. Default model `grok-4.6`. |
| `gemini` | `google_search` grounding on the Antigravity transport | Stored Antigravity OAuth with a discovered project (`ocx login google-antigravity`) | Default model `gemini-3.8-flash`; reasoning selects the matching tier. |
| `exa` | Exa Search API (non-LLM result digest) | `webSearchSidecar.exaApiKey` | The key is write-only through the management API (never echoed, redacted from logs). No sidecar model applies. |

## Context.dev web search

Set `CONTEXT_DEV_API_KEY` in the environment of the **proxy process** and restart it. A restricted key needs the Data APIs permission `data:execute`. Select **Context.dev** in the dashboard web-search selector, or run:

```sh
ocx agent sidecar web --backend context-dev --enabled on
```

This sets `webSearchSidecar.backend` to `context-dev`. A key alone never selects the backend. Ask a routed model with web search enabled to “Search for the Bun HTTP server documentation.” Claude Code can select its own backend with `ocx claude config set --web-backend context-dev`. The `--web-backend -` option clears only the backend and preserves any Claude Code activation override.

To turn search off for both the proxy and Claude Code, select **Use main setting** in the Claude Code web-search settings and save. Then run `ocx agent sidecar web --enabled off`. An active Claude Code override takes precedence over the global switch.

If the current Anthropic backend has a pinned account pool, switch through the dashboard. Select **Context.dev** in the global web-search selector, or select it under the Claude Code web-search override and save. The dashboard clears the pinned pool in the same update.

On a shared proxy, a caller's OpenCodex API key with a provider allowlist must allow `context-dev` as well as its routed model provider. Use `ocx access key set <id-or-name> --allow-provider <provider> --allow-provider context-dev` with the complete list of providers the key should retain. A key with a model allowlist cannot use Context.dev because the search has no model. Keep the model allowlist if the caller needs that restriction.

Each executed search sends the model-generated query (up to 500 UTF-16 code units), web index and five-result limit to `https://api.context.dev/v1/search`, authenticated with the operator's key. Query text can contain details from the conversation. OpenCodex requests no highlights. It keeps up to five valid sources and 1,000 UTF-16 code units of description per result. The routed HTTP and RunTurn loops enforce the per-turn search limit. The standalone search relay and provider-specific passthrough bridges do not dispatch to Context.dev.

Context.dev bills the operator's account. These charges are outside OpenCodex's per-key spend accounting. Context.dev documents authenticated web search at one credit per ten results, rounded up. Organization burst settings can increase the charge. For a credential, credit or permission error, check the key, balance or Data APIs grant. For rate limiting, wait as instructed before searching again. OpenCodex does not retry the paid POST or downgrade to keyless access. [API keys](https://docs.context.dev/account/api-keys) · [Credits](https://docs.context.dev/account/credits) · [Rate limits](https://docs.context.dev/optimization/rate-limits)

The service can retain queries and results and use them for model improvement under its default terms. This integration does not request zero data retention. Context.dev recommends API keys for production. Its terms distinguish incorporating results into an application from offering standalone access to third parties, which requires written agreement. This integration supports the in-turn use case. Terms and privacy policy reviewed December 31, 2026. [Keyless guidance](https://docs.context.dev/keyless) · [Terms §6.3](https://www.context.dev/term) · [Privacy policy](https://www.context.dev/privacy)

## Web-search sidecar

On listeners that validate data-plane credentials, Codex's standalone search endpoint (`POST /v1/alpha/search`) accepts the same OpenCodex data-plane
key in `Authorization: Bearer` that authenticates model requests. With the OpenAI provider in Pool
mode, search uses the selected stored ChatGPT account; an account-qualified model uses only that
account. OpenCodex never sends the Hub key upstream. The key's provider/model scopes and usage
attribution still apply. If the selected account is unavailable, search fails without switching to
another paid search backend. A proven routed session under a main-account hard lock can use its
configured search backend. A key scoped only to that backend may run Pool selection to verify the
refusal using current policy evidence. If selection finds an account, search returns the OpenAI scope
denial before acquiring its credential. This verification cannot quarantine a shared login or consume
a paced quota recovery probe.

The default loopback listener requires no admission key. A dedicated `X-OpenCodex-API-Key` header
on that listener does not enforce key scopes or enable key-based search usage attribution. Sending
the Hub key in `Authorization` to the ChatGPT search relay there returns HTTP 401. Devin-routed
models use the Devin search handler. On listeners that validate data-plane
credentials, use the dedicated header to present the Hub key separately from caller-owned ChatGPT
credentials. Unqualified Direct-mode searches require caller-owned ChatGPT credentials. An
account-qualified model uses its named stored account even in Direct mode.

Anthropic search-model calls and their connection-reset retries also consume the logical request's
shared model-send and token allowances on routed Responses, including RunTurn adapters and the
passthrough search bridge. `maxSearchesPerTurn` does not grant extra model sends. If admission is
exhausted, that search returns an error result without contacting Anthropic. Helper admission does
not spend the routed model's final-recovery reserve. Standalone `/v1/alpha/search` keeps its existing behavior.

When a Responses client requests hosted `web_search` or `web_search_preview` for a non-passthrough routed model, opencodex:

1. **Drops** the hosted `web_search` tool and exposes a synthetic `web_search(query)` function tool
   to the routed model instead. The original hosted-tool options are retained for the sidecar call.
2. Runs the routed model in a small **agentic loop**. When it calls `web_search`, opencodex uses the
   selected sidecar backend: OpenAI runs hosted `web_search` with `gpt-6-luna` by default;
   Anthropic runs `web_search_20250305` with `claude-sonnet-5` by default. The streamed answer and
   citations become a tool result. xAI runs Grok hosted `web_search` with `grok-4.6` by default and,
   when enabled, adds hosted `x_search` to the same request.
3. **Loops** until the model answers or the total real-query budget reaches `maxSearchesPerTurn`
   (default 3), then removes the search tool and forces a final answer. Real client tools such as
   `apply_patch` or shell finalize the turn so those calls reach Codex.

When the model batches several queries into one `web_search` call, their results share one
8,000-character tool result. The budget is divided across the queries before anything is cut, so no
query disappears from the result. Shortened answers and unlisted sources are marked
with their original sizes, which lets the model tell trimmed results from searches that found
nothing. Structured-output turns receive the same information as one valid JSON document. If a call
asks for more queries than one result can describe, opencodex lists each query's status without its
content and counts any queries it could not list.

Every routed-model iteration requests upstream `stream: true`, but by default opencodex fully
buffers semantic events internally before deciding whether to search or return the final answer.
Only the first iteration's final headers/status and 429 key rotations are acquired eagerly. Thus
synthetic search calls and preliminary output are never exposed as client-visible model output.

Opt-in `webSearchSidecar.streamRoutedModelOutput` (default `false`) streams each iteration's
leading text/thinking deltas live instead — the client sees output as soon as the model produces
it, exactly like the sidecar-less path. The live window closes permanently at the first tool-call
boundary, so the decision to intercept `web_search` stays atomic and nothing is ever delivered
twice (the terminal replay skips what already streamed). Tradeoff: text the model emits *before*
deciding to search — which buffered mode silently drops — becomes visible and may partially repeat
in the post-search answer. The Dashboard overview page exposes this as the **Stream answers live**
toggle on the web-search sidecar card (`PUT /api/sidecar-settings` with
`webSearch.streamRoutedModelOutput`).

This option also applies to adapters that manage their own turns, including Devin and Cursor.
When search and image/video sidecars are both eligible, search takes priority. A first-event
OAuth 429 rotates the account on the initial request and on each post-search answer request,
replaying the request with the search tool and the gathered results. Cancelling a request
stops subsequent searches, and retained search-loop output shares the request's translation-buffer
limit; exceeding that limit fails the response instead of starting another model iteration.

Kiro commentary is independent of this option: commentary-phase text already streams ahead of the
terminal event in buffered mode, and that bypass is unchanged — with or without
`streamRoutedModelOutput`, only search-decision events (tool calls and everything after the first
tool-call boundary) remain buffered for the atomic `web_search` decision.

opencodex marks search results as untrusted data and limits their length. When a batch contains
several queries, the same URL can appear in the results for each query. The separate citation list
for the batch includes each URL once. In structured-output turns (`json_schema` / `json_object`),
opencodex sends the results as compact JSON. For text-only routed models, the search model is also told to describe
relevant images in words and include their source URLs.

A turn that searches and then ends on a client tool call leaves Codex holding only the hosted
`web_search_call` cell, without the result text. On the next request, opencodex puts the result it
recorded for that cell back in front of the routed model, so it can use the result without
searching again.
Recorded results stay in memory only, within a fixed size limit and for at most one hour. They're
scoped to the conversation and to the calling opencodex API key. A client that reaches a
loopback-bound proxy without a key, which is how Codex connects by default, gets a separate keyless
scope per conversation that keyed callers can't read. When no recorded result is available, for
example after a restart, after expiry, or for a keyless caller outside loopback, the model sees the
queries and sources with a note that the result text is unavailable.

A search card can leave out parts of the original Claude turn. When you continue with adaptive
thinking on the Claude API, opencodex lets Anthropic
[drop thinking blocks that no longer match the conversation](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)
after a replayed search. Your visible messages stay intact. Claude may spend extra tokens
reconstructing the missing reasoning.

```json
{
  "webSearchSidecar": {
    "enabled": true,
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "reasoning": "low",
    "maxSearchesPerTurn": 3,
    "routedModelStallTimeoutMs": 200000,
    "timeoutMs": 200000,
    "streamRoutedModelOutput": false
  }
}
```

The explicit xAI backend uses the stored credential created by `ocx login xai`. Its optional
`xSearch` block enables X search and may restrict it to one handle list and an ISO date range:

```json
{
  "webSearchSidecar": {
    "backend": "xai",
    "model": "grok-4.6",
    "xSearch": {
      "enabled": true,
      "allowedXHandles": ["xai"],
      "fromDate": "2026-08-01",
      "toDate": "2026-08-21"
    }
  }
}
```

`allowedXHandles` and `excludedXHandles` are mutually exclusive and each accepts at most 20
strings. Dates use `YYYY-MM-DD`. Malformed management writes return `400`; persisted malformed
blocks fail closed at planning time instead of silently broadening the search.

`minimal` reasoning is not used because the hosted backend rejects tools at that effort. A failed
search is returned to the routed model as a bounded error result, allowing it to answer from the
context it already has.

Four separate clocks apply. `stallTimeoutSec` is the base bridge event-stall budget.
`connectTimeoutMs` (default `200000`) covers only DNS/TCP/TLS and final response headers.
Config-file-only `webSearchSidecar.routedModelStallTimeoutMs` (default `200000`, integer
`1..2147483647`) bounds continuous raw response-byte inactivity for each routed-model iteration and
resets on every non-empty byte. `webSearchSidecar.timeoutMs` separately bounds one hosted search
request. The effective bridge watchdog is
`max(base stall, connect timeout, routed-model stall, sidecar timeout) + 30 seconds`. The routed
stall is not a total generation timeout. Failures before SSE starts return non-2xx JSON; generation
failures after response headers have started are delivered as `response.failed` SSE.

## Vision sidecar

A scoped API key must allow the provider and model that will describe the image, including a fallback helper. If the routed helper is denied, a text-only request that can continue proceeds with the image omitted.

Mistral's `zai-glm-5-3` is enrolled by the provider preset as text-only. With the
vision sidecar enabled and available, OpenCodex describes attached images and
sends their text descriptions to GLM. The Codex catalog advertises image
attachments for this route. After an update, run `ocx sync`, then fully quit and
relaunch the Codex desktop app or reload the VS Code window. Sync without a
restart flag does not restart an existing Codex app-server, which can retain
the old model list. Alternatively, use `ocx sync --restart-codex` to sync and
restart matching Codex processes and the desktop app. Finish active work first:
this restart ends live conversations. See the [sync and restart reference](/reference/cli/lifecycle/#ocx-sync---restart-codex---restart-app-server-only).
After relaunch, select `mistral/zai-glm-5-3` and verify that image attachments
are available. No model modality override is needed. Mistral documents native input in its
[GLM 5.3 reference](https://docs.mistral.ai/models/zai-glm-5-3).

Image routing is capability-aware. Before an image-bearing upstream send, opencodex resolves the selected model's effective input modalities from runtime provider evidence, explicit operator declarations, backend/registry metadata, and generated vendor metadata. A target positively known to be text-only goes through the Vision Sidecar first; the image is described **before** the main call and replaced inline with text. A target positively known to support images receives the image directly. Unknown custom models keep the existing compatibility behavior rather than being guessed text-only.

For the canonical ChatGPT Codex route, opencodex uses the `openai-codex` metadata bundle rather than public OpenAI API metadata, so backend-specific modality differences are respected. The native Chat fast path uses the same gate and cannot bypass a known text-only verdict. Without an available sidecar plan, raw images are stripped before a proven text-only backend.
With `visionSidecar.enabled: false`, the model catalog does not add sidecar-backed image input to
text-only models, including custom rows and combo members. Native image support and explicitly
configured image modalities are preserved. Omitting `enabled` keeps sidecar advertisement on;
catalog visibility does not establish that sidecar credentials or capacity are available.
With `imageInput: "auto"`, intersection combos advertise image input when every member accepts it,
and union combos advertise it when any member accepts it. Sidecar-backed image support counts toward
both policies. Clients such as the Codex app use this catalog entry to enable attachments. When
`visionSidecar.model` is absent or blank, the OpenAI execution path, Dashboard, and management API
use the `gpt-6-luna` fallback. Startup still migrates an explicitly persisted legacy
`gpt-5.4-mini` value to `gpt-6-luna`; that migration applies to a stored value, not to an absent
model field. The fallback was `gpt-5.6-luna` before 2026-12-22. On upgrade, a stored `gpt-5.6-luna`
in `webSearchSidecar.model`, `visionSidecar.model` or `tokenGuardian.codexWarmupModel` moves to
`gpt-6-luna` once. If you choose `gpt-5.6-luna` again afterwards, it stays.
Saving a multimodal combo from the dashboard enrolls its non-image members automatically: the
Combos page sends them as `visionSidecarTargets` on `PUT /api/combos`, which writes the exact
text-only declaration on the member's provider, so no manual config edit and reload is needed.
Enrollment never overwrites an existing image-capable declaration, and members whose modalities are
unknown or have no text input are not enrolled — the dashboard names them and keeps the combo's
image switch unavailable.
The first-party DeepSeek `deepseek-flash` model is native multimodal (`text` and `image`) and does
not use this sidecar by default. Explicit `noVisionModels` or text-only declarations remain
authoritative. First-party `deepseek-chat`, `deepseek-reasoner`, and `deepseek-v4-flash` remain
sidecar-backed by default; Zen routes are unchanged and were not probed in this update.

- Images can come from user, developer, and tool-result messages, including Codex's `view_image`.
- On the OpenAI path (ChatGPT-login passthrough), each image is sent to the configured vision model
  over the Responses endpoint with the selected `reasoning.effort` (`low` by default), and its
  description replaces the image part inline. The Anthropic path uses the Messages endpoint with its
  own thinking-budget mapping and ignores this OpenAI-specific setting.
- For native models with known capability metadata, unsupported reasoning is normalized to the
  highest supported rung at or below the requested level; if none exists, the lowest supported rung
  is used. Unknown or custom models remain permissive when reliable capability metadata is absent.
- Descriptions run with bounded concurrency (3 at a time, input order preserved). User context sent
  to the describer is capped at 800 characters, and each injected description is capped at 2,000
  characters. The request does not send `max_output_tokens`, which the ChatGPT backend rejects.
- Image URLs are validated before forwarding: data URLs must use `png` / `jpeg` / `jpg` / `webp` /
  `gif`, and base64 data is limited to about 20 MB. Only `data:` and `https:` schemes are accepted;
  remote `https` images are fetched by the OpenAI backend, not by the proxy.
- `noVisionModels` matching ignores an Ollama-style `:size` suffix, so a `gpt-oss` entry also covers
  `gpt-oss:120b`.
- Direct routes replace failed descriptions with a short processing-error marker.
  [Union combos](/guides/combos/#union-capabilities-capabilitypolicy) try their remaining eligible image-serving targets before applying `onUnservable`.
- `maxDescriptionsPerTurn` (default 8) limits new descriptions per main-model turn. Cache hits and
  same-turn duplicates do not consume it. Successful `data:` image descriptions are cached by
  backend, model, detail, image bytes, and message context — plus the reasoning effort on OpenAI
  keys (Anthropic keys omit it, since that field is ignored there); mutable `https:` images are not
  cached.

The management API and Dashboard picker list models that can accept image input. When the matching
backend is available, `gpt-6-luna` (OpenAI) and `claude-haiku-4-5` (Anthropic) are always offered
as baseline options. `PUT /api/sidecar-settings` may retain an unknown custom/ahead-of-catalog id.
A routed Vision Sidecar requires a resolvable model allowed by the caller and the proxy’s
self-fetch credential. A custom model with unknown image capability can still be used when it
meets those conditions.

```json
{
  "visionSidecar": {
    "enabled": true,
    "backend": "openai",
    "model": "gpt-6-luna",
    "reasoning": "medium",
    "maxDescriptionsPerTurn": 8,
    "timeoutMs": 45000
  }
}
```

A model is marked text-only per provider:

```json
{
  "providers": {
    "ollama-cloud": {
      "baseUrl": "https://ollama.com/v1",
      "noVisionModels": ["glm-5.2", "gpt-oss", "qwen3-coder", "deepseek-v4-flash"]
    }
  }
}
```

## Dashboard controls and disabling

The Dashboard Vision sidecar card can enable or disable the sidecar, set
`maxDescriptionsPerTurn`, and set `timeoutMs`, along with the existing model,
backend, and reasoning controls. Disabling the sidecar does not delete those
settings; turning it back on keeps the previous model, backend, reasoning,
timeout, and limit.

`PUT /api/sidecar-settings` accepts the same fields. Partial updates leave
omitted keys unchanged. `timeoutMs` uses the runtime integer bounds
(1–2147483647 ms).

When the effective Vision switch changes, saving also refreshes the managed Codex catalog and
model cache. The response reports `catalogRefreshPending: true` if that refresh did not complete;
the saved switch is retained, and catalog publication does not confirm that a running client has reloaded it.

The web-search sidecar card carries the same control shape: the model picker's first row is
**Off**. Off does two things, and the second one is the reason the row exists. OpenCodex stops
intercepting `web_search`, and the Codex integration writes Codex's own
`web_search = "disabled"` mode into `~/.codex/config.toml` — because Codex keeps declaring its
native hosted `web_search` tool until its own mode says otherwise, and the tool a client
advertises is the one the model reaches for. An operator who wants an MCP search server to be
the only search path needs both halves; otherwise the model keeps calling the native tool.

`web_search` is Codex's key with its own value space (`disabled`, `cached`, `indexed`, `live`).
OpenCodex only ever writes `disabled` while the sidecar is off, and removes its marker-owned line
again once the sidecar is back on — a re-enabled sidecar whose client still had the native tool
switched off would have nothing to intercept. The write needs a managed `~/.codex/config.toml` (`ocx
sync`); the management response reports it as `codexWebSearch`, and both surfaces that can show it
do: the Dashboard's web-search card warns when the write did not happen, and `ocx agent sidecar web
--enabled off` prints whether it happened. Only a save that moves the switch triggers the write, so
the ordinary "nothing changed" answer reports `not_requested` and prints nothing extra. A root
`web_search` line the operator set by hand is replaced while the sidecar is off, since two root keys
of the same name are not valid TOML. Its exact text is recorded in the Codex journal and put back in
its place when the sidecar is switched on again — including for a line added after the journal
snapshot was taken, which `ocx restore` alone cannot cover. The same record is what still
recognizes our own `disabled` line when the Codex app has rewritten `config.toml` and dropped the
comment that named its owner.

You can still set `enabled: false` in `config.json` if you prefer to edit the
file directly. Anthropic-OAuth search and image description reuse the existing
Claude Code OAuth fingerprint precedent, but should be soak-tested with the
intended account and workload.

See the [Configuration reference](/reference/configuration/server/#sidecars) for every field.

Search responses with malformed optional fields retain valid answer text and citations. Invalid error-message values use a generic failure message. A repeated full-text completion for the same output part replaces its previous snapshot instead of duplicating the answer; distinct output parts remain separate.

A completion that omits a content index cannot merge parts with different known content indexes. If a final message has malformed or missing content, its unique item ID still preserves its output position when recovering streamed text. Conflicting positions and duplicate final item IDs do not provide that ordering evidence.

The OpenAI search and vision sidecars accept CR, LF and CRLF line endings, including mixed endings and CRLF split across network chunks. They read a final completion or failure event even when the server closes the body without a trailing newline. The first terminal event or `[DONE]` ends collection; later frames are ignored even when they share its network chunk. An unfinished response or one stopped by a size limit still reports an error.

When a search answer ends with a Sources list, an unmatched list item stays in the answer instead of being removed as a citation. A title followed by its URL is still consumed as one citation. Non-HTTP URI-like text inside inline code, such as `mode:fast`, stays in the answer; code-formatted HTTP(S) URLs are still citations.

Final response citations supply the title for a URL already seen during streaming. When the final response cites the same URL more than once, the first valid title among those citations is used. If no final title is valid, a valid streamed title is retained. Streaming-only sources are kept within the existing source-count, URL, title and byte limits.

Long search queries and answers are shortened without splitting a UTF-16 surrogate pair, so a single character such as 😀 is never cut in half by the result limits. A sequence of several characters, such as emoji joined with a zero-width joiner, can still be cut between its parts.
