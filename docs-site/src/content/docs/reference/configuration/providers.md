---
title: Provider Configuration
description: Provider entries, authentication, endpoints, model catalogs, quotas, context caps, and provider-specific options.
---

<!-- Created: 2026-10-16; Updated: 2026-10-18; Version: 1.1 (Vertex endpoint note) -->

A provider defines the model endpoint, wire adapter and authentication method.

## DeepSeek: tokens versus image bytes

DeepSeek documents a separate [48 MiB request-body limit](https://api-docs.deepseek.com/guides/files_api/).
A screenshot-heavy session can reach that limit before its token context fills; increasing
`model_auto_compact_token_limit` cannot prevent it.

Uploads are **off by default**. Set `modelCapabilities: { "deepseek-flash": { deepseekImageFiles: true } }`
on your provider if you accept separately persisted images on DeepSeek's servers for one hour.
PATCH `null` on the axis or model entry clears the opt-in.

For opted-in models on first-party Responses URLs, bodies above 40 MiB replace older inline images
with [Files API references](https://api-docs.deepseek.com/guides/files_api/), aiming for 32 MiB.
Image bytes, history and token usage stay unchanged. Files request one-hour expiry; successful
partial uploads remain until expiry even if generation fails. The bounded reference cache is
credential-isolated and lasts at most 50 minutes (less if the provider reports earlier expiry).
A retry can reuse successful uploads; another credential uploads its own copy.

Only `user` and `developer` message images and tool-output images are uploaded; DeepSeek rejects
images in other roles, so those are never persisted.
Foreign gateways and Chat Completions are unchanged. Explicit `detail: low` stays inline because
file references ignore it. Failures stop without discarding images or retrying generation. Repairs
have a 60-second upload deadline, a 128 MiB input cap and at most two simultaneous preparations;
provider pacing/concurrency still applies. Oversized text or unconvertible images still need
compaction; this transport repair does not extend the model's context window.

## Mistral: images per request

Mistral caps how many images one API request may carry, counting every turn of the replayed
history. Its [vision guide](https://docs.mistral.ai/capabilities/vision/) documents 8, and most
Mistral vision models refuse a ninth with HTTP 400. Some models accept more: measured caps are
20 for `deepseek-v4-1-flash-1017` (which answers an opaque HTTP 503, code `3800`, past it), 100
for `mistral-large-4` and its `mistral-large-4-0` alias, and no refusal through 256 for
`zai-glm-5-3-flash`. Without pruning, a long
session with many screenshots fails on every turn while its token context still has room.

For the first-party Chat destination (`https://api.mistral.ai/v1/chat/completions`), opencodex
keeps the newest images within the cap and replaces older ones with a short text note in the
outbound request only, for translated Responses turns and native Chat Completions requests
alike. Client history and compaction stay unchanged; token usage is what Mistral reports for
the request actually sent, after the replacement. Images promoted from tool results count like
any other. The measured caps ship as registry
`modelCapabilities` rows, so a provider renamed but still pointed at the Mistral destination
keeps them; any other model uses 8. Declare a model's own cap with
`modelCapabilities: { "mistral-small-2603": { maxImagesPerRequest: 8 } }` (an integer from 1 to
1000). The declaration outranks the registry row, and PATCH `null` on the axis removes it. The older `mistralMaxImages` axis is still read on this destination when `maxImagesPerRequest` is absent.
Only `image_url` parts with a nonempty string in `image_url` or `image_url.url` count toward the cap; this check does not validate URL syntax or reachability. Parts with missing, empty, or non-string image references that reach the limiter are replaced with `[image omitted: missing or malformed image URL]` in the outbound copy without consuming the cap, even when the valid-image count is below the cap. For translated Responses requests, the parser drops `input_image` blocks with no usable image URL or file ID before the limiter runs. A nonempty `file_id` without a nonempty `image_url` in message content or tool output is refused by the translated-adapter media guard before Mistral dispatch; inside a replayed `agent_message`, whose content the guard does not inspect, the parser instead emits an `[image: <file id>]` text marker that travels as ordinary text and does not consume the image cap.

Pruning adds no separate upload or persistence. Images retained within the cap are sent to Mistral in the outbound request.
Other Chat destinations keep every image unless a model declares a cap. A self-hosted server refuses past its own limit, such as vLLM's `limit_mm_per_prompt` (`At most 16 image(s) may be provided in one prompt.`), so a long session with screenshots fails on every turn: record it on the `openai-chat` provider with `modelCapabilities: { "vision-model": { maxImagesPerRequest: 16 } }` and the same pruning applies there, for translated Responses turns and native Chat Completions requests, with the note `[image omitted: the provider accepts at most 16 images per request for this model; older images were dropped]`. A destination whose schema refuses `image_url.detail` takes [`omitImageDetail: true`](#provider-entries-ocxproviderconfig).

A Chat model served without a tool-call parser refuses any request that offers tools, even for a plain question (vLLM answers `"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set`). Mark that one model on the `openai-chat` provider with `modelCapabilities: { "qwen4-35b-a3b": { toolCalling: false } }`: translated Responses turns and native Chat Completions requests then send it no `tools`, `tool_choice` or `parallel_tool_calls`, and the provider's other models keep native tools. A request whose `tool_choice` is `required`, names a tool, or requires `allowed_tools` is refused with HTTP 400 before any send, naming the model, because a text answer cannot satisfy it. PATCH `null` on the axis removes the declaration.

## GPT-6.1 Terra

[GPT-6.1 Terra](https://openai.com/index/introducing-gpt-6-1-terra/) was released on October 26, 2026 as the successor to GPT-5.6 Terra. `gpt-6.1-terra` is available alongside `gpt-5.6-terra`; no default model or sub-agent roster changes. GitHub Copilot uses Responses; OpenRouter lists `openai/gpt-6.1-terra` with 1,050,000 context and $1.00 input / $5.00 output per 1M tokens.

Native Codex: default context 500,000, long-context ceiling 872,000, default effort `low`, ladder `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Native `ultra` is sent as `max` on the wire. The native row offers Fast only.

[OpenAI API](https://developers.openai.com/api/docs/models/gpt-6.1-terra): context 1,050,000, maximum output 128,000; text/image input and text output; knowledge cutoff 2026-06-01. Efforts: `none`, `low`, `medium` (default), `high`, `xhigh`, `max`. Endpoints: `v1/responses` and `v1/chat/completions`; tool calling requires Responses.

Per 1M tokens: $1.00 input, $0.05 cached input, $1.25 cache write (30 minutes), $5.00 output. Above 272,000 input tokens, the whole request uses 2× input/cache and 1.5× output: $2.00 / $0.10 / $2.50 / $7.50 respectively. Fast mode costs 2×.

## Context windows on custom providers

If your gateway lists models by `slug` and reports total context in `context_window`, add this block to the custom provider in `config.json`.

```json
{ "modelDiscovery": { "profile": "codex-catalog" } }
```

OpenCodex adds a fixed `client_version` to the usual models request for custom `openai-chat`, `openai-responses` and `anthropic` HTTP providers using key or local access. Presets keep their own rules. Omit `profile` for standard discovery.

Each entry in `models` needs an exact, nonblank `slug`. Set `skipInvalidRows: true` in the same block to skip malformed IDs. Only a positive safe integer `context_window` supplies a window. A reported 500,000 tokens gives a default compaction limit of 450,000 before other limits apply. Remote instructions and visibility fields are ignored.

`GET /api/models` shows the source in `capabilitySources.contextWindow`. The smaller of the reported and configured limits wins. When both are missing, OpenCodex checks Azure metadata, then bundled model metadata if you enable `inferContextWindow`, then the enabled **Context cap**. Without any of these, the source is `unknown` and Codex uses 128k. An enabled cap always limits the result.

```json
{ "providers": { "my-relay": { "adapter": "anthropic", "baseUrl": "https://relay.example/v1", "inferContextWindow": true } } }
```

Inference is off by default. Built-in providers ignore the flag. `GET /api/providers` includes `inferContextWindow` only when configured. `PATCH /api/providers?name=<provider>` accepts `true`, `false`, or `null` to clear it. Other types return `400`. Omission on PATCH or same-name POST keeps the current setting, including `false` and changes committed during validation. A submitted boolean wins.

Inference prefers original-vendor API tables over aggregators and exact IDs over unambiguous case or dot/hyphen variants. It skips unknown IDs, floating `~` aliases and conflicting matches. OpenAI API windows do not describe Codex subscription limits. Estimates affect compaction and connected client catalogs, including Claude long-context selection. They remain separate from asserted routing capacity.

A matching ID or a successful small request cannot verify the relay's capacity. OpenCodex does not probe the model or enable a cap automatically. If your relay serves less than the vendor window, set `modelContextWindows` or the provider's **Context cap** before using long sessions.

## Initial model selection

New non-OAuth connections wait for a reliable model list before exposing models. If that list contains at least 20 distinct Models-tab rows, all model switches start OFF; the provider itself stays ACTIVE. OAuth and ChatGPT-login connections keep their defaults, based on the effective authentication mode.

This runs only for a new provider registration. Existing selections survive updates, re-login and key replacement. After initialization, enable the models you need in Models or with the CLI below; the separate new-model-arrival policy is unchanged. Replace `<model-id>` with an ID from the list.

```sh
ocx models live --provider openrouter
ocx models enable '<model-id>'
ocx models disable '<model-id>'
ocx models provider openrouter on
```

After GUI registration or OAuth login, the confirmation dialog lets you open the Models page. CLI registration and login print model-management commands; JSON includes structured next steps. `--no-wait` reports pending login, not completion. Start the proxy with `ocx start` before using live model commands.

## Z.ai Coding Plan quota endpoints

The Z.ai quota probe recognizes the international coding Chat base
`https://api.z.ai/api/coding/paas/v4`, the documented
[Claude Code Anthropic base](https://docs.z.ai/devpack/tool/claude)
`https://api.z.ai/api/anthropic`, and the documented
[Codex Responses base](https://docs.z.ai/devpack/tool/codex)
`https://api.z.ai/api/v1`. All three read quota from the international monitor with
Bearer authentication; this does not change the inference URL or imply different
quota consumption between adapters. Existing BigModel CN monitor selection remains
separate. Full request URLs such as `/api/v1/responses` are not provider base URLs. See [Codex upload reduction options](/reference/configuration/codex-upload-reduction/) for WebSocket reuse and history slimming.

## Provider-related top-level fields

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `providers` | `Record<string, OcxProviderConfig>` | — | Map of provider name to provider config. |
| `openaiProviderTierVersion?` | `2` | set by migration | Marks the single option-aware OpenAI projection as complete. |
| `disabledModels?` | `string[]` | — | Models hidden from Codex's catalog and `/v1/models`, but not blocked from direct proxy calls. A routed id is removed from listings. An account-qualified native id hides only that selector row; a bare native GPT id hides the bare row and every account-selector row for that model. The dashboard Models page exposes only routed and bare native rows; use this configuration field directly to hide one selector-qualified row. Set [`omitDisabledNativeModels`](/reference/configuration/catalog/) to `true` to omit disabled native rows instead; it defaults off. |
| `providerContextCaps?` | `Record<string, number>` | `{}` | Active provider context limits. Ordinary windows are lowered; native models with a supported long window can expand only up to their own supported ceiling. |
| `providerContextCapValues?` | `Record<string, number>` | `{}` | Last selected provider limits, retained while disabled. These values do not activate a cap. An enabled value takes precedence over a remembered value. |
| `contextCapValue?` | `number` | `350000` | Default used on first enable. A later enable restores the selected provider value. Updating the global value with `setAll: true` changes enabled caps only; `setAll: true` without a value enables all configured providers at the current global value. |
| `codexAccounts?` | `CodexAccount[]` | `[]` | ChatGPT/Codex pool account metadata managed by Codex Auth. Secrets live separately in `codex-accounts.json`. If that file cannot be read for a moment, for example while another program holds it, adding or removing an account reports an error and leaves the file as it was. Try again once it is readable. |
| `pausedCodexAccountIds?` | `string[]` | `[]` | Accounts excluded from Pool selection until resumed, including the main `__main__` account when paused. Manual pause and resume also update existing main and pool entries for the same account and workspace. |
| `codexUseRemainingQuotaAccountIds?` | `string[]` | `[]` | Accounts opted into using their remaining included quota. Disables proactive usage switching for listed accounts; for `__main__`, bypasses the hard lock. Original thresholds remain stored and apply again after disabling. Pause, authentication, eligibility, cooldown and paid-credit permission still apply. Managed by `ocx account use-remaining openai <id-or-main> on`; this persistent preference does not select the account. |
| `creditCodexAccountIds?` | `string[]` | `[]` | Accounts allowed to keep serving from ChatGPT credits after a usage limit, including the main `__main__` account. Upstream does not refuse an account that holds credits at 100%; it serves the request and draws the balance. Spending is opt-in: an account not listed here is skipped by selection while one of its usage windows (weekly or monthly, only monthly on 30-day plans, or the 5-hour window) reads 100% with its reset still ahead, and returns once that reset passes. A weekly or monthly reading without a reset time does not hold the account; a 5-hour reading at 100% without a reset holds it only while that reading is still fresh. When no other account is available, automatic selection finds none rather than spending credits. An unlisted `__main__` is also refused, like a hard-lock refusal, when a request names it or carries its credential. Listing `__main__` bypasses the main-account hard lock when spendable credits are confirmed. New accounts start unlisted. Managed by the **Allow overage** switch in the Codex Auth header and the **Use credits after limit** switch in each account card's **⋯** menu. |
| `codexQuotaAutoRefresh?` | `Record<string, object>` | `{}` | Per-Codex-login-account opt-in for automatic `fiveHour` and `weekly` window activation in Pool mode; Direct mode does not run this worker. In Providers/Codex Auth **Advanced settings**, one control enables or disables both supported windows across all current main and added accounts. New accounts are not opted in automatically. Enable skips windows absent from live WHAM data; disable also clears stale enabled windows. The UI reuses granular `/api/settings` writes, reconciles partial failures, and retries the original ON/OFF intent without replacing unrelated settings or completed reset markers. The API still rejects enabling an unavailable window with HTTP 409. At a reported reset time, opencodex sends one minimal non-stored Codex message using that account's quota and persists the activated timestamp. For an opted-in added account, two recent usage readings at 0% can also start a window early if the reset advances with the observation time and both readings show the full five hours or seven days remaining. A fixed clock at 0% does not qualify. This uses existing readings. An early start on its own sends at most one request. When another window is already due, its usual model fallback still applies. The separate paid-credit preference still applies when a limit is full. If the outcome is unknown, the worker waits for the next window. A confirmed rejection keeps the original schedule. Confirmed normal activity replaces a stale deadline. The main login keeps its regular deadline. This does not apply to API-key providers. Before downgrading after an uncertain send, disable automatic activation for that window until the reserved reset. An older worker can use an earlier cached deadline. |
| `codexAccountNamespaces?` | `Record<string, string>` | — | Optional map from an arbitrary public model selector to a stored Codex account target. When account-qualified picker rows are enabled, each selector whose target is present adds separate `<selector>/<native-openai-model>` rows to the Codex picker; each row uses only that account. With any selector active, bare native rows are hidden in the picker, but their ids remain routable and listed by raw `/v1/models` unless explicitly disabled. |
| `codexAccountPickerEnabled?` | `boolean` | off when the map is empty | Controls whether eligible `codexAccountNamespaces` mappings generate account-qualified Codex picker rows. `true` allows mapped rows to appear. If omitted with a non-empty map, it is treated as enabled for backward compatibility; if the map is empty, it is off. `false` hides generated rows and restores bare native picker rows without deleting mappings or disabling exact `<selector>/<native-openai-model>` routing. |
| `activeCodexAccountId?` | `string` | — | Manually selected Pool account for the next request. Selection clears thread affinity; in-flight requests keep captured credentials. |
| `codexAccountPriorities?` | `Record<string, number>` | — | Per-account selection order for the Codex pool: account id → integer from `-100` to `100`, **higher is used earlier**, absent means `0`. This is an ordering boundary, not an eligibility one: selection narrows the already-eligible accounts to the highest tier that still has quota headroom, and `accountPoolStrategy` then picks within that tier. A tier is skipped only when every member is at or above its own nonzero effective usage threshold (account override or global default), cooling down, soft-avoided, paused, or needs reauthentication — unknown quota never drains a tier. Ordering never makes an ineligible account selectable and by default, never re-binds a thread that already has an account. The main `__main__` account participates on equal terms, which is how the Codex Desktop login can be set to drain last. With no entries the pool behaves exactly as before. A malformed map is ignored with a console warning (ordering off, no config repair). Managed by `ocx account priority` and the Codex Auth page. |
| `activeCodexAccountPinned?` | `string` | — | Account id the operator last selected by hand. While set, a higher `codexAccountPriorities` tier cannot preempt it until the pin is released by drain, exclusion, deletion, or an explicit failover/promotion away. Ordinary round-robin movement inside the capped tier does not release it. Writing any `codexAccountPriorities` entry also releases the pin, so a pin made before an order existed cannot outrank one set afterward. `GET /api/codex-auth/active` reports both whether the effective account is pinned (`pinned`) and the account carrying the ceiling (`pinnedAccountId`). |
| `codexPreserveSignedInAccount?` | `boolean` | `false` | Prefer other eligible Codex Pool identities before native main and ordinary entries matching its selected workspace and member email. Existing custom priorities are preserved inside each group. Healthy bindings and manual pins remain; exact account routes and Direct mode are unchanged. Fallback may consume signed-in quota under all existing guards. Use [account preserve-signed-in](/reference/cli/providers-accounts/#ocx-account-preserve-signed-in-openai-onoffstatus---apply-to-bound---json) for status or an explicit next-request binding transition. |
| `codexAccountPriorityFailback?` | `boolean` | `false` | Opt-in return of ongoing Codex Pool tasks to a usable higher-priority account under the `quota` strategy. Requests trigger a background quota refresh at most once every five minutes, including failed refresh attempts. When recent quota observations show headroom, the next request may rebind even if its current account is below the threshold. This explicit preference can discard a warm prompt cache; it does not change default cache affinity. No requests means no polling. Manual pins, model access, cooldowns, pauses and reauthentication exclusions still apply; in-flight requests keep their captured account. Requires the current source account's effective threshold to be positive (an override of 0 disables it; a positive override works with global 0); exact account routes and Direct mode are unchanged. |
| `autoSwitchThreshold?` | `number` | `80` | Usage threshold for placing new/unbound work. `quota` can re-evaluate unbound tasks on their next request once usage crosses this threshold. Bound tasks keep their account past the threshold by default (`pool.cacheAffinity`); they leave only when that account is exhausted or otherwise cannot serve, and then only for an account with genuine quota headroom and strictly lower usage. Set `pool.cacheAffinity: false` to re-evaluate bound tasks at this threshold, still only onto such a destination. `fill-first` uses it only as the drain point for unbound assignment; `round-robin` uses it only when placing new/unbound work: it skips accounts at or over their effective threshold while any eligible account is still under it, and never moves a bound task for it. The score uses the hottest known 5h, weekly, or 30d quota window. `0` disables usage-based proactive switching only, not unbound assignment or failure recovery. |
| `codexAccountAutoSwitchThresholds?` | `Record<string, number>` | — | Per-account overrides for `autoSwitchThreshold`: account id → integer from `0` to `100`. An absent entry inherits the global value; `0` disables usage-driven switching only when that account is the source. `quota` uses the current source account's effective threshold for bound-task re-evaluation and unbound switching. Fill-first drain and selection-order tier headroom are evaluated against each account's own effective threshold; main-account pins and subagent fallback also use the relevant account's effective threshold. Supports the main `__main__` account. A malformed map is ignored with a warning. Managed by each account card on the Codex Auth page; disabling an override removes its entry. Enabling the override copies the current global threshold into a fixed account value. The override, including `0`, takes precedence over later global changes. Disabling it sends `threshold: null`, removes the entry, and restores inheritance of the current global threshold and future global changes. |
| `accountPoolStrategy?` | `"quota" \| "round-robin" \| "fill-first" \| "reset-first" \| "reset-near-weighted" \| "preserve-long-quota"` | `"quota"` | Assignment strategy for new/unbound Codex requests. A request is unbound when it has no live (parent thread id, quota scope) affinity. Bindings for requests with a session ID (including normal Codex CLI and App turns and subagents), or session-less requests anchored on their immediate parent, can survive a graceful proxy restart, for up to 24 hours idle, when the final affinity save at shutdown succeeds. Deeper session-less chains and bindings to the Codex App main login stay in memory only and are assigned again after restart; eviction, account removal, re-login, a crash, or an affinity reset can leave a task unbound. `quota` picks the lowest-usage eligible account when no active account exists, keeps an eligible active account below `autoSwitchThreshold`, and after the threshold may move an unbound request. Bound tasks follow `pool.cacheAffinity` (on by default): they stay until the account is exhausted (known usage at 100%) or otherwise cannot serve, and then may rebind only to an account with genuine quota headroom and strictly lower usage. Set the flag `false` to proactively rebind a bound task at the threshold, still only onto such a destination. `round-robin` distributes unbound requests evenly across eligible accounts still under their effective `autoSwitchThreshold`, and across all eligible accounts when every one is at or over it; `fill-first` keeps assigning unbound requests to the active account until cooldown, unavailability, or the configured drain threshold.  `reset-first`: Prefer the nearest future 5-hour or weekly reset among accounts below the usage threshold. Bound tasks follow the configured affinity policy. Independent model quotas use quota ordering. Monthly resets do not determine this ordering. `preserve-long-quota` prefers proven short-only accounts, then weekly accounts, then monthly accounts; within each category it prefers the earliest future reset of the longest window, then the short reset when every tied account reports a future one, then lower usage. Unknown topology is a fallback. Ranking applies among eligible accounts below their effective threshold or with usage not yet read; when none remains, the lowest-usage fallback picks regardless of category. Short-only requires a complete allowed WHAM response with an explicitly short measured primary and null secondary/tertiary windows, without additional rate limits; partial headers cannot establish it. This credential-identity-bound proof lives only in the current process, expires after six hours, and requires a fresh full observation after restart. Contradictory WHAM topology or a long/custom observation retracts it; token refresh for the same identity preserves it. Existing eligibility, priority, thresholds and cache-affinity release rules apply; independent model scopes use quota ordering. This is a heuristic, not an absolute-capacity optimizer. Under every strategy, a Claude Code turn that reaches a Codex account route through `/v1/messages` is bound by its Claude session: a caller `session_id`/`session-id` alias if present, else the metadata session, else `x-claude-code-session-id`; the binding is keyed to the admitted credential (or to local loopback use) with a server-held secret, so callers cannot share, guess or reuse another credential's binding. The binding is used only to choose the account; the headers sent upstream are unchanged. Spawn turns and turns that already carry `x-codex-parent-thread-id`, `thread-id` or a complete session/thread pair keep their own identity. A bound session normally stays on one account; the affinity and failure-recovery rules above can still move it.  See [`reset-near-weighted`](/reference/configuration/providers/#reset-near-weighted). |
| `pool.cacheAffinity?` | `boolean` | `true` | Cache-affinity ordering for bound Codex threads, independent of `pool.kernel`. On by default; omitting the key or setting `true` keeps a bound task on its account until that account genuinely cannot serve. Only an explicit `false` restores threshold-based rebinding of bound tasks. A live binding outranks quota headroom: `quota` does not move the thread merely because usage crossed `autoSwitchThreshold`. The thread still leaves if that account cannot serve — paused, unusable, or genuinely exhausted (known usage at 100%) — and then only to an account with genuine quota headroom and strictly lower usage. Under either setting, an account with unknown usage is never chosen as a destination for a bound task, so when every account sits above the threshold the task stays put. Affinity is a reordering, not a pin. |
| `pool.credentialGroups?` | `Array<{ id: string; credentials: string[]; note?: string }>` | `[]` | Accepted and validated, but not yet consumed by routing: declaring a group changes no routing decision until a consuming layer lands. Operator-declared quota domains: groups of credentials that demonstrably share one upstream usage limit. Members of one group count once toward available capacity, and a quota refusal inside a group is not answered by rotating to another member — the limit is the same, so the move would pay a cold prefix for zero new capacity. Declared groups speak only to quota; sharing a limit says nothing about prompt-cache compatibility, which is classified separately. Each member is written provider-qualified as `"<provider>:<credential-id>"`, because a credential id means something only inside its provider; the provider segment accepts the usual aliases (`chatgpt:` and `codex:` both mean OpenAI). Group ids must be unique, `credentials` must be non-empty, and a credential may appear in at most one group — an ambiguous declaration is rejected on write and dropped with a warning on load rather than resolved by whichever group is listed first, since that would merge two unrelated quota domains. A malformed list costs only the grouping: `pool.kernel` and `pool.cacheAffinity` are preserved. Absent or empty means no declared grouping, so an unconfigured install behaves exactly as before. |
| `accountPoolStickyLimit?` | `number` | `1` | New/unbound task assignments retained on one round-robin selection before advancing; the counter advances when a task is bound, not after an upstream success. Range 1–100. |
| `upstreamFailoverThreshold?` | `number` | `3` | Consecutive transient failures before future new sessions fail over. Set `0` to disable. For regular Responses and native compact sends, proven pre-connection DNS/TCP reachability failures are tracked at the provider-host level: they never affect account health, account cooldowns, thread/session affinity, active-account selection, or Pool routing, and never count toward this threshold. |
| `codexFailureWindow?` | `boolean` | `true` | The 60-second window tracks transient failures alongside the consecutive counter. With at least 20 samples, a failure rate of 25% or higher marks the account degraded. The flag clears after 30 seconds at or below 10% with at least 20 samples, or when fewer than 20 samples remain and none are failures. This signal affects only new threads. Manual pin policy and all other eligibility checks still apply. Set `false` to use the consecutive counter alone. |
| `codexPinnedTransientPolicy?` | `"hold" \| "detour-new-threads"` | `"hold"` | While a manually pinned account is in the failure window, `hold` keeps sending new threads to it and logs a degraded warning. `detour-new-threads` places only new threads on another account. An in-flight turn is never moved, and a turn that has already been sent is never resent. |
| `codexWsReuseAcrossTurns?` | `boolean` | `false` | Opt-in Codex WebSocket reuse across turns of one account and thread. When on, a busy socket is waited on for at most 750ms before another dial, up to two sockets are kept when the model or service tier changes, and turn-state headers stay on each message instead of the handshake. Authorization, account, proxy, or dial-URL changes still retire the old socket. |
| `upstreamHostCircuitThreshold?` | `number` | `0` | Opt-in circuit threshold for proven pre-connection DNS/TCP failures on native OpenAI forward Responses and compact sends. `0` disables it; `1`–`20` opens a 30-second provider-origin cooldown after that many terminal logical requests. While open, requests receive `503` with `Retry-After` before account selection or upstream send; after cooldown, one half-open request is admitted. Timeouts and HTTP responses never count, and any HTTP response closes the circuit. Applies only to Codex Pool routing with no pinned account; it is inert for `codexAccountMode: "direct"` and account-qualified selectors. |
| `maxUpstreamBodyBytes?` | `number` | `0` | Opt-in ceiling, in bytes, on a serialized native Responses **passthrough** body. `0` or omitted disables it — no limit is inferred for any destination. When set, a built body above the ceiling is refused locally before the send: streaming turns receive a terminal `response.failed` / `context_length_exceeded` so the client compacts instead of resending, and non-streaming turns receive a `413` naming the size, the number of embedded `input_image` items, and roughly how many megabytes of image data they represent. Checked at every build and rebuild point, including OAuth-refresh replay and alternate-account retry. Translated adapter paths are not covered. There is deliberately no default: the only measured ceiling here belongs to the WebSocket transport, which already falls back to HTTP for oversized turns, so a default would refuse requests that currently succeed. Set it when your gateway has a known request-size limit and you would rather see an actionable local error than an opaque upstream failure. |
| `maxInboundBodyBytes?` | `number` | `0` | Opt-in ceiling, in bytes, on a decompressed **inbound** data-plane request body — the mirror of `maxUpstreamBodyBytes` above. `0` or omitted keeps the built-in 256 MiB default. Raise it when a large-context session can no longer compact: Codex replays the whole history to the compaction model, so on the 922k-token opt-in window the compaction request is itself the one that crosses the limit, and the session is stuck at the only operation that would have shrunk it. Clamped to 1 MiB–512 MiB. The ceiling is not negotiable: the reader materializes the body several times over (wire bytes, decoded bytes, the decoded string, and the parsed object graph), so peak memory is a multiple of whatever is admitted, and an unbounded value would be a memory exhaustion lever. Applies to `/v1/responses`, `/v1/responses/compact`, `/v1/chat/completions`, and `/v1/messages`, plus the image, search, and token-counting routes listed in [inbound body admission](/reference/inbound-body-admission/). The listener's accept size is fixed when the proxy binds, so a change takes effect on restart. A body above the limit is refused locally with HTTP 413 and `code: "inbound_body_too_large"`, which is deliberately distinct from the `context_length_exceeded` 413 a provider size refusal produces. A resolved limit above 256 MiB also activates the shared admission gate controlled by `maxConcurrentInboundBodyBytes`; raising this per-request limit alone does not raise that budget. |
| `maxConcurrentInboundBodyBytes?` | `number` | `1073741824` (1 GiB) | Optional top-level shared admission budget in bytes, used by compressed bodies and, when the resolved `maxInboundBodyBytes` exceeds 256 MiB, by every body. Omission, `0`, or an invalid value uses the 1 GiB default. Valid positive integers are clamped to 512 MiB–2 GiB (`536870912`–`2147483648`) when consumed. Restart required; all listeners in one process share one budget. This is admission accounting, not preallocated memory, an RSS cap, or automatic RAM sizing. A 2 GiB budget requires an explicit operator choice. See [inbound body admission](/reference/inbound-body-admission/) for the configuration example, queue and response-lifetime tradeoffs, and why the default permits only two full 512 MiB uploads before parsing. |
| `upstreamRequestCompression?` | `"off" \| "gzip" \| "zstd"` | `"off"` | Opt-in compression of native ChatGPT Responses HTTP request bodies. Codex re-sends the whole conversation on every turn, and when that turn goes over HTTP OpenCodex otherwise forwards it to `chatgpt.com` uncompressed; on a metered or long-distance egress that upload is the dominant cost. When set, string bodies from 1 KiB to 16 MiB sent to `https://chatgpt.com/backend-api/codex/responses` and `/compact` are compressed at the final send and labelled with `Content-Encoding`. Independently of this setting, NanoGPT Chat and Responses requests to `nano-gpt.com` or `api.nano-gpt.com` are gzipped automatically for UTF-8 string bodies from 4 MiB through 16 MiB inclusive. Larger bodies are sent unchanged to bound synchronous event-loop blocking; compression does not guarantee the result fits the upstream limit. WebSocket turns, other destinations, bodies that already declare a `Content-Encoding`, and bodies outside that size window are sent unchanged, and a codec failure falls back to the uncompressed send. `zstd` is the encoding Codex CLI itself uses with this backend and is the faster choice for image-heavy turns; `gzip` (level 1) is also available. In a local measurement, code-heavy history shrank about 2–4×, while embedded images barely shrink. Compression runs synchronously on the proxy's event loop, so each eligible send briefly delays other in-flight requests — on the order of 2–3 ms per MiB for text on a recent laptop CPU, more for incompressible data with `gzip`. Byte limits such as `maxUpstreamBodyBytes` still measure the uncompressed body. Set it with `ocx config set upstreamRequestCompression zstd` (an unknown value is refused) or by editing `config.json`, where an unknown value is ignored, then restart the proxy to apply. |
| `modelCacheTtlMs?` | `number` | `300000` | Freshness window for the per-provider `/models` cache. |
| `cacheRetention?` | `"none" \| "short" \| "long"` | first-party Anthropic: `"long"`; other Anthropic-compatible endpoints: `"short"` | Anthropic prompt-cache policy: disabled, 5-minute ephemeral, or 1-hour extended. When unset, requests to `api.anthropic.com` (API key or the OAuth account pools) use the 1-hour TTL, because agentic turns often pause longer than five minutes and a 1-hour write (2x base input instead of 1.25x) pays for itself on the first reuse; Anthropic-compatible gateways and vendor endpoints keep the 5-minute TTL because their 1-hour support is undocumented. On native `/v1/messages` passthrough, caller breakpoints without a `ttl` get `"1h"` unless the request pins any breakpoint to `"5m"`, in which case it is forwarded unchanged. On a translated `/v1/messages` route, caller breakpoints that all ask for `ttl: "1h"` mean `"long"` and any explicit `"5m"` means `"short"`. An explicit value always wins. Changing the TTL makes each open conversation write its cache once more, since 5-minute and 1-hour entries are separate. Cost estimates price writes reported as 1-hour at the 1-hour rate. |
| `tokenGuardian?` | `OcxTokenGuardianConfig` | off | Optional proactive OAuth refresh and Codex-account warmup policy. |

Opted-in pool accounts with a full included usage window refresh their credit evidence through the existing background sweep from three minutes of age. Ordinary response headers do not refresh credit balances. A failed metadata read never extends the five-minute spending-evidence lifetime.

Across these strategies, each account's effective threshold is its `codexAccountAutoSwitchThresholds` entry when present, otherwise global `autoSwitchThreshold`. A zero override disables only proactive usage switching; startup binding, hard-lock, cooldown, entitlement checks, and failure recovery remain enforced.

Setting an account's switching threshold to `0` does not disable main-account hard-lock, startup
protection, cooldowns, or model eligibility checks. In Pool mode, a pinned caller credential that
matches the observed main account cannot bypass that account's applicable cooldown: an eligible
Pool alternative is used, or the request is rejected. Unrelated caller credentials do not inherit
the main account's cooldown; explicit Direct behavior is unchanged.

Selector names are user-chosen public labels; opencodex assigns no account-role semantics to them.
`codexAccountNamespaces` keys are 1–64 characters, starting and ending with an
ASCII letter or number, with letters, numbers, `.`, `_`, or `-` inside. Reserved JavaScript object
names are rejected. Each value is a valid pool-account id (never internal `__main__`) or `"@main"`
for the Codex Desktop account. Provider and reserved `openai` / `combo` / `policy` collisions are
checked case-insensitively; a namespaced combo or routing-profile alias cannot reuse a selector as
its namespace prefix, and configured pool ids or selector targets also cannot reuse a selector. Keep
raw account ids and emails private; the selector is the public name. See [Routing Configuration](/reference/configuration/routing/)
for exact-selection behavior and precedence.

The Codex Auth dashboard control owns maps that have an explicit `codexAccountPickerEnabled` field.
Enabling an empty managed map creates privacy-safe selectors; later account additions extend that map
even while picker rows are hidden, without renaming existing selectors. A hand-written map that omits
the flag remains manual and is never auto-expanded. Deleting an account keeps its mapping so exact
routes fail closed while it is missing; adding the same account id again restores the existing public
selector instead of allocating a new one.

## Reserved OpenAI providers

`openai` and `openai-apikey` are fixed reserved ids. `openai.codexAccountMode` is `"pool"` by default
and selects across the main plus added accounts; `"direct"` uses only the current caller/main login.
API uses only its configured API key or key pool. Use a bare model or `openai-apikey/<model>`; there
is no cross-route credential fallback. API GPT-5.6 rows carry 1,050,000 context / 922,000 max input
metadata, and Pro virtual ids rewrite to the base wire model with `reasoning.mode: "pro"`.

`openaiProviderTierVersion: 2` marks the current single-provider projection. Before migrating a
shipped v1 config, opencodex creates `config.json.pre-openai-tiers-v2.bak` without replacing a
differing backup and rewrites known legacy namespaced selected ids to bare ids.

### GPT-6 Astra, Sol, Luna and Astra Minor

`gpt-6-astra` uses the Codex-login route; `openai-apikey/gpt-6-astra` uses your API key.
Availability still depends on the upstream account. Native Astra keeps the shipped Codex defaults:
272,000 context, `low` reasoning, and the `low`/`medium`/`high`/`xhigh`/`max`/`ultra` ladder.
Its Fast catalog description is **2x speed**; that is not the billing multiplier.

Set `providerContextCaps.openai` to `872000` to opt the native group into long context; Astra
stops at its **872,000** ceiling. Per-model `providers.openai.modelContextWindows`
and `modelAutoCompactTokenLimits` can narrow its window and soft compaction budget. For example,
`modelAutoCompactTokenLimits: { "gpt-6-astra": 700000 }` lowers the long-window default of 784,800.
An explicit smaller provider cap or target limit still wins, including native-alias combos.

Without a configured hard limit, the native catalog keeps the advertised `max_context_window`
separate from the default `context_window` (for Astra, 872,000 versus 272,000). Compaction still
uses the effective default window. To give one model 500,000 tokens and the others 300,000, set
`providers.openai.contextWindow` to `300000` and
`providers.openai.modelContextWindows` to `{ "gpt-6.1-sol": 500000 }`.
The per-model value overrides the provider window; `providerContextCaps.openai`, when enabled,
remains a ceiling for every native model and must be at least `500000` for this example.
Each model's own capacity still bounds the result.

The API row has 1,050,000 context, 922,000 maximum input, 128,000 maximum output, text/image input,
and API reasoning efforts through `max`. OpenCodex's routed synthetic Ultra control retains its
existing wire-effort mapping; it is not an additional API effort. There is no Astra `-pro` alias.
Use the existing `fastMode` setting, or Codex's `service_tier = "fast"` with
`[features].fast_mode = true`; API `fast` and `priority` are accepted Fast spellings.

[GPT-6 Sol and Luna](https://openai.com/index/introducing-gpt-6-sol-and-luna/) (announced
September 22, 2026) are Codex-login natives: `gpt-6-sol` and `gpt-6-luna`, shown as **GPT-6-Sol**
and **GPT-6-Luna**. Like Astra they are listed on every install and are not gated on an account
roster; if your account cannot use them yet, the request still goes out and you see the upstream
error. Their metadata comes from the Codex `/models` roster, which serves these two rows only to
`client_version` **0.155.0 or later**; opencodex ships a copy of those rows, so they appear even
when your installed Codex catalog predates them.

| Model | Default context | Opt-in ceiling | Default effort | Reasoning ladder |
| --- | ---: | ---: | --- | --- |
| `gpt-6-sol` | 272,000 | 872,000 | `medium` | `low` through `ultra` |
| `gpt-6-luna` | 272,000 | 872,000 | `medium` | `low` through `max` (no `ultra`) |

[GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol),
[GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra), and
[GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) are available as bare
Codex native models, on `openai-apikey`, and as `openai/gpt-6.2-sol`, `openai/gpt-6.2-astra`, and
`openai/gpt-6.3-astra` through OpenRouter (all with Fast routing). Codex defaults to 500,000 tokens
for Sol and 272,000 for Astra, with an 872,000 opt-in ceiling. The OpenAI API has a 1,050,000-token
context window with up to 922,000 input and 128,000 output tokens. Codex lists `low` through `ultra`
(plus `persistent` on GPT-6.3 Astra when the observed Codex runtime supports it; Fast only — no Ultrafast) and defaults to `low`; the API supports
`low` through `max`. Kiro, CodeBuddy, Devin, TokenLab, Modelflare and GitHub Copilot also seed these
models ahead of their own catalogs, mirroring each provider's GPT-6.1 Sol row; no default changes.

[GPT-6.1 Sol](https://openai.com/index/introducing-gpt-6-1-sol/) (announced September 29, 2026)
is the upgrade to GPT-6 Sol; Astra and Luna did not get a 6.1 release. It is listed as
`gpt-6.1-sol` (**GPT-6.1-Sol**), ungated like Sol, and its row comes from the Codex catalog, where
it needs `client_version` **0.153.0 or later** and was the Codex default before GPT-6.2 Sol. GPT-6 Sol stays listed.

| Model | Default context | Opt-in ceiling | Default effort | Reasoning ladder |
| --- | ---: | ---: | --- | --- |
| `gpt-6.1-sol` | 500,000 | 872,000 | `low` | `low` through `ultra` |

OpenAI raised GPT-6.1 Sol's default context in Codex and Work from 272,000 to 500,000 tokens on
October 11, 2026, so the native row now defaults to 500,000 and compacts at 450,000. OpenCodex applies 500,000 over the historical 272,000 row it pins. A configured window or
provider cap still lowers it, and the long-window opt-in still stops at 872,000: OpenAI describes
the model maximum as 1M without saying how that maps onto Codex's window and input limits, so
opencodex does not advertise more than the ceiling it can verify.

The same `providerContextCaps.openai`, `modelContextWindows` and `modelAutoCompactTokenLimits`
levers apply as for Astra. On the OpenAI API (`openai-apikey`), `gpt-6.1-sol` has 1,050,000
context, 922,000 maximum input, 128,000 maximum output and efforts `low` through `max`, priced
at $2 input, $0.10 cached input and $10 output per 1M tokens (prompts over 272K bill at the
long-context rate). GitHub Copilot, OpenRouter, Vercel AI Gateway, Kilo and OpenCode Zen also
list it.

When OpenAI ships a GPT model that this release does not know yet, add it through config instead of
waiting for an update, the same way a new Claude id goes under `providers.anthropic.models`:

```json
{
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "authMode": "forward",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "models": ["gpt-6-nova"]
    }
  }
}
```

Each bare `gpt-*` id listed there on the Codex-login provider appears as a native model (here
**GPT-6-Nova**) with GPT-6.1 Sol's reasoning ladder, default effort and modalities, a 272,000-token default context
and an 872,000-token opt-in ceiling. Raise or narrow it with `modelContextWindows`, for example
`"modelContextWindows": { "gpt-6-nova": 872000 }`. It is never account-gated: if your account
cannot use the model, the request still goes out and you see the upstream error. Ids that are
already built in are ignored, and removing an id from the list removes the model. A combo
`nativeAlias` cannot point at a configured id.

`gpt-6-astra-minor` (**GPT-6-Astra-Minor**) is an unreleased Astra variant. It is account-gated:
it stays hidden, and requests for it are refused locally, until an authenticated Codex roster for
your account lists it. When it appears it uses Astra's context, ladder and modalities.

Pricing checked September 5, 2026:

| Astra API (USD per million tokens) | Input | Cached input | Cache write | Output |
| --- | ---: | ---: | ---: | ---: |
| Standard, up to 272k input | 10 | 1 | 12.5 | 50 |
| Standard, above 272k input | 20 | 2 | 25 | 75 |
| Fast, up to 272k input | 20 | 2 | 25 | 100 |
| Fast, above 272k input | 40 | 4 | 50 | 150 |

The [API price table](https://developers.openai.com/api/docs/pricing) reprices the **whole request**
above 272k, counting cached tokens toward the threshold. Fast and long-context rates combine;
this also applies to the published GPT-5.6 API rows and their Pro virtual selections.

All built-in dollar estimates use **API-reference prices**, including Codex-login routes.
Astra and GPT-5.6 therefore use the same API base/cache rates, **2x Fast** multiplier, and
published long-context bands on `openai` and `openai-apikey`. The two Daybreak Blue selectors
follow the Sol API reference. These are comparison estimates, not invoices or credit-balance
predictions. Explicit provider/model price overrides still take precedence.

## Provider namespace aliases

Providers can expose a built-in shorthand, such as `agy` for `google-antigravity`. A configured provider name or explicit alias claims that shorthand case-insensitively; a different provider's built-in shorthand is then suppressed in both catalog names and alias routing. For example, configuring a provider named `agy` keeps Google's models under `google-antigravity/<model>`, while `agy/<model>` selects the configured provider. Canonical provider names still require an exact case match, and unrecognized prefixes retain the existing model-routing fallback. An opt-in per-provider `aliasTemplate` can name models that have no alias; see [Model alias templates](/guides/model-routing/#model-alias-templates).

## Provider entries (`OcxProviderConfig`)

| Field | Type | Meaning |
| --- | --- | --- |
| `adapter` | `string` | One of `openai-chat`, `openai-responses`, `anthropic`, `claude-cli`, `step-cli`, `google`, `kiro`, `cursor`, `ollama-native`, `azure-openai` (or alias `azure`), `codebuddy`, `qoder`. |
| `baseUrl` | `string` | Upstream API base URL. Most built-in fixed endpoints ignore a mismatch; collision-safe key presets preserve an older same-named custom destination. |
| `proxy?` | `string \| null` | Per-provider egress route. Omit it to inherit the global proxy decision; use `"direct"` or `null` to force direct egress; or provide an absolute `http://`, `https://`, `socks5://`, or `socks5h://` proxy URL. An empty string is rejected. |
| `noProxy?` | `string \| string[]` | Destinations this provider reaches directly, using `NO_PROXY` host-pattern syntax. A match bypasses both this provider's own proxy and an inherited global proxy. |
| `videoApi?` | `"xai" \| "openai"` | Video job API this row speaks when it serves video. Omitted or `"xai"` keeps the xAI wire. `"openai"` selects the OpenAI Videos wire (`POST /videos`, `GET /videos/{id}`, `GET /videos/{id}/content`) and lets the row serve the public `/v1/videos` endpoint. The `xai` row always uses the xAI wire. See [Video Bridge](/guides/video-bridge/#openai-videos-api-backends). |
| `requestPacing?` | `{ enabled, requestsPerMinute?, minIntervalMs?, maxConcurrentRequests?, models?, keySelection?, keys? }` | Optional client-side outbound request-start pacing, separate from upstream usage, billing, and rate-limit indicators. RPM is converted to an even interval; `minIntervalMs` may impose a longer interval. `maxConcurrentRequests` is a positive integer cap on in-flight requests. A provider or model rule may use the concurrency cap alone; provider limits apply across all models, while `models` entries use exact upstream model IDs (for example `nvidia/llama-3.1-nemotron-ultra-253b-v1`) and can only add delay or narrow concurrency. Queue waits do not consume the upstream response-header timeout. HTTP and explicit adapter `fetchResponse`/`runTurn` dispatches are covered. A concurrency-capped canonical Responses WebSocket turn uses HTTP/SSE so its lease can be released when the response body completes, errors, or is cancelled. For `runTurn` adapters, including Cursor, the cap counts active turns rather than physical sends: RunSSE and BidiAppend may overlap within one turn, while another turn waits. Follow-up sends still obey start intervals. Calls to a `jev-decision` service, including connection tests, skip this pacing. |
| `requestPacing.keySelection?` | `"active"`, `"round-robin"` | Normal-request key selection. Default `active` preserves the saved key and existing failure rotation; `round-robin` distributes request-local selections across eligible API-key pool references without changing the saved active key. It balances allocations, not tokens or cost. |
| `requestPacing.keys?` | `{ requestsPerMinute?, minIntervalMs?, maxConcurrentRequests? }` | Uniform per-key-reference RPM, minimum start interval and concurrency limits, shared across models. These compose with provider and exact-model upper bounds. Duplicate references share a bucket; separate references in one upstream project do not imply independent quota. TPM and daily quotas are not enforced. |
| `connectTimeoutMs?` | `number` | Per-provider response-header deadline in milliseconds (integer from 0 through 2147483647). Omit it to inherit the global [`connectTimeoutMs`](/reference/configuration/server/) and its public/local defaults. On routed adapter HTTP sends, `0` disables the header timer. The HTTP web-search loop includes this deadline in its stall budget. Streaming `runTurn` adapters own their transport deadlines. |
| `stallTimeoutSec?` | `number` | Per-provider response inactivity budget in seconds (integer from 0 through 2147483). Omit it to inherit the global [`stallTimeoutSec`](/reference/configuration/server/). On routed adapter streams, the stall watchdog measures time between parsed upstream events. Set the budget above the longest expected gap between events, or use `0` to disable the watchdog. The turn ceiling of the CLI adapters is a separate field, `turnTimeoutMs`, described below. |
| `upstreamHttpVersion?` | `"auto" \| "http1.1" \| "h1" \| "http2" \| "h2"` | Pin the HTTP version used for upstream requests to this provider. Defaults to `auto`, which lets Bun negotiate. An explicit pin requires an HTTPS target and fails locally when it cannot be honored. Set `http1.1` when a provider's HTTP/2 SSE stream stalls instead of delivering events — the symptom is a long-running streaming request that produces nothing and eventually times out. For Cursor, `http1.1`/`h1` selects its `RunSSE` + `BidiAppend` compatibility transport for inference and also pins live model discovery. Management `POST`/`PATCH` accept `null` to clear it back to `auto`. |
| `tlsProfile?` | `"antigravity-browser"` | **Use at your own risk.** Opt-in browser-like TLS handshake (through the optional `wreq-js` dependency) for the canonical `google-antigravity` OAuth provider. It changes only how the connection looks on the wire; it is not an official Google client, and it does not change what Google's terms allow. Google can still detect, rate-limit, suspend, or ban the account you signed in with, and you alone carry that risk. It is off by default and accepted only with the Google adapter, Cloud Code Assist mode, and Google's canonical HTTPS Antigravity hosts. Redirects stay manual. The provider's own `proxy`/`noProxy` route is carried by the TLS transport; a route it cannot keep fails the request instead of leaving by another path, which includes any direct route while `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` is set. `GET /api/providers` reports the profile state as `pending`, `active`, or `failed`. Omitting the field keeps the normal Bun transport and never loads the dependency. |
| `responsesPath?` | `string` | Relative resource path for key-auth `openai-responses` requests. It must start with `/` and contain no scheme, query, or fragment. |
| `chatCompletionsPath?` | `string` | Relative resource path for `openai-chat` requests, the mirror of `responsesPath` and subject to the same shape rules. Needed when one upstream serves Chat Completions and Responses under different prefixes: a per-model wire override changes the adapter and leaves `baseUrl` alone, so without this an opted-in Chat request would be sent to the Responses base. Z.AI is the shipped example. |
| `allowEncryptedV2AgentTasks?` | `boolean` | Disabled by default. Trust a direct key-auth `openai-responses` provider to consume or relay opaque encrypted V2 sub-agent tasks unchanged. Eligible routes skip `agentTaskRecovery`; all other routes keep the existing recovery or fail-closed behavior. OpenCodex does not decrypt, translate, or recover tasks sent through this opt-in. |
| `projectResponsesLiteHostedSearchHistory?` | `boolean` | Default off. Set the actual boolean `true` to opt this provider into lossy projection of unreferenced hosted-search history for ordinary turns and native v2 `compaction_trigger` requests to exact canonical ChatGPT Codex `/responses` with explicit Responses Lite intent. Omission or `false` retains structural history; strings and numbers are invalid. It does not enable Lite, change transport, or affect native v1 `/responses/compact`, public OpenAI API/other destinations, or existing portable/routed compaction projection. See [Lite hosted-search history](/reference/proxy-formats/#codex-native-ordinary-lite-hosted-search-history). |
| `upstreamWebsocket?` | `boolean` | Opt-in upstream Responses WebSocket transport for `openai-responses` requests (default false). Honored only for the first-party `https://api.openai.com/v1` upstream; custom-provider endpoints always use bounded HTTP/SSE because Bun cannot enforce an inbound WebSocket message limit before allocating the complete message. For the canonical ChatGPT `openai` provider, omitting it keeps the upstream WebSocket on eligible turns, an explicit `false` sends streaming turns over HTTP/SSE, and provider management rejects `true`; with `false`, native mid-turn steering and injection are unavailable. The field is independent of the client-facing `websockets` setting and changes neither the endpoint nor the credential. Plain HTTP remains on SSE; non-Responses paths and `openai-chat` requests stay on HTTP. |
| `upstreamWebsocketCooldown?` | `boolean` | Default off. Opt-in process-local transport policy for the canonical pooled Codex (`openai` forward provider, pool mode) WebSocket lane. After ordinary WebSocket eligibility and before a socket is acquired, two distinct qualifying disconnects (socket closed or errored after send, before any upstream application event) within a rolling 300 seconds open a 120-second HTTP/SSE preference for one conversation window when a bounded forwarded `x-codex-window-id` is present, and otherwise for the final pool account, canonical destination and effective egress route. Dial failures, caller aborts, local deadlines, protocol refusals, quota failures and post-event disconnects do not count; the first upstream application response (including `error`; metadata or quota control frames do not count) settles success and clears state without waiting for terminal completion, HTTP outcomes supply no WS evidence, and after preference expiry one generation-tagged probe is allowed while concurrent turns stay on HTTP. Only complete replayable HTTP bodies are redirected; explicit HTTP, WS-only continuations and active steering or injection are never redirected. During an HTTP preference, ordinary turns cannot use native mid-turn steering or injection because that transport is WebSocket-only. Persist the flag as `false` to disable future cooldowns; restarting only clears the current process's history. State is memory-only, bounded to 512 keys, timer-free and not persisted. On versions without this option, a later full provider overwrite can drop the saved value. Every API key has its own state, and local requests without a key share one. The Logs page shows these turns as HTTPS/SSE with the reason "recent disconnects". An upstream plugin that rewrites only WebSocket requests does not see them. |
| `supportsServiceTier?` | `boolean` | Tri-state canonical Fast capability fallback. `true` publishes Fast in the catalog, satisfies service-tier routing requirements, contributes a supported fingerprint, and lets fast mode inject the provider's canonical wire value on a compatible final adapter. `false` strips the field and never injects, and exact model declarations cannot reopen it. Absent leaves the provider unclassified: fast mode does not inject or normalize a canonical caller value, and caller values obey the final wire's forwarding permission (`chatServiceTier` on Chat; passthrough on Responses). The registry classifies canonical OpenAI (`true`), DeepSeek, and Volcengine Ark (`false`); set it explicitly only for custom gateways that genuinely support tiers. |
| `responseTierAuthoritative?` | `boolean` | Whether the response tier can confirm or deny Fast. Set `false` explicitly for routes with non-authoritative response metadata; omission preserves existing behavior. This does not enable Fast or change outbound parameters. See [Response service-tier authority](#response-service-tier-authority). |
| `fastEnabled?` | `boolean` | Operator switch for the provider's Fast lane. `false` turns Fast off (no Fast toggle, no `--fast` row, no fast wire field) and overrides `supportsServiceTier`. `true` enables a lane the registry marks opt-in. Anthropic Fast starts off because it uses credits at 2x price. The dashboard Models page shows an Off/On row for opt-in providers, including renamed API-key providers at the official Anthropic endpoint. |
| `modelSupportsServiceTier?` | `Record<string, boolean>` | Exact upstream model capability overrides. Exact `true` enables canonical Fast for that model; exact `false` narrows provider defaults. An explicit provider-level `supportsServiceTier: false` remains fail-closed and cannot be reopened. Exact `true` does not authorize foreign caller-tier forwarding on Chat. Undeclared models fall back to provider-wide behavior. Management `PATCH /api/providers` merges entries and accepts `null` to clear one. |
| `chatServiceTier?` | `boolean` | Provider-wide Chat-wire opt-in for forwarding caller `service_tier` values. On a classified route it governs foreign values such as `flex`, not proxy-owned canonical Fast after capability validation; on an unclassified route it governs every caller value because no Fast capability has been validated. Exact model capability does not authorize foreign forwarding. Responses routes retain their capability-based caller forwarding behavior. |
| `promptCacheKey?` | `boolean` | Provider-wide `openai-chat` opt-in for forwarding a `prompt_cache_key`. The adapter forwards the key it is given and never invents one, but the key is not always the caller's: Claude Messages translation derives one from `metadata.user_id`, or from a model/system/tools cohort when no metadata is sent. Default off unless declared by the provider preset; Mistral enables it per its [prompt-caching contract](https://docs.mistral.ai/studio/conversations/advanced/prompt-caching), and explicit `false` disables it. Enable only when the upstream documents support, because strict gateways may reject the unknown field with HTTP 400. |
| `preserveResponsesReasoningContent?` | `boolean` | Default off for custom providers. In **Providers → Settings**, enable **Replay plaintext reasoning** for a custom Responses endpoint only if it accepts this history. This sends prior plaintext reasoning to that endpoint and may increase token use. Keep plaintext reasoning content on replayed Responses reasoning items instead of blanking it, including custom native v1 compact input (blanking is the ChatGPT backend's rule). Enable for upstreams whose contract accepts reasoning replay, such as DeepSeek or a self-hosted Kimi on vLLM. Proxy-minted `ocxr1` envelopes are always stripped. A hand-configured `openai-responses` provider without it logs one warning per host the first time plaintext reasoning is dropped. `preserveReasoningContentModels` does not affect this wire. |
| `preserveResponsesInputItemIds?` | `boolean` | Default off. Preserve valid `input[].id` when `store: false` for explicitly trusted launcher relays that require turn identity. Ordinary Responses providers keep stripping IDs, except a hosted `web_search_call`'s, which a search gateway needs to pair the call with its results; xAI custom-call ID repair remains active. |
| `preserveResponsesMessageMetadata?` | `boolean` | Default off. Preserve private `internal_chat_message_metadata_passthrough` on input items for explicitly trusted launcher relays, including custom native v1 compact requests. This forwards private turn/session metadata to that destination; do not enable for ordinary gateways. |
| `dropResponsesReasoningItems?` | `boolean` | Remove replayed Responses `reasoning` items from continuation input entirely, including custom native v1 compact requests, instead of forwarding them with blanked content. This is lossy: summaries, item ids, and `encrypted_content` go with them, so no reasoning item from the previous turn remains in the forwarded input. It does not remove `previous_response_id`, so an upstream holding its own turn state may still reach it. Enable only for an upstream that rejects reasoning replay outright — the built-in Volcengine Ark Coding Plan preset sets it because validated tool continuations answered `400 InvalidParameter` otherwise. Set it to `false` on that provider to forward reasoning items again. |
| `disabled?` | `boolean` | Keep the provider on disk but exclude it from routing and model/catalog listings. |
| `apiKey?` | `string` | API key, an `${ENV_VAR}` / `$ENV_VAR` reference, or a `keychain:<provider>` reference written by `ocx provider keychain <name> store`. References resolve at request time. See [Storing keys in the OS keychain](/reference/configuration/keychain/). |
| `apiKeyTransport?` | `"x-api-key" \| "bearer"` | Anthropic key header style. Defaults to native `x-api-key`; valid only for key-auth `anthropic` providers. |
| `anthropicOAuthUserInstructions?` | `boolean` | Off by default. Set to `true` to move caller system instructions into the first user turn on translated Anthropic OAuth requests. This gives those instructions user-role priority. The proxy's own system instructions stay in `system`. See [Anthropic adapter](/reference/adapters/#anthropic). |
| `apiKeyPool?` | `ApiKeyPoolEntry[]` | Multi-key pool. `apiKey` mirrors the active entry; each item has `id`, `key`, optional `label`, and optional numeric `addedAt`. |
| `apiKeyPoolStrategy?` | `"round-robin" \| "fill-first" \| "quota"` | How a warm key is chosen **before** the first attempt when the committed key is already cooling. Omitted keeps rotation reactive-only: the pool moves after a 429 or 401 and not before. `round-robin` takes the next key in the pool, `fill-first` keeps the first eligible one, and `quota` prefers the key with the most remaining headroom, falling back to `fill-first` order for a provider whose per-key quota is unknown. Quota ordering uses fresh, credential-bound inference evidence already in the local cache; display-only windows such as Synthetic search and Mistral budgets do not rank keys. Missing or unavailable inference evidence is unknown, and selection does not probe. A healthy committed key is never overridden, so a manual key selection stands. |
| `cacheAffinity?` | `"auto" \| "session" \| "turn" \| "off"` | Prefers the key-pool entry that served a conversation's last successful turn, to reuse its upstream prompt cache. Applies with 2+ key-pool entries, with `apiKeyPoolStrategy`; OAuth/forward routes are excluded. With `quota`, a bound key measured as spent yields to an eligible key with measured headroom; unknown quota or remaining headroom preserves affinity. Bindings match the exact provider and routed model: a different model does not inherit the binding. Disabled, removed, cooling, or pacing-saturated entries are not preferred, and 429/401 rotation still proceeds. With round-robin request pacing, recovery stays request-local and does not change the saved active key. Logs report `released` only when the matching binding was removed. Proxy-generated refusals preserve a healthy binding; an upstream refusal releases only the binding matching the serving provider and pool entry. `auto` (default) keeps a warm binding with ≥1024 tokens read or written, **or a detected tool-result continuation even below that threshold**. Warmth lasts 5 minutes, or 1 hour after a reported long-retention write. Reading the same still-warm long prefix preserves its original deadline, even alongside a short write; a read does not renew the hour. A later turn still has its own 5-minute window. When no cache-write counter is reported, the sent prompt counts as written; an explicit zero is respected. This also pins providers that do not cache, so use `off` where load spreading matters more. `session` ignores warmth and token thresholds while the entry stays eligible; `turn` prefers only warm tool-result continuations. **Every binding expires 24 hours after its last recorded success**, and restart forgets all bindings. Changing the active key manually does not supersede a live binding; use `off` or disable its pool entry to override affinity. Unrelated dashboard provider saves preserve an omitted mode, including `off`. Log rows expose `cacheAffinity`/`cacheAffinityReason`. |
| `defaultModel?` | `string` | Model used when this provider is selected without an explicit model. |
| `models?` | `string[]` | Seed/fallback model list. With `liveModels: false`, a nonempty `models` list is followed by `retainModels`; an empty or omitted `models` list instead seeds `defaultModel` (if configured), then `retainModels`, removing duplicate ids in first-seen order. |
| `liveModels?` | `boolean` | Fetch the catalog on startup and sync (default `true`). Custom providers use `${baseUrl}/models`. Built-ins may use a registry URL and filter. After a restart or cache clear, shared HTTP discovery can show the last saved list alongside configured `models` if the same destination and account are unreachable, rate-limited, or return an invalid listing. An empty list replaces the saved one. HTTP 401, 403 or 404 on any page blocks recovery from disk. Kimi Coding and WorkBuddy use separate catalog policies. |
| `modelDiscovery?` | `{ profile?: "codex-catalog", skipInvalidRows?: boolean }` | Set `profile` only for [Codex catalog discovery](#context-windows-on-custom-providers). Live-discovery compatibility for a gateway whose `/models` listing contains malformed rows. By default one invalid row rejects the whole listing, and the warning names the first invalid row and how many rows are invalid. With `skipInvalidRows: true`, rows that are not objects or whose id is missing, not a string, empty or otherwise invalid are skipped instead, and a one-time warning reports how many were skipped, never their contents. The response-size and row-count limits still count every received row; deduplication, provider filters and id-prefix stripping apply to the rows that remain. If rows were skipped and none remains, the listing is still rejected rather than treated as an empty catalog. Applies to OpenAI-style listings; provider-specific parsers keep their own rules. Unrelated to the top-level `modelDiscovery` block, which stores new-model policy state. |
| `selectedModels?` | `string[]` | Catalog allowlist after discovery. Non-empty exposes only those ids; empty or omitted exposes all discovered models. |
| `retainModels?` | `string[]` | Ids kept in the catalog even when live discovery omits them. They need not be repeated in `models`. Empty or omitted keeps today's behavior. |
| `embeddingModels?` | `string[]` | Exact native ids this provider may serve at `POST /v1/embeddings`. They are left out of chat catalogs and cannot be chat or combo targets. |
| `modelDisplayNames?` | `Record<string, string>` | Durable labels used only for display, keyed by this provider's exact upstream model id. Labels win over provider catalog metadata, survive discovery refreshes and provider edits, and never change authentication, adapter behavior, billing, upstream request construction, the routed `provider/model` selector, or the wire model of an id the provider already knows. One routing exception: when a direct `provider/model` selector matches no known id, alias or `retainModels` id (for example while a live roster is still cold), a key whose encoded form matches is sent as the native id. Keys are exact and case sensitive. Unknown model ids are kept so a temporarily missing model receives its label when it returns. The map accepts at most 2,000 entries, matching the discovery limit. |
| `contextWindow?` | `number` | Provider-wide context fallback when upstream metadata is absent; otherwise a cap that retains smaller live metadata. Registry defaults cannot override a lower configured limit; explicit `modelContextWindows` entries take priority. The Models dashboard exposes this separately from `providerContextCaps`. |
| `modelContextWindows?` | `Record<string, number>` | Per-model context fallbacks/caps. These override `contextWindow`: an unknown window uses the configured value, while smaller live metadata remains authoritative. |
| `inferContextWindow?` | `boolean` | Custom providers only, default off. `true` fills a missing window from bundled model-ID metadata ([details](#context-windows-on-custom-providers)); the value is an estimate, not verified relay capacity. |
| `modelContextTiers?` | `Record<string, "default" \| "long_context">` | Per-model upstream tier for `github-copilot`. `long_context` sends `contextTier: "long_context"`. Catalog metadata grows only with an exact per-model `modelContextWindows` value that documents the supported window; that value wins before the provider cap. An unknown model keeps its observed window. Unconfigured passthrough requests retain a caller-supplied `contextTier` field on any provider. |
| `githubCopilotHost?` | `string` | `github-copilot` OAuth account host for GitHub Enterprise Cloud data residency: `github.com` (default) or one `<tenant>.ghe.com` hostname, for example `octocorp.ghe.com`. GitHub Enterprise Server and arbitrary hosts are rejected. Sign-in and token refresh use the tenant host, account and token exchange use `api.<tenant>.ghe.com`, and returned inference endpoints must belong to the tenant (`copilot-api.<tenant>.ghe.com` or `copilot-proxy.<tenant>.ghe.com`); public fallback is refused. Each stored credential keeps its own recorded host, so changing this field applies to new logins. |
| `modelInputModalities?` | `Record<string, string[]>` | Per-model input hints such as `["text"]` or `["text", "image"]`. |
| `modelMaxInputTokens?` | `Record<string, number>` | Positive per-model max input limits used for catalog auto-compaction hints. |
| `modelAutoCompactTokenLimits?` | `Record<string, number>` | Positive safe-integer per-model soft auto-compaction budgets. Values can only lower the effective 90%-of-context/max-input envelope and are omitted when no context window is resolved. For canonical `openai`, keys must be exact supported native model IDs without provider or account-selector prefixes. Provider PATCH merges entries; set a key to `null` to delete it or the whole field to `null` to clear the map. These `null` tombstones are PATCH-only. For native OpenAI models retained in the catalog, raising or removing a limit lets opencodex recalculate the threshold only if the model, context window and reduced threshold still match its record. It preserves lower thresholds that predate the reduction, were edited elsewhere or lack a record of the reduction. The context window size stays the same. |
| `minMaxOutputTokens?` | `number` | Optional positive integer floor for explicit positive `max_output_tokens` budgets on `azure-openai`/`azure` Responses routes. Unset preserves the caller's cap. Setting it authorizes raising a smaller cap, which can increase output usage. Omitted or invalid request budgets are unchanged. |
| `defaultMaxOutputTokens?` | `number` | Provider-wide `openai-chat` fallback when the client omits `max_output_tokens`. An `anthropic` row without it uses the registry output cap of the Claude model it serves (64000 for any model on `api.anthropic.com`), and 8192 for a model id the registry does not list. A value you set here, or in `modelMaxOutputTokens`, always wins. If the output limit is unknown, DSH omits `maxTokens`. Clients that require a budget use `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))`. |
| `modelMaxOutputTokens?` | `Record<string, number>` | Positive per-model `openai-chat` fallback budgets; exact/pattern matches beat the provider default. |
| `modelCosts?` | `Record<string, ProviderCostOverlay>` | Per-model display prices (USD per 1M tokens), keyed by that provider's exact upstream model id — not a provider identifier or a routed `provider/model` label, e.g. `{ "deepseek-v4-flash": { "input": 0.14, "output": 0.28, "cacheRead": 0.0028, "cacheWrite": 0 } }`. Any model id is a valid key — custom providers may target any OpenAI-compatible endpoint through the `openai-chat` adapter, and local or internal provider ids work even when they are absent from the built-in catalogs. User-configured prices win over the built-in catalogs in the Logs `~$` and Usage estimates; historical entries are repriced from the current overlay, so editing a price can move past totals. The fallback order is user `modelCosts` → exact official correction → jawcode catalog → expected-price overlay → model-level vendor fallback, and an explicit all-zero user entry means a known-zero estimate; delete that model entry to restore automatic pricing. All-zero catalog metadata still falls through. Each rate must be a non-negative finite number at most 1,000,000 (USD per 1M tokens); out-of-range rows are rejected by the management boundary and dropped on load. Display-time estimation only: overlays never affect routing, account selection, quotas, or billing. |
| `priceMultiplier?` | `number` | Opt-in relay multiplier (finite, greater than 0, at most 1000) applied to this provider's automatic prices (official, models.dev, OpenRouter) in the cost estimate, for a relay that marks prices up or down. Never applied to `modelCosts`. Absent means 1. |
| `creditPriceUsd?` | `number` | USD price of one provider credit, for providers billed in credits rather than tokens (Kiro). With a matched model price, a valid `usage.providerCredits` reading gives an estimate of `providerCredits x creditPriceUsd`. A measured zero remains zero. A missing reading with zero output leaves the estimate unavailable. A row with output and no reading keeps its token estimate. Account-suffixed rows such as `kiro-<account>` use the provider's price. A model with no token price of its own stays unpriced either way, so the price never invents a cost. Must be a finite number between 0 and 1,000,000; rejected on writes and dropped with a warning on load. A row whose credits or price still cannot produce a representable amount reports its cost as unavailable (`credit_cost_unrepresentable`) instead of falling back to tokens. Absent leaves every cost as the token estimate, because the price depends on the plan. See [Kiro request credits](/guides/kiro-request-credits/#pricing-credits-in-usd). |
| `headers?` | `Record<string, string>` | Extra upstream headers. Values exactly matching `${VAR}` or `$VAR` are read from the environment when sent; an unset variable omits that header, and every other value is literal. For the classic OpenAI web-search sidecar, `x-openai-internal-codex-responses-lite` is removed case-insensitively after configured and selected headers are merged; other forwarded headers are preserved. `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, `x-api-key`, `x-goog-api-key`, `x-amz-security-token`, embedded newlines, and invalid names are rejected; other valid names, such as Azure API Management's `api-key`, are accepted. Requests that ride the provider outbound wrapper — model discovery, connection tests, and other proxy-originated diagnostics such as the Ollama show probe — send `User-Agent: opencodex` unless a User-Agent is set here or by the provider preset. An experimental relay may negotiate earlier completed-tool delivery with `x-opencodex-tool-completion: block-stop-v1`; the embedding shell must supply authenticated durable turn membership, and the relay must acknowledge the same response header and implement exact call-bound completion markers. Leave it unset for other providers. Early delivery applies only to eligible structured calls; later errors or cancellation cannot retract a call already delivered. Calls to a `jev-decision` service, including connection tests, ignore these headers and use `User-Agent: opencodex`. |
| `forwardClientHeaders?` | `string[]` | `openai-responses` only: opt in to copying named inbound client metadata headers onto inference requests when the provider has not already set that header. Credential and transport-owned names such as `Authorization`, cookies, API-key headers, `Content-Type`, `Content-Length`, `Host`, and `x-oai-attestation` are rejected and also filtered at runtime. Header names are case-insensitive and may not repeat. `headers` remains authoritative for `forwardClientHeaders` (canonical ChatGPT forward providers separately forward their fixed `FORWARD_HEADERS` set from the caller, replacing static `headers` values); the existing caller `User-Agent` fallback still applies when neither surface sets one. Supported names: `originator`, `x-client-request-id`, `x-codex-app-version`, `user-agent`, `x-codex-window-id`, `x-codex-installation-id`, `session-id`, `session_id`, `thread-id`; all other names are refused. |
| `supportsNativeCompactionTrigger?` | `boolean` | `openai-responses` only: declare support for native v2 `compaction_trigger` input items. Defaults off for noncanonical gateways; preserves native compaction rather than requesting a portable text summary. Independent of the v1 endpoint and blob replay capabilities. |
| `supportsNativeCompactEndpoint?` | `boolean` | `openai-responses` only: declare support for native v1 `POST /responses/compact`. Defaults off for custom gateways. Key/local/forward routes use the provider's Responses URL plus `/compact` and its normal transport authentication; OAuth keeps routed compaction and its existing credential lifecycle. Does not enable v2 triggers or grant official OpenAI identity. |
| `decodesNativeCompactionBlobs?` | `boolean` | Declare that this destination can replay native, non-`ocx1:` compaction blobs. Independent of either generation capability; a known serving-provider mismatch still degrades foreign ciphertext. Enable only after testing compact and a subsequent turn on the same backend. |
| `openRouterRouting?` | `OpenRouterProviderRouting` | Default OpenRouter `order`, `only`, and `allowFallbacks` preferences; valid only for canonical OpenRouter with `openai-chat`. Editable from the dashboard's [routing panel](/guides/web-dashboard/#choose-openrouters-inference-providers); `PATCH` accepts an object or `null` to clear it. |
| `modelOpenRouterRouting?` | `Record<string, OpenRouterProviderRouting>` | Exact model-id overrides that replace the provider-wide OpenRouter preference. Editable from the same panel; `PATCH` merges entries and accepts `null` for one entry or the whole map ([details](/reference/management-api/#providers)). |
| `vercelGatewayRouting?` | `VercelGatewayRouting` | Default Vercel AI Gateway `order`, `only`, and `sort` (`"cost"` \| `"ttft"` \| `"tps"`) preferences; valid only for canonical Vercel AI Gateway with `openai-chat`. |
| `modelVercelGatewayRouting?` | `Record<string, VercelGatewayRouting>` | Exact model-id overrides that replace the provider-wide Vercel AI Gateway preference. |
| `authMode?` | `"key" \| "forward" \| "oauth" \| "local"` | Authentication mode (default `key`). OAuth/subscription credentials are stored outside `config.json`; `local` is limited to providers whose registry entry permits it. |
| `codexAccountMode?` | `"pool" \| "direct"` | Canonical `openai` only; defaults to Pool. Direct bypasses pool state. |
| `codexDaybreakModel?` | `string` | Set this only on the built-in Codex login provider (`providers.openai.codexDaybreakModel`). On another provider, writes are rejected and a hand-edited value is ignored with a warning. Concrete model for the Daybreak Blue selector on Codex login. Omit to choose the newest model that the selected account confirms for Blue. An unavailable pin stops the request before generation. The proxy requests `access_programs.cyber=daybreak_blue`. Check the reported program separately from the model name. A malformed pin in a hand-edited file is ignored with a configuration warning. New invalid writes are rejected. |
| `refreshPolicy?` | `"proactive" \| "lazy-only" \| "disabled"` | Override this OAuth provider's Token Guardian policy. |
| `reasoningEfforts?` | `string[]` | Provider-wide Codex reasoning labels to advertise and send. For `google`-adapter providers, a configured ladder also asserts `thinkingLevel` capability: direct and Vertex non-image requests send the selected effort as `generationConfig.thinkingConfig.thinkingLevel`, while Cloud Code Assist uses its envelope-specific path. |
| `modelReasoningEfforts?` | `Record<string, string[]>` | Per-model labels. An empty list hides effort control. A level that is new to OpenCodex can be listed too and is then sent to the provider as written. A new level that a model does not list is left out of its requests. New levels that a provider reports are added to the lists that ship with OpenCodex, and never to a list you wrote. A list saved before ownership was recorded that matches a list OpenCodex shipped counts as shipped. Set `modelReasoningEffortsAuthoritative` to keep it as written. Dashboard saves and `ocx config set` now record your choice per model. On startup, an unchanged older built-in combination can be updated for an API-key provider at its original address. As with `reasoningEfforts`, each configured `google`-adapter ladder asserts `thinkingLevel` capability; direct and Vertex non-image requests use the flat Gemini path, while Cloud Code Assist sends it under its request envelope. An adapter that ships its own per-model table (currently `command-code`) lets that table win at the wire for models it knows, so set `modelReasoningEffortsAuthoritative` as well to widen such a row. |
| `modelPersistent?` | `Record<string, ProviderPersistentConfig>` | Off by default. [OpenCodex Persistent](/guides/codex-app-models/#opencodex-persistent) selects a fixed effort and bounded execution policy for each exact model. Set `completionReview: "independent"` once per model for separately billed, tool-free reviews of ordinary tasks. Omit it to keep existing behavior. |
| `modelReasoningEffortsAuthoritative?` | `boolean` | Treat this provider's `modelReasoningEfforts` as authoritative at the wire, not only in the catalog. Without it, an adapter that ships its own per-model effort table (currently `command-code`) advertises your widened ladder in the picker and then strips the extra rung on the way out. It is opt-in because presets are seeded with the shipped table, so a stored row alone cannot prove you wrote it rather than an older release. With it set, a rung the upstream refuses is returned as that error instead of being silently retried without the effort — you asked for it, so you see the answer. |
| `userReasoningEffortModels?` | `string[]` | Model IDs whose reasoning lists you chose. The dashboard manages this field when you save or restore a list. |
| `modelSuppressSyntheticMax?` | `Record<string, boolean>` | Catalog-only per-model switch. `true` prevents OpenCodex from adding a missing synthetic `max` rung while retaining a provider-declared `max` and continuing to add `ultra` to reasoning-capable ladders. A preserved row that already contains `max` keeps it until healthy discovery rebuilds that row, because the catalog does not persist whether an older `max` was synthetic. If a configured default names a suppressed missing `max`, the catalog falls back to the highest real rung below it. Codex uses the same ladder membership for the picker and explicit `spawn_agent` effort validation, so an explicit `max` spawn can fail client-side before proxy clamping; `ultra` remains the supported harness path. |
| `modelSupportsReasoningSummaries?` | `Record<string, boolean>` | Set a model to `false` to stop advertising summaries and strip summary-delivery fields. |
| `modelReasoningSummaryDelivery?` | `Record<string, "sequential" \| "sequential_cutoff" \| "concurrent" \| "concurrent_cutoff">` | Per-model Responses delivery enum; rewrites an existing delivery field. |
| `thinkingDisplay?` | `"auto" \| "summarized" \| "updates" \| "omitted"` | Anthropic adaptive `thinking.display` policy for this provider. Unset and `auto` keep the built-in selection: native Claude Opus 5.5 and later on `api.anthropic.com` sends `updates` (progress commentary), and other adaptive models send `summarized`. `summarized` forces reasoning summaries for both. `updates` is honored only where the adapter already sent it — native Opus 5.5 and later — and is treated as `auto` for every other model. `omitted` sends adaptive thinking without a display field, matching hidden thinking; the stream then carries signature-only thinking blocks, so a Chat client sees only stream heartbeats during a long think. An explicit request `reasoning.summary` of `concise` or `detailed` still forces `summarized`. The dashboard provider editor and `PATCH /api/providers` accept `null` to clear it. `ocx config set providers.<name>.thinkingDisplay summarized` writes it directly. |
| `modelThinkingDisplay?` | `Record<string, "auto" \| "summarized" \| "updates" \| "omitted">` | Per-model override of `thinkingDisplay`, keyed by the exact upstream model id (for example `claude-opus-5-5`). An entry always wins over the provider-wide value, including an explicit `auto` that returns one model to the built-in behavior; a model with no entry uses the provider value. The same value rules apply, including `updates` degrading to `auto` on models that never received that display. `PATCH /api/providers` merges entries and accepts `null` for one entry or the whole map to clear it. |
| `modelAdapters?` | `Record<string, string>` | Per-model `openai-chat` or `openai-responses` wire override for mixed-wire gateways. Explicit entries beat registry defaults. The OpenCode Go preset selects Responses for `gpt-5.6-luna` while leaving sibling models on their documented wires; DeepSeek can select native Responses for `deepseek-v4-flash`; Alibaba Token Plan (Beijing) pins `qwen3.8-flash`, `qwen3.7-plus`, and `glm-5.3` to its native Responses API for Responses inbound only (live-verified on that gateway, including plaintext reasoning replay; Chat and Anthropic inbound stay on Chat, and the rest of the family can be opted in here); and GitHub Copilot declares Responses-only defaults for the following models (`gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`) because those models reject `/chat/completions` for agent traffic. `gpt-6-sol`, `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra` also default to Responses as a preemptive built-in default; no rejection was observed for them and the Copilot listing of the GPT-6.2/6.3 models is unverified. Models without a built-in default (for example `gpt-5.4-nano`) can be opted in here. Single-wire upstream pins and canonical ChatGPT forward reject overrides. |
| xAI Chat Completions (dashboard / CLI) | switch | Grok 4.5/4.6 OAuth Responses requests default to Responses. Existing Chat overrides are migrated once on upgrade; later Chat choices are preserved. Turn on to select Chat for both models, off to select Responses. CLI: `ocx provider edit xai --xai-chat on` or `--xai-chat off` (running proxy required). Mixed means only one model currently uses Chat. Other overrides and tier policy stay unchanged. API-key and translated Chat/Anthropic defaults are unchanged. Grok 4.7 defaults to Responses on OAuth through its registry wire default and can use Chat through an explicit `modelAdapters["grok-4.7"] = "openai-chat"` override. |
| `xaiResponsesXSearch?` | `boolean` | Disabled by default. On an xAI Responses destination, append the provider-hosted `x_search` declaration only when a live `web_search` tool survives final request normalization. Existing declarations are not duplicated, caller `tool_choice`/`allowed_tools` selectors are never widened, and this is separate from the web-search sidecar's `search.xSearch` options. |
| `modelPreferHostedTools?` | `Record<string,string[]>` | Exact-model opt-in for non-forward Responses gateways that reserve a hosted-tool namespace. Currently accepts only `["image_generation"]`; a matching model must use the `openai-responses` wire and support that hosted tool. It removes colliding client `image_gen` declarations and rewrites their selectors to preserve caller tool choice. For OpenAI API virtual `-pro` models, the selected public ID is matched first and the resolved base wire-model ID is a fallback. `modelAdapters` resolves the public ID first, then the base ID; the second resolution determines the final wire. Other models retain normal alias behavior. |
| `annotateEmptyToolOutputs?` | `boolean` | Replace a present-but-empty tool result with a short marker before it reaches the model, so a blank result is not read as a missing one. Applies to blank strings and text-only part arrays; image, file, and encrypted parts are never touched. Defaults to `true` for DeepSeek from the built-in registry and is otherwise unset. Set `false` to opt a provider out — an explicit `false` is preserved across later edits that omit the field. `PATCH /api/providers?name=<provider>` accepts `true`, `false`, or `null` to clear the override and return to registry-default behavior. |
| `promoteAdditionalTools?` | `boolean` | Whether to promote Codex Desktop's `additional_tools` input items into top-level `tools` and strip the wrapper from `input`. Enabled automatically for OpenCode Go and xAI (`api.x.ai` and `cli-chat-proxy.grok.com`) unless `authMode` is `"forward"`, where promotion needs an explicit `true`; other OpenAI-strict third-party gateways that return HTTP 422 for unknown item types in `input` can opt in here. `PATCH /api/providers?name=<provider>` accepts a boolean or `null` to clear it. |
| `unsupportedHostedTools?` | `string[]` | Hosted tool declarations this Responses destination rejects, so they are stripped from `tools`, from client-loaded `additional_tools`, and from `tool_choice` instead of being forwarded and rejected upstream. Use it for an OpenAI-compatible gateway with a narrower capability set — one that accepts plain Responses requests and `function` tools but returns HTTP 400 for hosted `web_search` — so a text-only prompt is not failed by a capability it never needed. Accepts only hosted tool type names (`web_search`, `web_search_preview`, `file_search`, `computer_use_preview`, `computer_use`, `code_interpreter`, `image_generation`, `image_gen`, `mcp`, `tool_search`, `local_shell`, `x_search`, `video_read`); an unrecognized name is rejected rather than silently ignored. Spelling variants of one capability are aliased, so `["web_search"]` also denies `web_search_preview`. A provider cannot both deny a hosted tool here and prefer it in `modelPreferHostedTools`. Xiaomi MiMo Responses destinations (`xiaomimimo.com` and its subdomains, including `api.xiaomimimo.com` and `token-plan-cn.xiaomimimo.com`) automatically strip `web_search` and `web_search_preview` while preserving function tools; no declaration is needed for these hosts. This is independent of `supportsResponsesCustomTools`; set both for a gateway that also rejects native custom tools. `PATCH /api/providers?name=<provider>` accepts an array or `null` to clear it. |
| `unsupportedHostedToolsWithClientTools?` | `string[]` | Hosted tool declarations this Responses destination rejects only when the same request also declares client tools: a `function` or `custom` tool, or a `namespace` with members, in `tools`, in client-loaded `additional_tools`, or in a `tool_search_output` result. Such a request has the named hosted declarations stripped from `tools`, `additional_tools`, and `tool_choice` exactly as `unsupportedHostedTools` would strip them, so a forced selector for a removed tool becomes `"none"`. A request that declares only hosted tools keeps them. Use it for a gateway that serves hosted `web_search` alone and function calling alone but returns HTTP 400 for both together, such as a Gemini-backed Responses gateway that answers `Please enable tool_config.include_server_side_tool_invocations to use Built-in tools with Function calling.`. Accepts the same hosted tool type names and spelling aliases as `unsupportedHostedTools`; an unrecognized name is rejected. `unsupportedHostedTools` stays authoritative: a tool listed there is always stripped. As with that list, a provider cannot also prefer a tool named here in `modelPreferHostedTools`. Unset or `[]` changes nothing. `PATCH /api/providers?name=<provider>` accepts an array or `null` to clear it. |
| `reasoningEffortMap?` | `Record<string, string>` | Provider-wide wire aliases for reasoning labels. Map a label to `"__omit__"` to drop the reasoning field from the upstream request entirely: `reasoning_effort` on an OpenAI-compatible wire, and Ollama's native `think` field on the Ollama native adapter (#2356). |
| `modelReasoningEffortMap?` | `Record<string, Record<string, string>>` | Per-model wire aliases for reasoning labels. Map a label to `"__omit__"` to drop the reasoning field from the upstream request entirely. |
| `reasoningWireFormat?` | `"gateway-object"` | For OpenAI-compatible gateways that accept `reasoning: { enabled, effort }` instead of `reasoning_effort`. For custom Responses destinations, this also explicitly permits the OCX `reasoning.enabled` extension; other Responses destinations strip that internal field. Model thinking capability alone does not opt into this wire format. The ClinePass preset sets this automatically. A provider save that keeps the destination keeps it; see [What a provider save keeps](#what-a-provider-save-keeps). `PATCH` accepts `"gateway-object"` or `null` to clear it. |
| `noReasoningModels?` | `string[]` | Models that reject reasoning/thinking parameters. |
| `noTemperatureModels?` | `string[]` | Models that reject caller-specified `temperature`. On official OpenAI, Azure OpenAI, and GitHub Copilot Chat destinations, opencodex also automatically omits `temperature` and `top_p` for OpenAI reasoning models (`o1+`, `gpt-5+`, `gpt-6+`, excluding `-chat` variants) whenever reasoning is active, while preserving sampling for explicit `reasoning_effort: "none"`, omitted effort on `none`-capable models, and third-party gateways. |
| `noTopPModels?` | `string[]` | Models that reject caller-specified `top_p`. See `noTemperatureModels` for automatic OpenAI reasoning-model sampling omission on first-party OpenAI, Azure OpenAI, and Copilot Chat routes. |
| `noStopModels?` | `string[]` | Models that reject caller-specified `stop`. The `openai-chat` adapter, the Chat passthrough and the Responses passthrough omit the field for those ids. The built-in `xai` preset lists its reasoning models (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`), which xAI documents as rejecting it; `grok-4.20-0309-non-reasoning`, `grok-composer-2.5-fast` keep caller `stop`. |
| `noPenaltyModels?` | `string[]` | Models that reject presence/frequency penalties. The built-in `xai` preset lists its reasoning models (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`), which xAI documents as rejecting them; non-reasoning ids keep caller penalties. |
| `noStructuredOutputModels?` | `string[]` | Exact model IDs whose `openai-chat` endpoint rejects `response_format`. Only an exact requested-model match omits the field; structured-output translation stays enabled for every other `openai-chat` model. |
| `noJsonSchemaModels?` | `string[]` | Exact model IDs whose `openai-chat` endpoint rejects a `json_schema` `response_format` but still accepts `json_object`. Such a request is downgraded to `json_object` instead of being dropped, so a caller asking for JSON still gets JSON. `noStructuredOutputModels` wins when a model is on both lists. The `opencode go` and `opencode zen` presets ship this for their DeepSeek routes. |
| `foldDeveloperRoleToSystem?` | `boolean` | Whether an `openai-chat` destination accepts the `developer` role. `foldDeveloperRoleToSystem` unset sends `system`, `true` sends `system`, and `false` sends `developer`. Unset means nothing has been recorded about this destination; `true` records an upstream that rejects the role; `false` records one that accepts it. Unless [single-leading-system compatibility](/guides/lm-studio/) is enabled, the message keeps its position in the conversation in every case — only the role changes. A destination that rejects the role answers `400 role 'developer' is not allowed` and the turn never starts, which is why the unrecorded state is the folded one. A provider save that keeps the destination keeps it; see [What a provider save keeps](#what-a-provider-save-keeps). `PATCH` accepts a boolean or `null` to clear it. |
| `omitImageDetail?` | `boolean` | Send `openai-chat` images without `image_url.detail`, for a destination whose schema refuses the field. Unset and `false` keep it. See [Chat providers: image limits and detail](#mistral-images-per-request). A provider save that keeps the destination keeps it; see [What a provider save keeps](#what-a-provider-save-keeps). `PATCH` accepts a boolean or `null` to clear it. |
| `omitReasoningEffortWithToolsModels?` | `string[]` | Exact `openai-chat` model IDs that accept a reasoning-effort field on an ordinary turn but reject it once function tools are present. The model keeps its advertised effort ladder; OpenCodex omits the wire field for tool-bearing requests only and the upstream default applies. Narrower than `noReasoningModels`, which strips reasoning from every request and costs the model its picker entirely. A provider save that keeps the destination keeps it; see [What a provider save keeps](#what-a-provider-save-keeps). |
| `parallelToolCalls?` | `boolean` | Toggle parallel tool calls. OpenAI Chat defaults on; non-chat adapters advertise only on explicit `true`. |
| `terminalContinuationGuard?` | `boolean` | The proxy asks once more when an actionable turn announces work and then stops cleanly without a tool call. “Let me know if…” by itself does not count as announcing work. Chat hosted-search turns re-ask only when tools are available on that iteration. During forced-answer recovery with tools disabled, a work announcement can complete the turn without another send. On `openai-chat`, a second short work announcement fails visibly with `terminal_continuation_failed`; an `anthropic` turn is re-asked at most once, and a second announcement ends it normally. Each re-ask is another provider send: it is charged against the request send budget and configured spend ceilings, and an exhausted budget or ceiling refuses it before dispatch. Defaults to `false` for `openai-chat`, where explicit `false` behaves like omission. `anthropic` providers have this re-ask by default; set `false` to turn it off when it asks again after replies that were already complete. Browser recovery stays active with `false`. If an Anthropic Responses turn has a fresh browser result and ends with only the `::browser-complete` marker at `end_turn`, the proxy asks once for the missing answer. Combo attempts and routed compaction turns are excluded, and other adapters ignore this option. |
| `responsesItemIdRepair?` | `{ message?: string[]; reasoning?: string[]; repairMissingTerminalIds?: boolean; repairInvalidIds?: boolean }` | Disabled-by-default downstream SSE repair for exact placeholder ids, missing terminal ids, and (with `repairInvalidIds`) message/reasoning ids missing the canonical `msg_`/`rs_` prefix. Function-call ids are never rewritten. Built-in DeepSeek enables the last two by default. |
| `responsesSnapshotRepair?` | `boolean` | Disabled-by-default client-facing repair for sparse Responses lifecycle snapshots in SSE and JSON. Fills missing canonical status, output, and tool metadata while raw inspection and persistence remain unchanged. |
| `messagePhaseInference?` | `boolean` | Off by default. For Responses passthrough streams, infer missing message phases at completion: a subsequent protocol event yields `commentary`; following tool work in a completed/incomplete snapshot also yields `commentary` when item events were omitted; otherwise a terminal event or `[DONE]` yields `final_answer`. Explicit commentary/final_answer phases are preserved (null or unknown values are inferred like missing ones), keepalives do not decide phase, and completed/incomplete snapshots reuse per-item decisions when their phase is absent. Live text keeps streaming while message completion waits for classification. Retained state uses the request's translator budget. Also applies to JSON reconstructed from upstream SSE; ordinary upstream JSON is unchanged. The `omlx` preset seeds `true` when the field is omitted, and an explicit `false` turns it off. A provider saved under another name, such as a second oMLX server, sets `true` explicitly. |
| `estimateMissingUsage?` | `boolean` | Off by default. For a native Responses route (`openai-responses`) whose provider sends a completed response without `usage`, add an estimate so a client such as Codex keeps its context meter: `input_tokens` is estimated from the request and `output_tokens` from the response's own output. Usage the provider sent is never changed. Responses carrying an estimate are marked with the `x-opencodex-usage-estimated` header: `true` on a JSON response whose usage was estimated, `when-missing` on a stream, where any usage the provider omitted is estimated. Estimates are for display only: OpenCodex's request history, cost, spend limits and quota keep reading the provider's own figures. This also applies to Combo routes: missing provider usage keeps the spend reservation unresolved, including when all targets exhaust the output limit without producing output. Actual usage stays authoritative, including when it arrives after streaming output begins or after Combo has sent connection keepalives while selecting a target. Only HTTP Responses requests (`/v1/responses`) are estimated: the Chat Completions (`/v1/chat/completions`) and Claude Messages (`/v1/messages`) bridges, the WebSocket transport and OpenCodex's internal decision calls never get an estimate, because they rebuild usage from the response or settle spend from it. An OpenCodex instance that consumes this proxy as an `openai-responses` provider does not read `x-opencodex-usage-estimated` and would record the estimate as reported usage, so leave `estimateMissingUsage` off on a proxy that another OpenCodex sits behind. |
| `webSearchBridge?` | `{ enabled?: boolean; backend?: "ollama" \| "openai" \| "anthropic" \| "xai" \| "gemini" \| "exa"; maxSearches?: number; timeoutMs?: number; endpoint?: string }` | Key-auth `openai-responses` passthrough providers only. Off by default. Codex always declares the hosted `web_search` tool, and the passthrough relays it on the assumption the destination executes it. A gateway that does not run hosted search answers with a `function_call` named `web_search` that nothing runs, and the undeclared-tool guard ends the turn. With `enabled: true` and an explicit `backend` OpenCodex intercepts that call, runs the search itself, feeds the result back to the same upstream, and shows Codex a hosted `web_search_call` cell. Never armed for `authMode: "forward"` (ChatGPT already searches) or for a provider that executes hosted search upstream. `backend` is required; there is no implicit default and a missing credential for the named backend leaves the bridge disarmed rather than falling through to another paid search. `ollama` reuses this provider's own API key on `POST <origin>/api/web_search`, so the origin must be `https://ollama.com` unless the operator names `endpoint` explicitly. `openai` / `anthropic` / `xai` / `gemini` / `exa` reuse the matching sidecar executor and that executor's own credential (`webSearchSidecar.exaApiKey` for Exa). The search model comes from `webSearchSidecar.model` only when `webSearchSidecar.backend` resolves to the same backend this bridge names; otherwise the bridge runs that backend's own default, because a model chosen for one vendor is rejected by another. An unset `webSearchSidecar.backend` resolves to `openai`, so an unset-backend model reaches an `openai` bridge and no other. There is no per-provider bridge model override. Streaming turns only. A turn that mixes `web_search` with another client tool call still fails closed rather than dropping the client's call. Assistant text such as XML-like `<web_search>` prose is not executed. Defaults: `maxSearches: 3` (1..10), `timeoutMs: 60000` (1000..600000). |
| `retryOn429?` | `{ enabled?: boolean; attempts?: number; intervalMs?: number; maxIntervalMs?: number; respectRetryAfter?: boolean }` | API-key providers only (`authMode: "key"`). Opt-in same-target 429 retry: when `retryOn429` is absent the feature is off, except that key-auth OpenCode Go and Command Code (canonical endpoints) fall back to a patient policy (6 replays, 10 s interval, 60 s cap), and canonical Mistral `openai-chat` falls back to 6 replays with a 10 s interval and 60 s cap; object presence enables it unless `enabled: false`, which also turns that fallback off. On 429 the proxy waits (upstream `Retry-After` or the fixed interval) and replays the identical request on the same key before any key failover — across the main text-turn recovery loop, the Responses passthrough wire, the image/video bridge, the web-search sidecar, and terminal continuations. Only pre-stream HTTP 429 responses are eligible for replay; custom `runTurn` transports are outside the HTTP retry loop. `attempts` counts same-key replays after the first 429 (total sends = `attempts` + 1) and is one request-wide budget shared by the main recovery loop, the terminal-guard continuation, and bridge retries. Exhausting `attempts` only stops further same-key replays: normal key failover or final-error handling then applies per the available targets — on the key-auth passthrough wire there is no failover, so the exhausted 429 surfaces as-is. For canonical Mistral Chat, an explicit upstream delay above the allowed wait stops same-key replay (another pooled key may still serve) and returns the original `Retry-After`. For Vertex with `respectRetryAfter: true`, a 429 delay above `maxIntervalMs` stops same-key replay in both the Vertex adapter and the outer retry loops. The initial hosted-search HTTP 429 also includes `Retry-After`. Other providers retain the capped-delay behavior. Mistral shares retry deadlines per credential/model unless `requestPacing.enabled: false` or `retryOn429.respectRetryAfter: false`. A 429 with validated minute-budget pressure and no retry time activates a conservative 60 s recovery wait, followed by one probe; success restores ordinary traffic. Healthy traffic never predicts the next token charge. This policy uses advertised allowances, excludes known exhausted monthly allowances, does not claim an exact reset time, and never triggers compaction. Codex itself never retries 429, so this is the only defense for single-key providers. Defaults: `enabled: true`, `attempts: 3`, `intervalMs: 5000`, `maxIntervalMs: 60000` (any single wait is capped at `maxIntervalMs`, itself capped at 600000), `respectRetryAfter: true`. |
| `transientRetryOn5xx?` | `{ enabled?: boolean; attempts?: number; holdMaxMs?: number; overloadBackoff?: "extended" }` | Retries transient upstream statuses (500, 502, 503, 504, 520, 521, 522) before streaming begins. For key-auth `openai-chat` and `openai-responses`, the policy is off when omitted and an empty object enables the three-send default. For canonical ChatGPT, only an explicit `attempts` value opts in, and `enabled: false` disables the override for either auth type. In Providers → OpenAI → Settings, choose 0–9 retries after the initial send. Selecting a number activates that send budget even if the previous policy was disabled. Returning to Default removes the explicit budget and extended wait. Pool keeps its separate pre-output hold until you clear that field. With no active override, ChatGPT Main sends once and relays a pre-output WebSocket capacity refusal without holding the stream. Pool and native compact keep their existing recovery behavior. `attempts` is the total number of upstream sends (1–10), including the first inference send and any inference replay after a connection reset or Pool refresh. Pool token refresh can still run when the allowance is spent. In that case the request returns the original 401. Native `/responses/compact` carries the same ceiling into a fallback provider. Standalone ChatGPT requests can fund the configured total within their request, workflow and spend limits. By default, retries use exponential backoff with a 400 ms base and a 5 s cap, and honor `Retry-After`. Rate-limit waits use `retryOn429`. A committed stream cannot be replayed. Each Combo target includes its prepaid first send in that target's configured total; `attempts: 1` sends once, without refunding the reservation or widening the shared Combo ceiling. A local refusal or cancellation before dispatch releases an unsent booking. On standalone ChatGPT login requests, `overloadBackoff: "extended"` spaces retries of explicit server overloads by about 2, 5, 10, 20, then 40 seconds (±20%). Later waits use the same 40-second base. Select the retry count separately. A supported `Retry-After` sets the minimum wait.  `holdMaxMs`: 1000–120000 ms (default 10000 ms). |
| `retryOnReset?` | `{ enabled?: boolean; replacements?: number }` | Native `openai-responses` providers, including `authMode: "forward"`, plus generic translated Responses dispatch before upstream headers. Opt-in replacement of a send that failed while the caller had observed nothing: absent means off, object presence enables it unless `enabled: false`. Covers both ambiguous stages — a connection that died before any response header, and an SSE body that died after the header while carrying only control events. A canonical ChatGPT upstream WebSocket that closed or errored after its create frame left, before any Responses event, is covered the same way, and its replacement is sent over HTTP. Only a self-contained request is ever replaced: `store: false`, complete `input`, no `previous_response_id`, `conversation` or `stream_id`, and only client-executed tools. A chained turn whose `previous_response_id` this proxy already expanded from its own replay state qualifies, because that id is removed before the send. When a reset is not replaced, the service log records why: `ambiguous-no-policy`, `ambiguous-request-not-replayable` or `ambiguous-allowance-spent`. `replacements` is the number of replacement sends ONE logical request may make across every leg and every combo child (1..2, default 1) — not a per-leg retry count and not a send budget, so a replacement still has to fit inside the send allowance the leg already had. A request that already emitted output or a tool call is never replaced, whatever this is set to. The replacement inference may still be billed if the origin had already started the first one, which is why this is off by default. Generic translated dispatch supports pre-header reset replacement for initial and rebuilt sends under the same grant and send budget. Adapter-owned transports and translated stream failures after upstream headers are excluded. |
| `autoToolChoiceOnlyModels?` | `string[]` | Models whose `tool_choice` accepts only `auto` or `none`; forced choices are downgraded. |
| `preserveReasoningContentModels?` | `string[]` | Models requiring prior assistant `reasoning_content` in chat history. Translated Chat requests to `api.mistral.ai` instead reconstruct native thinking chunks before assistant text; supplied thinking replays by default for all hosted families, and an explicit list (including `[]`) overrides enrollment. No placeholder thinking or signatures are invented. Native Chat passthrough to canonical Mistral never replays `reasoning_content` and drops any copy the client sent in history, because Mistral rejects the field. A provider save that keeps the destination keeps the stored list, including `[]`; see [What a provider save keeps](#what-a-provider-save-keeps). `PATCH /api/providers?name=<provider>` accepts an array or `null` to clear it. |
| `inlineThinkTagModels?` | `string[]` | Opt-in recovery for `openai-chat` gateways without a server-side reasoning parser. A leading `<think>` / `<thinking>` / `<reasoning>` block (optionally after whitespace) activates splitting in streamed and buffered replies. All answer whitespace is preserved. Subsequent tags are delimiters anywhere, including same-line interleaving and code fences; this mode does not interpret Markdown. Ordinary text or a code fence before the first tag keeps the whole reply untouched. Off by default; prefer structured upstream reasoning or `reasoningSplitModels` where supported. |
| `reasoningDetailsModels?` | `string[]` | Models whose endpoint returns thinking as a structured `reasoning_details` array (MiniMax M-series with `reasoning_split`); stream deltas are cumulative snapshots that are prefix-diffed, and preserved reasoning replays as a `reasoning_details` array instead of a `reasoning_content` string. |
| `requiresReasoningPlaceholderModels?` | `string[]` | Models whose upstream rejects a tool_call continuation missing `reasoning_content` (DeepSeek thinking mode); a minimal placeholder is injected when the replay cache misses. Defaults to `preserveReasoningContentModels`; set `[]` to opt out. A provider save that keeps the destination keeps the stored list, including `[]`; see [What a provider save keeps](#what-a-provider-save-keeps). `PATCH /api/providers?name=<provider>` accepts an array or `null` to clear it. |
| `showThinkingSummary?` | `boolean` | Display provider-authored summaries when a Responses client omits `reasoning.summary`. Explicit wire `"none"` wins; a client that serializes its preference as omission cannot be distinguished. Raw reasoning remains content and is never relabeled as a summary unless the separate `rawReasoningAsSummary` compatibility option is explicitly enabled. The `google-antigravity` preset defaults to `true`; explicit `false` disables that default. Eligible CCA, Vertex and direct Gemini requests also opt into `generationConfig.thinkingConfig.includeThoughts` when display is enabled; image, Claude, gpt-oss and unladdered Vertex requests do not. This does not change client configuration or global catalog summary defaults. |
| `hideRawReasoning?` | `boolean` | Keep a routed provider's raw chain of thought off the client-facing content channel (openai-chat `reasoning_content`, kiro tags, `response.reasoning_text.*`) while provider-authored summaries still stream on the summary channel. Explicit wire `reasoning.summary: "none"` keeps hiding both. This controls what a client displays; it does not keep the text from the client. A Responses bridge route still sends it inside the `ocxr1` replay envelope in the reasoning item's `encrypted_content`, which is base64 JSON rather than encryption, so the client can echo it back on the next turn. The direct Chat and Messages encoders have no envelope on their wire, so those clients receive no copy and replay comes from the server-side reasoning replay cache. `preserveReasoningContentModels` replay and DeepSeek-style continuations are unaffected either way. Off by default; a native passthrough route relays the upstream's own frames and ignores this option. A save of the same provider name keeps an omitted value even after a destination move; `PATCH` accepts a boolean or `null` to clear it. |
| `rawReasoningAsSummary?` | `boolean` | Default-off display compatibility for Responses clients such as Codex Desktop. On a final `openai-chat` route with a Responses inbound request, expose upstream raw reasoning verbatim through the expandable summary channel, including when `reasoning.summary` is omitted. This generates no summary. With the option on and `reasoning.summary` omitted, any provider-authored summary on that route is visible as well, so this is one expandable surface rather than raw-only. `hideRawReasoning: true` and an explicit wire `reasoning.summary: "none"` take precedence. The `ocxr1` replay envelope (`encrypted_content`, base64 JSON) carries the raw text and marks the display copy. When echoed to a native Responses destination, that copy follows the destination's raw-content replay policy. A save of the same provider name keeps an omitted value even after a destination move; `PATCH` accepts a boolean or `null` to clear it. |
| `thinkingToggleModels?` | `string[]` | Chat models using `thinking.enabled` rather than an effort ladder. |
| `thinkingBudgetModels?` | `string[]` | Chat models using integer `thinking_budget`; effort maps to a budget fraction. |
| `noVisionModels?` | `string[]` | Text-only models sent through the vision sidecar; matching tolerates an Ollama `:size` tag. |
| `escapeBuiltinToolNames?` | `boolean` | Escape built-in tool names for Anthropic-compatible gateways and restore them in returned calls. |
| `anthropicEofTolerance?` | `boolean` | Let an Anthropic-compatible gateway complete a stream that ends before `message_stop`, only when visible text or a complete JSON-object tool input was received. Off by default. |
| `anthropicImageContextRecovery?` | `boolean` | Enable one image-context recovery after an upstream HTTP 413. Off by default. |
| `anthropicStableImageHistory?` | `boolean` | Keep Anthropic's prompt cache stable in image-heavy conversations. Over the 100-image limit, older images are omitted in blocks of 20 instead of one per turn; over the image byte budget, older images are shrunk to 80% of the budget instead of just under it. PNG and JPEG images over 256 KiB of base64 are sent as WebP (quality 90) when that saves at least a quarter, and no image is shrunk because of its age. Appending an image then usually leaves earlier history byte-identical, at the cost of a lossy copy of large screenshots and up to 19 more omitted older images. Off by default. |
| `forwardAdvisorTool?` | `boolean` | Claude Code's typed Advisor server tool (`advisor_20260301`) on the translated Messages path. Omitted: only an `anthropic`-adapter provider on first-party `https://api.anthropic.com` receives the declaration, the client's completed Advisor exchanges and the `advisor-tool-2026-03-01` beta. `true`: an Anthropic-compatible gateway that runs the Advisor receives them too. `false`: never forwarded, including first-party. Other destinations drop an optional declaration and run the turn without hosted advice. An explicit hosted selection requires a compatible target. An active OpenCodex Advisor owns the `advisor` name for its turns. An applicable request token spend ceiling also withholds the declaration, completed Advisor history and beta, including on retries with a replacement key or account. Once withheld, they stay withheld for the rest of the turn. See [Anthropic's Advisor tool on translated routes](/guides/claude-code/#anthropics-advisor-tool-on-translated-routes). A same-destination save keeps an omitted value and a destination move drops it; `PATCH` accepts a boolean or `null` to clear it. |
| `perMessageEffort?` | `boolean` | Experimental, off by default. Keeps Anthropic's prompt cache when a Codex conversation changes reasoning effort mid-chat. Without it, an effort change rewrites the top-level `output_config.effort`, and Anthropic stops reading the cached conversation at that point. With it, the top-level effort stays at the conversation's first value and each later change is sent as an effort-only system message before that turn's user message, with the `mid-conversation-output-config-2026-07-01` beta. It applies only to an `anthropic`-adapter provider with an API key (`authMode: "key"`) on `https://api.anthropic.com`, to Claude Opus 5.6, Opus 5.5, Opus 5, Sonnet 5.6, Sonnet 5.5 and Haiku 5.5 (Mythos 5.1 is tracked too, but any effort change on it ends the remembered history), and to Codex conversations started while it was on: the first turn must carry Codex's `history_initialization: "new"` turn metadata. OAuth accounts, gateways, Claude Code and Chat Completions requests, resumed, forked or compacted conversations, and any turn that does not extend the remembered history exactly are sent as before; a turn that runs a hosted web search, image or video tool ends the remembered history. An omitted output cap follows effort, which makes an effort change ineligible; set `defaultMaxOutputTokens` (or the model's `modelMaxOutputTokens`) to at least 40192, or send `max_output_tokens`, so the cap stays the same. The history lives in memory, so after a restart a conversation continues as before. Turn it on with `ocx config set providers.<name>.perMessageEffort true`; a dashboard save keeps the stored value. |
| `googleMode?` | `"ai-studio" \| "vertex" \| "cloud-code-assist"` | Google transport/auth mode. Default `ai-studio`. On upstream HTTP 429, a valid Retry-After (whole seconds or an HTTP date, including zero seconds) takes precedence over the body's retry delay. If the effective wait exceeds the retry ceiling, the 429 returns with that retry advice. |
| `googleToolSchemaPolicy?` | `"compatible" \| "reject-lossy"` | Google only. Omitted/`compatible` preserves the compatible tool schema and existing non-direct 400 repair. `reject-lossy` rejects initial schema loss or an indeterminate bounded comparison before dispatch and withholds a Vertex or Cloud Code Assist repair that would open constraints. Direct AI Studio never performs that repair. |
| `directGeminiWireRenames?` | `boolean` | Google only. Applies in AI Studio mode, including custom Google-compatible URLs. Omitted or `true` keeps the `-tiered` wire rename for Gemini Flash ids (`gemini-3.7-flash` -> `gemini-3.7-flash-tiered`); `false` sends the requested bare ids to the wire unchanged. Vertex and canonical keyed OpenCode Zen routes preserve the requested model ID regardless of this setting; Cloud Code Assist routing is unchanged. Set `false` when the configured upstream still serves the bare ids. |
| `project?` | `string` | Vertex or Antigravity Cloud Code Assist project id. Vertex API keys use this project endpoint when set; without it they use express mode, even if `GOOGLE_CLOUD_PROJECT` is set. ADC falls back to `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`. `"auto"` makes each Vertex API key resolve its own project (a successful lookup is cached per key; a key whose lookup fails is probed again on a later request), so one key pool can span projects; ADC rejects `"auto"`. |
| — | — | Antigravity account quota probes (`retrieveUserQuota` and `retrieveUserQuotaSummary`) always go to Google's own Cloud Code host through the pinned outbound transport, regardless of a configured `baseUrl`; the account bearer is never sent to an operator-configured endpoint and a redirect aborts the probe. Only the model-list fallback still honors `baseUrl`. |
| — | — | Antigravity quota summary is requested with the Antigravity CLI User-Agent, the only client family for which Google includes the Gemini 4 Argon quota group. If it returns 403 for a valid OAuth account, OpenCodex retries that endpoint once with the legacy `antigravity/1.0` User-Agent and the same token and project. A 401 is not retried. Non-Argon inference and the model-list quota fallback keep the IDE User-Agent. |
| — | — | Antigravity quota shows Gemini 4 Argon as separate `Argon` / `Argon (Weekly)` windows next to Gem and Cla. They are display-only: account ranking, quota exhaustion, reset ordering and reset notifications keep using the Gemini and Claude windows, and Argon requests are still judged by the Gemini window. |
| — | — | Refreshing Antigravity discovery unions usable accounts' enabled models and retains each account's own roster for six hours. With account failover active, a CCA 404 tries another eligible account only when its complete original error is at most 4 KiB and contains a model ResourceInfo whose resourceName exactly matches `models/<sent-model>`. Message-only errors, other resources and oversized, incomplete or erroring bodies keep the original HTTP status without a model denial or rotation. A confirmed denial lasts up to 24 hours, until positive discovery started after that request or credential replacement; older discovery cannot clear it or replace a newer positive roster. Exhaustion names the model and distinguishes unavailable accounts from credential, admission, or send-budget failure. No paid/trial classification is inferred. |
| `location?` | `string` | Vertex location. API-key project endpoints default to `global` and ignore `GOOGLE_CLOUD_LOCATION`; ADC requires this field or the `GOOGLE_CLOUD_LOCATION` fallback. Gemini 4 Argon supports `global`, `us`, and `eu`. |
| `mcpServers?` | `Record<string, CursorMcpServerConfig>` | Cursor only: stdio or Streamable HTTP MCP servers. |
| `desktopExecutor?` | `DesktopExecutorConfig` | Cursor only: external computer-use and record-screen commands. |
| `unsafeAllowNativeLocalExec?` | `boolean` | Cursor legacy boolean, equivalent to `nativeLocalExec: "on"` only when the newer field is unset. |
| `nativeLocalExec?` | `"off" \| "codex-sandbox" \| "on"` | Cursor local-exec policy. `off` is default; `codex-sandbox` currently fails closed like `off`. |

For native Responses, the same opt-in also covers a clean EOF after only lifecycle events. The self-contained-request and replacement limits still apply. Requests outside those limits are not inspected, so their streams are never held. A direct stream receives the original response head within 200 milliseconds while the upstream is still quiet. The replacement supplies its own status and headers only if it is selected before that head is returned: a direct stream's reset or EOF must happen within those 200 milliseconds, and the replacement's head must arrive within 15 seconds of the original response, or the stall timeout if that is shorter. Non-streaming requests collected into JSON and combo targets have no 200-millisecond window and may wait that long before choosing a head, because their client receives no head until the response is collected or selected. After the head is returned, what a replacement must match depends on how the stream ended. A read error keeps the reset lane's existing behaviour: the replacement's body is published behind the original head as it always has been. A clean prelude-only EOF is stricter, because it is a different attempt answering the same turn: the replacement must agree with the committed head on status, status text, content-type media type, \`openai-model\` and \`x-codex-turn-state\`. Volatile and hop-by-hop headers (\`date\`, request ids, \`cf-ray\`, \`server-timing\`, \`x-ratelimit-*\`, \`openai-processing-ms\`, \`content-length\`, \`transfer-encoding\`, \`connection\`, \`keep-alive\`) never have to match, since the client already holds the original head's values and a real origin varies them per attempt. A mismatch retains the original stream and its error. Direct streams still being inspected after that point receive an SSE keepalive comment with the head and then every 15 seconds; combo preflight holds these comments until it selects a response.

Command Code's shipped per-model effort defaults include live API measurements. DeepSeek v4/v4.1 Flash (including v4 Flash Vision), GLM-5.3 and GLM-5.3-Flash, Qwen3.8-Flash, and Gemini-3.7-Flash support `low`, `medium`, `high`, `xhigh`, and `max`. Ladders remain model-specific: `poolside/laguna-s-2.1-free` offers only `medium`, while Gemini-3.8-Flash and MiMo-v2.5-Pro offer `low`, `medium`, and `high`. To override a pinned Command Code row, set `modelReasoningEffortsAuthoritative: true` together with that model's `modelReasoningEfforts` list.

Provider registration and replacement (`POST /api/providers`) validate `responsesPath` and `chatCompletionsPath` before changing live configuration or disk state. `PATCH /api/providers?name=<provider>` merges the request body with the stored provider; updates touching fields beyond `disabled` — except `requestPacing`-only updates — validate the merged provider's paths the same way before saving, and an invalid retained path returns `400` with the configuration unchanged. The same path rules apply when loading a configuration file.

An unrelated provider replacement that omits `connectTimeoutMs`, `stallTimeoutSec`, or `turnTimeoutMs` retains the stored override. Send `null` for any of these fields in `PATCH /api/providers?name=<provider>` to clear that override and inherit the global value (`turnTimeoutMs` has no global value and returns to its 300000 ms default). `turnTimeoutMs` is the wall-clock ceiling in milliseconds for one `claude-cli`, `codebuddy`, or `qoder` turn (integer from 0 through 2147483647; `0` disables it); other adapters ignore it. A turn that can stay silent longer than the stall budget also needs a higher `stallTimeoutSec`, or `0`. Client cancellation always ends the turn. A supplied value outside the field's integer range returns `400` without saving the patch. The header override applies to routed HTTP adapter sends, including model requests in the image/video and web-search bridges. The stall override covers streaming `runTurn` delivery. Buffered `runTurn` has no provider stall watchdog. In the image/video bridge, `0` disables the corresponding model timer while image and video generation keep their own deadlines. The web-search bridge retains a positive outer watchdog sized to cover its component deadlines, even with a provider stall override of `0`. Responses passthrough, native Chat/Messages, and compact use global settings.

For example, this applies a provider-wide concurrency cap and a stricter cap to one exact model, without configuring an interval:

```json
{
  "requestPacing": {
    "enabled": true,
    "maxConcurrentRequests": 8,
    "models": {
      "nvidia/llama-3.1-nemotron-ultra-253b-v1": {
        "maxConcurrentRequests": 2
      }
    }
  }
}
```

The concurrency slot stays occupied until the upstream request finishes, including the final streamed response bytes. Requests above the applicable provider and model limits wait in the pacing queue; when a slot is released, the next eligible request is admitted. Queue waiting does not consume the upstream response-header timeout. If the spend budget blocks a paced native `/responses/compact` retry, the client receives the preceding refusal under compact's usual body limits. Responses above 32 MiB return HTTP 502 with `compact_response_too_large`. A stalled body returns HTTP 504 with `upstream_stall_timeout` when its inactivity deadline expires.

For multiple API-key pool entries, opt into normal-request distribution separately from the existing failure-selection `apiKeyPoolStrategy`:

```json
{
  "requestPacing": {
    "enabled": true,
    "keySelection": "round-robin",
    "maxConcurrentRequests": 10,
    "keys": { "requestsPerMinute": 15, "maxConcurrentRequests": 1 }
  }
}
```

This admits at most ten active requests across the provider and one per credential reference, with starts on each reference at least four seconds apart. These are local upper bounds, not a promise of upstream capacity. A provider-wide RPM setting, when present, remains an aggregate limit and does not multiply with key count. Key limits span models; model rules remain additional restrictions. Projects sharing quota need an appropriate aggregate limit; TPM and daily quotas are not tracked here.

Round-robin selects keys per request without saving a new active key. Known 401/429 cooldowns are skipped; when none remains eligible, new requests receive a retryable 429 instead of repeatedly sending. Already queued work normally retains its selected key and may wait behind that key even when another is idle. If that selection becomes cooled or invalid, the request selects an eligible key again and reacquires pacing admission for it; the bounded queue expires rather than waiting forever. Selection and diagnostics are process-local, reset on restart, and do not equal balanced token usage or billing. Known cooldowns of inline keys are the exception: a hold from a 401, 429 or billing refusal is saved in `api-key-cooldowns.json` in the config directory and still applies after a restart until it expires. Replacing the key under that pool entry or clearing it from key management drops the hold. Keys given as an environment or keychain reference keep their cooldowns in memory only. Starts count pacing admissions, including work cancelled before dispatch. OAuth and forwarded credentials keep their existing selection. The dashboard shows key handles, starts, in-flight work, queued work and known cooldowns, never secret key values. These limits cover the inference pacing executor, not the standalone Images relay's direct fetch.

### Azure OpenAI model metadata discovery

For a base URL whose hostname ends in `.openai.azure.com`, discovery fills missing image/text
input support and context/output limits even when the provider has a custom name. Azure
`/models` inference and chat flags alone do not describe image support or token limits.
opencodex supplements them with the public [models.dev catalog](https://models.dev), using its
Azure rows before bundled Azure metadata and other vendor bundles. Model-id lookup is exact
or case-insensitive; a newly published model does not require a new opencodex release.

The public metadata snapshot refreshes during discovery at most once per 24 hours, with a
two-second deadline and a 16 MiB body limit. It is stored in `azure-model-metadata-cache.json`
under the opencodex config directory. No Azure credentials are sent to the public catalog.
Offline discovery keeps stale cached metadata or falls back to bundled hints; generation
requests do not fetch this snapshot.

Explicit input declarations and reported modalities retain precedence, including reported
`vision: false`. Existing vision sidecar coverage still applies. Reported/configured limits
remain authoritative and provider caps still clamp them. Metadata describes model support,
not a particular deployment capacity. Arbitrary deployment aliases such as
`my-production-model` cannot be mapped from Azure inference flags; set `modelInputModalities`
and `modelContextWindows` for that exact id when needed. Unknown ids are not guessed.

### What a provider save keeps

`POST /api/providers` with the name of an existing provider replaces the stored row with one built from the request. The dashboard's add/edit form cannot send every field, so the save keeps some stored fields the request omits. Nineteen of them record how one upstream behaves: `preserveReasoningContentModels`, `preserveResponsesReasoningContent`, `requiresReasoningPlaceholderModels`, `foldDeveloperRoleToSystem`, `singleLeadingSystemMessage`, `omitImageDetail`, `terminalContinuationGuard`, `messagePhaseInference`, `reasoningWireFormat`, `omitReasoningEffortWithToolsModels`, `promoteAdditionalTools`, `retryOn429`, `transientRetryOn5xx`, `retryOnReset`, `unsupportedHostedTools`, `unsupportedHostedToolsWithClientTools`, `forwardAdvisorTool`, `videoApi` and `embeddingModels`. OpenRouter routing rules (`openRouterRouting`, `modelOpenRouterRouting`) follow the same destination rule.

| Save | The nineteen settings | Stored `apiKeyPool` |
| --- | --- | --- |
| Same destination, field omitted | Stored value kept, including an explicit `[]` or `false` | Kept |
| New destination, field omitted | Not kept; registry defaults for the new destination may apply | Not kept |
| Field sent in the request | The request's value | The request's value |

The destination is the adapter, the base URL (scheme and host compared without regard to case, trailing slashes ignored) and, when the request names one, the auth mode. Moving a provider to another destination drops these settings because they describe the previous upstream, and drops the key pool because its keys were issued for it. A save never merges the rest of the old row into the new one. The provider-level `modelDiscovery` block follows the same destination rule: a same-destination save that omits it keeps it, and a move drops it.

`hideRawReasoning` and `rawReasoningAsSummary` are operator display policies, so a save of the same provider name keeps their stored values whenever the request omits them, including after a destination move. A value sent in the request wins, including `false`.

The optional `inferContextWindow` setting also survives same-name saves that omit it, including destination moves. Its read, update, and clear behavior is described under [Context windows on custom providers](#context-windows-on-custom-providers).

`PATCH /api/providers?name=<provider>` changes only the fields it names and keeps every other stored field, whatever the destination. It accepts all these settings; `null` clears one. It also accepts `modelDiscovery`, where `null` or `{}` clears it. It also accepts a boolean `hideRawReasoning` or `rawReasoningAsSummary`, or `null` to clear either. For the two reasoning lists an empty array is stored as an explicit opt-out rather than removed.

With `webSearchBridge` enabled, a search continuation stays bound to the API-key selection that served the first request. Changing the selected key, its reference or resolved value, authentication
mode, or base URL during search or provider pacing ends the turn with a bridge error before another
provider request is sent. Changing away and back also ends that continuation. Start a new turn to
use the new selection. Selection changes before the first provider send retain normal reselection.

A bridged search result is shown to the provider again on the conversation's next turn only for
the same caller, conversation, provider, model and selected key. The caller is identified by the
opencodex API key it presents, so a client that sends no opencodex API key gets no such replay:
its earlier search cells reach the provider unchanged, as they do for a provider without the bridge.

An explicit `inlineThinkTagModels` list replaces matching registry defaults; `[]` disables recovery.

When `reasoning.summary` is omitted, translated Responses requests with a validated active
reasoning effort preserve raw reasoning on the content channel by default. Codex controls
display of that content with `show_raw_agent_reasoning`. On a final `openai-chat` route,
`rawReasoningAsSummary` exposes the raw text verbatim on the summary channel even without
an active effort. With `showThinkingSummary: true`, omission can also leave raw reasoning
visible on the content channel without an active effort. With neither display option enabled,
omission without an active effort keeps raw reasoning hidden for replay. Explicit `"none"`
keeps the text hidden for replay, and `hideRawReasoning: true` takes precedence. An injected combo default adds `summary: "auto"`
only when the caller has not chosen a summary mode.

Custom-model `reasoningEfforts` normally override discovered provider metadata. The bounded
exception is an explicit custom row whose model id has pinned native Codex capabilities,
including Astra or Daybreak on an arbitrary gateway: its advertised list is intersected with
that model's pinned native capabilities. Full native identity still requires the canonical
`openai` Codex-forward destination. An explicit empty list remains empty with no default; a
nonempty incompatible list falls back to the native default as a single choice. Defaults must
belong to the final list. This changes the catalog projection, not stored configuration.
See [custom native catalog examples](/guides/codex-app-models/).

### Per-provider egress

Set `proxy` on a provider when that upstream needs a different exit from the process-wide proxy:

- Omit `proxy` to inherit the global proxy and `NO_PROXY` decision.
- Set `proxy` to `"direct"` or `null` to force this provider to connect directly, even when a global proxy is set.
- Set `proxy` to an absolute `http://` or `https://` URL to use that HTTP proxy for this provider.
- Set `proxy` to an absolute `socks5://` or `socks5h://` URL to use that SOCKS5 proxy for this provider.

An empty or whitespace-only string is rejected on purpose. A cleared field must not silently change
from “inherit the global proxy” to “force direct”; remove the field to inherit, or write `"direct"`
to choose direct egress explicitly.

`noProxy` accepts a comma-separated string or an array of strings in `NO_PROXY` syntax. It is
evaluated for each request. A matching destination goes direct whether the provider would otherwise
use its own `proxy` or inherit a global proxy.

An HTTP(S) `proxy` on a provider and a process `NO_PROXY` entry that matches the same destination
cannot both apply, because the runtime would connect directly. Such a request is refused rather than
sent without the configured proxy. List the host in the provider's `noProxy` to connect directly, or
remove it from `NO_PROXY` to keep the proxy. While `NO_PROXY` is set, a redirect answered to such a
request is refused rather than followed, because the next hop could leave without the proxy. A
`socks5://` or `socks5h://` proxy is not affected.

#### What the route covers

The route is applied to routed inference, provider discovery and connection tests, and API-key
quota probes. Some transports cannot carry it, and OpenCodex says so rather than pretending
otherwise:

- **OAuth token exchange and refresh** keep using the process-wide proxy. These reach fixed vendor
  endpoints from code that holds no provider configuration, so a provider pinned to its own proxy
  or to `"direct"` still refreshes its credentials by the global route. OAuth-backed quota probes
  and API-key validation probes behave the same way.
- **The Responses WebSocket fast lane** selects its proxy when it dials and cannot carry a
  per-provider route, so a provider that declares one serves those turns over HTTP/SSE instead and
  logs a one-time notice.
- **Cursor's default HTTP/2 transport**, the **CodeBuddy and Qoder subprocess providers** (their
  child environment omits proxy variables), and the **Compatibility Lab** pinned sender do not
  apply it.
- Endpoints that do not route a model — image generation and edits, audio transcription, live and
  realtime calls, and unqualified `/v1/alpha/search` — have no provider route to apply. The one
  exception is transcription with `gemini-transcribe-1`, which follows the Google provider whose
  key it uses.

A provider configured with a custom `fetch` executor is refused rather than silently sent by the
executor's own route.

This example keeps a global proxy for ordinary traffic, sends one provider through a regional HTTP
proxy, and pins another provider to a direct connection:

```json
{
  "proxy": "http://global-proxy.example:8080",
  "providers": {
    "regional-gateway": {
      "adapter": "openai-chat",
      "baseUrl": "https://regional-api.example/v1",
      "proxy": "http://regional-proxy.example:3128"
    },
    "direct-gateway": {
      "adapter": "openai-chat",
      "baseUrl": "https://direct-api.example/v1",
      "proxy": "direct"
    }
  }
}
```

### Operator-pinned reasoning effort

Set `pinnedReasoningEffort` to override incoming effort choices for a provider or
`modelPinnedReasoningEfforts` for individual upstream model IDs. Per-model pins take precedence
over the provider pin, followed by the root `modelPinnedEfforts` map. These operator settings
leave provider defaults, discovery and ordinary reasoning levels unchanged. A pin that conflicts with the configured OpenCodex Persistent effort hides that option from the catalog.

```json
{
  "pinnedReasoningEffort": "high",
  "modelPinnedReasoningEfforts": {
    "example-model": "max"
  }
}
```

Merge these fields into the existing provider row. Accepted values are `none`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. **`none` removes the explicit effort field**;
it uses the provider's default behavior and does not guarantee that reasoning is disabled.
Applicable effort caps still run after the pin, and provider wire mapping/normalization can
lower or omit an unsupported value. `ultra` is normalized before it reaches an upstream wire.
Compaction maintenance requests are exempt from pins.

`PATCH /api/providers?name=<provider>` accepts these fields. Omit a field to preserve it;
use `null` to clear a scalar or the whole map. A map entry set to `null` or `""` removes that
entry while preserving other entries. Malformed writes are rejected before saving. A malformed
optional pin in a hand-edited file is ignored on load without discarding the rest of the config.

### Auto-review (approval) model selection

Codex reads `auto_review_model_override` from the catalog row of the current turn's model to
choose the model that reviews approval requests. The root `auto_review_model` setting in
`$CODEX_HOME/config.toml` supplies Codex's fallback. The dashboard's global **Auto-review override**
in Model settings stores `autoReviewOverride` in `~/.opencodex/config.json` and takes precedence
over that fallback; the provider-scoped fields below still win on their own rows. The global setting
must be enabled and name a model. An enabled setting with no model stays unapplied and leaves the
Codex fallback in effect. A catalog refresh is a separate state: after a save it can stay pending,
and the Models page reports it so you can retry with `ocx sync`. CLI users can read the setting with
`ocx models auto-review status` or change it with
`ocx models auto-review set <model|-> [--enabled <on|off>]`; use `-` to clear the model. CLI output
recommends `ocx sync` when a refresh can be retried. If a refresh fails, the setting remains saved
and the command exits 1. Resolve the failure before syncing. The [provider
guide](/guides/providers/#approval-reviewer-per-provider) has the operator workflow and a worked example.

When native OpenAI rows are included and the final catalog has an ordinary bare native row
other than Reserve (hidden rows count), OpenCodex keeps the hidden `codex-auto-review` row so
Codex can select its preferred approval reviewer when no override is configured. It stays out
of model pickers, subagent choices, Desktop lists and public `/v1/models` lists. Provider and
root reviewer overrides retain their precedence and do not stamp this internal row. Catalogs
without an ordinary bare native row, including Reserve-only catalogs, omit it and preserve
Codex's fallback to the task model. The reviewer receives the same multi-agent mode projection
as ordinary native rows.

`autoReviewModel` is the provider-wide reviewer target. A value can be a bare model id of that same
provider (the catalog row is normalized to the `provider/model` slug) or a full public catalog
slug such as `opencode-go/deepseek-v4-flash`. A bare value resolves against that provider's rows
first and then against a bare catalog row, which is how a native model such as `gpt-5.6-terra` is
named, and a bare value that lands outside the provider prints a note naming the row that actually
supplies the reviewer; a value that matches neither is left unresolved. `autoReviewModelOverrides`
keys are exact upstream model ids of that provider, or the provider's published alias for one
(`modelAliases`); either spelling names the same routed row, whose slug carries the upstream id. An
entry wins over the provider-wide value for its model. A provider
stamp wins over the root selector on its own routed rows, and the root selector remains the
fallback for native rows and routed rows without a provider stamp. Removing a provider selector
clears only that provider's stamps; removing the root selector never clears provider stamps.
Model ids that contain a slash may be written raw or in their encoded catalog form; both
spellings resolve to the same routed row. Model keys preserve case.
Selectors are resolved against the final catalog on each sync, independently of one another, and
each fails closed on its own: an unresolved `autoReviewModel` emits a diagnostic and stamps no
provider-wide rows, an unresolved `autoReviewModelOverrides` entry emits a diagnostic and stamps
no per-model override, so a valid provider-wide target remains its fallback. Any selector that does resolve is still applied. Rows without a provider
stamp keep the root selector, or normal upstream auto-review behavior when that is unset. The
canonical `openai` provider does not accept these fields.

Removing the root selector clears root stamps from every row, including native rows stamped by
earlier releases that predate OpenCodex's provenance marker. That cleanup recognizes a legacy
stamp by its shape — one value across the whole catalog that a routed row also carries — so a
genuine per-row value matching that shape is cleared with it, and a catalog that has since
diverged from that shape needs one manual sync. Provider stamps are never touched by root removal.

`PATCH /api/providers?name=<provider>` accepts both fields. Use `null` to clear the scalar or
the whole map; use a map entry of `null` or `""` to remove that model while preserving other
entries. Unrelated provider saves preserve previously configured values.

These fields are available in `config.json`, the provider management API, the Dashboard raw
JSON provider editor, and the **Auto-review model** panel in a provider's **Settings** tab, which
also shows each model's effective reviewer and its source. Native root stamps record the
previous value and restore it on removal when the stamped value has not been changed externally.

### Discovered model display names

Use `modelDisplayNames` when a provider returns machine friendly ids but the Codex model picker
needs shorter labels. The map belongs to one provider, so the same model id can have a different
label under another provider. Add the field to the existing provider row in `config.json` and keep
all other provider settings. The example includes the surrounding required fields for context:

```json
{
  "providers": {
    "xai": {
      "adapter": "openai-chat",
      "baseUrl": "https://api.x.ai/v1",
      "modelDisplayNames": {
        "grok-4.6": "Grok 4.6"
      }
    }
  }
}
```

Supported bare native GPT rows in the local Codex catalog also accept exact labels in
`providers.openai.modelDisplayNames`, for example `"gpt-6-astra": "GPT 6 Astra"`.
Both startup synchronization and local catalog convergence reapply these labels. Removing a label
restores the original native name only when the row's display name still matches the applied
override. A newer external display name is preserved subject to existing native metadata normalization;
for example, Astra (`gpt-6-astra`) still replaces a non-pinned name with its pinned native name.
The label overlay leaves model IDs, metadata (including capabilities), ordering,
routed combo aliases, and account-qualified rows unchanged. `GET /api/models` also exposes these
labels for bare native rows, so client exports and the `ocx opencode` launcher use them.
OpenCode keeps its existing suffix, for example `sol (native)`. Relaunch `ocx opencode` or
refresh the managed integration to update its generated configuration. Without an override,
existing export labels stay unchanged. `/v1/models` and virtual `*-pro` rows are unchanged.

The effective label order is operator `modelDisplayNames`, then provider catalog metadata, then the
normal `provider/model` fallback. The routed selector remains `xai/grok-4.6`, while the upstream
wire model remains `grok-4.6`. Labels are display only. They do not change authentication, adapter
behavior, routing, billing, or upstream request construction. Removing a map entry resets only its
label. For built-in OpenAI API models, use
`providers.openai-apikey.modelDisplayNames`; the label survives catalog refreshes.
A management client can set or reset one label with
`PUT /api/providers/:provider/model-display-names` and a body of
`{ "modelId": "grok-4.6", "displayName": "Grok 4.6" }`; send `displayName: null` to reset it.
Provider `PATCH` does not edit this map. Use this dedicated `PUT` endpoint to change or remove labels.

The dashboard exposes the same durable setting on **Models**. Expand the provider, find a
discovered model, and choose **Name**. The dialog keeps the exact `provider/model` selector visible
while you save a friendly label. Choose **Reset name** to return to provider metadata or the normal
selector fallback. **Name** changes presentation only; the separate alias pencil changes the
short routing alias and is not a display name editor. Native OpenAI and custom model rows keep their
existing controls.

If the change is saved but refreshing fails, the dialog reflects the saved override and keeps
**Retry** available. Retry repeats catalog convergence when the server reported it failed, or
reloads the list when only the list request failed. Reset recovery keeps the reset operation;
it does not restore the old name. Requests have a 60-second deadline covering the write and its
follow-up list refresh. A timeout does not undo a write: use **Retry** to check the current name
before making another change.

Claude Code's `/model` picker (Anthropic-flavor `GET /v1/models`) shows a routed row with an exact label as `<label> (<provider>)`, e.g. `Sonnet 5.5 (anthropic2)` and `Sonnet 5.5 (anthropic2) · 1M`; a row without an entry keeps `<model id> (<provider>)`; when global `fastMode` rewrites a Cursor row to its fast id in the readable style, that row keeps the listed id instead of the configured label. Aliases and catalog metadata do not relabel it; ids and native rows are unchanged.

## Codex catalog and root `config.toml` settings

These settings belong in the root of `$CODEX_HOME/config.toml`, alongside
`approvals_reviewer`; they are not provider fields.

| Field | Type | Meaning |
| --- | --- | --- |
| `auto_review_model` | `string` | Public catalog selector in `provider/model` form, for example `opencode-go/deepseek-v4-flash`. After each catalog merge, OpenCodex resolves it against the final catalog and stamps the trimmed value as `auto_review_model_override` on catalog entries. Boundary whitespace is removed; the selector's slash-delimited components are otherwise unchanged. If the value is absent or blank, existing routed overrides are cleared and normal upstream auto-review selection is preserved. If it is syntactically invalid or absent from the final catalog (including after provider/model removal), OpenCodex fails closed for the override only: it clears the dead override, preserves normal upstream behavior, and emits a diagnostic. Re-adding the provider/model on a later sync allows the configured selector to be stamped again. |

The setting is evaluated after provider discovery, model filtering, native/account-row
projection, and merge precedence, so only a selector present in the catalog produced by
that sync can become an override. Native upstream values are preserved when the setting is
cleared or unresolved. The persisted catalog field is read by Codex for the current turn's
model, which is why a valid configured selector is copied to each applicable entry.
Provider-scoped selectors (above) are applied before this root fallback and win on routed rows.

### Response service-tier authority

Set `providers.<name>.responseTierAuthoritative` to `false` in `config.json` when that
provider's response `service_tier` cannot establish whether Fast was granted. This is an
operator declaration about the entire provider route, independent of `supportsServiceTier` and
`fastWire`. It neither enables Fast nor changes the outgoing `service_tier`.

For example, add this field to an existing gateway provider whose Codex backend has
non-authoritative response metadata:

```json
{ "responseTierAuthoritative": false }
```

**Gateway support is opt-in.** Updating OpenCodex alone does not add this declaration to
existing providers. Without it, an eligible priority request followed by `service_tier: "default"`
retains the legacy `response-declined` interpretation. Configure `false` only when the
route's response metadata is known to be non-authoritative.

For an eligible request serialized as `priority`, both a `default` and a `priority` echo remain
observations. Logs preserve `responseServiceTier` and record
`tierOutcome.responseTierAuthoritative: false`, `fastOutcome: "applied"`, and
`confirmation: "assumed"`, without `response-declined`. Here **applied means the request parameter
was sent**, and **assumed means the actual Fast effect is unconfirmed**. The model tooltip shows
the request and raw response separately with that confirmation. Neither this setting nor these
records prove an acceleration or a billed tier.

Cost estimates use the existing requested-tier fallback instead of treating the raw echo as a
confirmed price tier; pricing rules requiring response confirmation cannot use that echo. Historical records
without an authority flag retain their previous interpretation.

The field accepts only booleans. Omission and explicit `true` retain response-based confirmation
for other destinations, including the official API and undeclared gateways. Canonical
`https://chatgpt.com/backend-api/codex` with `authMode: "forward"` remains automatically
non-authoritative, even if `true` is configured. Gateway names and URLs are never inferred.
If one gateway mixes response contracts, use separate provider entries for those routes and
apply the declaration only to the relevant entry.

### FastWire B1 capability migration

Fast capability and arbitrary Chat caller-tier forwarding are independent after FastWire B1. The
[provider-field definitions](#provider-entries-ocxproviderconfig) above remain the authoritative
contract; existing configurations see these migration deltas:

1. A Chat provider/model declared Fast-capable no longer needs `chatServiceTier: true` for canonical
   Fast. Publication, routing eligibility, and injection still require an eligible policy and a
   compatible FastWire mapping on the final adapter. On classified routes, `fastMode: false` still
   removes canonical Fast. Set `supportsServiceTier: false` or an exact-model `false` when the route
   is not Fast-capable.
2. On an eligible classified route, caller spellings `fast` and `FAST` normalize through
   `fastWire.canonicalToWire.priority`; caller `priority` remains canonical. Configure a verified
   mapping to `fast` only when that is the upstream's canonical value. Unclassified routes retain
   their existing forwarding behavior.
3. Exact-model `true` no longer authorizes foreign Chat tiers such as `flex` or vendor-specific
   values. Those still require `chatServiceTier: true`; otherwise they are removed and recorded as
   dropped caller tiers.

Explicit capability `false` and Responses caller-tier forwarding retain their existing contracts.

### Anthropic Fast (`anthropic-speed`)

The built-in `anthropic` (stored Claude OAuth) and `anthropic-apikey` entries advertise Fast only
for `claude-fable-5-2`, `claude-opus-5-5`, `claude-opus-5`, and `claude-opus-4-8`. Other Claude models
(including Fable 5 and 5.1) are unclassified; the entries have no provider-wide Fast default.

Anthropic Fast is **off by default** because it spends usage credits (subscription) or fast-mode
access (API) at 2x price. Turn it on per provider with the Off/On row on the dashboard Models page,
or set `fastEnabled: true` on the provider. While Fast is off, those models publish no Fast toggle or `--fast` row and the proxy never sends `speed`, even with
a global `fastMode: true`. Claude Code native passthrough still forwards a `speed` field the caller
sends itself (for example Claude Code `/fast`), because that request never reaches the proxy's Fast
policy. Cursor Fast and other providers are unaffected.

When enabled, an eligible `--fast` or Fast selector sends
`speed: "fast"` and adds `fast-mode-2026-02-01` to the existing `anthropic-beta` header. The proxy
preserves OAuth beta values and sends one deduplicated header. `fastMode: false` disables this
injection.

Anthropic's `usage.speed` echo determines the outcome: `fast` confirms Fast, `standard` records a
downgrade, and a missing echo is unconfirmed. Only confirmed Fast usage receives the 2x list-price
estimate (Fable 5.2 $16 input / $80 output; Opus 5.5 $8 input / $40 output; Opus 5 and 4.8 $10 input /
$50 output per million tokens).
If the first fast send is rejected because usage credits are required, an organization disabled Fast,
the model rejects `speed`, or the fast pool is empty, the main adapter dispatch can make one budgeted
standard-speed resend. Generic rate limits and capacity errors keep their usual handling. Subsequent
builds of that request stay at standard speed; a new turn may encounter the refusal again.

Subscription Fast on Pro/Max needs usage credits; Team/Enterprise organizations also need admin
enablement. First-party API Fast is a research preview that requires access. See
[Anthropic Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode) and
[Claude Code Fast mode](https://code.claude.com/docs/en/fast-mode) for access and billing terms.

### Cursor Fast (`cursor-variant`)

Cursor has no `service_tier` field. Its fast product is a different **model variant** —
`claude-opus-5-thinking-high-fast`, a `{id:"fast",value:"true"}` request parameter for
Grok 4.5/4.6, or a flattened `grok-4.7-{effort}-fast` wire id for Grok 4.7 — so the Cursor
entry declares `fastWire.kind: "cursor-variant"` and the request builder resolves the variant
instead of setting a request field.

Only the bases that actually declare a fast variant advertise Fast: `claude-opus-4-7`,
`claude-opus-4-8`, `claude-opus-5`, `claude-opus-5-5`, `claude-opus-5-6`, `grok-4.5`, `grok-4.6`, `grok-4.7`. Every other Cursor row publishes
`supportsServiceTier: false`, so Codex shows no toggle rather than a dead one.

A base whose umbrella row routes thinking upgrades to its **thinking-fast** variant, not to
the plain fast sibling — that sibling is a different product with a shorter effort ladder,
and for `claude-opus-5` its regular family is quarantined upstream.

`fastMode` behaves differently per surface, because only Codex has a Fast toggle of its own:

| Surface | `fastMode: true` |
|---|---|
| Codex | rows stay umbrella rows; the app's Fast toggle selects the variant |
| Claude Code (`?ids=cli`) | lists the fast identity, e.g. `ocx-claude-cursor--claude-opus-5-thinking-fast` |
| OpenAI `/v1/models` | lists `cursor/claude-opus-5-thinking-fast` |
| Claude Desktop (3P) | unchanged — its aliases are hashed from the model name |
| Dashboard `/api/models` | row ids unchanged; they are the enable/disable keys |

Requests are promoted either way: with `fastMode: true`, picking the umbrella id still
resolves to the fast variant, so a client whose saved config predates the switch does not
need to rediscover. Every legacy variant id keeps routing unchanged.
**Resuming an xAI Responses conversation:** If a continuation would send both a previous response ID and instructions, OpenCodex stops it before sending it to xAI. The client receives `previous_response_not_found` (HTTP 400 or a WebSocket error). To continue, resend the complete conversation with the current instructions and without `previous_response_id`. A continuation that only uses the ID is unchanged.

### xAI Priority Processing
The built-in `xai` preset supports Fast on both of its transports, with different scope.
API-key mode targets `https://api.x.ai/v1`; routes resolved to `openai-chat` send
`service_tier: "priority"` through Chat Completions, while model defaults and overrides can
select the `openai-responses` transport instead. `ocx login xai`
instead stores OAuth credentials for the Grok subscription gateway
(`https://cli-chat-proxy.grok.com/v1`; these credentials refresh automatically), where Fast
is classified per model (live-probed 2026-09-13 and 2026-09-23): grok-4.7, grok-4.6, grok-4.5, grok-4.3, grok-4.20-0309-reasoning,
grok-4.20-0309-non-reasoning, grok-build-0.1, and grok-composer-2.5-fast accept
`service_tier: "priority"` over Grok OAuth and echo it, so those rows advertise Fast, accept
`--fast` selectors, and forward a caller-sent tier on either wire. grok-4.20-multi-agent-0309
is excluded: the gateway answers `service_tier: "default"` when sent `priority`, so it stays
unclassified and its caller tier is not forwarded. Unlisted models stay unclassified on both
transports.

On the OAuth gateway, Grok 4.7's Fast works differently. The gateway also lists
`grok-4.7-build-fast`, which is the same model on faster serving hardware, and it measured about 1.6×
faster than `grok-4.7`. Priority processing on `grok-4.7` measured no faster and consumed about 6× the
subscription usage per output token. The Models list therefore shows one Grok 4.7 row. Selecting its
Fast row (`xai/grok-4.7--fast`), sending `service_tier: "priority"`, or turning on Fast mode sends the
request as `grok-4.7-build-fast` without a service tier. Request logs keep the model as `grok-4.7` and
record `grok-4.7-build-fast` as the wire model. API-key mode is unchanged: build-fast is not on xAI's
public API, so Grok 4.7 Fast there still means priority processing. An explicit
`xai/grok-4.7-build-fast` selection from an earlier configuration keeps working.

When no explicit provider `fastWire` is configured, an opencodex API key restricted by
`allowedModels` must permit `xai/grok-4.7-build-fast` (or its bare model id) for OAuth Fast.
Allowing only `xai/grok-4.7` does not authorize this Fast model variant. A key allowing only
the Fast wire model can use it; plain requests or disabled Fast still require `xai/grok-4.7`.
With an explicit provider `fastWire`, permit the actual wire model instead. For example, a
`service-tier` wire keeps `xai/grok-4.7` and requires permission for that model. Provider
restrictions continue to apply.
These rules apply to Responses, Chat Completions, Messages, and routed compaction requests.

xAI charges Priority Processing at 2× the standard token price for input, output, cached, and
reasoning tokens; cache discounts are applied before the multiplier. Cost estimates use that premium
only when xAI's response confirms `service_tier: "priority"`. A missing or unparsed response tier is
not confirmation, and an echoed `default` is a downgrade; all three stay at the standard price.

For `grok-4.6` and `grok-4.7`, the standard rate per 1M tokens is $2.00 input, $0.50 cached input, and $6.00
output. A prompt of at least 200,000 tokens reprices the whole request at $4.00 / $1.00 / $12.00.
xAI has not published how that long-context band combines with Priority Processing. When a
long-context response confirms `priority`, the dashboard therefore shows the published long-context
cost with a `≥` marker and a lower-bound explanation; it never invents a stacked multiplier.

### OpenRouter Fast

The canonical `https://openrouter.ai/api/v1` preset advertises Fast only for these exact
OpenAI-backed model slugs:

- `openai/gpt-5.6-sol`
- `openai/gpt-5.6-terra`
- `openai/gpt-6.1-terra`
- `openai/gpt-5.6-luna`

`anthropic/claude-sonnet-5` and undeclared OpenRouter models remain unclassified. A provider-level
`supportsServiceTier` default is intentionally absent, and a user-set `supportsServiceTier: false`
still disables the exact-model declarations. The registry declarations apply only while the
provider still targets the canonical OpenRouter base URL; a same-named custom destination is not
assumed to share OpenRouter's contract.

Fast sends `service_tier: "priority"`. It does not add or rewrite `provider.only`,
`provider.order`, or `provider.allow_fallbacks`. OpenRouter documents priority endpoints as the
first routing choice, followed by graceful fallback to other endpoints when priority capacity is
unavailable. Billing follows the endpoint actually used, and the response reports the actual
top-level `service_tier`. Pinning tier endpoints and disabling fallback would therefore reduce
availability without improving billing safety.

Request logs use that response echo as the authority. `priority` confirms Fast as applied;
`default` records a downgrade and uses the standard-price estimate; a missing field leaves the
attempt assumed rather than guessing a downgrade. OpenRouter's priority multiplier varies by
upstream and is not bundled here. When priority is confirmed but no exact priority price is known,
the dashboard keeps the standard-price estimate as a documented lower bound and prefixes it with
`≥`; downgraded attempts have no lower-bound marker.

API-key providers may hold a literal key or an environment reference. OAuth providers use the
credential store populated by `ocx login`; subscription-backed Claude Code launch behavior is
configured under [`claudeCode.authMode`](/reference/configuration/server/#claude-code-claudecode).

OrcaRouter exposes both forms explicitly: `orcarouter` is the manual API-key provider and
`orcarouter-oauth` runs browser consent with S256 PKCE, then stores the returned durable API key as
an account credential. The public defaults intentionally split authentication
(`https://www.orcarouter.ai`) from inference (`https://api.orcarouter.ai/v1`). Set
`ORCAROUTER_BASE_URL` before the first account login for a one-origin self-hosted deployment, or use
`ORCAROUTER_AUTH_BASE_URL` and `ORCAROUTER_API_BASE_URL` for separate origins.
For a loopback/private self-hosted endpoint, **before the first login**, create or update
`providers["orcarouter-oauth"]` with `adapter: "openai-chat"`, the intended `baseUrl`,
`authMode: "oauth"`, and an explicit `allowPrivateNetwork: true`. Login preserves that operator
setting and never grants it from a URL override. Without it, destination validation rejects the
local endpoint for inference and model discovery. The OAuth browser callback listener itself
does not require this provider opt-in. See the [OrcaRouter setup example](/guides/api-key-catalog/).

## Provider diagnostic outbound safety

Dashboard connection tests and live model discovery use a bounded GET-only transport. Without an
outbound proxy, opencodex resolves the hostname once and connects only to that validated address.
HTTPS retains the original Host, SNI, and certificate verification; provider config cannot disable
certificate checks.

Direct response downloads pause while local processing is not ready for more data, including
gzip and deflate responses. This pause does not count as provider inactivity; the request's
overall deadline and cancellation still apply.

These operations use the [server's configured outbound fetch](/reference/configuration/server/).
A server SOCKS5 proxy — set with
`config.proxy` or inherited from a SOCKS5 `ALL_PROXY` — uses OpenCodex's built-in tunnel when
`NO_PROXY` does not exempt the target. Scheme-specific `HTTP_PROXY` and
`HTTPS_PROXY` retain Bun's native HTTP(S) handling, while a non-SOCKS `ALL_PROXY` is not a native
HTTP fetch route. URL and literal-address checks still run, but a selected proxy chooses the final
route, DNS answer, and peer, so opencodex cannot pin or verify that peer. This is an explicit
security limitation.

Private/local destinations require `allowPrivateNetwork: true` and, when an outbound proxy is active,
a matching `NO_PROXY` entry. Loopback is added automatically; list each LAN host explicitly because
CIDR entries are not interpreted. The matcher supports exact hosts, domain suffixes, optional ports,
bracketed IPv6, and `*`; for example, list `192.168.1.50` explicitly. Metadata and link-local
destinations stay blocked. Diagnostic
requests reject redirects and report a credential-stripped target. Ordinary provider request redirect
review remains separate from this diagnostic guard.

Two fake-IP DNS accommodations exist for Clash / Surge / Mihomo users, and both apply to DNS
*answers* only — a literal address in the URL is still rejected. The IANA benchmark range
`198.18.0.0/15` (and its IPv4-mapped IPv6 spellings) is accepted whenever an outbound proxy applies
to the host. Mihomo's default IPv6 fake-IP range `fdfe:dcba:9876::/48` is accepted on a stricter
gate: the proxy variable that matches the URL scheme (`HTTPS_PROXY` for
`https:`, `HTTP_PROXY` for `http:`) or a SOCKS5 `ALL_PROXY` must be set (a non-SOCKS `ALL_PROXY` does
not count), the host must not match `NO_PROXY`, and the
request is then bound to that proxy explicitly. Any other ULA, an adjacent prefix, or a fake-IP answer
mixed with a real private answer still requires `allowPrivateNetwork: true`. Provider save-time
validation never applies the IPv6 accommodation.

## Codex account pool

Use **Codex Auth** in the dashboard to add pool accounts and refresh quotas. `config.json` stores non-secret metadata; access and refresh tokens use the hardened credential store. Pool routing separates new/unbound assignment, usage-based proactive switching, and failure recovery. A bound task normally keeps affinity. By default (`pool.cacheAffinity`) `quota` does not rebind it merely because the usage threshold is crossed; that rebind waits until the bound account is exhausted or otherwise cannot serve, and then only onto an account with genuine quota headroom and strictly lower usage. Set `pool.cacheAffinity: false` to restore threshold rebinding of bound tasks, still only onto such a destination. Pause, cooldown, reauthentication, and quota refusals still release a live binding immediately. A transient-failure streak serves the request from another account while keeping the binding, and the task returns once that account serves again; after 10 minutes the binding is released normally. An unbound request has no live account binding. Bindings for requests with a session ID (including normal Codex CLI and App turns and subagents), or session-less requests anchored on their immediate parent, can survive a graceful proxy restart, for up to 24 hours idle, when the final affinity save at shutdown succeeds. Deeper session-less chains and bindings to the Codex App main login stay in memory only and are assigned again after restart; eviction, account removal, re-login, a crash, or an affinity reset can leave a task unbound. A pre-stream 429 or 402, or a 5xx response whose bounded body explicitly reports quota exhaustion, retries once on an eligible alternate account in the same request, even when usage-based proactive switching is off. The ordinary transient-5xx policy runs first, so a wrapped quota response may make up to three sends on the exhausted account before pool rotation. Account changes preserve and replay the conversation context, but provider-side prompt-cache reuse across accounts is not guaranteed and the cache may need to warm again.

On a **401/403**, App login clears that account's process-local affinity and requires reauthentication.
On a **429**, opencodex honors `Retry-After`, starts the account cooldown, clears affinity, and may
rotate the request to another eligible Pool account. These failure transitions remain active with
`autoSwitchThreshold: 0`; that setting disables only usage-based proactive switching.

Pausing an account preserves its quota metadata but excludes it from switching, failover, recovery probes, and manual activation. It also clears that account's thread affinities.
In-flight requests keep captured credentials; later turns are rerouted. If every account is paused, Pool routing fails rather than silently choosing one. **Pause exhausted** refreshes eligible accounts with available credentials and pauses only accounts freshly confirmed at 100%; unknown or failed refreshes remain unchanged.

| Strategy | Behaviour |
| --- | --- |
| `quota` (default) | If no active account exists, choose the lowest-usage eligible account across 5-hour, weekly, and 30-day windows. Otherwise retain an eligible active account below `autoSwitchThreshold`; after it crosses the threshold, an unbound request can move to a lower-usage eligible account. Bound tasks keep cache affinity by default and stay until the account is exhausted (known usage at 100%) or cannot serve (paused, unusable); a move then requires genuine quota headroom and strictly lower usage on the destination, so the task stays put when every account is over the threshold or the only cooler account has unknown usage. Set `pool.cacheAffinity: false` to let a bound task's next request move at the threshold, still only onto such a destination. `0` disables this usage-driven re-evaluation, not failure recovery. |
| `round-robin` | Evenly assign unbound requests across eligible accounts. Rotation is counter-based. A new placement skips accounts at or over their effective `autoSwitchThreshold` (account override or global default, scored like `quota`) while any eligible account is still under it; unknown usage and a threshold of `0` count as under. An operator's manual selection takes the next placement in each quota scope whatever its usage; a successful request on it in that scope spends the selection, and later placements there apply the threshold again. When every eligible account is at or over its threshold, rotation covers all of them. A bound task keeps its account past the threshold and moves only when that account cannot serve (cooldown, quota refusal, failover, pause), and a child of a live conversation starts on the account its parent is using. The shared priority-tier filter evaluates headroom the same way. `accountPoolStickyLimit` (1–100) counts assignments on one pick, not successful upstream responses. |
| `fill-first` | Assign unbound requests to the active account until cooldown, reauthentication, or that account's effective drain threshold (account override or global default); unknown usage does not force a switch. Healthy bound tasks keep affinity. |

Rotation does not protect against provider enforcement; multi-account use may violate provider terms.

### `reset-near-weighted`

This opt-in strategy is available for Codex and Anthropic OAuth pools. For new sessions, after the existing eligibility and priority checks, it looks for accounts with a weekly reset within 24 hours, five-hour usage below 60%, and more than 2% weekly quota remaining. Both measurements must be at most 15 minutes old. The qualifying account with the nearest reset gets weight N−1 and all other eligible accounts get weight 1, so the nearest receives about half of assignments. If no account qualifies, rotation uses equal weights. Healthy bound sessions keep their account.

Codex requires the short quota reading to declare a five-hour window. It applies its usual `round-robin` headroom preference and uses equal weights for independent quota scopes. Anthropic keeps the healthy active account for turns without a session key. Its `quotaWindow` and `autoSwitchThreshold` settings do not change this strategy's fixed cutoffs. Anthropic weights use measurements from the current credential. When a quota refresh only disables monthly extra usage, unchanged plan measurements keep their original observation times. Both pools honor the configured sticky limit and clear accumulated weighted scores when rotation returns to equal weights.

### `anthropicAccountPool` (experimental)

This opt-in pools multiple Anthropic OAuth accounts already stored in `auth.json`. It is off by default and experimental, and Anthropic has not endorsed automated account pooling.
Accounts in the same organization may share quota, and switching accounts does not protect against provider restrictions. See the [Claude Code guide](/guides/claude-code/#claude-oauth-account-pool-experimental) for the subscription and client conditions the pool is meant for.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `anthropicAccountPool.enabled?` | `boolean` | `false` | Enable sticky session affinity and quota-ranked new-session selection. **429 failover is not gated here**: it activates whenever two or more usable accounts are stored, exactly like every other multi-credential provider, and cannot be switched off. |
| `anthropicAccountPool.nativeMessages?` | `boolean` | `true` | Prefer native Claude Messages for eligible direct Anthropic routes when pooling is enabled. Explicit native rollout opt-outs still apply. `false` selects the legacy bridge for pooled requests; pool-off retains explicit rollout behavior. |
| `anthropicAccountPool.autoSwitchThreshold?` | `number` | `80` | Effective usage threshold (overridable per account) in `quotaWindow`. Under `quota`, when the active account reaches its threshold for a new session, choose the lowest known cached usage, preferring accounts still under their own threshold. Under `round-robin`, unbound new-session placement builds its candidate set in tiers — preferring accounts passing both the `weekly` 5-hour and model-exhaustion filters, falling back to window-available accounts if the model filter leaves none, and widening to all eligible accounts only if the window filter also leaves none — then skips accounts at or over their effective threshold within that set while any has headroom (unknown usage and an effective `0` count as headroom), falling back to that set when none does; bound sessions, keyless turns, manual choices, and 429 failover alternates do not move for this threshold. `autoSwitchThreshold: 0` turns off **proactive** usage-based switching and `round-robin` headroom filtering for accounts whose effective threshold is `0` (a positive per-account override still applies; in `weekly`, an effective `0` also skips the 5-hour exhaustion exclusion, while model-exhaustion filtering still applies, and `quota` replacement selection and routing recovery after an eligible 429 still consult `quotaWindow`). |
| `anthropicAccountPool.strategy?` | `"quota" \| "round-robin" \| "fill-first" \| "reset-near-weighted"` | `"quota"` | New-session strategy. `quota` keeps the active account until its usage in `quotaWindow` reaches its effective `autoSwitchThreshold` (default 80) or it cannot serve, then moves to the least-used account, preferring accounts still under their own threshold; unknown usage keeps the active account. `round-robin` rotates unbound new sessions over a tiered candidate set — preferring accounts passing both the `weekly` 5-hour and model-exhaustion filters, falling back to window-available accounts if the model filter leaves none, and widening to all eligible accounts only if the window filter also leaves none — then prefers candidates in that set still under their effective `autoSwitchThreshold` in `quotaWindow` (unknown usage and an effective `0` count as headroom), falling back to that set when none does; bound sessions, keyless turns, one-shot manual choices, and 429 failover alternates keep their existing behavior. `fill-first` evaluates its drain threshold in `quotaWindow`. See [`reset-near-weighted`](/reference/configuration/providers/#reset-near-weighted). |
| `anthropicAccountPool.quotaWindow?` | `"five-hour" \| "weekly" \| "max-utilization"` | `"five-hour"` | The cached provider-reported utilization bar used for usage-aware account selection. `five-hour` keeps the original behavior. `weekly` scores the weekly bar and skips accounts whose 5-hour bar is exhausted while another eligible account remains, but falls back to exhausted candidates when none do. `max-utilization` scores the highest known bar, so it can use 5-hour usage before weekly usage is available; if neither is known, the account follows unknown-usage ordering. Known usage ranks before unknown usage under the opt-in `weekly` and `max-utilization` windows only; an omitted or explicit `five-hour` preserves the legacy ordering. If every eligible account is unknown, selection still returns one in eligible order. After the documented lower-5-hour tie-break, exact ties preserve eligible order. A healthy affinity-bound session is not proactively rebalanced. When `quota` picks a replacement (a new session whose active account reached its threshold or cannot serve, or recovery after an eligible 429), it prefers candidates under their own threshold and ranks them with this window; `fill-first` advances in stable order using this window's threshold and exhaustion rules; `round-robin` evaluates each candidate's effective `autoSwitchThreshold` headroom in this window (and `weekly`'s 5-hour exhaustion check) when placing unbound new sessions, while keeping plain ring order for 429 failover alternates. Cooldown, failover limits, and reauthentication eligibility remain separate local state. Per-account weekly bars come from usage probes or observed response headers. |
| `anthropicAccountPool.stickyLimit?` | `number` | `1` | Successful new-session binds on one account before advancing in `round-robin` or `reset-near-weighted`. Range 1–100. |
| `anthropicAccountPool.routes?` | `{name, match, accounts, fallback?}[]` | — | Ordered model routes for the enabled Anthropic OAuth pool. `match` is a full, case-sensitive model ID glob (`*` and `?`); first match wins. `accounts` contains stored account IDs, not aliases. Eligible accounts are limited to the route for initial selection and 429 retry. Without fallback, an empty route returns a local 401, or 429 with route-scoped `Retry-After` if all its declared accounts are cooling. With `fallback: true`, an all-cooling ordinary pool returns 429 with its earliest usable cooldown, even if a saved route account was removed; the client response never names the route; the proxy log uses `route:#<n>` for the rule’s 1-based position. `fallback: true` widens only when no routed account is eligible; fill-first then uses ordinary pool order. No matching rule retains normal selection; disabling the pool makes saved routes inactive. Invalid rules fail validated writes and prevent routed dispatch until corrected. `null` clears routes through the settings API. Routing profiles check only accounts eligible for the model. One account without a hold prevents a penalty from this check. If every eligible account is in account-wide cooldown, the profile excludes the candidate. If all are held but some have only a model-family limit or a temporary rate pause, the hold can lower the total score only with health samples and a positive health weight. |

Anthropic OAuth vision and web-search helpers match these routes using each helper's own model,
independently of the main request model. Each helper authenticates with its routed account, which
can differ from the globally active account. If a strict helper route has no eligible account, the
helper fails locally before any provider request; it does not silently use an account outside the
route. When the main request works but image description or web search fails, check the helper's
configured model and the accounts eligible for that model's route.

Shared-quota 429s (rejected shared 5h/7d windows) cool the serving account and may recover
on an eligible sibling. Retry-After wins, otherwise the latest valid rejected reset is used,
with a 60-second default when no deadline is usable. A transient rate throttle pauses only
that account's admission, preserves affinity, and permits one short same-account retry plus
at most one sibling detour per request. A headerless 429 permits at most one short retry on
the same account, leaves account health intact, and adds no synthetic Retry-After. These
retries share the physical-send budget and stop on cancellation or committed streamed output.
Default single-account behavior is unchanged. The requested model's shared 5-hour/weekly and
family weekly evidence determine its pool admission. A Fable-only rejection keeps Sonnet
eligible on the same account. Passive Fable evidence ages out after thirty minutes or its
known reset and is revalidated by one serving request at a time. Usage thresholds remain
soft preferences with an all-drained fallback; these controls are not hard usage or billing caps.
Active usage probes preserve absent family windows unless the response authoritatively enumerates limits.
Usage reads prefer recognized `limits` rows over legacy quota buckets. Pro, Max 5x and
Team retain measured five-hour and weekly meters whichever is currently binding. Shared
usage affects admission and cooldown recovery even when inactive. An explicitly null
five-hour bucket creates a meter only when Anthropic marks a finite session meter active.
A model-scoped weekly limit constrains only that model family while active; the all-model
weekly limit applies to every model. Legacy Pro/Max usage buckets remain supported.

[Ultra replaces Max 20x](https://support.claude.com/en/articles/17728952-what-is-the-ultra-plan);
upstream may still identify it as `claude_max_20x` (shown as `max_20x`). Ultra accounts
with no active five-hour limit show weekly usage only. Tier names are display
metadata, including unknown future tiers, and never imply extra quota or API credit.
Reset grants remain optional, explicit actions with their own eligibility and expiry;
a usage read never consumes one. A quota read refused with `access_denied` can also
mean the account's access token expired; a plan rename does not repair credentials.

Affinity is process-local
and size-bounded. Token-refresh credential failures retain the existing reauthentication policy. Classified pre-output account-entitlement/billing 403s clear affinity and cool the account for `Retry-After`, or ten minutes by default, before trying an eligible replacement. Generic or request-level 403s remain terminal; see [Claude account recovery](/guides/claude-code/). If all eligible accounts are cooling, clients receive 429 with
`Retry-After` when known, not an authentication error.

Each request snapshots its eligible roster before sending. Account recovery allows at most
`max(3, min(eligible accounts, 6) - 1)` hops, still limited by the shared request send budget.
Only the default ingress budget expands, to at most three transient sends per account across six
accounts; explicit caller and combo budgets do not expand. Cooldowns still exclude accounts at
selection time, but cannot shorten this request's snapshot. This bound applies to ordinary Responses,
continuations, sidecar turns and native Messages, without enabling proactive pooling.

When every account the request can use is held on spent quota (a shared 5-hour or weekly window,
or the requested model family's weekly window), that 429 is a usage limit rather than a rate limit:
the Responses body carries `error.type` and `error.code` `usage_limit_reached` and, when the
upstream reset of every held account is known, `resets_at` (epoch seconds of the earliest reset).
Codex stops on this answer and shows when to try again instead of retrying until
"exceeded retry limit". The last account's own spent-quota refusal gets the same answer once no
replacement is left. If any held account is only throttled, revalidating a model family, or
refused for entitlement, the answer stays the retryable `rate_limit_exceeded`. Combo targets keep
the rate-limit form so the combo can move to its next target. Native `/v1/messages` keeps
Anthropic's `rate_limit_error` type; its message names the usage limit.

A quota cooldown lifts early once a fresh usage reading (the dashboard Providers page, or
`ocx account list anthropic --quota --refresh`) shows every window the refusal rejected below
100%, whether the cooldown came from `Retry-After` or a window reset. This covers a plan upgrade
or a window that reopened early. A reading taken before the refusal never lifts it, and
entitlement 403 cooldowns wait for their deadline.

Anthropic responses also report the serving account's 5-hour and weekly utilization, and whichever
of those two a given response carries is recorded against that account — each window independently,
on refusals as well as successes. Usage-aware selection therefore works from the accounts you
actually use, without waiting for the dashboard Providers page to poll them. These readings refresh
the existing row rather than replacing it, so the model-scoped weekly bars that only the usage
endpoint reports are preserved until their known reset time passes. Expired measurements become
unknown, including retained standard windows omitted by later headers. A reset-only header cannot
extend an older utilization measurement. Values with no known reset retain their existing behavior;
missing measurements are never replaced with zero usage.

Header observations do not postpone usage probes or clear a failed
probe's unavailable status. After restart, cached Anthropic observations remain available while
the next quota read probes again, because the saved observations do not include the probe clock.

:::caution[Experimental]
Leave this disabled unless you understand Anthropic account policy risk. Prefer manual
`ocx account use anthropic <id>` switching when unsure.
:::

### Anthropic · Pool 2 (`anthropic2`)

`anthropic2` ("Anthropic · Pool 2") is a second builtin Anthropic OAuth provider with its own
account pool. It runs the same Anthropic implementation as `anthropic`: the same login flow, wire
format, native Messages and Responses bridge, and model metadata. Only the accounts and the pool
around them are separate. Choose a pool with the model prefix: `anthropic/claude-sonnet-5` uses the
primary pool and `anthropic2/claude-sonnet-5` uses Pool 2.

Pool 2 stays dormant until you add it. Log in with `ocx login anthropic2` or add **Anthropic · Pool 2**
on the dashboard Providers page. A successful first login creates `providers.anthropic2` with the
marker `"anthropicOAuthInstance": "anthropic2"`. Pool 2 never becomes the default provider: bare
`claude-*` model names, the default model, and Claude Code caller forwarding keep resolving to
`anthropic`. An unmarked `anthropic2` entry you created yourself earlier keeps its custom meaning;
login refuses the name collision and rewrites neither the entry nor your credentials.

Pool 2 reads its pool settings from its own provider entry. The keys, defaults and behavior match
the top-level [`anthropicAccountPool`](#anthropicaccountpool-experimental), and nothing is inherited
from the primary pool. `providers.anthropic.anthropicAccountPool`, or the field on any other provider,
is rejected.

```json
{
  "anthropicAccountPool": { "enabled": true, "strategy": "quota" },
  "providers": {
    "anthropic2": {
      "adapter": "anthropic",
      "authMode": "oauth",
      "baseUrl": "https://api.anthropic.com",
      "anthropicOAuthInstance": "anthropic2",
      "anthropicAccountPool": { "enabled": true, "strategy": "round-robin" }
    }
  }
}
```

The two pools are isolated inside opencodex:

- **Credentials:** Pool 2 accounts are stored under their own `anthropic2` key in the protected
  credential store. A login whose token or verified Anthropic account is already stored in the other
  pool is rejected.
- **Pool settings and runtime state:** selection, session affinity, cooldowns, pauses, model routes
  and per-account thresholds belong to one pool. Route `fallback: true` widens only within the same
  pool.
- **Quota and usage:** usage probes, quota caches and usage attribution are recorded per pool, so an
  account ID that exists in both pools still has two separate records.
- **Reset grants:** Pool 2 keeps its own journal (`anthropic2-reset-grant-ledger.json`) next to the
  primary pool's unchanged journal.
- **Recovery:** a direct `anthropic2/<model>` request never falls back to the primary pool, and a
  Pool 2 rate limit or refusal never cools a primary-pool account. An explicit combo that names both
  pools keeps the targets you declared.

This separation is a routing boundary inside opencodex. It does not change how Anthropic treats your
accounts or the [account policy risk](#anthropicaccountpool-experimental) described above.

Pool 2 accounts are added only through browser OAuth. Unlike `anthropic`, Pool 2 never imports,
adopts or writes back a Claude Code CLI token; this difference is intentional. Pool 2 starts empty,
and a Pool 2 request with no usable Pool 2 account fails with an authentication error instead of
borrowing a primary-pool or Claude Code credential.

Account commands and management APIs take the pool by name: `ocx account pool anthropic2 …`,
`ocx account auto-switch anthropic2 …`, `ocx account routes anthropic2 …`, and
`ocx account anthropic-reset-grants --provider anthropic2`. The pool settings and reset-grant
endpoints accept `provider: "anthropic2"`; omitting it keeps the primary pool.

#### Helper pool selection (`anthropicInstance`)

The web-search and vision helpers accept an optional `anthropicInstance`, in the global
`webSearchSidecar` and `visionSidecar` settings and in the Claude Code overrides
`claudeCode.webSearchSidecar` and `claudeCode.visionSidecar`. The dashboard shows it as a **Pool**
select when the helper backend is Anthropic.

| Value | Behavior |
| --- | --- |
| unset (default) | Follow the pool of the current request: an `anthropic2/<model>` request uses Pool 2 and an `anthropic/<model>` request uses the primary pool. A request from another provider keeps the existing helper discovery, which never selects Pool 2. |
| `"anthropic"` | Always use the primary pool. |
| `"anthropic2"` | Always use Pool 2. |

The field only applies when the helper's backend resolves to Anthropic. Setting it with another
backend is a validation error; because web search defaults to OpenAI, set
`"backend": "anthropic"` as well. A helper model qualified with the other pool, such as
`anthropic/claude-sonnet-5` with `"anthropicInstance": "anthropic2"`, is also rejected. If the chosen
pool has no usable account, the helper fails before sending anything; it does not switch to the other
pool. The main request then continues without that helper. An unset choice is saved as absent, never
as `"anthropic"`.

```json
{
  "webSearchSidecar": { "backend": "anthropic", "anthropicInstance": "anthropic2" }
}
```

:::caution[Downgrading]
Versions without Pool 2 do not understand the `anthropic2` entry. Before installing an older
version, stop the proxy, back up `config.json` and `auth.json`, and remove
`providers.anthropic2` from `config.json`. Primary-pool credentials are never moved or rewritten by
Pool 2. An in-place downgrade with an active Pool 2 is not supported.
:::

### `oauthAccountFailover`

Generic OAuth pools can select an account before dispatch or retry on another eligible account
of the same provider after a 429. Reactive rotation requires a pool of at least two accounts
and remains available even with proactive selection off or a threshold of `0`.
Examples include xAI, Cursor, Kimi, GitHub Copilot, Google Antigravity and Nous.

Proactive selection requires at least two unpaused accounts that do not need reauthentication.
The provider’s `enabled` setting takes precedence over the global one. If neither is set,
proactive selection is off. `pool.kernel` is on unless explicitly set to `false`.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `oauthAccountFailover.enabled?` | `boolean` | `false` | Global **pre-dispatch account preference** for providers without an override. Setting it to `false` does **not** disable 429 rotation. |
| `providers.<name>.oauthAccountFailover.enabled?` | `boolean` | inherits | Per-provider override for the same preference; beats the global setting in either direction. `false` declines the preference for this provider even when the global setting is `true`, and `true` opts this provider in even when the global setting is `false`. Reactive 429 rotation is unaffected either way. |
| `providers.<name>.oauthAccountFailover.sessionAffinity?` | `"conversation" \| "none"` | `"none"` | Opt-in conversation pinning for generic OAuth pools. Requires proactive `enabled: true` (provider or inherited global value). Existing sessions keep their account ahead of the new-session strategy until it becomes unavailable. |
| `providers.<name>.oauthAccountFailover.strategy?` | `"quota" \| "round-robin" \| "fill-first" \| "reset-first" \| "sticky-cache" \| "least-loaded"` (Kiro only) | — | With the kernel on, `sticky-cache` prefers the active account until it becomes ineligible or its quota is exhausted. Kiro's `least-loaded` picks the eligible account with the fewest in-flight requests, using account order for ties. It requires `pool.kernel` and proactive preference; other strategies retain their existing rules. `reset-first` also requires `pool.kernel`: among eligible accounts that are not exhausted, the first attempt (while the proactive preference is on) and a 429 rotation both prefer the account whose quota resets soonest (the weekly window when one is reported, otherwise the 5-hour window), with more headroom breaking ties. Exhausted accounts go last. Without quota evidence, or when a passive provider has evidence for only some accounts, it falls back to headroom order. The Anthropic pool does not accept it. |
| `providers.kiro.oauthAccountFailover.maxConcurrentPerAccount?` | integer 1–100 | unlimited | A process-local per-account queue holds a slot through response completion or cancellation. A full selected account waits at most 250 ms, then returns 503 `account_capacity` with `Retry-After: 1`. The cap does not move the request to another account. |
| `providers.<name>.oauthAccountFailover.autoSwitchThreshold?` | `number` | `80` | Soft usage threshold (integer 0–100) for proactive `fill-first` selection with `pool.kernel` on. When measured usage on the active account reaches the threshold, the pool may choose another eligible account. This sets no hard cap. Explicit `0` disables usage-based switching. Unknown usage counts as below the threshold. |
| `providers.<name>.oauthAccountFailover.stickyLimit?` | `number` | `1` | Successful dispatches retained on one `round-robin` selection, 1–100 (#695). Read only under `pool.kernel` with `strategy: "round-robin"`. |

To decline proactive account steering for one provider whose terms you would rather not test,
while still recovering from a rate limit:

```json
{
  "providers": {
    "cursor": {
      "oauthAccountFailover": { "enabled": false }
    }
  }
}
```

That setting survives logging in, adding an account, and reauthenticating.

Read policy with `GET /api/pool/settings?provider=<id>`. Send the provider and changed fields in the JSON body of `PUT /api/pool/settings`.
For example, `{"provider":"openai","strategy":"round-robin","upstreamFailoverThreshold":3}` sets the Codex strategy and transient failure threshold.
The threshold accepts 0–20 consecutive failures and defaults to 3. Setting it to 0 disables only this threshold.
The sliding failure window can still steer new threads unless `codexFailureWindow` is `false`. HTTP 429 quota rotation is independent of this threshold.

For generic OAuth, use `ocx account pool <provider> --strategy <name> --sticky <n>` or `ocx account auto-switch <provider> threshold <n>`.
A JSON `null` clears `strategy`, `stickyLimit` or `autoSwitchThreshold` independently. When `inert` is true, the kernel stores these fields without applying them.
The `enabled` preference still controls pre-dispatch selection. Only Anthropic pools support `quotaWindow`.

Set `providers.<name>.oauthAccountFailover.sessionAffinity` to `"conversation"` together with
`enabled: true` to keep a conversation on its admitted account. Session identity uses the client
thread marker, session headers, thread header, then `prompt_cache_key`; a shared Desktop cache
cohort is excluded. Bindings are isolated by provider, configuration home and authenticated caller
principal. Unauthenticated local callers share the local scope. No session marker means no binding.

New sessions use the existing strategy (`pool.kernel` still gates round-robin/fill-first).
Existing sessions stay pinned even when another account has more quota. A pause, reauthentication
requirement, family cooldown or incompatible model roster releases the binding; existing bounded
failure recovery binds the admitted replacement. Kiro's concurrency cap still waits or refuses
rather than moving a healthy bound conversation merely to balance load.

In this mode automatic choices, including unkeyed requests and failovers, stay request-local:
the dashboard's selected account remains the operator's selection. Request history still attributes
the serving account. Manual selection, same-account reselection and roster/policy revision changes
invalidate provider bindings, including writes from another process. An ordinary refresh keeps the
same account. Fill-first retains its current account in memory without changing the saved selection.
Bindings expire after 24 hours without admission, are bounded to 2,000 entries process-wide
(including fill-first cursors), and are lost on restart. Set `sessionAffinity: "none"` or disable
proactive preference to release them. Codex and Anthropic retain their own affinity contracts.

The Codex pool and the Anthropic pool are excluded and keep their own rotation; enabling this
changes neither. A provider with a single stored account is a strict no-op, and no cooldown is
recorded for it.

Before dispatch, generic OAuth snapshots the eligible roster. On a 429 the failed account is cooled
using `Retry-After` when present (capped at 15 minutes) or a default backoff, and the request may be
retried on another eligible account from the live roster. The stable rotation ceiling is
`max(3, min(eligibleCount, 6) - 1)` per request; live selection still filters cooldowns, and an account
flagged for reauthentication is never selected. Cooldowns are process-local, so a restart forgets
them.

When at least two accounts are eligible, the ingress-owned default send allowance covers up to three
sends per eligible account, counting at most six accounts, so one request
makes no more than 18 sends however many accounts are enrolled. A single eligible account keeps the existing base allowance of three and
total allowance of four. Explicit caller ceilings and combo scopes keep their existing limits.

Rotation carries the alternate account's **full** credential snapshot, not just its bearer, so a
provider that pairs routing metadata with its token — Antigravity's Cloud Code Assist project id,
for example — cannot end up sending one account's token with another account's metadata.

For primary Antigravity inference through the Google adapter, a 401 refreshes and replays the same account first.
A second 401 or terminal refresh credential failure may switch once to an eligible live sibling. That sibling keeps
the adapter's ordinary transient retries, and every physical send counts toward the request budget. A transient refresh
failure keeps the sanitized authentication error. Paused, reauthentication-required and cooling accounts are skipped.
The failed credential gets a 60-second in-process cooldown while its generation is current.
The same main dispatch may also switch once on a 403 when Google's bounded error normalization
finds a complete structured `VALIDATION_REQUIRED` reason. A complete, bounded 403 that simply refuses
the account (Google's structured `PERMISSION_DENIED`) also moves to the next eligible sibling: the refused
credential gets the same 60-second in-process cooldown, nothing is written to disk, and the request
keeps walking the pool while siblings remain, up to the per-request failover limit. A 403 asking you
to verify the account keeps its own quarantine path, and an incomplete 403, or one Google did not mark `PERMISSION_DENIED` (an empty body, a proxy or WAF error page, an envelope without the status), keeps its original error and cools no account, even when its text says the session or token expired.
A 502, 503 or 504 that survives the same-account transient retries before any output is replayed once
on an eligible sibling; the failing account is cooled for 15 seconds in process, and a pool-wide
outage costs at most two retry ladders per request. This includes a 5xx from the sibling that a 429 or
verify-account hop just switched to. A cooldown already running for an account is never
shortened by a shorter one. A rejected sibling, cancellation or exhausted send budget does not cause
another upstream send.
The fetch-based web-search loop also rotates once on these 403 refusals, using the sibling's
OAuth token and matching Cloud Code Assist project. It accepts only complete, bounded Google error
envelopes with `error.details[].reason === "VALIDATION_REQUIRED"` or a `PERMISSION_DENIED` access denial;
verification wording alone does not authorize rotation, and this path does not persist a
reauthentication mark. Each physical send,
including a 429 retry, consumes the same request budget exactly once. A disabled pool, cancellation,
exhausted budget or unavailable sibling preserves the failure. If sibling request construction or
dispatch fails, the original bounded 403 remains the error; a replay rejected before physical
dispatch returns its unused send allowance.
Continuations, native Responses passthrough, image sidecars, and output already sent
to the client do not use this rotation.

Current scope is the ordinary Responses request paths. Cursor reports rate limits as adapter
events rather than an HTTP status, and the standalone Antigravity image endpoint has its own
request path; neither rotates yet.

:::caution[Experimental]
Rotating across subscription accounts spends a second account's quota and may violate some
providers' terms. If that is not a tradeoff you want, set `enabled: false` globally or for the
provider in question.
:::

### Managed record shapes

`apiKeys[]` entries contain `id`, `name`, generated `key`, and ISO `createdAt` strings. Optional `allowMeteredComboTargets: true` explicitly permits targets marked `metered: true`; omitted or false consent denies them. The environment token never qualifies. Local loopback-only callers can instead use per-combo `allowMeteredTargets: true`; configured-key and linked callers still need key consent. See [Metered fallback consent](/guides/combos/#metered-fallback-consent). Optional `allowedProviders` and `allowedModels` lists limit what the key may reach. Optional `disabled: true` refuses the key like an unknown key, and optional `expiresAt`, an ISO 8601 instant with `Z` or a UTC offset such as `2027-01-31T00:00:00+01:00`, refuses it from that instant on. Optional `budgets` holds at most 32 objects with unique `id` values. Each has a `metric` (`usd`, `tokens` or `requests`), a positive `limit` (a whole number for `tokens` and `requests`), a `period` (`day`, `week`, `month` or `total`), and an optional `provider` and `model` that narrow what it counts. These fields are never repaired on load: an invalid value drops the whole key, so its client is refused instead of gaining access. See [Limit what a shared key may reach and spend](/reference/cli/agents/#limit-what-a-shared-key-may-reach-and-spend).
`codexAccounts[]` entries require `id`, `email`, and `isMain`, with optional `plan`,
`chatgptAccountId`, and privacy-safe `logLabel`. These records are normally dashboard-managed.
An optional `egress` object gives one pool account its own route, with the same `proxy` and `noProxy` values as a provider's [per-provider egress](#per-provider-egress): an account `proxy` replaces the `openai` provider's for that account's requests, hosted web searches, compactions, token refreshes, usage checks, warmups, model discovery and reset-credit calls, and the usage check and warmup after signing in; an omitted `proxy` keeps the provider's, and matching a `noProxy` entry selects a direct connection (account entries are checked before the provider’s). Pool background calls now follow `providers.openai.proxy`, and a per-account `egress` overrides it: a pool account without an `egress` object sends those calls by the `openai` provider's route too. If `config.json` is missing or cannot be read, or a stored account credential is no longer listed in `codexAccounts` (for example, removed while a call was in flight), the call is refused instead of sent without the configured route. The main login has no per-account egress override. For hosted web search it keeps the process-wide route, even when chosen in pool mode, as does a caller-provided login.

### `tokenGuardian` (`OcxTokenGuardianConfig`)

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Global proactive-refresh switch. |
| `tickSeconds?` | `number` | `21600` | Sweep interval (6 hours, minimum 60 seconds). |
| `jitterSeconds?` | `number` | `300` | Random delay before a sweep. |
| `concurrency?` | `number` | `3` | Maximum simultaneous refreshes. |
| `leadSeconds?` | `number` | `900` | Extra refresh lead time beyond one tick. Codex pool accounts instead use a fixed 30 minutes: a sweep refreshes the tokens that expire within that time. |
| `failureBackoffBaseSeconds?` | `number` | `300` | Initial transient-failure backoff. |
| `failureBackoffMaxSeconds?` | `number` | `3600` | Backoff ceiling and permanent-failure delay. |
| `codexWarmupEnabled?` | `boolean` | `false` | Opt into synthetic Codex pool-account validation. |
| `codexWarmupMaxAgeSeconds?` | `number` | `691200` | Revalidate an account after 8 days. |
| `codexWarmupModel?` | `string` | `gpt-6-luna` | Native model used for optional warmup. |

## Fixed provider endpoints

Routing resolves a provider endpoint before the adapter. For most built-ins, the registry endpoint
wins over configured `baseUrl`. Four entry types keep the configured URL:

- override-enabled providers: `ollama`, `vllm`, `lm-studio`, `omlx`, `rapid-mlx`, `litellm`, `qwen-cloud`,
  and `alibaba-token-plan-intl`;
- registry templates filled by the user, such as `azure-openai` and `cloudflare-ai-gateway`;
- promoted fixed API-key presets preserving an older same-named custom destination; and
- providers absent from the registry.

Adapters can adjust the resolved URL afterward. Kiro, for example, follows the imported credential's
API region for canonical `runtime.{region}.kiro.dev`. See [Adapters](/reference/adapters/).

When routing discards `baseUrl`, opencodex logs the registry endpoint and only the configured origin;
a configured path may itself contain a credential. Remove the unused URL or choose the provider entry
matching the intended region. `alibaba-token-plan` is pinned to Beijing, while
`alibaba-token-plan-intl` covers international endpoints.

For a broken `openai-responses` gateway, repair belongs on the provider object:

```json
{
  "providers": {
    "custom-gateway": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example/v1",
      "apiKey": "${GATEWAY_KEY}",
      "responsesItemIdRepair": {
        "reasoning": ["rs_0"],
        "message": ["msg_0"],
        "repairMissingTerminalIds": true
      }
    }
  }
}
```

Placeholder lists are exact matches. Leave the field unset for normal/stateful Responses providers
so passthrough stays byte-for-byte identical.

## Cursor provider (`adapter: "cursor"`)

The Cursor bridge is experimental. After `ocx login cursor`, add or edit `providers.cursor`.

If a proxy cannot carry Cursor's default HTTP/2 stream, set `upstreamHttpVersion` to `"http1.1"`
or its `"h1"` alias.
This switches inference to Cursor's `RunSSE` + `BidiAppend` compatibility transport and uses
HTTP/1.1 for `GetUsableModels` discovery as well. The value requires an HTTPS `baseUrl`. Leave it
unset or use `"auto"` for the existing HTTP/2 behavior. In the dashboard choose
**Providers → Cursor → Settings → Cursor transport**.

Experimental: with `OPENCODEX_CURSOR_HELD_RUN=1` in the proxy's environment, a Grok 4.6 or Grok 4.7
run stays open while the client runs a requested tool, and the tool result is sent back on that same
run. Without it, the next request opens a new run that the model can read as a new user turn. The
held run is used only when the next request answers every pending tool call of the same account,
conversation and model with text. Changing the endpoint, execution permissions, MCP configuration or
client tool catalog starts a fresh run with the current settings. An unmatched result, an HTTP/1.1 transport, a run idle for 10 minutes, or a
run closed because more than 24 are held (oldest first) falls back to replaying the history. The switch is off by default.

Cursor Router's optimization ladder is exposed as separate Codex ids because the picker cannot render
Cursor-specific model parameters:

| Codex model | Cursor Router mode |
| --- | --- |
| `cursor/auto` | Team/account default |
| `cursor/auto-cost` | Cost |
| `cursor/auto-balance` | Balance |
| `cursor/auto-intelligence` | Intelligence |

Explicit variants send Cursor's `default` model with its `optimization` parameter, preserving the
selection on every request. They remain available when live discovery omits `default`.

### Vision

Native Cursor vision uses `SelectedImage` (JPEG soft-cap + `blobIdWithData`) for models that can
see images natively — Claude, Gemini, GPT, Kimi, and Grok among them — using active-turn `data:`
images only. Earlier-turn images replay as `[image attached]` text markers; remote or undecodable
images become omission markers. Auto, the Composer family, and GLM (`glm-5.2`, `glm-5.3`) stay on
the curated `noVisionModels` list and use the vision describe sidecar instead.

Cursor server-driven local tools are disabled by default. Codex continues using its own tools such as
`apply_patch` and `exec_command` with its own approval and sandbox policy:

- `"off"` (default) rejects Cursor-native `read`, `write`, `delete`, `ls`, `grep`, `shell`, and
  `fetch` execution.
- `"on"` opts into trusted-local execution and bypasses Codex approval/sandbox semantics,
  except foreground native shell execution, which remains unavailable.
- `"codex-sandbox"` is retained for compatibility but fails closed like `"off"`; request prose is
  not trustworthy sandbox attestation.

```json
{
  "providers": {
    "cursor": {
      "adapter": "cursor",
      "baseUrl": "https://api2.cursor.sh",
      "authMode": "oauth",
      "defaultModel": "auto",
      "nativeLocalExec": "off"
    }
  }
}
```

Set `nativeLocalExec` on `providers.cursor`, not at the top level. In the dashboard use **Providers
→ Cursor → Edit JSON**, save, then restart. Legacy `unsafeAllowNativeLocalExec: true` equals
`nativeLocalExec: "on"` only when `nativeLocalExec` is unset. MCP, screen recording, and computer use
are controlled separately by `mcpServers` and `desktopExecutor`.

For an enabled native `grep` directory search, `glob` filters file names: `*.ts` matches at any
depth, while `src/**/*.ts` matches paths relative to the selected search directory (`./` is optional). Use `/` for
pattern separators on every platform. Character classes and brace alternatives are supported;
Bun 1.5.0 also supports extglobs such as `**/!(*.test).ts` and ranges such as `part-{1..3}.ts`.
These filters do not change the selected directory or enable native execution.

Foreground `shellArgs` and `shellStreamArgs` requests are rejected before process creation on
Windows, macOS, and Linux, including with `nativeLocalExec: "on"`. They require a kernel-backed
descendant owner that this implementation does not provide; use the client's shell tool instead.
The streaming form still returns start, aborted exit, a typed failure, and stream close so the
Cursor turn can finish. It collects no stdout/stderr and has no active output-byte allowance.
This restriction does not change background shell execution or the other explicit executor opt-ins.

Each `mcpServers.<name>` accepts either `command` (stdio) or `url` (Streamable HTTP). Stdio also
accepts `args`, `env`, and `cwd`; HTTP accepts `headers`. Both support `enabled` (default true) and
`toolPrefix`. `desktopExecutor` accepts `computerUseCommand`, `recordScreenCommand`, `cwd`, `env`,
and `timeoutMs` (default `30000`). Commands run through `sh -c`, read one JSON request from stdin,
and must write one JSON result to stdout.

:::caution[Security]
The default loopback bind admits any local process without auth, including other users on a
multi-user host. Leave local exec off unless every data-plane caller is trusted and you deliberately
accept bypassing Codex approval and sandbox semantics.
:::

## Zed provider (`adapter: "zed"`)

The Zed Hosted AI bridge is experimental and login-only. Run `ocx login zed` before using it; the
login stores the Zed account identity with its native-app access token in the normal OAuth store.

```json
{
  "providers": {
    "zed": {
      "adapter": "zed",
      "baseUrl": "https://cloud.zed.dev",
      "authMode": "oauth",
      "defaultModel": "auto"
    }
  }
}
```

The bridge obtains a short-lived hosted-inference token and sends `POST /completions`. The live
`/models` roster is used for account-specific picker metadata only: arbitrary model ids remain
forwardable, with the backend family inferred from the live provider field or model name.

:::caution[Unofficial — use at your own risk]
Zed does not provide or endorse this integration, and it may be outside Zed's terms of service.
Zed may limit or suspend an account that uses it. The provider is never enabled by default.
:::

## OpenRouter provider routing

OpenRouter can serve one model through several inference providers. `openRouterRouting` keeps requests on preferred providers; `modelOpenRouterRouting` replaces it for exact model ids. This is useful for prompt-cache affinity because cache support, retention, hit rates, and pricing vary by inference provider.

The OpenRouter preset forwards the caller's `prompt_cache_key` to the canonical Chat Completions endpoint by default so OpenRouter can use it for [sticky routing](https://openrouter.ai/docs/guides/best-practices/prompt-caching#provider-sticky-routing) across turns. Set `providers.openrouter.promptCacheKey` to `false` to opt out.

Provider names are OpenRouter slugs. `allowFallbacks: false` fails closed; `true` allows another
eligible provider after the ordered list. `only` is always an allowlist.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "openRouterRouting": {
        "order": ["deepseek"],
        "allowFallbacks": false
      },
      "modelOpenRouterRouting": {
        "anthropic/claude-sonnet-5": {
          "only": ["anthropic"],
          "allowFallbacks": false
        }
      }
    }
  }
}
```

## Vercel AI Gateway provider routing

Vercel AI Gateway can route a model across multiple underlying inference providers. `vercelGatewayRouting` configures provider-wide preferences; `modelVercelGatewayRouting` replaces it for exact model IDs. Leaving both unset makes `resolveVercelGatewayRouting()` return `undefined`, so Chat request builders omit the `provider` field and Vercel AI Gateway retains its default dynamic routing behavior.

- `order`: Vercel AI Gateway upstream provider slugs in priority order.
- `only`: explicit allowlist restricting eligible Vercel AI Gateway upstream providers.
- `sort`: automatically sort eligible providers by `"cost"` (lowest cost), `"ttft"` (time to first token), or `"tps"` (tokens per second).

```json
{
  "providers": {
    "vercel-ai-gateway": {
      "adapter": "openai-chat",
      "baseUrl": "https://ai-gateway.vercel.sh/v1",
      "apiKey": "${VERCEL_AI_GATEWAY_KEY}",
      "vercelGatewayRouting": {
        "sort": "ttft"
      },
      "modelVercelGatewayRouting": {
        "zai/glm-5.2": {
          "only": ["novita", "deepinfra"],
          "order": ["novita", "deepinfra"]
        }
      }
    }
  }
}
```

Model keys are Vercel public model selectors without the outer OpenCodex provider prefix. Selecting
`vercel-ai-gateway/zai-glm-5.2` restores native `zai/glm-5.2` before applying the model rule. The
same mapping applies to a native `vercel/<model-id>` selector: use the encoded
`vercel-ai-gateway/vercel-<model-id>` selector in OpenCodex and keep `vercel/<model-id>` as the
model key.

## Storing keys in the OS keychain

API keys and credential references can be stored in the OS credential store (macOS Keychain, Windows Credential Manager, Linux Secret Service) instead of `config.json`. See [Storing keys in the OS keychain](/reference/configuration/keychain/) for details on migration commands, storage rules, and headless-service caveats.

## Static model allowlists

The `zhipu-bigmodel-responses` preset seeds `glm-5.4`, `glm-5.3`, `glm-5.3-flash` and `glm-5-turbo` with
`liveModels: false` for `https://open.bigmodel.cn/api/v1`. Its static roster and
per-model context, effort, and summary metadata come from the
[BigModel Responses guide](/guides/api-key-catalog/#bigmodel-coding-plan-over-responses).
The official local `models.json` example does not establish a live `/models` API.

With `liveModels: false`, an empty or omitted `models` list seeds the configured `defaultModel`
first, followed by `retainModels`; duplicate ids are removed while preserving first occurrence.
A nonempty explicit `models` list instead seeds `models` followed by `retainModels`, without
implicitly adding a different `defaultModel`. That default can still be listed explicitly in
`models` or `retainModels`. If none of these fields supplies an id, the static seed is empty.
This is seed order, not a promise of final picker order. `selectedModels`, `disabledModels` and
provider-disabled policy still apply. `authMode: "forward"` keeps its separate branch and does
not use this routed static seed. These rules do not change live-discovery failure fallback.

Live discovery rejects more than 4 MiB or 2,000 raw model rows before caching;
built-in presets may use lower limits and filter to chat-eligible rows. Oversized or malformed results
follow stale/configured fallback. A valid zero-eligible result remains authoritative and is not
silently replaced or truncated.

Use `selectedModels` when discovery should still run but only selected ids should appear in Codex and
`/v1/models`. The dashboard retains the full discovered list for later allowlist changes.

Use `retainModels` for the opposite problem: a provider whose `/models` endpoint omits an id that is
still callable (a private deployment, a preview id, an OpenAI-compatible gateway with a partial
listing). Listed ids are kept in the routed catalog with the same context and effort hints as
`models`, and they survive `liveModels: false` too. `selectedModels` still narrows what is visible,
so an id must be in both lists when an allowlist is active. Retaining an id does not make the
upstream accept it; a wrong id fails at request time with the upstream error. From the CLI:
`ocx provider edit <name> --retain-models gemini-3.7-flash,other-id` (`-` clears).

Preview GPT-5.6 fallback entries use the same mechanism. The OpenAI API-key preset seeds base and Pro
ids with context `1050000` and max input `922000`; OpenRouter seeds `openai/gpt-5.6-sol`,
`openai/gpt-5.6-terra`, and `openai/gpt-5.6-luna` with context `1050000`. Native Pool/Direct
windows follow the [reserved OpenAI provider policy](#reserved-openai-providers). The synced
catalog advertises `max` while keeping `xhigh` distinct.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "liveModels": false,
      "models": ["deepseek/deepseek-v4-flash", "qwen/qwen3-coder-plus"]
    }
  }
}
```

## Complete example

```json
{
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward"
    },
    "anthropic": {
      "adapter": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "authMode": "oauth",
      "defaultModel": "claude-sonnet-4-6"
    },
    "ollama-cloud": {
      "baseUrl": "https://ollama.com/v1",
      "apiKey": "${OLLAMA_API_KEY}",
      "defaultModel": "glm-5.2",
      "noVisionModels": ["glm-5.2", "glm-5.3", "gpt-oss", "qwen3-coder", "deepseek-v4-flash"]
    }
  },
  "subagentModels": ["anthropic/claude-opus-5", "ollama-cloud/glm-5.2"],
  "disabledModels": [],
  "websockets": false,
  "webSearchSidecar": {
    "maxSearchesPerTurn": 3,
    "routedModelStallTimeoutMs": 200000,
    "timeoutMs": 60000
  },
  "visionSidecar": { "enabled": true }
}
```

## OpenCode Go Responses compatibility

On non-forward requests whose resolved endpoint is `https://opencode.ai/zen/go/v1/responses`, OpenCodex moves
Codex's `additional_tools` input declarations into top-level `tools` after tool and namespace
normalization. Supported hosted tools are preserved until model-specific filtering; malformed
wrappers remain unchanged. This does not discard ciphertext or unknown agent-message content.
The check uses the final URL, so endpoint-inclusive base URLs and split `baseUrl`/`responsesPath`
configurations receive the same behavior. A custom path resolving elsewhere does not.

The canonical `opencode-go` preset defaults to `statelessResponses: true`: requests use explicit
history with `store: false`, without `previous_response_id`, `conversation`, `background`,
`metadata`, or stored `prompt` references. This avoids Go's rejection of reasoning ciphertext
combined with `previous_response_id`. The continuation cache records reasoning in the same
representation returned to the client, including the visible content-to-summary rewrite, so
echoing full history with `previous_response_id` does not duplicate that history. Hidden-summary
requests and opaque reasoning blobs retain their existing representation. Cache hits can also
supply earlier history for delta continuations;
after a cache miss, the proxy returns `previous_response_not_found` before upstream dispatch so the
client can resend the complete conversation without `previous_response_id`. Stateless
repair labels orphan results and missing tool results; it cannot reconstruct lost history or
prove whether a missing tool execution succeeded.

An explicit `statelessResponses: false` is preserved. Existing canonical preset configurations
receive the default only when the setting is absent; custom renamed entries keep their configured
value and do not acquire this default by destination matching. Chat model routes keep their
existing protocol. The stateless flag does not force Responses streaming into JSON.

## OpenCode Go session affinity

Every request opencodex routes to an OpenCode Go destination carries an `x-opencode-session` header.
The upstream began rejecting requests without it on 2026-09-06, so the header is not an optimization.

The value depends on what the request already knows about itself:

- An operator-configured `x-opencode-session` on the provider is preserved exactly as written.
- A request that carries conversation identity — Codex thread headers, a Claude `metadata.user_id`,
  a `session_id`, or an inbound `x-opencode-session` — is hashed into a stable per-conversation value,
  so every turn of one conversation reaches Go under the same session.
- A request with no identity at all, such as a model-availability probe or a first request before any
  conversation metadata exists, receives a value allocated once for that request. It is isolated from
  other requests rather than shared, and it survives the places opencodex rebuilds the request: the
  translation to the internal Responses shape, compaction, combo children, and the policy-fallback
  retry that hands the turn to the next candidate.

Non-Go destinations are unaffected: opencodex never derives or adds the session header for them. A
header an operator configured on such a provider is still sent, because opencodex leaves that
configuration alone.

## OpenCode Go reasoning efforts

Go catalog rows preserve their configured reasoning efforts exactly, including during catalog sync. OpenCodex does not append synthetic `max` or `ultra` choices to these rows. Use `modelReasoningEfforts` and `modelDefaultReasoningEfforts` for each model's accepted upstream values. Key these per-provider maps by upstream model ID, not the routed `opencode-go/<model-id>` catalog slug. For example, a configured `["high", "max"]` list remains exactly those two choices; a configured `["high", "xhigh"]` list does not gain `max`. See the [OpenCode Go model list](https://opencode.ai/docs/go/#models) for the current roster. A configured subset can exclude the lower tiers. Other providers retain their existing behavior. For `deepseek-v4-pro` on `opencode-go`, OpenCodex advertises Go's `["high", "max"]` ladder and maps `low`, `medium`, and `xhigh` requests to `high` (`max` stays `max`); the model is natively text-only (`["text"]`) and relies on the vision sidecar for image attachments when the sidecar is enabled.

For a native-first picker, include native ids in `modelPickerOrder` followed by the
routed ids. This orders the complete picker while preserving OpenCodex's separate natural-priority
guidance calculation. Native Codex's advertised rows follow picker priority and may change;
exact-name override eligibility is not limited to that advertisement. Routed-only orders keep
their previous behavior. See the
[ordering migration note](/guides/model-ordering/#migration-note-native-ids-in-existing-orders).
`modelDisplayNames` on a provider controls readable labels without changing wire ids.

## Reasoning-effort rejection diagnostics

See the [reasoning-effort diagnostic limits](/guides/providers/#reasoning-effort-rejection-diagnostics) before relying on automatic effort repair or learned effort support.

## Routed agent messages

With the [`openai-responses` adapter](/reference/adapters/#openai-responses), Codex
`agent_message` items containing nonempty arrays of supported parts (`input_text`, `input_image`
or `input_file`) become user messages when `authMode` is not `"forward"` (for example, `"key"`).
Providers using `authMode: "forward"` retain these items unchanged.
`agent_message` is private to the ChatGPT Codex backend, and the routed destinations
reported so far answer the whole request with
`422 unknown item type "agent_message"`; Codex replays sub-agent history on every
subsequent turn, so the thread keeps failing until the item is converted.
Author and recipient remain explicit text metadata, and the content parts are preserved.
For HTTPS `api.x.ai`, `us.api.x.ai` and `cli-chat-proxy.grok.com` on the standard port, non-forward
Responses dispatch also accepts a nonblank string child result and turns it into one
`input_text` part. The original string, including leading/trailing whitespace and newlines,
is preserved. Other destinations keep string-valued agent messages unchanged. Empty or
whitespace-only strings remain unchanged, as do empty content arrays and arrays that mix in
encrypted or unknown parts. A nonempty array whose parts all use a supported type is converted
as sent, even when a part lacks its expected field.
Encrypted and unknown content is not normalized; native encrypted tasks still require the
separate opt-in [task recovery](/reference/configuration/agents/#encrypted-v2-task-recovery).

With task recovery enabled, replayed `NEW_TASK`, `MESSAGE`, `FOLLOWUP_TASK`, and `FINAL_ANSWER`
items reuse a cached assignment only after validating the caller and matching the parent-thread
scope. Replay restoration does not make a new recovery request or extend cache expiry. Expired or
unseen ciphertext is not replaced. Fresh encrypted `NEW_TASK`, `MESSAGE`, `FOLLOWUP_TASK`, and
`FINAL_ANSWER` items use the same opt-in recovery path, including native-parent `send_message`
delivery. Message type, sender, recipient, parent scope and caller credentials remain part of
validation or cache identity. A `FINAL_ANSWER` without a `Task name` line has no header address to
cross-check, but its recipient still scopes the cache.

When a request contains several agent messages, cached replay restoration checks each
message independently. The cache separates message type, sender, recipient and ciphertext
within the admitted caller/account and parent scope. Fresh recovery only handles the
current tail message (ignoring trailing `compaction_trigger` or `additional_tools` metadata).
It does not batch-recover unseen historical messages; those remain unchanged. A cache miss
or expiry does not extend the history-recovery contract.

Sender and recipient on routed Responses are context for the receiving model, not a new
machine-readable routing protocol. Tool routing continues to use the existing collaboration
contracts.

### Per-model capability declarations

`modelCapabilities` stores explicit declarations keyed by exact upstream model ID. IDs preserve case and must not contain surrounding whitespace. Each entry may contain `inputModalities` (`text`, `image`, `audio`, `video`), `contextTier` (`default`, `long_context`), `video.processing` (`static`, `agentic`), `deepseekImageFiles` (`boolean`; see [DeepSeek image bytes](#deepseek-tokens-versus-image-bytes)), `mistralMaxImages` (integer 1–1000; see [Mistral images per request](#mistral-images-per-request)), `maxImagesPerRequest` (integer 1–1000; see [Chat providers: image limits and detail](#mistral-images-per-request)), `toolCalling` (`boolean`; `false` marks a Chat model without a tool-call parser), and `responsesCustomTools` (`boolean`). These are operator declarations, not proof of provider support. `video` in `inputModalities` lets the translated Chat route send that model the Chat `video_url` part; without it a video is refused before send (see [video input](/reference/adapters/#video-input-on-translated-routes)). Context-tier and `video.processing` fields currently record intent only and do not activate upstream behavior or increase catalog windows. `responsesCustomTools` overrides `supportsResponsesCustomTools` for that exact final wire model; an absent model value inherits the provider value (an operator setting or the registry default, such as `false` for xAI and OpenGateway), and when neither is set native Responses custom tools are preserved.

The raw provider editor and provider API expose this map. POST/PUT replace an explicitly supplied map and reject null entries. PATCH merges individual axes; null clears a map, model, axis or video processing value, while `{}` makes no change. Omitted provider overwrites preserve the existing map. Malformed hand-edited files retain valid independent axes and treat malformed explicit input modalities as text-only, with a diagnostic.

`modelCapabilityProbes` is written by the [capability probe](/reference/management-api/#capability-probe), not by hand. Keyed by model ID, each entry records `probedAt` (ISO 8601 UTC) and `inputModalities: true` and/or `reasoningEfforts: true` for the declarations (`modelCapabilities.<id>.inputModalities`, `modelReasoningEfforts.<id>`) that came from a live probe. A manual edit of that declaration through the dashboard or management API removes its label, a label is removed when its declaration is gone, and the field is absent when empty. A malformed value is dropped at load with a warning.

An explicit `modelCapabilities.<id>.inputModalities` now takes precedence over legacy modality hints for that exact routed model. A text-only declaration uses the existing vision sidecar to replace images with descriptions; if no sidecar is available, the request receives an explicit omission marker before dispatch. Native Chat image requests divert through this path. The catalog can still advertise image attachment support because the proxy provides the description step. Context-tier and video processing declarations remain inert pending their transport support.

An input-modality declaration on a **custom model row** — the Input modalities checkboxes in the Models tab, or `inputModalities` on `customModels[]` — also takes precedence over the provider's legacy vision hints (`noVisionModels`, `modelInputModalities`) for that exact provider and model id. Declare `text, image` on a custom row and images reach that model even when the provider row lists it as text-only; declare only `text` and it is routed through the vision sidecar. This is the same precedence the catalog already applied, so the advertised row and the request now agree. `modelCapabilities` stays above it, because that is the dedicated per-model capability axis — including the write made by `ocx provider edit <provider> --model <id> --text-only`. A custom row that leaves the modalities blank inherits the provider row instead of claiming text-only. Every consumer that answers "can this model take an image" applies one rule to the declaration: image is absent from the list. A row declaring only `audio` or `video` therefore counts as image-incapable, rather than being treated as a text model by one predicate and an image target by the other.

### Prompt-length pricing

In **Models → Price**, keep four base rates and choose a prompt-length mode:

- **Automatic** keeps the catalog context rules. It is also the behavior of existing four-rate overrides without a policy.
- **Flat rate** uses the base rates at every prompt length, disabling catalog context adjustments.
- **Custom threshold** selects four absolute alternative rates using `>` or `≥` and one token threshold. The custom policy replaces the catalog context rule on both sides of the threshold.

All prompt tokens count, including cache reads and writes, before billable-input subtraction.
Output does not count toward the threshold. Once crossed, the alternative rates apply to the
entire request, including output, not only the excess tokens. Custom rates are standard-speed
rates: an applicable Fast/Priority premium applies once after the rates are selected and follows
the catalog's relation between Priority and long-context pricing for that model. A confirmed
Priority request shows the custom estimate as a lower bound only when the catalog declares that
relation as `lower-bound`, as for xAI Grok, which publishes no combined rate. A model with no
catalog context rule applies any Priority multiplier once. These settings control estimates; they
do not change provider billing.
**Reset to automatic** deletes the entire override and restores catalog prices and rules. Saving or
editing the config updates live estimates and historical totals.

For example, a Haiku 5.5 override with alternative rates strictly above 100,000 prompt tokens:

```json
{
  "modelCosts": {
    "claude-haiku-5-5": {
      "input": 0.10,
      "output": 0.50,
      "cacheRead": 0.01,
      "cacheWrite": 0.125,
      "promptLengthPricing": {
        "mode": "custom",
        "thresholdTokens": 100000,
        "comparison": "gt",
        "rates": { "input": 0.50, "output": 2.50, "cacheRead": 0.05, "cacheWrite": 0.625 }
      }
    }
  }
}
```

This is an example of user-defined prices, not an official Haiku price list.
Any positive safe-integer threshold, including `272000`, is supported; use `"gte"` for inclusive
comparison. All four alternative rates are required and follow the base-rate limits, including zero.
The other policy is `{ "mode": "flat" }`. Omit `promptLengthPricing` to retain automatic context
rules with your base prices; an explicit `{ "mode": "automatic" }` is accepted and means the same,
and saves from the dashboard or API store it as an absent field.

Legacy `openai-multi` model price overrides retain valid prompt-length policies when startup
migrates them to `openai`, including overrides keyed by `openai-multi/<model>`.

### Renamed API-key presets

A provider saved under another name, such as `CommandCode`, inherits missing reasoning-effort metadata when its adapter and fixed API-key endpoint match a registry preset. Your explicit per-model lists, including `[]`, remain authoritative. An omitted provider-wide list inherits the preset default; an explicit list remains unchanged. This does not match OAuth, unrelated endpoints, or templated/custom endpoint presets.

### Azure model-validation output budgets

Some Azure Responses deployments reject Claude Code's tiny model-switch validation budget.
If your deployment reports that `max_output_tokens` is below its minimum, configure
`minMaxOutputTokens` on that Azure provider to the minimum your endpoint requires (for
example, `16` for an endpoint that reports that minimum). This is opt-in: it raises every
smaller positive integer budget on that provider, not just validation requests. Larger
budgets are preserved, and other adapters do not apply this setting in this change.
Spend admission reserves the effective output budget before dispatch, including each Combo
target's prepaid send. A configured spend ceiling can therefore reject a request whose
raised output allowance would exceed that ceiling.

```json
{
  "providers": {
    "azure": {
      "adapter": "azure-openai",
      "baseUrl": "https://YOUR_RESOURCE.openai.azure.com/openai/v1",
      "apiKey": "${AZURE_OPENAI_API_KEY}",
      "minMaxOutputTokens": 16
    }
  }
}
```

### Native Chat thinking replay

Native `/v1/chat/completions` preserves supplied `reasoning_content` and can restore omitted text from JSON or SSE tool calls. Send the same `thread-id`, `session_id`, or `session-id` header and use the same provider, endpoint, model and credential.
Keep the original reasoning in assistant history when possible. A placeholder cannot recover lost text.

The process-local cache holds up to 512 calls and 4 MiB of UTF-8 text. Parallel calls in the same scope share identical text. The proxy skips serialized scope and call ID pairs over 4 KiB. Entries expire after one idle hour or six hours from insertion.

Native and translated Chat requests each allow 4 MiB of cached reasoning after JSON escaping. A turn that exceeds the remaining allowance gets the same placeholder or omission as a cache miss after restart, expiry, eviction or a missing conversation header. Smaller turns can still fit. Caller-supplied reasoning is exempt.

When `preserveReasoningContentModels` is unset, DeepSeek Flash/Pro model names are recognized
across versions, including `deepseek-v4.1-flash`, namespaced ids and gateway suffixes. Explicit
lists remain authoritative: `preserveReasoningContentModels: []` disables automatic repair,
while `requiresReasoningPlaceholderModels: []` disables placeholders and still allows cached
original reasoning. Other model families require the preserve declaration.
Tool-enabled DeepSeek requests also require reasoning on earlier assistant answers without tool
calls. The configured placeholder fills these omissions; no original reasoning can be recovered
from the tool-call cache for those turns. Preserve their supplied reasoning for full fidelity.

## Auto-pause permanently refused accounts

See [Account auto-pause](/reference/configuration/account-auto-pause/) for configuration, qualifying refusals, and recovery.

For a custom Ark Kimi Responses provider, set `arkKimiResponsesModels` to an array of exact upstream model or endpoint IDs that reject encrypted-output includes and orphan reasoning replay. It is unset by default; use the upstream ID, not the display alias.

NanoGPT reasoning models with a known positive output limit no greater than half their effective context window reserve that output limit from the effective context shown to Codex. This leaves room for reasoning and can make the effective input context smaller than the advertised window.
