---
title: Advisor
description: Independent expert consultation with manual, preflight and evidence-based adaptive policies.
---

The advisor is an independent expert model that reviews the worker's task and returns advice.
OpenCodex owns the consultation end to end: the proxy injects a synthetic `advisor` tool into the
worker's turn, executes the consultation itself through the normal routing authority, and
reinjects the advice so the original worker continues. The worker never delegates, spawns
anything, or carries provider credentials.

This is distinct from the subagent surface (see
[Agent configuration](/reference/configuration/agents/)): subagents are worker-initiated
delegation through Codex's collaboration tools. For routed workers, the advisor is a proxy-side sidecar the client
never sees — even a worker that never spawns anything can be advised.

## External clients and full context

`ocx advisor mcp` supports `initialize` with MCP `2024-10-07`, `2024-11-05`, `2025-03-26`, `2025-06-18` and `2025-11-25`, and `server/discover` with MCP `2026-07-28`. Discovery and tool listing do not start a consultation.
The host decides whether to reuse a helper across chats. Protocol support alone guarantees neither reuse nor a separate process for each project or account.
On shutdown the helper stops waiting on pending MCP calls and gives final messages up to one second to reach the host.
If that deadline expires, the command exits with status 1 or preserves an existing nonzero status.
Keep reading until the helper closes. If you received a `consultationId`, poll that same ID.
If the reply was lost before you received the ID, the CLI and MCP cannot recover it from the task
or activity ID. Do not automatically resubmit the question. The provider can finish the original
consultation after shutdown, and a new request can consume the budget again.

`autoMountMcp` defaults to `false`. Enable it with `ocx advisor set --auto-mount-mcp on` to follow compatible active routes, or choose explicit clients with `--mcp-clients <ids>`; `auto` clears the explicit list and `none` selects no clients. External clients can use the `consult_advisor` MCP tool served by `ocx advisor mcp`, or start a consultation with `ocx advisor consult --question "..."` and poll it with `ocx advisor consult --consultation-id <id>`. Current context-sharing consent is required.

The standalone MCP server resolves a relative `OPENCODEX_HOME` against its launch directory. If Advisor setup times out before sending a new question, the tool reports that no request was sent and you can retry. For an existing consultation, retry the poll with the same consultation ID.

`context` is the default bounded context. `question-only` sends the question alone and pauses automatic consultations. In `full` mode, context limits expand. Local transcript attachment requires `full` mode in both the CLI and the management API. Operators select the matching transcript with `--task-id` in the CLI, or with `sessionId`, `taskId`, or a permitted `transcriptPath` in the API. MCP session and task IDs only scope the adaptive consultation budget. In MCP, include relevant material in `question` for `question-only` mode and in `context` for `context` or `full` mode. If a transcript is found and attached, its text and tool results may be sent to the configured Advisor provider.

`timeoutMs` is an inactivity timeout: response data resets it. A separate hard ceiling is `max(4 × timeoutMs, 600000 ms)`; the default is 600000 ms and the maximum configurable inactivity timeout is 1800000 ms.

### Native Codex

