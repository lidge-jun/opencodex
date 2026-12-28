---
title: Protocol paths
description: How a request on the Responses, Chat Completions, or Messages API reaches a provider, how to preview and trace that path, and the staged switches that change it.
---

opencodex serves three client APIs: **Responses** (`/v1/responses`), **Chat Completions**
(`/v1/chat/completions`), and **Messages** (`/v1/messages`). Each provider receives one upstream
wire, decided by its adapter. When the client API and the upstream wire differ, the request is
converted on the way in and the answer is converted on the way back. This page explains how that
path is named, how to see it before and after a request, and which settings change it.

The settings on this page are off by default except `antigravityDirect`, which is on, and the two managed-Messages switches on a recognized Anthropic instance whose account pool is enabled. `antigravityDirect` enables the direct Antigravity path when applicable, and a pooled instance derives `managedMessagesNative` and `managedMessagesNativeOAuth` unless its `anthropicAccountPool.nativeMessages` is `false`. Every other switch requires explicit activation, and an explicit rollout `false` disables either pooled default.

## Delivery modes

A path is a list of hops from the client API to the upstream wire. The hops are the three API
names, `ir` (opencodex's adapter-neutral request and event form), and `responses-internal`
(Responses JSON or SSE produced only as an internal bridge, never seen by a client).

| Mode | Meaning | Example request path |
| --- | --- | --- |
| `native` | Same API at both ends; the client's body is what the provider receives | `chat > chat` |
| `translated` | Converted once, through the target wire's codec or the IR | `chat > responses`, `responses > ir > messages` |
| `legacy-bridge` | Converted through the internal Responses form first | `chat > responses-internal > ir > messages` |
| `blocked` | Refused before anything was sent | none |

`native` describes how a request travels. It is not a compatibility verdict: a native path can
still meet a provider that rejects a field, and the Compatibility Lab's verified results are a
separate thing.

With every switch off, an eligible single-provider route takes these paths:

| Client API → upstream | Path |
| --- | --- |
| Responses → Responses | native |
| Responses → Chat or Messages | translated through the IR |
| Chat → Chat | native (JSON when the client sends `stream: false`) |
| Chat → Responses, Messages → Responses | translated through the Responses codec |
| Chat → Messages, Messages → Chat | legacy bridge |
| Messages → Messages | native only when the caller forwards its own Anthropic credential; legacy bridge for a key opencodex manages |

Combos, routing policies, and synthetic effort or fast model rows take the legacy bridge from Chat
and Messages unless a switch below says otherwise.

## Feature effects

Some request features cannot survive every conversion. For example, the Chat fields `n`,
`logprobs`, `logit_bias`, `seed`, `audio`, and `prediction` have no place in a Responses body, and
the Messages `top_k` field is dropped on the way to Responses. opencodex records each such effect as
`passthrough`, `translated`, `degraded`, or `unsupported` (shown as *Dropped* in the dashboard).
These are declared from the converters' code; they are not measured results.

## Preview a path

A preview is computed from your configuration alone. It sends nothing to any provider, does not
advance combo rotation, and is not logged.

- Dashboard: **API** page, **Request path preview**.
- CLI:

  ```bash
  ocx api explain --model combo/main --inbound chat --feature request.seed
  ocx api explain --model claude-sonnet-4-5 --inbound messages --json
  ```

The preview lists every route candidate with its request path, delivery mode, feature effects, and
whether the `reject` policy (below) would refuse it. `ocx api protocols --json` lists the feature
names it accepts. A Messages request that forwards the caller's own Anthropic credential is shown
with `caller-credential-required` rather than assumed, because a preview has no caller.

## Trace a request

Each request that reached a provider, or was refused before sending, records the path it actually
took on its log row: the final mode and paths, the reasons, the
feature effects, and one path per physical attempt. In the dashboard, **Logs** shows a path badge,
a **Protocol path** filter, and a **Protocol path** section in the request detail. Older rows have
no path data and say so; nothing is guessed.

## Unrepresentable features

`protocols.unrepresentable` decides what happens when a request carries a feature its path would
drop:

- `legacy` (default): the request is sent as before, and the loss appears only in the trace's
  feature effects.
- `reject`: the request is refused with HTTP 400 before anything is sent, naming only the feature
  keys. Chat answers `invalid_request_error` with code `unsupported_feature`; Messages answers
  `invalid_request_error`. The trace is `blocked`.

Under `reject`, a direct route is judged at the ingress once its provider and wire are settled.
Combos and policies are not judged at the ingress; with `nativeChatCombos` on, a Chat combo judges
each candidate and skips one that cannot carry the request.

## Forced tool choice on Claude models

Claude Opus 5.5 and later, Sonnet 5.5 and later, and Fable 5.1 and later answer HTTP 400 when a request
forces a tool. That covers a named tool, Messages `any`, `"required"`, and allowed tools in required mode.
This section is about tools the client runs. A forced hosted tool, such as web search, is handled as before.
OpenCodex refuses such a request before anything is sent, with HTTP 400 `invalid_request_error` in the
client's own format. The message names the model and this setting. The refusal does not affect the
provider's health, cooldown or spend. In a combo or a routing policy, a member that can honor the
choice is still tried, and the request is refused only when none can.

`protocols.forcedToolChoice` changes this:

| Value | Effect |
| --- | --- |
| not set | Refuse, except for OpenCode 1.x, which gets `auto`. |
| `refuse` | Refuse for every client, OpenCode 1.x included. |
| `auto` | Send `auto` instead for every client. A named tool is then the only tool offered, but the model may still answer without calling it. |

When a Messages thread continues, Anthropic may hold earlier tool definitions. Replacing a named choice
with `auto` requires a full conversation, so OpenCodex returns HTTP 400 with `thread_unsupported_request`
before forwarding. When a thread starts, the same response is needed only if the conversion would remove
a tool or an inline tool change that later turns may need.
Resend the full conversation and tool definitions without `thread` so OpenCodex can offer only the named tool.
If the client cannot retry a 400, send that full request without `thread` on the first attempt.

OpenCode 1.x forces a tool for structured output and does not retry after a 400, so tools built on it
keep the earlier behavior. OpenCode 2.x retries by itself. The exception is recognized by a User-Agent
that starts with `opencode/1`, and that header decides nothing else.

Other clients that force a tool and do not retry now receive the 400. Send `auto` and ask for the tool in
the prompt, or restore the earlier behavior:

```bash
ocx api policy --forced-tool-choice auto      # default returns to the behavior without a setting
```

When `auto` replaces a forced choice, the request's protocol path in **Logs** gives the reason:
`forced-tool-choice-auto-by-setting` or `forced-tool-choice-auto-for-opencode-1`. A refusal shows
`forced-tool-choice`. Requests that OpenCodex makes itself, such as compaction and web search, are not
affected.

## Rollout switches

These switches stage the new paths. Each defaults to off except `antigravityDirect` and, on a recognized Anthropic instance with its account pool enabled, the two managed-Messages switches. A pooled instance enables `managedMessagesNative` and `managedMessagesNativeOAuth` unless `anthropicAccountPool.nativeMessages` is `false`; an explicit rollout `false` still turns either off. A switch that is off changes nothing.

| Switch | When on |
| --- | --- |
| `nativeChatCombos` | An eligible Chat candidate inside a combo is sent natively from its own copy of the client body; the other candidates keep the bridge. |
| `managedMessagesNative` | Send eligible direct Anthropic routes and key-auth Anthropic-compatible or first-party Anthropic children of strict failover combos as Messages. Combo defaults/effort rewrites and bridge-only behaviour (pinned effort, blocked-skill elision, web-search sidecar, vision preprocessing, synthetic rows) retain the bridge. |
| `managedMessagesNativeOAuth` | Extend native Messages to configured Anthropic OAuth instances on `api.anthropic.com`, including stored account pools and eligible failover children. Effective only together with `managedMessagesNative`. |
| `directEncoders` | For a non-Responses upstream, the answer to a Chat or Messages client is encoded directly from the adapter's events instead of through the internal Responses stream. The request side is unchanged. |
| `antigravityDirect` | **On by default**; set it to `false` to turn it off. A Chat or Messages request whose route is one Google Antigravity provider skips the internal Responses body in both directions: the conversation is decoded from the client body straight into what the Google adapter compiles from, and the answer is encoded directly as with `directEncoders`. The path reads `chat -> ir -> other` or `messages -> ir -> other`. Request settings (model, effort, limits, tool choice) still pass through the usual policies, so account rotation, effort rules and usage are unchanged. Combos, policies, a hosted web-search tool, images for a model marked text-only, a model the shadow-call intercept could rewrite, and text the proxy rewrites (a skills catalog, a generated-image link) stay on the bridge, and the log row names the reason. On a Chat request the decoded conversation counts toward the shared translation budget, so a request whose retained IR exceeds it is refused with HTTP 413 and `translation_buffer_limit` before anything goes upstream. |
| `shadowPlan` | At the end of each Chat or Messages request, the plan a preview would have predicted is compared with the path the request took; a disagreement adds `planMismatch: true` to the log row's path record. No second request is sent. |

Change them with the CLI or by editing `protocols` in `config.json`
([reference](/reference/configuration/server/#protocol-paths-protocols)):

```bash
ocx api policy                                   # show the current policy; changes nothing
ocx api policy --rollout shadowPlan=on           # change one switch
ocx api policy --unrepresentable reject
ocx api policy --gemini off                      # close the Gemini API
```

`ocx api policy` writes only when you pass a setting flag, and only when you run it.

### Shadow plan

`shadowPlan` is the safe first step: it changes no request. It checks whether the preview agrees
with reality for the traffic you actually send. The comparison uses the route the request settled
on (for a combo, the target that answered), and compares the delivery mode, the upstream wire, and
the request path. The response path is not compared, because `directEncoders` changes it and the
preview does not model that switch. A caller-forwarded Messages request and a Claude compatibility
reject are not compared. Responses requests are not compared.

`planMismatch` appears in the `protocolTrace` of a row returned by `GET /api/logs`. The dashboard
does not display it yet.

## What has not moved yet

These paths still use the internal Responses bridge or are not covered:

- Chat and Messages requests are still decoded into a Responses-shaped body before the IR, including
  on a translated path. The exception is a Chat or Messages request to a single Google Antigravity route,
  unless `antigravityDirect` is set to `false`.
- Routing-policy candidates, combos reached through an effort row, and Chat combo candidates while
  `nativeChatCombos` is off. Messages combos retain the bridge except eligible Anthropic key-auth compatible or first-party
  children of strict failover combos without a default effort. Each eligible child starts from the
  source Messages envelope, preserving system/messages/tools/cache breakpoints under the existing
  native allowlist and credential rules. Without explicit operator retention, TTL-less combo
  breakpoints stay TTL-less. Pre-output retryable errors may fall back; any content/tool block
  commits the child and forbids replay. Every child enforces the caller's model/provider scope.
  Preserved prefixes do not prove live cache hits.
- Direct encoding (`directEncoders`) covers only a concrete, non-Responses route in streaming
  delivery. Combo and policy children, routed compaction, run-turn adapters (Cursor, Devin,
  coding-agent CLIs, CodeBuddy), and sidecar turns keep the bridge.
- A native Chat combo candidate that fails in-band before any output does not move on to the next
  candidate; a bridged one would.
- Web search, vision, and image-generation sidecars run only on the Responses pipeline.
- `previous_response_id`, `store`, `background`, and compaction stay Responses features.
- Adapters whose wire is none of the three APIs (Gemini, Kiro, Cursor, and others) are translated
  through the IR with no feature claims.
- Managed native Messages streams echo the requested selector in `message_start.message.model`
  when the frame is found in the scan window. The complete event is delivered as soon as its
  blank line ends, including when the upstream uses a bare carriage return.
- Managed native Messages to first-party Anthropic preserve a coherent observed Claude Code CLI
  user agent, session UUID and allowlisted SDK headers across token refresh and account selection,
  for foreground (`X-App: cli`) and background (`claude --bg`, `X-App: cli-bg`) sessions alike.
  The required bundle includes a recognized `User-Agent`, `X-App: cli` or `X-App: cli-bg`, a UUID
  `X-Claude-Code-Session-Id`, `X-Stainless-Lang: js`, and `X-Stainless-Runtime: node`.
  Optional SDK fields are preserved only from the identity allowlist; operator-configured headers
  retain precedence.
  Credential placement remains proxy-owned and beta allowlisting still applies. Missing or invalid
  identity uses the existing compatibility headers; compatible hosts and generated Responses retain
  their current behavior. Headers alone do not authorize requests or establish official support.
  The TypeScript Agent SDK's `sdk-ts` user-agent entrypoint is recognized with the same required
  identity headers, preserving its allowlisted native feature betas on first-party Anthropic requests.
  Claude cloud project children that send the exact `local_projects` user-agent entrypoint with the
  same required headers retain their observed identity and allowlisted native feature betas.
  These requests follow the existing ingress routing rules.
- Native Chat over OAuth is not planned. Native Messages over Anthropic OAuth includes pooled
  accounts under the same native eligibility and credential-binding rules.
- The managed native Messages path forwards a caller's `anthropic-beta` values only from a short
  allowlist and only to `api.anthropic.com`, drops
  top-level fields outside its allowlist without a feature effect, and does not apply
  `claudeCode.stabilizePromptCache`.
  A recognized Claude Code client keeps `context-management-2025-06-27` together with its
  `context_management` body field, and `dangerous-tool-use-2026-09-03` together with its
  `safeguards` field, so Claude Code's auto mode can have the server review its tool calls; the
  verdicts come back in the stream unchanged. Over Anthropic OAuth such a client also keeps its own
  tool names, without the `custom_` prefix other OAuth callers get, because the server review
  matches calls by tool name. Recognition rests on headers a client can copy, so a client that
  copies Claude Code's identity headers also sends its own tool names unprefixed on the OAuth
  account. An operator `anthropic-beta` header that adds `dangerous-tool-use-2026-09-03` sends
  `safeguards` for unrecognized callers too, but their tool names stay prefixed, so the server
  review cannot match them. For first-party Anthropic key and OAuth requests, any native
  Messages client can send `thinking-binding-controls-2026-08-01` with `thinking.block_binding`
  on adaptive or enabled thinking. The proxy strips that nested field when the beta is absent or
  the destination does not support it, preserving the rest of the thinking configuration. Cloud
  vendor endpoints and third-party compatible providers do not inherit first-party beta support.
  An `output_config` on a single message is sent only with `per-turn-control-2026-07-01` or
  `mid-conversation-output-config-2026-07-01`. When neither is forwarded, the proxy removes that
  field, so the message uses the request's top-level `output_config`.
  Pairing uses the final header, including operator-configured betas; a beta alone is valid for
  [thinking transformation diagnostics](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking).
  Dropped beta names appear once in the proxy log as `anthropic-beta-dropped=<names>`.
- Every other route sends neither `dangerous-tool-use-2026-09-03` nor `safeguards`: translated
  routes (OpenAI, Gemini and other non-Anthropic providers), native routes to an
  Anthropic-compatible host, and managed first-party requests from a client OpenCodex does not
  recognize as Claude Code. No review verdict can come back, so Claude Desktop reports
  `no_verdict` with reason `server_no_result`. OpenCodex never invents a verdict. It records
  `auto-mode-review-unavailable` in the request's protocol trace, sets
  `x-opencodex-auto-mode-review: unavailable` on the response, and logs one
  `auto-mode-review=unavailable` line per lane. When OpenCodex preserves the original Messages request
  for a combo, the route that serves the response determines the warning. Discarded attempts
  do not trigger it. With an effort override, OpenCodex reports the warning before choosing a
  provider, even if a first-party Anthropic route serves the response. For server review,
  select a direct first-party Anthropic route without an effort override. Alternatively, set `inferenceGatewayAutoModeServerChecks` to `false` in the Claude Desktop gateway
  profile and restart Claude Desktop so Claude Code uses its built-in check
  ([gateway requirements](https://claude.com/docs/third-party/claude-desktop/gateway#gateway-requirements-for-auto-mode-checks)).
