---
title: Sub-agent Surface (v1 / base / v2 / v2-plaintext)
description: Control how Codex spawns and manages sub-agents across all models.
---

## What sub-agents are

A sub-agent is a separate Codex worker that the main agent can create for a focused task. It has its
own context and tools, so several independent tasks can run in parallel. opencodex controls which
Codex collaboration surface exposes those workers, which models Codex offers for them, and how a
failed model can fall back. It does not decide when your main agent must delegate.

## Modes

Choose the mode for **new sessions**. Existing sessions keep the surface they started with.

| Mode | What Codex gets | Who should pick it |
| --- | --- | --- |
| **v1** (default) | Classic namespaced `spawn_agent`, `send_input`, `resume_agent`, and `close_agent` tools. A spawn can select another model directly. | Anyone who delegates across providers, especially native-to-routed children. This is what a fresh install ships with. |
| **base** | Upstream model pins. Models without a pin follow the Codex `multi_agent_v2` feature flag. | Operators who want Codex to supply the defaults. |
| **v2** | Flat `spawn_agent`, `send_message`, `followup_task`, `interrupt_agent`, and agent-list tools, with concurrent sessions. | Users who want the newer concurrent workflow and understand model inheritance and the encrypted-task limitation below. |
| **v2-plaintext** | The v2 tools with experimental plaintext delivery on eligible routes. | Users who accept that task text can remain in history and provider requests. |

In **v2**, **Keep ChatGPT on v1** (`keepNativeChatGptOnV1`) sets ChatGPT-native parents to v1
so they can delegate to routed models. Routed parents default to v2. Some third-party Responses
routes also produce encrypted tasks that a routed child cannot read. In that case, set the
affected parent to v1.

### Choose a mode for one model

For a routed model, copy the full ID from `ocx models live` while the proxy is running.
Keep the provider prefix. For example, `ZQ/gpt-6.2-sol` and the native `gpt-6.2-sol` are separate entries.

For a native model tied to one account, copy `<selector>/<model>` from the synced Codex catalog.
The prefix is the configured account selector. For standard native models, `ocx models live`
shows only the bare ID, which selects a different entry.

These commands select v1 for the routed parent in new sessions and show the saved settings.

```bash
ocx v2 model-mode ZQ/gpt-6.2-sol v1
ocx v2 status
```

In **base** mode, if the global `multi_agent_v2` override is on, review the effect on other
unpinned models before running `ocx v2 off`. The CLI refuses the v1 entry until that override
is off. In the other modes, adding a v1 entry turns the override off automatically.

An entry in `multiAgentModeByModel` takes priority over both the selected mode and **Keep
ChatGPT on v1**. The same entry applies when that model is a child. The roster has no separate
mode selector. Use `ocx v2 model-mode ZQ/gpt-6.2-sol default` to remove just this entry.

