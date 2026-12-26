# Kiro Provider

Kiro retry permits retain their [physical executor span](../transports/responses-spend.md#historical-pool-continuity-and-rollback) through credential selection and rebuild. A newly selected identity needs its own normal-capacity seed before inference I/O; a refused permit leaves the executor untouched.

Native steering follows [the shared WebSocket contract](../transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

The configuration-only [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged.

The shared hosted-tool policy has no Codex Spark-specific branch. Kiro continues to use its
provider capabilities below; see [Responses compatibility](../transports/responses.md#responses-httpsse).

## Kiro CLI executable resolution

Native device login is an add-only Kiro account path for AWS IAM Identity Center, Builder ID, Google, and GitHub.
It uses the fixed AWS OIDC host for Builder ID, the fixed Kiro social authorization host for
Google and GitHub, and the selected region's AWS OIDC host for IAM, with guarded outbound
POSTs and a bounded process-local flow table. A flow ID is returned only at start; status and cancellation require that ID and
the same management principal kind. Polling follows the server's interval, and only an exact
approval shape reaches the protected OAuth store. Device codes and tokens never enter
management responses. Social polling accepts `authorized` and the legacy `approved` alias, with the same token and profile checks. Native slots carry `loginOrigin: "kiro-device"`; kiro-cli reauth
refuses them before starting CLI work. Upstream verification URLs require HTTPS, no credentials
or control characters, and a 2048-character limit; user codes use 4–32 plain alphanumeric or
hyphen characters. Completed flow results are consumed once, terminal entries expire after
60 seconds, and the table holds at most 16 entries. Capacity pruning evicts only terminal entries;
pending approval and live profile selection are preserved. Terminal entries retain no config snapshot.
Once the protected credential write accepts a commit, expiry preserves that flow until configuration
publication settles; concurrent status and cancellation cannot turn an accepted write into an expired flow.
Explicit reauth rotates login identity, while token
refresh preserves it. A first-account config-publication failure compensates the new slot
through the existing receipt ownership check.

IAM starts also require an HTTPS `*.awsapps.com/start` portal and a commercial AWS SSO region.
`src/oauth/kiro-iam-identity-center.ts` validates them before registration. The hub sends the portal
as an OIDC argument, never fetches it, and uses the selected region's fixed AWS OIDC host.
After approval, bounded `ListAvailableProfiles` pagination queries the AWS CLI's US East and Frankfurt
service endpoints. A single profile is selected automatically; several profiles produce a live
`select-profile` state containing only ARN, name and region. A selection POST to `/api/oauth/login`
supplies the provider, flow ID and an ARN from that flow's list; it requires the same principal.
`GetUsageLimits` resolves this grant's user email for the selected profile before persistence.
The credential stores its SSO region, profile API region and client registration together.
Two users sharing an organization ARN append distinct slots without a duplicate-profile warning;
an already stored user/profile pair still receives the existing duplicate warning. Selection never
changes the active account. Cancellation, expiry and the active-flow cap also cover profile selection.
Staged grants remain private and are cleared on every terminal outcome.

Forced and add-account login spawn the local CLI, so `resolveKiroCliExecutable` in
`src/oauth/kiro-credentials.ts` decides which file runs with credential-flow arguments. The
canonical `kiro-cli` name is tried on `PATH` and then in the platform install locations. Only
after every canonical candidate misses, and only on Windows, does the short `kiro.exe` name count,
and only inside the two dedicated `Kiro-Cli` folders (`%LOCALAPPDATA%` and `Program Files`) when
their base is a fully qualified drive path. A short name is never resolved from `PATH` or from the
shared POSIX bin directories (`~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), where an
unrelated `kiro` such as the Kiro IDE launcher can live. Coverage:
`tests/providers/kiro/kiro-windows-cli-executable-path.test.ts`.

## Forced-login credential rollback

A forced login uses a receipt-bearing auth-store write naming its exact account, credential
generation, selection revision, and prior slot. If later provider publication fails, rollback is
one serialized compare-and-swap mutation: it removes or restores only that still-owned generation.
A concurrent account addition, selection, or credential refresh wins and is never inferred from a
before/after account-ID set.

> Decision record: [ADR-0109](../decisions/ADR-0109-kiro-login-rollback-ownership.md)

Kiro usage probing uses the same request-profile resolver as generation. A non-OIDC
account without a formable ARN is not probed. Persisted quota and exhaustion evidence
are bound independently by observation time, reset, and login identity, never by token
or raw account label; removal, identity change, expiry, or malformed disk degrades routing
evidence to unknown. Initial routing reads it through `kiroAccountEvidence`.
Display-only account quota is excluded from that evidence; an independently recorded refusal
verdict remains separate.
The same identity-fenced reading carries precise plan `kiroCreditsUsed` and
`kiroCreditsLimit`; missing or expired evidence has no metric sample. The automatic
candidate filter and account list both use `kiroAutoSelection` from
`src/oauth/generic-account-failover.ts`. Its closed reasons are `needs_reauth`,
`suspended`, `cooldown`, and `quota_exhausted`. An active singleton can still send
when it is excluded as an alternative. The existing `health` field does not reflect
Kiro suspension or quota exhaustion, so `health: ok` can coexist with
`autoSelectable: false`; the GUI does not display the new projection.

After an account is admitted, a detached `ListAvailableModels` request reads that account's
regional management host with its own timeout and account-paired bearer/profile. The request
never waits for discovery. `OPENCODEX_KIRO_MODEL_DISCOVERY=0` disables this optional path at
call time, primarily for tests or operational rollback. The process-local list is fenced to
the login identity, refreshed after one hour, and retained as last good for at most 24 hours.
Malformed or empty replies preserve the static model roster. Observed model membership only
prefers accounts already eligible and with room under a configured cap; unknown IDs remain
callable. Reported `tokenLimits.maxInputTokens` informs a conservative catalog and token
estimate window, including the static limit when any live account lacks evidence. Only accounts
that have served acquire list evidence; inactive siblings may remain unknown until refusal
rotation reaches them. The public catalog advertises only observed IDs made of plain
characters (no `/` the router would have to decode), at most 64 across the roster; every
observed ID still informs routing preference. When `liveModels: true` is configured on Kiro,
`refreshKiroRoster` in `src/providers/kiro-model-catalog.ts` refreshes active accounts through
`ListAvailableModels` (30-minute cadence, rejecting paginated `nextToken` replies, and persisting
validated public model fields to `kiro-models-<identity>.json` for 24-hour cold-start fallback)
while keeping shipped model IDs intact.

`src/adapters/kiro-refusal.ts` recognizes exact `MONTHLY_REQUEST_COUNT` and
`OVERAGE_REQUEST_LIMIT_EXCEEDED` reasons on HTTP 400/429 as account quota exhaustion, and a
confirmed suspension on HTTP 403; ordinary 400/403 remains an error without an account
verdict. A 400 whose parsed body carries `ValidationException` (as `reason`, or inside `message`)
and the message "Improperly formed request" is the `profile` kind: the account layer rotates to a
sibling login like any other account-scoped refusal, and both tokens are required in the parsed
fields. `isKiroAccountProfileRefusal` applies the same rule to combo failure text (adapter-normalized
`Kiro invalid request: ...` prose or a JSON body, with or without the `Provider error 400: ` frame).
It is only consulted when the adapter the failed combo leg resolved is `kiro` (see
[combo failover](../transports/responses-failover.md)); coverage is
`tests/providers/kiro/kiro-refusal.test.ts` and `tests/server/server-kiro-refusal-e2e.test.ts`. `src/providers/kiro-usage.ts` records monthly exhaustion only for the sent
credential generation and login identity, independently of quota observation time. A
completed response from that same live credential clears an older verdict after disk
hydration. Suspension is a process-local quarantine; rate refusals use a short cooldown.
Usage parsing counts every pool the account can still spend (#9307): an `ACTIVE` bonus in
`usageBreakdownList[].bonuses` that has not expired, and an active free trial, add to the routed
monthly percentage, which stays below 100 while any of their credit remains. The `Bonus credits` and
`Free trial` windows are emitted only below 100%, because quota routing treats each custom window as
an independent limit. An
account is exhausted only when its plan, active bonuses and an active free trial are all spent with
overage disabled. A pooled request (`kiroPreferAccountFailover`) still retries its own account once
on a burst 429 whose stated delay is at most 5 seconds; it waits that delay itself, outside the
process-wide throttle gate, so requests on other accounts do not queue behind it. A monthly or overage refusal, a longer
delay, or a second 429 hands off to rotation without that retry.
`tests/providers/kiro/kiro-usage-bonus.test.ts` and `tests/providers/kiro/kiro-pooled-throttle.test.ts`
cover both halves.
Reactive account rotation is presence-driven even when a proactive preference switch is
off. Pre-dispatch exclusion of an already refused account requires effective proactive
preference with the provider override taking precedence over the global setting.
Kiro OAuth may use `least-loaded` as an opt-in proactive strategy under `pool.kernel`.
`maxConcurrentPerAccount` independently limits active requests on each account in this
process: a full selected account waits up to 250 ms, then returns 503
`account_capacity` with `Retry-After: 1`. Capacity does not select a sibling;
reactive refusal rotation remains presence-driven and prefers a sibling with room.
A released slot is handed to the first live waiter before it wakes, so a new arrival
cannot take it, and every send (first send, reactive rotation, 401 replay) holds the lease of
the account whose credentials it carries: a replay that resolves a different account takes
that account's lease first or stops with the formatted 401.

## Kiro client parallel-tool hint

Kiro's wire remains serialized even when an OpenAI Responses client sends
`parallel_tool_calls: true`. That request field is permissive: it allows parallel calls but does not
require the routed transport to expose a matching flag. The Kiro catalog therefore continues to
advertise `supports_parallel_tool_calls: false`, and the adapter emits no parallel-control field,
while accepting the client hint and translating the ordinary tool catalog normally.

> Decision record: [ADR-0060](../decisions/ADR-0060-kiro-client-parallel-tool-hint.md)

Kiro's own `kiroToolName` rewrite in `src/adapters/kiro-wire.ts` is CodeWhisperer-only and
reserves the private completion tool. Meta Muse 64-character MCP aliases live in
`src/responses/muse-tool-name-alias.ts` and must not import that Kiro helper.

## Kiro tool catalog and schema policy

`convertKiroToolContext` in `src/adapters/kiro-tools.ts` builds the outbound client-tool
catalog, and two limits apply there per request: at most `MAX_KIRO_TOOL_COUNT` (48) converted
tools and `MAX_KIRO_TOOL_CATALOG_BYTES` (96 KB) of serialized tool JSON. Above either limit the
catalog is sorted by `boundedCatalogPriority` — results loaded through tool search, then the
Codex code-mode `exec` tool, then the tool-search gateway, then the rest in declaration order —
and admitted until the next tool would not fit. The omitted tools are named in one
`systemAdditions` notice so the model knows what it cannot call; the notice is not an error and
the request still goes out.

Each tool description is cut to 1,024 characters, or 9,216 for `gpt-5.6-sol`, with a
surrogate-safe ellipsis. Truncation happens while each tool is converted, before the budget
chooses entries, so the byte limit measures the truncated strings.

`OCX_KIRO_TOOL_BUDGET=off` (`KIRO_TOOL_BUDGET_ENV`) and
`OCX_KIRO_TOOL_DESCRIPTION_LIMIT=off` (`KIRO_TOOL_DESCRIPTION_LIMIT_ENV`) are operator opt-outs
read at request-conversion time. Turning the budget off removes both limits, so the priority sort
and the `exec` reservation have nothing to exclude: every declared tool goes on the wire in
declaration order and no omission notice is emitted. Admission does not build or measure projected
catalogs when the budget is off, so it performs linear work in the number of converted entries.
An oversized catalog therefore reaches Kiro
intact and the upstream `ValidationException` becomes the failure mode instead of a trimmed
request. The default remains bounded because that is the shape a fresh Kiro account is measured to
accept.

Schema sanitization is chosen per model id and per keyword, not per family or transport.
`kiroRejectedSchemaKeys(modelId)` returns `KIRO_REJECTED_SCHEMA_KEYS` for every id except those in
`KIRO_SCHEMA_KEY_EXCEPTIONS`, which maps an id to the rejected keys minus the ones a probe measured
it taking. An exception can only widen what a probe covered; it is never "this model accepts
everything".

PR #8451 reports an opus-4.5 probe covering every rejected keyword, so its exception is the empty
set. Its list writes 27 items because `if/then/else` stands for three keys, which is exactly the
29 keys of the set, while the report states that total as 28 — one fewer than the keys its list
names. The accepted keys, not the stated count, are what the exception encodes. It reports a
constrained tool probe on `claude-opus-5.5` and `claude-sonnet-5.5` naming `pattern` and
`maximum`; only those two keys survive for `claude-sonnet-5.5`.

`claude-opus-5.5` also keeps the twelve keys the Claude Desktop (116 tools) and Claude Code
(25 tools) catalogs carry: `$schema`, `additionalProperties`, `pattern`, `format`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `minItems`, `maxItems`, `propertyNames`.
Five days of production traffic with `OCX_KIRO_TOOL_BUDGET=off` sent those catalogs in full to
this id with every key intact: 10,565
HTTP 200 and no `ValidationException`. The other seventeen keys appear in neither catalog and
stay stripped.

The remaining Claude ids on this provider (`claude-opus-5`, `claude-opus-4.8`,
`claude-opus-4.7`, `claude-opus-4.6`, `claude-sonnet-5`, `claude-sonnet-4.6`,
`claude-sonnet-4.5`, `claude-sonnet-4.0`, `claude-haiku-5.5`, `claude-haiku-4.5`) were not
probed for schema keywords and keep the full strip. The scope is deliberate: this wire already
separates Claude models on another field — Haiku 4.5, Opus 4.5 and Sonnet 4.5 reject
`output_config.effort` outright and the 4.6 pair rejects `xhigh` — so a family-wide promise would
be an inference, and a wrong one surfaces as an upstream `ValidationException` for the whole
request rather than a lost hint. The prose contract restates the original schema only when it fits
the instruction budget; otherwise stripped constraints are absent from the model-facing
structured-output request.

Both the client-tool path and the structured-output tool (`kiroStructuredOutputSpec` in
`src/adapters/kiro/structured-output.ts`) pass that set into `sanitizeKiroSchema`, so the two
cannot drift. Root
`oneOf`/`anyOf`/`allOf` flattening in `ensureRootObjectType` stays unconditional for every
model: it is a wire requirement, not a constraint strip.

The Codex tool-catalog nudge is scoped by inbound surface, not by routed model. Requests prepared
from the Anthropic Messages wire carry `_anthropicInbound`
(`src/server/responses/request-prepare.ts`), and `src/adapters/kiro/payload.ts` omits the nudge
for them: its text names Codex-only concepts (code mode, neighboring-agent tool bans) that a
Claude Code or Claude Desktop turn does not have, and every such client sends its own tool rules.
A non-Claude model routed from that surface therefore drops the nudge too, while the same model
keeps it on the Codex surface. Coverage: `tests/providers/kiro/kiro-tool-catalog.test.ts`.

## Kiro Responses text controls

Kiro shares the Responses freeform restoration boundary in
`src/responses/apply-patch-envelope.ts`: contractual `input` wrappers are unwrapped, while alternate
field and outer-fence recovery is limited to unambiguous bare or `default.`-prefixed `exec` and `apply_patch` bodies.

`text.verbosity` and `text.format: {"type":"text"}` are preferences, not contracts; they are
accepted and dropped, because `buildKiroPayload` composes `conversationState` from parsed fields
and never forwards the raw body.

> Decision record: [ADR-0061](../decisions/ADR-0061-kiro-responses-text-controls.md)

### Kiro structured output

`text.format` of type `json_schema` or `json_object` (`options.textFormat`; on `/v1/messages` it
comes from `output_config.format`) is a contract the CodeWhisperer wire has no response mode for.
`src/adapters/kiro/structured-output.ts` emulates it with the private terminal tool
`codex_kiro_structured_output`, reserved against client tools in `src/adapters/kiro-wire.ts`:

- The tool's input schema is the caller's schema, stripped of the keywords `kiroRejectedSchemaKeys`
  lists for that model id, exactly as a client tool schema is. A root that
  is not a plain `type: "object"` (array, scalar, root `anyOf`/`oneOf`/`allOf`/`$ref`) is wrapped
  as `{value: <schema>}` with `$defs`/`definitions` hoisted and every other local `$ref` (`#`,
  `#/items`, ...) re-pointed under `#/properties/value`, rather than flattened the way
  `src/adapters/kiro-tools.ts` flattens ordinary argument schemas. `json_object` advertises
  `{type: "object"}`. Sanitization copies `const`, `enum`, `default` and `examples` verbatim,
  because they hold data whose keys only look like keywords.
- It replaces `codex_kiro_final_answer` as the terminal channel and forces completion mode
  `required` even on a tool-free turn. Client tools are still advertised ahead of it; a tool-free
  turn carries no tool-catalog nudge. The prose contract restates the caller's unsanitized schema
  when it fits the injected-instruction budget, and is otherwise sent without it.
- The stream relays a valid call's input as one `final_answer` text delta and surfaces no tool
  call. The direct form relays the model's bytes; the wrapped form relays the original bytes of
  `value`, so numbers past 2^53 or the double range are never rewritten. A value past the reader's
  512-level nesting limit is refused rather than re-serialized.
  Without `strict: true`, validation is light: the input parses, the root matches the schema's declared `type` (or, for a root `anyOf`/`oneOf` whose branches all declare one, one of the branch types), and the
  root's `required` keys are present. With `strict: true`, `src/adapters/kiro/structured-output-schema.ts`
  prepares the original schema into a validation graph once, at the boundary, and validates the whole
  value exactly and in bounded work. A strict format whose schema is missing or not a JSON object
  (such as `false`) is refused. Anything outside this subset is refused before anything is sent,
  with the same refusal structured output had before emulation:
  (A Messages `output_config.format` schema counts as strict regardless of the `strict` its
  Responses translation states: `src/server/responses/request-prepare.ts` sets the process-local
  `_structuredOutputConformance` for Anthropic inbound requests.)
  - `type` (a known type or a non-empty array of them) with no repeated type, `properties`, `required`,
    `additionalProperties` (boolean or schema), single-schema `items`, `enum`, `const`, `anyOf`.
    A `const` or `enum` literal that contains a number is refused: the request arrives parsed, so
    `1.0000000000000001` is already `1`, and exact equality could accept a value the caller excluded.
  - `$ref` only as `#/$defs/<name>` or `#/definitions/<name>` naming a root definition, with no
    JSON Pointer escape other than `~0`/`~1`; the
    fragment is percent-decoded before its segments are read, so an encoded `/` is a separator;
    `$defs`/`definitions` only at the root. Root-relative references (`#`, `#/properties/...`),
    references into annotations (`#/default`), remote references, and a cycle of `$ref`/`anyOf`
    edges that consumes none of the value are refused. Recursion through properties or items is allowed.
    A `$ref` beside an assertion keyword is refused, because drafts disagree on whether those
    siblings apply; annotations and root `$defs`/`definitions` beside it are fine. A `$id` below the
    root (a new resource that references would resolve against) and `$anchor`/`$dynamicAnchor` are refused.
  - `minLength`, `maxLength`, `minItems`, `maxItems` as non-negative safe integers.
  - `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` must be a safe integer or a
    non-integer with at most 15 significant digits. This is a heuristic: a bound written with more
    digits than a double holds can still arrive rounded, so a value within about one unit in the last
    place of the bound may be judged on the wrong side. The model's numbers are compared by their
    original text with exact decimal arithmetic (`src/adapters/kiro/structured-output-json.ts`).
  - `multipleOf`, `pattern` and `patternProperties` are refused: `multipleOf` is exact equality on
    a possibly rounded number, and a regular expression run against model output can take
    super-linear time on the request path.
  - Annotations (`title`, `description`, `default`, `examples`, ...) are ignored.

  One validation visits at most 10,000 schema nodes plus 16 per JSON value in the answer, and one
  depth limit of 128 schema levels spans references, `anyOf` branches, properties and items; the
  reader stops at 512 levels of nesting. A value that needs more is non-conforming (it takes the
  bounded retry like any invalid answer), so a recursive `anyOf` cannot branch exponentially and a
  deep value cannot exhaust the stack. `const`/`enum` comparisons, each pass over a `required`
  list or an object's entries, string length checks and number comparisons (each number parsed once) are charged to the same budget, long strings
  in proportion to their length. Preparation is bounded too: a schema with more than
  10,000 nodes, or more than 10,000 JSON values across its `const`/`enum` literals, is refused, and
  the reference-cycle check is linear in nodes and edges. Validation problems and refusals are fixed
  categories: they never quote a path, a property name, or a schema key outside the JSON Schema
  vocabulary, because they reach the caller.
- A clean-stop text answer (`END_TURN`, `STOP_SEQUENCE`, or no stop reason) that is itself the
  JSON, optionally in one whole-message code fence, is accepted without a retry. Prose, an empty clean response, or a tool
  input that fails validation (including truncated JSON), takes the one bounded `text_fallback` retry with a structured-output
  retry instruction, but only after a clean stop: under `MAX_TOKENS`, a content filter or an exhausted context window the stop's own terminal applies, because a retry would hit the same limit or verdict. The retry accepts JSON text only after a clean stop too. If the retry yields neither a valid call nor JSON text, including an empty or reasoning-only retry, the turn ends with a
  non-retryable 502 `invalid_kiro_structured_output` error. Messages renders this locally
  validated failure as `overloaded_error` with the fixed provider-failure message.
- Held prose never reaches a structured-output caller: every drain of held events drops text and
  releases only non-text events. Commentary that precedes a real client tool call is released with
  that call, as on ordinary turns.
- A call to whichever private tool the turn did not advertise is a protocol error, never a client
  tool call.

Coverage: `tests/providers/kiro/kiro-structured-output.test.ts`, `tests/providers/kiro/kiro-structured-output-strict.test.ts` and
`tests/server/server-kiro-structured-output-e2e.test.ts`.

> Decision record: [ADR-8071](../decisions/ADR-8071-kiro-structured-output-emulation.md)

## Bounded fallback HTTP errors

Tool-enabled turns in `src/adapters/kiro/stream.ts` hold ordinary text through the one
bounded completion retry. A valid private final answer or accepted retry text supersedes
first-attempt prose, so the client receives one final answer. A real tool call releases
held progress as commentary before the tool; failed validation also releases progress
and preserves the non-retryable boundary. Held events stay charged to the translator
budget until emitted, discarded, or cancelled; replay collectors are released after
retry construction. Native `END_TURN` and `STOP_SEQUENCE` alone do not distinguish
progress from an answer and therefore still require validation. Normal private completion
and real tool calls need no completion retry.
Validation also fires when the held text already was the answer: claude-sonnet-5 answers a
trivial request in plain text with `END_TURN`, where the 5.5 models call the completion tool.
The retry instruction (`KIRO_COMPLETION_RETRY_MESSAGE`) therefore states that ordinary text has
not reached the user and asks for an already complete reply to be resubmitted unchanged through
the completion tool, rather than telling the model to continue an existing task, which it read as
the user's next message and answered with "no active task to continue" in place of the real answer.
Coverage: `tests/providers/kiro/kiro-completion-retry-wording.test.ts`.
When `completionMode === "required"`, `buildRequest` snapshots an explicit allowlist of Kiro-consumed fields (`modelId`, `previousResponseId`, `context`, `stream`, `options`, `_kiroAuthContext`, `_providerContinuation.kiro`, `_anthropicInbound`, `_structuredOutput`, and `_structuredOutputConformance`) for the bounded retry, keeping request-scoped runtime handles (such as `_acpResumeOwner`, `_advisorGuard`, and `_compactionRetention`) out of `structuredClone` and leaving the original request intact.

A turn can carry a real tool call and the private completion call together, in either order.
The turn then continues through the real tools: the parser drops the completion call, ends the
turn with `endTurn: false`, and logs one `[kiro] dropped the private final-answer call` line. The
answer is held until the stream ends and is never relayed, so the drop is invisible to the client;
only the model's ordinary prose and reasoning, released as commentary with the tool call, precede
the tool. A second completion call, a completion call while `disabled`, and a malformed completion
stay protocol errors.
Coverage: `tests/providers/kiro/kiro-single-final.test.ts`,
`tests/providers/kiro/kiro-completion-with-real-tools.test.ts` and
`tests/server/server-kiro-completion-e2e.test.ts`.

## Content-filter stops

A `metadataEvent` `stopReason` of `CONTENT_FILTERED` or `GUARDRAIL_INTERVENED` is mapped in every completion mode (`disabled`, `required`, and the bounded `text_fallback` retry) before any empty-stream or fallback classification. For Claude models it is the model's own safety classifier, deterministic for that context, so the adapter ends the turn with the non-retryable `content_filter` incomplete and never starts a completion retry. Claude outbound renders it as `stop_reason: "refusal"`; Responses delivers a terminal `response.failed` with `invalid_prompt` (`src/bridge/terminal-refusal.ts`); the empty-completion guard passes it through. Text that streamed before the filter is not promoted to a final answer. A validated final answer and a real tool call keep their precedence over the stop. When the bounded retry is the attempt that gets filtered, neither attempt produced an accepted answer, so the first attempt's held progress is released (retry text normally supersedes it) and the retry's partial text follows as commentary.

Kiro attaches `stopDetails.refusal` (`category`, `explanation`) to the stop. `src/adapters/kiro-events.ts` reads it leniently, so a malformed shape drops only the details, and bounds both fields. The incomplete message carries them: `Kiro stopped with CONTENT_FILTERED, category BIO: <explanation>`. Before this, a tool-less turn (`disabled` mode carries no content when refused) fell through to the replay-safe `empty_kiro_stream`, which Claude clients saw as a retryable 502 overload. A stream with no content and no stop reason is still `empty_kiro_stream` and stays retryable.
Coverage: `tests/providers/kiro/kiro-content-filter.test.ts` and `tests/server/server-kiro-refusal-e2e.test.ts`.

`src/adapters/kiro-retry.ts` names exhausted-budget destinations only through the [bounded error-label contract](../data-planes/error-detail.md#client-error-bodies-chat); the shared constructor removes configured URL userinfo, path, query and fragment. It uses the configured executor for every generation send and may try the existing `q.{region}.amazonaws.com` host once after a canonical-host HTTP 502/503/504 before output, subject to the same send budget. Reset, 429, alternate, and completion-fallback sends wait for a pacing slot; only the first send is pre-paid. Kiro web-search turns are paced as well. A header deadline before the physical-send receipt maps to HTTP 504. A POST header deadline after the receipt maps to the [terminal replay refusal](../data-planes/replay-refusals.md). Caller cancellation remains an abort. Final HTTP 5xx text is fixed for clients, and opt-in provider diagnostics carry only closed-set status and classification codes.

When a first Kiro stream needs a completion fallback, the fallback response's non-success
body is read through the shared display-safe bounded reader with the attempt's abort signal.
The adapter emits an error with the upstream status and does not emit a successful completion.
A body that exceeds the reader's limit is cancelled and cannot contribute unbounded text to
the error message. Coverage: `tests/providers/kiro/kiro-fallback-error-body.test.ts`.

## Kiro reasoning round-trip (`signature`)

Kiro never returns plaintext reasoning for its **GPT-5.6 family** (`gpt-5.6-sol`, `-terra`,
`-luna`): `reasoningContentEvent` carries a KMS-encrypted blob rather than readable reasoning. It
arrives on `signature`, holding the `.KTR~~…` value verbatim, which is what every capture of those
models sent. The event's `text` field is not absent — every captured GPT-5.6 frame left a literal
`"..."` placeholder there, which the adapter forwards as a `reasoning_raw_delta` — but it never
carries model reasoning, so `signature` is the only field worth replaying
(`tests/providers/kiro/kiro-reasoning-roundtrip.test.ts`).
Their `additionalModelRequestFieldsSchema` (`ListAvailableModels`) accepts only
`reasoning.effort` with `additionalProperties: false` — there is no display/summary opt-in, so this
is the only reasoning these models can return, and all three select that native field
(`KIRO_NATIVE_EFFORT_FIELDS` in `src/adapters/kiro/reasoning.ts`). Kiro's own CLI replays the blob
on the matching `assistantResponseMessage.reasoningContent` to preserve model reasoning across
turns; dropping it makes every turn restart without the previous turn's reasoning. Verified on
kiro-cli 2.14.1 and 2.16.0, all three models.

Native effort admission is narrower than model eligibility, and the narrowing lives in
`kiroNativeEffortField` rather than in `KIRO_NATIVE_EFFORT_FIELDS` alone
(`src/adapters/kiro/reasoning.ts`): a model can be in the field table and still send an
individual rung on the emulated path. Luna and terra send only `low`, `medium`, `high`, and
`max` on the native field, and their `xhigh` keeps the previous emulated thinking tags because
that native rung is unverified. On the Claude side, `claude-opus-4.6` and `claude-sonnet-4.6`
reject a native `xhigh` (HTTP 400 in the 2026-11-07 probe), so `KIRO_NO_XHIGH_NATIVE_MODELS`
routes that rung to the emulated block instead.

The Claude Opus and Sonnet 5.6 rows are preemptive as of 2026-12-22: Kiro had not listed
them, and their native `output_config` effort fields mirror 5.5 without a live probe. Their
schema-key handling retains the default restrictions; the 5.5 exceptions do not extend to 5.6.
Sonnet 5.6 mirrors Sonnet 5.5 for the legacy `minimal` emulation path.

`KIRO_NATIVE_EFFORTS` is `low`, `medium`, `high`, `xhigh`, `max`. For `minimal`
`buildKiroPayload` throws, and the request becomes HTTP 400 `invalid_request_error` before
anything is sent, unless `kiroEmulatesUnsupportedEffort` accepts the model. Responses includes
the adapter detail; Messages and Chat Completions use the fixed request-rejected message.
`minimal` is the only outside-ladder value a caller's own request can deliver: the
Responses parser folds `ultra` to `max` for both surfaces — the Messages translator copies
`output_config.effort` through verbatim and hands the translated body to the same parser — and
combo resolution draws from the catalog's `low`..`max` ladder. The emulation set includes the seven
Claude ids #8451 moved to native effort —
`claude-opus-4.8`, `claude-opus-4.7`, `claude-opus-4.6`, `claude-sonnet-5.5`, `claude-sonnet-5`,
`claude-sonnet-4.6`, `claude-haiku-5.5` — and they emulated every effort before the change, so
they keep the emulated block for `minimal` instead of failing a request they used to serve.
`claude-opus-5` and `claude-opus-5.5` are deliberately absent: they had native effort before the
change, so `minimal` stays an error for them, as it is for the GPT models with native effort.

An operator pin is applied after parsing by `applyPinnedEffort` (`src/server/effort-policy.ts`),
so `ultra` reaches `buildKiroPayload`. For models in `KIRO_NATIVE_EFFORT_FIELDS`, the builder
folds it to native `max` before validating and emitting the wire field. Models outside the table
keep the emulated path: `kiroThinkingBudget` has no `ultra` entry, so the request is sent without
a reasoning signal. Other unsupported values still fail native validation.
`tests/providers/kiro/kiro-pinned-effort-ultra.test.ts` covers the pin forms and client surfaces.

The split is operator-visible. A `minimal` request reaches the seven and Sonnet 5.6 as emulated thinking
block with no error, while the same request to Opus 5, Opus 5.5 or a native GPT model is a 400
`invalid_request_error` with the surface split described above. This is an enumerated fallback,
not a general unknown-effort path: a value outside both the ladder and this set still throws. A
future shared effort rung does not widen any of these allowlists.

The two members of `reasoningContent` are not interchangeable. The wire validates the shape of the
member rather than its content, and the signature is not base64 — its alphabet contains `.` and
`~` — so a blob replayed as `redactedContent` is rejected with `REQUEST_BODY_INVALID`
("Improperly formed request"). `signature` therefore takes the verbatim value and
`redactedContent` remains the home for the base64 shape another model may send. Which field a blob
arrived on is carried by the blob itself, one opaque string with a `signature:` tag, rather than by
a second value that could drift from it; provider data cannot forge the tag, because base64 has no
colon.

The Claude 4.6+/5 entries advertise a different, richer contract (`thinking.type` adaptive/disabled,
`thinking.display` summarized/omitted, `output_config.effort`, `max_tokens`) and are not covered by
that measurement; older Claude, deepseek, minimax, glm, and qwen entries advertise no additional
fields at all. The handling below keys off the wire field, not the model id, so any model that
sends either member round-trips.

- The tagged blob rides the existing `ocxr1:` envelope as `krc`
  (`src/responses/reasoning-envelope.ts`) on an envelope-only reasoning item — `summary: []`, no
  text deltas — so it stays invisible in the Codex app while round-tripping, exactly like the
  hidden-thinking path.
- **Pairing is backwards.** Kiro emits `reasoningContentEvent` at the END of an assistant turn,
  after content AND tool calls. A `krc`-only item therefore belongs to the turn that already
  closed, so the parser attaches it to the PRECEDING assistant message rather than folding it into
  the following turn like ordinary reasoning (`src/responses/parser.ts`). With no assistant turn to
  own it, the blob is dropped rather than mis-paired.
- The blob lives on `OcxAssistantMessage.kiroRedactedReasoning`, not on a thinking content part, so
  no other adapter replays provider-private state if the conversation switches providers.

Kiro reports context pressure in its own `contextUsageEvent`, which is the authoritative source. On
every capture taken (2.14.1 and 2.16.0) `metadataEvent` carried only `stopReason` — which is why
reading the percentage from `metadataEvent` alone never saw a value — but the parser still accepts a
finite `contextUsagePercentage` (and a `tokenUsage` block) there as a fallback, so a value parsed
from `metadataEvent` is legitimate rather than impossible. Both feed the same field, and any
positive value overwrites an earlier one.

When no usable context percentage is available, `src/adapters/kiro/usage.ts` estimates the
walked payload using the shared CJK classifier, including both UTF-16 units of supplementary Han.
Kiro's wire expansion applies only to the non-CJK bucket, and the payload adds entry framing.
`tests/providers/kiro/kiro-wire-estimate.test.ts` covers the wire estimate and streamed context
usage when supplementary Han is mixed with other scripts.

Spend arrives in `meteringEvent` as **credits, not tokens**. Kiro token usage stays estimated
unless a `metadataEvent` carries a `tokenUsage` block; no captured response did. That block is the
only frame that yields a measured count: the parser marks the usage `upstreamReported`,
`mergeKiroUsage` keeps the mark only when both legs of a two-leg turn have it, and
`usageForFinalLog` (`src/usage/log-normalize.ts`) then skips the provider-wide estimated mark while
`finalizedUsage` (`src/server/request-log.ts`) skips the local input floor. A turn without
`tokenUsage`, a leg without it, and a count read off the bridged Responses wire all keep the
estimated mark. The parser preserves
`meteringEvent` unit/usage (`amount` is an alias) and optional `unitPlural`; credit readings populate
`OcxUsage.providerCredits` independently of token metadata. The latest reading within a response
is a snapshot; separate completion-fallback responses add their credits only when both report them.
Partially observed credits use the invalid-reading sentinel and the configured credit charge is
unavailable; both missing readings retain the legacy absent form, and measured zero stays zero. A retry failure after physical dispatch leaves credits incomplete; a failure before dispatch preserves the first reading. When either the initial or fallback transport dispatches more than once, only its final response can supply a reading, so any observed credit total remains incomplete.
`initial-response` carries `conversationId` through the same
validated provider-state path as `messageMetadataEvent`. Unknown event types produce opt-in
`debugProviderDiagnostic` entries containing only the event-type length, never the raw header or payload.
The final usage row records summed request spend across billed physical sends; sealed attempt
rows preserve per-serving-account spend in `src/usage/log.ts`.
Coverage: `tests/providers/kiro/kiro-metering-events.test.ts`,
`tests/providers/kiro/kiro-metering-usage.test.ts`, and
`tests/server/server-kiro-completion-e2e.test.ts`.

## Image count limits

`src/adapters/kiro-images.ts` limits each user input message to 20 inline images and
the whole `GenerateAssistantResponse` request to 100. It applies the per-message
limit first, then removes the oldest structurally usable history images to meet
the request count before applying the separate 18 MiB image byte budget.
A bounded text marker remains in each affected message; the current turn's
newest images are retained.

## Remote image references

Kiro's wire inlines base64 bytes only, so a remote `https` image reference cannot be
sent. It used to be dropped with neither bytes nor any marker, so the payload and the
evidence that an attachment existed both disappeared.

`countKiroUninlinableImages` counts non-`data:` image references, and the payload
builder appends a bounded marker to that turn's text. The
marker is appended before `rawGroupText` is computed, because adjacency grouping
rebuilds a turn's content from its collected texts and would otherwise discard it.

No fetch is introduced: resolving the reference server-side would add an outbound
request on a request path. The marker carries a count and no URL, because a remote
image URL can carry a signed token.

Malformed `data:` image URLs that lack a comma or image bytes also cannot be
inlined. `kiroImageOmissionMarker` reports those separately from remote references,
without echoing the URL or its bytes. The payload builder carries that marker in
both user turns and tool results, including grouped adjacent tool outputs.

Translated audio/file admission follows the [final-adapter input contract](../adapters/registry.md#untranslated-input-media); native raw passthrough remains separate.