To register the tool, enable Advisor, choose an expert model, and grant current [context-sharing consent](#external-clients-and-full-context). On the computer running the proxy, open **Advisor → Client Connections (MCP & Anti-Forgetting Reminders)**, explicitly select **Codex**, and save.

**Registered** confirms that the server entry exists. Check in Codex that the server is enabled and exposes `consult_advisor`, including for entries you set up yourself. When the tool is available, Codex can call it in a native Responses chat while keeping its worker model. Codex decides when to call the tool and enforces its own permissions. A blocked call never reaches the expert. Registration alone sends no model request and leaves native turns without proxy-side preflight.

The managed Advisor helper starts in the active Codex home for every project, even when `config.toml` links to a file elsewhere. To refresh an older OpenCodex-managed entry, wait for current consultations to finish. Clear **Codex** and save to remove the managed entry. Select **Codex** again and save to recreate it. **Save** stays disabled until you change a setting.

**Before downgrading OpenCodex**, wait for consultations to finish, clear **Codex** and save while still running a version that supports Codex registration. Resolve any MCP sync errors. Check `config.toml` in every Codex home you used, including previous `CODEX_HOME` locations, and confirm that the managed `opencodex-advisor` block is gone. Older versions without this support cannot verify or remove the TOML block.

If you already downgraded, return to a supported version and repeat the cleanup. For manual recovery, remove only a complete, unchanged block you can verify OpenCodex created, including its opening and closing `# ocx-managed:advisor-codex-mcp:v1` markers. Leave operator entries, edited blocks and anything you cannot verify in place.

To check the connection, ask Codex for an independent opinion on a specific decision. With the adaptive policy, each new consultation must include a stable `taskId` or `sessionId`. Without either, the API returns `advisor_budget_identity_required` before contacting the expert. Polls use `consultationId`. A completed consultation appears in Advisor activity.

MCP uses `taskId` and `sessionId` for budgeting only. Neither ID loads a local transcript. Share only information the expert is allowed to receive.

- In `question-only` mode, include essential background in a concise `question`. The expert receives only that field, subject to the question length limit. The `context` field is ignored.
- In `context` and `full` modes, put the question in `question` and relevant background in `context`. Each mode limits message and transcript length. For example, the tool accepts up to 400,000 characters of context, but `context` mode omits the middle of a transcript longer than 48,000 characters.

For an operator-managed setup, use `codex mcp add opencodex-advisor -- ocx advisor mcp` when both commands are on the client’s path. Inspect the entry with `codex mcp get opencodex-advisor`. An existing entry can be disabled or point to a different command. OpenCodex preserves operator-owned entries when you select or deselect the managed connection. If an entry conflicts, OpenCodex saves the Advisor settings, reports the MCP sync error separately, and leaves `config.toml` unchanged. To switch to OpenCodex management, remove the operator-owned entry with `codex mcp remove opencodex-advisor`, then retry MCP sync with **Codex** selected.

If the proxy uses a custom home that Codex does not inherit, add `--env "OPENCODEX_HOME=<absolute-proxy-home>"` before `--` in the registration command. Replace the placeholder with the running proxy's OpenCodex directory so the MCP process can find it.

If your config defines `mcp_servers` as an inline table, convert it to standard `[mcp_servers]` table syntax before adding a managed server. Keep the existing server entries when converting.

## Question-only mode

To reduce repeated input, select **Send only the worker’s question** in the Advisor page, or run:

```sh
ocx advisor set --context-mode question-only
```

This opt-in setting sends only a fixed advisor instruction and the worker’s question (up to 2,000 retained characters plus a truncation notice). OpenCodex does not attach the task, conversation history, tool results, tool catalog, worker identity or repair evidence. The worker must write a self-contained question with essential background. Empty questions are rejected without a provider call. Automatic preflight and adaptive repair consultations are paused; manual calls, consent and existing consultation limits still apply. The default `context` mode keeps the context-sharing behavior described below. Use `--context-mode context` to restore it.

## Configuration

On the dashboard **Advisor** page (under the **Subagents** sidebar row), choose the expert model from the catalog selector. It saves the exact catalog identifier, including native, provider, account-qualified, custom and combo selectors. Disabled models and models awaiting initial selection are not offered as new choices. A saved identifier missing from the selectable catalog remains visible with a warning and is preserved until you choose another model or clear it. Catalog loading failures preserve the selection and provide Retry. Choose a model that can return text advice: the catalog does not guarantee consultation compatibility. The CLI and API continue to accept router-supported model strings.

```json
{
  "advisor": {
    "enabled": true,
    "model": "gpt-6-astra",
    "effort": "max",
    "policy": "preflight",
    "contextSharingConsent": "v1"
  }
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Master switch. Disabled means zero advisor behavior on the request path. Enabling does not record consent. |
| `model?` | `string` | — | The expert model. Any model string the router accepts: a bare native model (`gpt-6-astra`), an explicit `provider/model` (`anthropic/claude-sonnet-4-6`, `xai/grok-...`), or an account-qualified native model. Cross-provider is fully supported: the worker and the advisor do not need to share a provider. |
| `fallbackModel?` | `string` | — | Secondary expert model, in the same format as `model`. Used only when `model` names the worker model. See [Same-model workers](#same-model-workers). |
| `effort?` | `string` | `"max"` | Reasoning effort for the advisor call (`low` through `ultra`). |
| `policy?` | `"manual" \| "preflight" \| "adaptive"` | `"manual"` | When the advisor is consulted. |
| `contextMode?` | `"context" \| "full" \| "question-only"` | `"context"` | Context sharing. `question-only` requires an explicit worker question and pauses automatic consultations. |
| `maxConsultationsPerTask?` | `integer` | `3` | Adaptive task allowance (1–3 attempts), including manual calls. |
| `timeoutMs?` | `number` | `600000` | Loopback consultation timeout. |
| `contextSharingConsent?` | `"v1"` | absent | Operator consent to send task context to the configured Advisor provider. Only `"v1"` is current. Absent, stale, or any other value means no task context is sent. |

Manage it from the dashboard **Advisor** page (the context-sharing checkbox starts unchecked) or
with `ocx advisor status`, `ocx advisor on --ack-context-sharing`, `ocx advisor consent`,
`ocx advisor consent --revoke`, `ocx advisor off`, and
`ocx advisor set --model <model> --effort <effort> --policy <manual|preflight|adaptive>`.
`ocx advisor on` without `--ack-context-sharing` does not enable cross-provider sharing when
consent is missing: it prints this disclosure and stops. `ocx advisor set` does not grant consent.

## Same-model workers

On the **Advisor** page, use **Fallback model** to choose a second expert for proxy-routed workers and save the settings. Clear this field to skip those self-consultations. The fallback works independently of MCP auto-connect. Consultations through MCP and `ocx advisor consult` use it too when the worker's reported model is the primary Advisor model.

An advisor that is the worker model gives no independent second opinion, so OpenCodex does not
consult the worker model about its own work. When `model` names the routed worker, OpenCodex
consults `fallbackModel` instead. If no fallback is set, or the fallback is also the worker, the
advisor is skipped for that request: the worker gets no `advisor` tool, no automatic
consultation and no advisor notice. On the translated pipeline, the proxy also logs one
`[advisor] skipped same-model` line.

```sh
ocx advisor set --model anthropic/claude-opus-5-5 --fallback-model gpt-6-astra
ocx advisor set --fallback-model ""   # clear the fallback
```

A reference names the worker when the router resolves it to the same provider and model, including
aliases. Combo and policy selectors stay eligible even when their name equals the worker model id.
Only when routing cannot resolve the selector does the check fall back to a case-insensitive match
of the worker's model id or `provider/model`.

`ocx advisor consult` and the `consult_advisor` MCP tool know the worker only from the model name it
reports (`--worker-model` or `workerModel`) or from an attached transcript. OpenCodex compares the
model id without the provider. If it is that of `model`, `fallbackModel` answers. Without a different
fallback `model` still answers, and the result says that this is no independent opinion.

Native Chat and API-key Messages worker turns use the translated pipeline when a usable fallback
is configured, so the worker can consult it. A fallback failure pauses that effective model only;
it does not prevent another worker from consulting the primary model.

## Policies

- **`manual`** — only an explicit worker call to the synthetic `advisor` tool consults. The call
  is intercepted by the proxy, never shown to the client, and never executed as a local tool.
- **`preflight`** — OpenCodex additionally attempts one consultation per task automatically.
  When the worker has produced its first orientation evidence (an assistant tool call OR a tool
  result after the latest user message), the proxy consults the advisor and injects the advice
  before the worker's next turn — even if the worker never calls the tool. The trigger is a
  deterministic, documented approximation. If the consultation fails, the worker continues.
  The [failure behavior](#failure-behavior) determines when the proxy can try again.
- **`adaptive`** — adds failed-repair consultations to the initial preflight attempt. The proxy
  must observe a completed failing validation, a subsequent successful file-edit tool result,
  and a new execution of the **same command in the same working directory** failing again.
  A passing validation clears its failure state. A check started before the edit cannot count
  as a retry after the edit. The initial and failed-repair stages have separate dedup claims.
  Only clients with a stable conversation identity receive automatic adaptive consultations.

### Advisor with Code Mode

Call the Advisor tool directly, not through Code Mode's `exec`. After two attempts
to look up Advisor inside Code Mode, the proxy stops repeating the routing reminder
until the next user message. This does not withdraw the Advisor tool or change the
consultation budget.

### Adaptive budget and evidence

```sh
ocx advisor set --policy adaptive --max-consultations 2
ocx advisor activity --json
```

The adaptive task budget counts manual and automatic **attempts**, across requests and worker
model changes. The server reserves an attempt before dispatch in a private
`advisor-budget.sqlite` file in `OPENCODEX_HOME`; proxy restarts do not reset it. A task is
identified by a digest of conversation identity and the latest user-task boundary. Reservations
expire 24 hours after the first attempt, so this is a bounded task-lifetime approximation,
not a permanent session or daily monetary budget. Only digests, counts and expiry times are
stored. There is room for 512 live tasks; a full, unavailable or locked budget skips the expert
call while the worker continues. Failed or disconnected dispatched calls retain their reservation
because they may have incurred usage. Revoked consent before dispatch spends no allowance.
Once a task's allowance is spent, later turns for that task stop advertising the synthetic
`advisor` tool and skip automatic attempts, and a budget refusal withdraws the tool for the rest of
the request. The worker therefore no longer spends extra turns calling an Advisor that can only
refuse. A continuation that replays signed Anthropic thinking keeps the tool declared within that
request, because its signature covers the earlier conversation; a repeated call is refused. The allowance itself is unrelated to provider subscription or credit usage.
Clients without a stable identity keep manual, request-bounded access but receive no automatic
adaptive consultation. Legacy `manual` and `preflight` retain their previous task-dedup behavior.

The collector recognizes paired shell calls with explicit numeric exit status, including
`exec_command`, `shell_command`, `shell`, `Bash`, and terminal `write_stdin` polls. Supported
commands include common Bun/npm/pnpm/yarn test, typecheck, lint, check and build commands,
`pytest`, `python -m pytest`, `tsc`, `eslint`, `cargo test/check/clippy/build` and `go test/vet`.
File edits use successful `apply_patch`, `Write`, `Edit`, `write_file` or `edit_file` results.
Single Code Mode helpers with literal JSON arguments (bare keys accepted) are recognized;
arbitrary JavaScript, batches, shell pipelines/substitutions, shell-based edits, ambiguous
output and error prose alone provide no trigger. At most the latest 512 messages since the
latest user task are examined. Failed-repair context includes the validation, bounded first
and repeated failure excerpts, and source message references before the general transcript.

## Consent

Task context is not sent until the operator records context-sharing consent `v1`. Consent is
versioned so a later, wider disclosure can require `v2` instead of reusing this grant. The
runtime enforces it. A missing or stale value leaves the advisor unrunnable
(`advisor_context_sharing_consent_required`) without failing the coding request. Neither model,
and no string in the task, can grant consent.

## What the advisor sees

A consultation may send:

- the latest user task
- user, assistant, and developer text visible in the parsed conversation
- tool calls and tool arguments
- tool results
- the worker tool catalog and descriptions
- the worker identity and the configured Advisor model
- an optional focus question when the worker calls `advisor()`

The configured Advisor provider may differ from the worker provider.

Consultations obey both the caller's captured API-key model scope, paid-combo consent and device
fallback limits, and the host limits of Advisor's own admission key: `OPENCODEX_API_AUTH_TOKEN` or the service token file when set and accepted by this proxy, otherwise the first configured API key. Only in that last case does key
order matter: put a key that can reach the Advisor model first, or every consultation is unavailable.
When an environment or service token is set, that token controls the consultation instead. These rules also apply to combo choices, nested
decision models and retries. If these limits prevent a consultation, the worker continues without advice.

For example, a `laptop` key with `allowMeteredComboTargets: false` cannot spend on
metered combo targets through Advisor, and `fallback.devices.laptop.provider: false`
also blocks Advisor's provider fallback hops. An unkeyed loopback caller still needs
the combo's `allowMeteredTargets: true` opt-in. When both keys set `allowMeteredComboTargets: true` and the combo sets `allowMeteredTargets: true`, Advisor can use its metered targets, also through the loopback listener of a public bind. The server captures caller policy when it
authenticates the request, before waiting for body capacity or reading the body; later key or fallback edits cannot broaden that consultation.
This also covers routed vision helpers, compact requests and their decision models, and every
candidate retry within a WebSocket turn. Each new WebSocket turn captures its own policy.

OpenCodex does not insert provider API keys, authorization headers, OAuth tokens, backend-only
config secrets, process environment, or hidden chain-of-thought into that prompt. It does not
decrypt or forward encrypted provider-private reasoning. **Task content is not secret-redacted.**
A key pasted into the task, a secret in a file the tools read, or a token printed by a tool or
log can be sent. OpenCodex does not run general DLP.

## Authority

Manual advice is a tool result for the `advisor` call the worker made. The result is a JSON
object. Its `advice` field is the Advisor model's text. Its `status` is set by the runtime.

Manual calls also require the current request's `tool_choice` to allow `advisor`. An explicit
selector or allowlist must select the root `advisor` function. The reserved `functions` namespace
also maps to the root. If the caller has no root declaration named `advisor`, an eligible sidecar
can supply the tool. A selector in the `functions` namespace uses the caller's root tool when
the matching declaration exists. Forced hosted web search and
same-named custom or hosted selectors grant no manual Advisor permission. This applies to
ordinary translated Responses and Messages requests as well as web search. A forbidden call
is rejected before consultation, worker redispatch, or disclosure of its ID and arguments.
The original selection also governs client tools named `advisor` in any namespace. With a forced
hosted search, both those tools and manual proxy consultations are excluded.
When translated Messages explicitly selects Anthropic's hosted `advisor`, OpenCodex forwards the
original declaration and named choice on an eligible route. An applicable token spend ceiling or an
operator-configured credential header such as `api-key` makes the selected target ineligible before
image preprocessing or model dispatch. A combo or routing profile can skip
incompatible candidates under its fallback policy. OpenCodex returns HTTP 400 locally when
the selection is ambiguous or all attempted candidates are incompatible. Both outcomes skip
proxy consultations. On other turns, automatic preflight and adaptive consultations follow
operator policy.

Before the worker send, OpenCodex verifies that upstream plugin rewrites preserve the admitted
credential without adding a conflicting credential header. A failed check makes that target
ineligible for an explicit hosted Advisor selection. A worker send refused by this check uses no
slot from the workflow's send budget, including on an empty-completion retry.

If a spend ceiling or a failed credential check withholds optional hosted Advisor, the declaration, replay and beta stay withheld
throughout the translated turn, including when a fallback candidate uses a different credential.
Identity ceilings cover the API key sent to an Anthropic-compatible gateway, including with `authMode: "local"`.

Automatic preflight keeps the fixed runtime transport instruction in a developer message and
puts the quoted JSON advice in a separate **user-role advisory message**. Advisor-generated text
never enters developer/system content, including when translated OpenAI Chat maps developer
policy to system. Anthropic can carry that advisory without an invented tool call. JSON escaping
prevents structural breakout and forged fields; it cannot guarantee prompt-injection isolation.
A dedicated consultation-result protocol could distinguish advice from ordinary user input more
strongly.

Each request allows at most three consultations, including automatic attempts, and four Advisor-owned worker continuations.
After consultation exhaustion the `advisor` tool is removed. A repeated call receives one final
paired limit result; if the worker calls it again, typed 502 `advisor_continuation_limit` ends the
request without another hidden worker call. The bound is shared with empty-completion retries.

Fetch-based web-search turns support the same manual consultation path when the effective
`tool_choice` permits the synthetic `advisor` tool. The search loop exposes and intercepts
`advisor` calls only within that scope. A forced search or a search-only allowlist excludes
manual Advisor consultations. Permitted `web_search` and `advisor` calls are handled in
worker order. Search and Advisor iterations have separate allowances,
and a real client tool call still returns control to the client. Run-turn and image/video sidecar turns remain subject to their existing limitations.
If the worker emits an excluded `advisor` call, the turn fails with `undeclared_tool_call`
before that call reaches the client. A normal client tool named `advisor` remains available
only while the current iteration declares and permits it; a tools-disabled recovery cannot reuse an earlier declaration.
Usage accounting includes each worker turn once, including the leg rejected by the Advisor continuation limit.

Suppression does not read Advisor strings. Automatic dedup is the server-owned ledger. A
developer message, including one that copies the transport text, does not suppress preflight.

## Cost and accounting

Every consultation is a real additional model call. It appears in usage under the **advisor
model** — never merged into the worker's token counts — and each consultation writes an
`[advisor]` log line with trigger, duration, status, and usage, so an advisor call is always
provable from the logs.

The **Recent advisor activity** section and `GET /api/advisor/activity` show the latest 100
consultation metadata records from this process, retained for up to 24 hours. The dashboard
refreshes them every five seconds while visible. Records include trigger, status, worker and
expert models, duration, reported input/output tokens, requested effort and adapter-mapped
effort. A budget refusal is shown as blocked. Records contain no task text, commands, advice,
thread identifiers or provider error bodies and are cleared on proxy restart.

Mapped effort describes what the adapter serialized, not a guarantee about the provider's
hidden reasoning. Unreported effort or usage stays unknown; it is never presented as zero
usage or confirmed reasoning support. No advice-adoption score or exact monetary cost is inferred.

## Failure behavior

When the Advisor provider rate-limits a consultation, denies access, or reports a missing
model or endpoint, the worker continues on its current model. OpenCodex pauses automatic
consultations and stops offering the optional synthetic `advisor` tool for the same caller,
task and Advisor settings. The retry window is one hour, or longer if required by `Retry-After`.
An automatic rejection adds no failure message to the conversation. A worker that has already
requested the tool receives a short result telling it to continue independently.

Changing Advisor settings allows a fresh attempt. Without a stable task identity the pause
applies only to the current request. You can explicitly retry through the CLI or the
`consult_advisor` MCP tool, subject to the usual consent and consultation limits.

When an external consultation fails with a retry window, the API returns `backoffStartedAt` (Unix time in milliseconds) and `backoffMs` (duration in milliseconds). The MCP message tells you how long to avoid automatic retries. It shows the deadline in UTC, or the delay if the date is out of range. Polling the same ID preserves that window and spends no additional allowance. A new consultation counts as another attempt under the adaptive policy.

You can poll the same proxy for 30 minutes after a consultation finishes. The proxy removes expired entries when it processes a later consultation or poll. Once the ID expires or the proxy restarts, a poll returns `404` without sending another question.

Other failures, such as a timeout, still give the worker a brief unavailability notice.
A cancelled consultation, a disabled Advisor, a missing model setting, or missing consent
produces no automatic notice. A manual call without current consent returns a consent-required
tool result without sending context.

## Limitations

- Native OpenAI passthrough turns (ChatGPT-pool workers) do not get the synthetic tool; advisor
  support covers routed (translated) providers. Preflight consultation applies to run-turn
  adapters; the tool does not.
- Translated `/v1/messages` requests can receive the synthetic tool when `tool_choice` permits it
  and run preflight under the configured policy. An explicit hosted Advisor selection follows
  the rules in [Authority](#authority) and skips both. Context-sharing consent applies to proxy
  consultations, and the settings are read from the live
  config, so a consent revocation blocks consultations for requests already in flight that have
  not yet been dispatched. It does not cancel a dispatched consultation or retract context that
  already left the proxy.
- No semantic stuck detection, completion review, escalation tiers, multiple advisors or voting.
  Adaptive consultation requires the structured validation/edit/retry evidence described above.
- The preflight dedup ledger is process-local; after a proxy restart, a task in progress may
  receive one more preflight attempt.