Choosing `v2-plaintext` for a model requires `--acknowledge-plaintext-agent-messages`.
It applies to eligible requests, including later requests from existing v2 sessions. It
does not rewrite stored history or make arbitrary third-party Responses routes compatible.
See [V2 plaintext agent messages](/reference/configuration/agents/#plaintext-v2-agent-messages).

:::tip[Not sure?]
Start with **v1**, the default for new installations. On v2, a native ChatGPT parent can send
an encrypted task that a routed child cannot read. Before choosing **base** or **v2**, see
[Why v1 is the default](/guides/subagent-v1-default/).
:::

## Model switches and side-chat compaction

Codex can compact inherited history before the first turn of a side chat or after a model switch.
One trigger compares the previous and destination models' `comp_hash` compatibility markers:
when both are present and differ, Codex compacts even if the history fits the destination's context.

OpenCodex represents unknown compatibility for routed models as `comp_hash: null`, instead of
inventing an `"opencodex"` marker or copying one from a native template. Catalog rebuilds also clear
those old markers on OpenCodex rows retained during a provider discovery outage. Native models and
explicit Codex-forward aliases keep their upstream markers, so genuine native incompatibility
checks still apply. This behavior is independent of the v1/v2 sub-agent surface and the model
configured to perform compaction.

Normal context and token-limit compaction still applies. This change removes the synthetic
hash mismatch; it does not select which visible messages a side chat inherits or restore original
messages from an already compacted context. Provider content support remains a separate constraint.

## External task input

Codex can deliver a task's initial input or follow-up in a result-shaped envelope
without a `call_id`. On translated routes, OpenCodex recognizes only the complete
`function_call_output` shape with nonblank `id`, `name` and `namespace` and supported
text/image output, then treats it as a user turn. This also starts the new conversation
boundary during continuation and clears pending reasoning from the preceding turn.
Generated developer guidance is placed before the current task in both parsed
messages and saved raw history, preserving the same order when that history is replayed.

Malformed, empty, opaque or incomplete envelopes still fail validation. Actual tool
results keep their required `call_id`; native passthrough and routed (portable) compaction apply the same user-turn mapping to their raw bodies; the direct native `/responses/compact` forward keeps its existing raw-input handling. See [the adapter contract](/reference/adapters/#external-task-input-on-translated-responses-routes).

## How it works

For models without their own entry, the selected mode sets `multi_agent_version` in the catalog.

- **v1** selects `"v1"`.
- **base** restores upstream pins. Unpinned entries follow the native `multi_agent_v2` feature flag.
- **v2** selects `"v2"`. With **Keep ChatGPT on v1**, ChatGPT-native rows use `"v1"` instead.
- **v2-plaintext** selects `"v2"` with the global override off and enables experimental plaintext delivery on eligible routes.

opencodex applies this as the final pass to both the live `/v1/models` catalog and the catalog synced
to disk. That is why a mode change affects newly created App, CLI, and TUI sessions consistently.

A v2 parent can delegate to a model pinned to `"v1"`. The child can finish the task but cannot
delegate it further. A `null` or missing `multi_agent_version` also allows a leaf worker.
Only `"v2"` allows further delegation. Codex skips `"disabled"` rows on v2.

## Which models `spawn_agent` advertises

Codex advertises at most 16 models for `spawn_agent` (five before Codex 0.171), and it chooses them
itself: it sorts the picker-visible catalog rows by `priority`, lowest first, and takes the first
16. Depending on the Codex version and session, the agent reads that list in the tool description,
in its context, or through the `list_agent_models` tool. The roster on the **Subagents** page (`subagentModels`) shapes that list only by giving its
models the lowest priorities in roster order (from `0`, without account selectors). It
does not limit the list to the roster.

When you feature fewer than 16 models, Codex fills the remaining slots with the next rows by
priority. You did not choose those rows, and the dashboard does not show which ones they are. They
depend on the catalog:

| Catalog | Rows that fill the remaining slots |
| --- | --- |
| No Codex account selectors | Other routed `provider/model` rows. They all share one priority (`5`, or `16` behind a roster of more than five models), so they appear by provider name and then model id, alphabetically. Unfeatured native GPT rows use `featured.length + 100 + sourcePriority`, preserving native source order behind those routed rows. |
| Codex account selectors | Account-qualified native rows (`<selector>/<native-model>`), which directly follow the featured rows. Unfeatured routed rows move to priority `1005` and come after them. |

For example, with no account selectors and this roster:

```json
{ "subagentModels": ["xai/grok-4.5", "anthropic/claude-sonnet-5"] }
```

| Slot | Model | Priority | Why |
| ---: | --- | ---: | --- |
| 1 | `xai/grok-4.5` | `0` | First roster entry |
| 2 | `anthropic/claude-sonnet-5` | `1` | Second roster entry |
| 3 | `deepseek/deepseek-v4-flash` | `5` | First remaining routed row alphabetically |
| 4 | `google/gemini-3-pro` | `5` | Next routed row |
| 5 | `moonshot/kimi-k3` | `5` | Next routed row |
| 6 to 16 | `zai/glm-5.2`, then native GPT rows | `5`, then `102 + sourcePriority` | Remaining rows, until 16 are listed |

The native source rank uses current discovery before the pristine backup, exact-model retained
source rank and upstream snapshot, with fallback `9`. Repeated sync and feature/unfeature preserve
that unbanded rank. The live list, published catalog and cache agree for equal inputs. See
[Model ordering](/guides/model-ordering/) for validation and picker-order overrides.

With an empty roster, opencodex pins nothing and the list follows the catalog's normal
priorities.

The filled slots are ordinary advertisements, so the main agent may pick one of those models.
The list is also not an allowlist: Codex accepts a catalog model outside the 16 when the main
agent names it exactly. A nickname or an id without its provider prefix is refused as an unknown
model. To control what Codex advertises:

- Feature 16 models. With a full roster, no slot is left to fill.
- Disable a model you never want offered, or leave it out of its provider's `selectedModels`.
  A disabled or unselected model leaves the picker and cannot fill a slot.
- `modelPickerOrder` changes the priorities Codex sorts by. A routed-only list moves the listed
  unfeatured rows to `1000` and up, so the unlisted routed rows fill the slots first. A list that
  contains a bare native id orders the complete picker, featured rows included: listed rows come
  first and take the advertised slots before any unlisted row. See
  [Model ordering](/guides/model-ordering/).

On v2, Codex skips rows pinned `"disabled"` before it takes the 16; otherwise the window works
the same way. The opencodex v2 guidance roster (`{{roster}}`) names only configured roster models
inside the 16, so filler models appear in Codex's own list and never in opencodex
guidance. When a long roster does not fit the guidance budget, the first models are named and the
rest are counted. Codex reads the catalog when a session starts, so a roster change applies to new
sessions.

## Any model

Codex runs a sub-agent on any catalog model named by its exact id, but it shows its agent at most
16 of them. When you ask for a model outside that list, or use a short name such as "Astra 6.3",
the agent can answer that the model is unavailable, or run the work on another one.

**Any model**, the last setting of the Codex delegation panel on the **Subagents** page, sends the
agent the id of every enabled model with these rules:

- When you name a model, the agent passes the matching id. Word order, spacing and a missing
  provider prefix do not matter.
- When several ids match, it takes the one with the provider prefix of the current session, then
  the one without a prefix, then the first in catalog order, and tells you which id it used.
- When none matches, it says so and does not pick another model.
- When you name no model, the default runs.

**When no model is named** chooses that default: the parent session's model, or one you pick.
A pick is saved as the Codex default, as described under
[Delegation model and effort](#delegation-model-and-effort), so it applies to new Codex tasks after
the next sync or restart. While **Any model** is on, this menu replaces **Model to call first** and
**Also save as a Codex default**.

The setting is off by default and works on v1 and v2:

```bash
ocx agent injection set --any-model on
```

- Only enabled models are listed. Codex checks each id against its own catalog, and opencodex cannot
  bypass that check. If a model you just enabled is refused, restart Codex so it loads the current
  catalog.
- The list is added to every session that can start sub-agents, about 1,000 tokens for 30 models.
  It stops at 4,000 characters of ids, starting with your Featured models, and says how many it
  left out.
- It is separate from **Tell Codex how to split work**, and it does not make Codex delegate.
- The provider that serves the parent session receives the list of model ids.

## Delegation model and effort

The dashboard's **Sub-agent delegation** controls three related settings:

- `injectionModel` is the preferred worker model named in opencodex guidance.
- `injectionEffort` is the optional `reasoning_effort` to request for that model.
- `injectionPrompt` replaces the built-in v2 guidance text.

Not sure which model to delegate to? **Suggest** beside the delegation model asks for a short
description of the work Codex usually hands off, sizes it with one call to your default Codex model,
and proposes the cheapest sufficient model and an effort from the list the picker offers, with the
reasoning and the signals that would move it up or down. Nothing changes until you choose
**Use this**, which saves exactly like picking the model and effort by hand. The pick follows
the same rules as [role auto-assign](/guides/integrations/#auto-assign): `codexRoleTiers`, then measured
scores when you configured a source, then the model's family, then price.

`multiAgentGuidanceEnabled` defaults to on and is the master switch for opencodex-authored guidance
on both surfaces. Turning it off suppresses both the v2 designation block and v1 proactive text.

For array-form stateless Responses requests, opencodex places generated guidance after leading
system and developer metadata, including developer `additional_tools`, and before conversational
input. Stateful `previous_response_id` continuations reuse tagged guidance only when it matches the latest
tagged item in their trusted replay prefix. Other generated guidance is reused when an exact generated
developer item exists in that prefix. When guidance changes, leading tool protocol stays first and
the replacement is inserted before current conversational input.

These are instructions to the main agent, not a proxy-side spawn router. On v2, a full-history fork
inherits the parent model and rejects model or effort overrides. The generated guidance names the
preferred model and roster but does not prescribe `fork_turns`; when you want that combination
yourself, the spawn must set `fork_turns: "none"` (or a positive partial turn count such as `"3"`)
alongside `model` or `reasoning_effort`, with a self-contained task message.

Custom `injectionPrompt` text can use all four placeholders:

| Placeholder | Replaced with |
| --- | --- |
| `{{model}}` | The effective preferred model for this request. A bare native `injectionModel` is account-qualified only when the request itself targets an explicit account selector. An unresolved or ambiguous bare value becomes an empty string; an unresolved explicit account-qualified or routed id remains unchanged |
| `{{effort}}` | The configured `injectionEffort`, or an empty string |
| `{{roster}}` | The resolved picker-visible, surface-compatible roster |
| `{{fallback}}` | The configured global fallback guidance |

The built-in v2 guidance has a 700-character budget. If it would exceed the budget, opencodex drops
the roster first rather than truncating the core spawn instructions. Built-in guidance fires only
when a preferred model, eligible roster, or fallback chain resolves. A configured `injectionModel`
is sufficient to render a custom prompt; if a bare value cannot resolve uniquely, `{{model}}`
expands to an empty string.

On v1, opencodex injects the same proactive delegation guidance as the v2 recommended preset only
at `max` or `ultra` effort. Only the delegation trigger changes: no separate delegation request is
needed; user instructions, authority, task scope, and collaboration-tool rules still apply.
It does not add a preferred model, roster, fallback list, or custom prompt on v1.
In Codex code mode, opencodex sees the v1 tools when the `exec` tool description lists them. When
Codex defers them for tool search, which it does for every opencodex catalog model, opencodex
relies on the deferred-tool list Codex Desktop sends with the conversation; if that list names
`multi_agent_v1`, the proactive guidance is added. A Codex client that does not send the list gives
opencodex no sign that v1 is available, so the guidance is not added there.

The default-off `syncCodexSubagentDefaults` option is separate from guidance. When opencodex owns
active Codex routing, sync or restart can write the selected values as marker-owned
`[agents] default_subagent_model` and `default_subagent_reasoning_effort` entries in Codex TOML.
opencodex updates or removes only fields bearing its markers. If you edit a managed value in place,
the next sync keeps your value, drops the marker, and treats the field as yours from then on.
Restore also keeps those edits when they recreate previously injected file contents. If
either target field is user-owned, the pair is left unchanged rather than partially written;
ambiguous TOML is rejected without a write. External provider managers and user-owned root
routing also remain authoritative.

## Fallback chains

For a spawned worker, opencodex builds this priority order:

1. The requested primary model.
2. A per-model chain from `subagentModelFallbackByModel` in opencodex config, keyed by
   the requested primary model.
3. The global `subagentModelFallback` list in opencodex config.

Per-role fallback chains belong in opencodex config, not in
`$CODEX_HOME/agents/*.toml`. Codex 0.146+ strictly deserializes agent role files and
rejects `model_fallback` as an unknown field, which skips the entire role definition
(#1190). opencodex can still read a legacy `model_fallback` line from the TOML for
backwards compatibility, but `ocx doctor` warns about it and Codex itself will ignore
the affected role.

Duplicate model ids are removed while preserving the first occurrence. During selection, opencodex
skips candidates that are disabled, unroutable, backed by a disabled provider, marked unhealthy,
inside a cooldown, missing a usable pooled Codex account, or beyond the configured quota threshold.
Availability probes are cached for `subagentModelFallbackPollMs` (60 seconds by default).

Fallback does not make incompatible encrypted tasks readable. When the child task is encrypted for
ChatGPT, selection is restricted to canonical native ChatGPT targets and direct key-auth Responses
routes explicitly trusted with `allowEncryptedV2AgentTasks: true`, even if another external model
appears earlier in the chain. Combos remain canonical-native-only.

## Encrypted v2 task delivery

Codex may send a v2 native-to-routed child task only as backend-encrypted `encrypted_content`. That
payload can be read by the native ChatGPT backend, but not by an external provider. This is the
known [#92 limitation](https://github.com/lidge-jun/opencodex/issues/92).

opencodex fails safely instead of forwarding an empty or unreadable task:

- An ineligible direct non-native route returns HTTP 400 with
  `error.code = "unreadable_encrypted_agent_task"` and does not echo the ciphertext. An eligible
  direct key-auth Responses provider that explicitly opts in with
  `allowEncryptedV2AgentTasks: true` instead receives the opaque ciphertext and bypasses this error.
- A combo first considers canonical native ChatGPT targets. If none is available or their attempts
  are exhausted, enabled recovery may make the task readable for an available routed target.
  Without successful recovery and an eligible target, unreadable ciphertext is never forwarded.
- A readable plaintext task keeps the normal route and fallback behavior.

With plaintext V2 enabled, a loopback Responses WebSocket without a local API key can continue its own responses on the same connection and thread. Its continuation state stays in bounded memory until the connection closes, reaches 24 hours from the handshake, or the cache evicts the entry. The proxy keeps this state out of response snapshots and spill files. Another socket, a reconnect or HTTP cannot reuse that state. In plaintext V2, a continuation ID missing from the local cache is refused with `previous_response_not_found`, including on custom Responses gateways and combos. Resend the full conversation without `previous_response_id`; this also applies to callers with a local API key, and a gateway account cannot supply the missing local ownership proof. A delegated child can start a fresh plaintext task on its own connection. Callers with a local API key keep their existing retention policy. Recovered bodies marked non-persistable remain unstored.

Recovery options are to select a native ChatGPT child, explicitly trust a direct key-auth Responses
relay that can consume the opaque payload, add a native ChatGPT target to the combo, use v1 for
heterogeneous-provider delegation, or resend the task as plaintext v2 `agent_message` content when
you control the caller.

An experimental, disabled-by-default `agentTaskRecovery` option can recover this specific native-
to-routed shape through a raw Responses passthrough to the fixed ChatGPT `/responses` endpoint using
the incoming credential shape used by the canonical `openai` provider with `authMode: "forward"`.
Recovery is available only while the proxy is bound to loopback. It never substitutes API-key
authentication, another provider credential, or another Codex account. Only `authorization`, matching
`chatgpt-account-id`, `originator`, and optional `openai-beta`/`user-agent` metadata are forwarded;
`content-type` and `accept` are generated locally, and no other caller headers cross the boundary.
It consumes quota, adds latency, briefly retains recovered plaintext in a bounded in-memory cache,
and depends on undocumented ChatGPT backend behavior. Because a model returns the recovered text,
byte-for-byte fidelity is not guaranteed. It rejects generic/API-key proxy callers. Failed recovery before any native attempt returns
`unreadable_encrypted_agent_task`; after native attempts have failed, their last error is retained. See
[Agent configuration: Encrypted v2 task recovery](/reference/configuration/agents/#encrypted-v2-task-recovery)
for the full trust boundary and configuration.

The same recovery also covers a live thread switched from a native ChatGPT model to a routed one.
Such a thread replays a backend-minted encrypted agent message on every later turn, so before
[#4089](https://github.com/lidge-jun/opencodex/issues/4089) it failed closed on every turn and the
only workaround was to start a new thread. That switch turn is not a spawn, so the direct routed
path no longer restricts recovery to spawned child turns; combo recovery still does.

Combo routing prefers a selectable canonical native ChatGPT target for encrypted tasks. If none
is usable, or native authorization attempts are exhausted, an explicitly enabled recovery may
make the task readable for one available routed target. All recovery trust and no-persistence
guards above still apply; a configured but disabled or cooling native target does not block this
fallback, and cancellation never becomes an unreadable-task error.

## Rejected encrypted history

An upstream Responses server can reject encrypted parts in earlier function/custom-tool
output or `agent_message` content with `Encrypted function output content could not be decrypted or decoded.`. Before
any output is committed, opencodex replaces those parts with `[encrypted content omitted]`
and rebuilds the request once. The surrounding readable content stays intact; the
omitted content is not decrypted or recovered by this retry.

If the rebuilt request receives another bare SSE `error` followed by EOF, both relay
modes preserve the error message in a `response.failed` terminal instead of reporting
`adapter_eof`. Other upstream `response.failed` events remain SSE failures. This history
recovery does not change the encrypted v2 task-delivery restrictions described above.

## Changing the mode

### GUI

- **Dashboard** and **Models** offer the global modes **v1**, **base** and **v2**. When supported,
  **v2-plaintext** requires confirmation. Use the CLI for per-model settings.
- **Dashboard** → **Sub-agent delegation**: set guidance model/effort and the native-default opt-in.
- **Subagents**: choose and order the roster and configure the global fallback chain.

### CLI

Use `ocx v2` for the collaboration surface and native feature settings:

```bash
ocx v2 status
ocx v2 mode v1
ocx v2 mode default
ocx v2 mode v2
ocx v2 threads 8
```

Use `ocx agent` for delegation, roster, and fallback settings. Set effort caps with `ocx effort`.

```bash
ocx agent status
ocx agent injection set --model anthropic/claude-sonnet-5 --effort xhigh
ocx agent injection suggest "read-only searches across the repo" --apply
ocx agent subagents set gpt-5.6-sol,anthropic/claude-sonnet-5
ocx agent fallback set gpt-5.6-luna,xai/grok-4.5 --poll-ms 60000
ocx effort set --subagent max
```

The top-level `ocx effort` command is the canonical entry point for effort inspection and caps (e.g. `ocx effort high`, `ocx effort status`, `ocx effort clear`). Note that `ocx effort clear` removes active main-agent and sub-agent caps while leaving delegation `injectionEffort` untouched (use `ocx effort set --injection -` or `ocx agent injection set --effort -` to clear injection effort).

Pass `-` to clear a nullable `ocx agent injection` value, or use the relevant `clear` action for a
roster or fallback list. See the [CLI reference](/reference/cli/) for all command families.

### API

The management API exposes matching `GET` and `PUT` endpoints:

| Endpoint | Manages |
| --- | --- |
| `/api/v2` | Surface mode, native feature flag, and thread settings |
| `/api/injection-model` | Preferred model, effort, custom prompt, guidance, and native-default sync |
| `/api/effort-caps` | Main-agent and sub-agent effort ceilings |
| `/api/subagent-models` | Ordered roster of up to 16 models |
| `/api/subagent-model-fallback` | Global fallback order and poll interval |

For example:

```bash
curl -X PUT http://localhost:10100/api/v2 \
  -H 'Content-Type: application/json' \
  -d '{"multiAgentMode":"v2"}'

curl -X PUT http://localhost:10100/api/injection-model \
  -H 'Content-Type: application/json' \
  -d '{"model":"anthropic/claude-sonnet-5","effort":"xhigh"}'
```

## FAQ

### Does choosing a delegation model force Codex to spawn it?

No. Guidance can recommend a model, and native-default sync can provide a Codex default, but the
main agent still decides whether to delegate.

### Why did my v2 child use the parent model?

A full-history v2 fork inherits the parent model. Use a spawn that sets `fork_turns` to `"none"` or
a positive partial count before passing a model or effort override.

### Why is a configured model missing from the v2 roster?

Check that the model is in the catalog, visible in the picker and among the first 16 eligible
rows by priority. On v2, `"disabled"` excludes a row. A `"v1"` pin still allows a leaf worker.

### Why does `spawn_agent` list models I did not feature?

Codex fills up to 16 advertised slots from the catalog by priority. With fewer than 16
featured models, the next rows take the remaining slots; see
[Which models `spawn_agent` advertises](#which-models-spawn_agent-advertises).

### Do mode changes affect running sessions?

Catalog selection applies to new sessions; a running session keeps the surface it started with.
The plaintext compiler is different: it follows the current setting for later eligible requests,
including those from existing V2 sessions. Start a new Codex session after changing the catalog
mode. If a long-running App host still shows stale
catalog state, run `ocx sync` and restart that Codex surface.

### What happens when opencodex cannot trust the catalog?

opencodex compares the on-disk model catalog against the start time of every Codex app-server owned
by the current user, producing one of four states:

| State | Meaning | v2 guidance |
|---|---|---|
| `fresh` | Every app-server started after the catalog was written | Full guidance: preferred model, roster, fallbacks |
| `not_running` | No app-server detected | Full guidance |
| `stale` | At least one app-server predates the catalog | **No opencodex-authored model guidance** |
| `unknown` | The comparison could not be made | **No opencodex-authored model guidance** |

For `stale` and `unknown`, opencodex withholds its own disk-derived claims — preferred model, roster,
fallback and custom guidance — because the running Codex may not be able to spawn what the disk
catalog advertises.

It does **not** instruct the model to stop setting `model` or `reasoning_effort`. That observation is
global across every app-server for the user, while an inbound request carries no sender identity, so
a stale process cannot be attributed to the request in front of us. Prohibiting overrides on that
basis would block options the active `spawn_agent` tool legitimately advertises, for a session that
may well be fresh. The active tool schema stays authoritative.

`unknown` is not a synonym for `stale`. It means the comparison itself failed — an unreadable catalog
timestamp, an unreadable process start time, or a failed process enumeration — and it is reported
separately by `ocx doctor`. `stale` clears only after every detected Codex app-server starts after
the final catalog write; it does not necessarily clear `unknown`.

On Windows, this advisory check uses asynchronous PowerShell/CIM discovery on the v2 request path.
Concurrent cold checks share one in-flight discovery. Observed states are cached for five seconds;
an `unknown` failure is cached for only 250 milliseconds so a transient CIM error retries quickly. A
slow or failing CIM query can delay or suppress only OpenCodex-authored model guidance; it does not
block the Bun event loop, `/healthz`, or unrelated proxy traffic. Explicit CLI/service lifecycle
operations retain the synchronous, fail-closed process collector because they may signal processes.

Only a real change counts. A sync whose result is byte-identical to the catalog already on disk
leaves the file untouched, so restarting the proxy or re-syncing an unchanged model set does not
make a running Codex look stale.

### Reasoning effort

`injectionEffort` affects only delegated-worker guidance and, when explicitly enabled, native Codex
sub-agent defaults. It does not change the parent session's effort. `ultra` is a client-facing top
tier that Codex converts to `max`; opencodex then maps or clamps the value for the selected provider.

### Context cap

The model context cap is independent of sub-agent mode. Configure it on the Models page; native
OpenAI models retain their real context windows.

The experimental `plaintextV2AgentMessages` field is unset in a fresh config. Setting the field to `true` enables compilation for every eligible sender. Otherwise the sender’s own entry, or the global mode if it has no entry, must be `v2-plaintext`. Changing the mode leaves the independent field intact. Compilation follows the current setting on subsequent eligible requests, including existing V2 sessions. Existing ciphertext is not decrypted or stored history rewritten, and disabling does not delete retained copies. The caller must use the Responses wire, and the final destination must use
`adapter: "openai-responses"`, `authMode: "forward"`, and the exact base URL
`https://chatgpt.com/backend-api/codex`. OpenAI API-key providers, custom compatible gateways,
routes to other providers, and non-Responses callers are excluded by default. The experimental
`OPENCODEX_EXPERIMENTAL_API_V2_PLAINTEXT=1` process flag adds only a key-authenticated `openai-responses` provider posting to
`https://api.openai.com/v1/responses`. For an eligible new native
ChatGPT v2 tool call, the option assigns request-scoped aliases to the namespace and three reserved
message-tool names, removes the message marker, and restores the original identities in the
response. It handles
`spawn_agent`, `send_message`, and `followup_task` and adds no recovery request. HTTPS remains
encrypted, but task text can be retained in Codex history, routed-provider requests, and local
response/debug state. Existing ciphertext is unchanged, and the option depends on undocumented
ChatGPT and Codex behavior. See
[Agent configuration: Plaintext v2 agent messages](/reference/configuration/agents/#plaintext-v2-agent-messages).
If a streamed ChatGPT response carries no content type, or one that is neither `application/json`
nor a recognizable event stream, opencodex checks a bounded Responses event prefix before restoring
the message-tool names. An `application/json` response takes the bounded JSON path instead. The
probe waits at most `stallTimeoutSec` for its prefix, and a body that stays silent, unrecognized, or
unreadable fails closed rather than reaching Codex as a successful response.
