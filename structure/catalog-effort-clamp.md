# Effort-clamp observations

`src/codex/catalog/effort.ts` projects each catalog onto the selected Codex runtime's supported
efforts. This projection runs on each sync; its diagnostic is an observation, not a heartbeat.

For display only, `GET /api/settings` reuses a known version for five minutes while selection
inputs match. The next active read starts an asynchronous refresh. A changed selection or cleared
memo uses cold discovery immediately. Unknown versions and catalog reads keep their 15-second
window from publication. History checks count 15 seconds from the selected candidate’s own
probe. Later probes and warm reads never extend that deadline. Passive reads start no probe.
The display window never authorizes execution. See tests/config/settings-stream-mode.test.ts.

The CLI probe, retained sync and convergence pair each bundled catalog with its runtime version.
For downloaded catalogs, Codex 0.138.0 and newer accept nonempty custom effort names; earlier
versions and unknown versions use the observed closed ladder. Empty names are never accepted.
A prerelease of 0.138.0 is older than the release. Each recovery candidate uses its own version.
The clamp for catalogs written locally follows the same version rule for new level names,
also when the runtime reported no levels at all. Known levels stay unchanged in that case. The row of
Codex's own reviewer keeps every known level and loses only a new one that this Codex cannot load.

A level name without a known rank (`isNewReasoningLevel` in `src/reasoning-effort.ts`, #10031) stays in
live lists, configured lists and catalog rows, after the known levels. It never takes part in ranking.
A list that came from OpenCodex or a public catalog gains the new levels the live list reports and loses
none. A list the user wrote, an empty one and a level the provider refused stay as they are. A known
level is not added, because a shipped list can leave it out on purpose. Adding a
provider from a preset saves a copy of its lists, so `src/providers/data/shipped-reasoning-lists.json`
records every list a release had built in. A saved list on that record counts as OpenCodex's own, unless
`modelReasoningEffortsAuthoritative` is set or the model appears in `userReasoningEffortModels` (`captureUserReasoningLists` in
`src/codex/catalog/model-hints.ts`). After changing a built-in list, run `bun run reasoning:lists`.
`src/providers/data/shipped-reasoning-sets.json` keeps each release's list, map and default together.
At startup, `src/providers/stale-reasoning-list-migration.ts` replaces an old saved combination only
for an API-key row on its unique original registry destination. Marked, authoritative, probed,
empty and combinations that match no release stay unchanged. An absent map matches only a release
whose seed or API-key login omitted it; an absent default can come from API-key login. The startup
repair rechecks under the config lock.
The one-time Z.AI move (`src/server/zai-responses-startup.ts`) applies the same repair to the row it
moves, in the same save, because the general repair runs earlier and skips the old address.
`src/providers/user-reasoning-ladders.ts` decides which writes count as a user choice: one model's
explicit write always does, a whole row or field only for lists that differ from what they replace.
The settings API and the command line save a new level and return a notice when no list confirms it.
Before a request is built, `src/server/new-reasoning-level.ts` checks it against the target model:
- A level the user configured for the model, or that the provider's live list has in the provider's
  own words, is sent.
- With a loaded live list, or a provider without one, a level in neither list is left out. The request
  log shows it as `<level>->none`.
- A configured empty list says that the model has no levels, also against the live list. A `modelReasoningEffortMap` entry for the
  level counts as listing it. An empty list from discovery carries no information.
- An effort cap replaces a new level, because nothing shows that it is within the ceiling.
- Without such evidence, and for ChatGPT passthrough, the request stays as it was. Before discovery
  has run, the built-in list alone proves nothing.
- A Claude model that takes a token budget gets the medium one for a new level, and OpenAI Chat
  `thinkingBudgetModels` do the same (`0.50` of budget). The request log keeps the requested name and
  shows `medium` with the `thinking_budget` that was sent. When OpenAI Chat `thinkingToggleModels`,
  `noReasoningModels`, or explicit wire policy drops a new level, the log records `default`.
- For new levels the request and attempt logs show Google’s compiled `thinkingLevel` or tiered model,
  Cursor’s effort parameter or tiered model, Devin’s resolved model tier, Step CLI’s query budget,
  Zed’s delegated `reasoningLog`, or the mapped/omitted wire effort on Claude Code CLI (`--effort`),
  Command Code (including when an effort-strip retry removes a rejected new level), Qoder, and
  CodeBuddy. Antigravity ACP (`agy-acp`) accepts listed new level names in `effortLabels` and
  `readThoughtLevels`, refuses unlisted names before spawning ACP, and logs `default` on physical
  send when the model has no `thought_level` selector. Adapters without a reasoning wire knob (`cursor-acp`, `vibe-acp`, `grok-acp`,
  `m365-copilot`) log `default` on physical send so logs never claim the new level was sent.
  An omitted setting appears as `default` without a wire value. A continuation that only returns tool
  results sends no new setting. Devin can report an unfamiliar valid effort name without ranking it.
  A queued request that never starts a send records no wire value. A dispatched retry replaces the current attempt’s diagnostic, while
  a credential replacement keeps the earlier attempt’s values intact.
- Ollama and native Kiro models send a listed new level as written and refuse an unlisted one.
  Emulated Kiro models that emit no `<thinking_mode>` tags for a new level record `default`.
- Chat Completions inbound (`src/chat/inbound.ts`), Claude Messages `output_config.effort`
  (`src/claude/inbound-model-options.ts`), and `configuration_update` effort normalization
  (`src/server/responses/configuration-update-effort.ts`) accept `isNewReasoningLevel` names while
  still rejecting non-level sentinels and malformed strings.
- Arbitrary-string client config exporters (OpenCode V1/V2, Kilo, ZCode/ZCode store, MCode) and
  `knownReasoningSupport` preserve listed new levels and defaults; strict-enum exporters (`t3code`,
  `github-copilot-app`, `dsh`, `kimi`, `omp`, `pi`, `gajae`, `commandcode`) stay on their fixed sets.
- Synthetic effort rows (`src/server/effort-row.ts`) expand listed new levels (excluding `fast` and
  names containing `--`) after known levels and parse `<base>--<level>` for a new level only when
  that level is configured or cached for `<base>`, so real model IDs containing `--` are never
  falsely split and the Fast-selector grammar stays unambiguous.
- JEV combo selection and session pinning stay on ranked levels because JEV compares relative effort
  tiers across candidates and unranked new level names have no rank order.
See tests/responses/responses-new-reasoning-level.test.ts.

When no installed Codex can read a downloaded catalog, connect and sync write a copy without the
levels it cannot use (`src/client/catalog-adjustment.ts`). Installed-runtime recovery always comes first.
- A row keeps its other levels and fields. A row without a usable level is left out.
- A removed default becomes the highest remaining level at or below it, or at or below `medium` when
  its order is unknown, and otherwise the lowest remaining level. It is never left out, because Codex
  shows a missing default as `none` and its model picker sends that value.
- The copy records the change in the top-level `opencodex_adjusted` field, which Codex ignores,
  including `omittedContextWindows` for omitted models with a positive `context_window` so
  `readConnectedClaudeContextWindows` in `src/cli/claude.ts` keeps their context sizes (and route,
  native and desktop3p aliases) available to Claude Code (#10035). The
  user is told when that record differs from the one in the installed catalog (ignoring
  `omittedContextWindows`-only changes).
  The installed copy, including the record, must fit the same UTF-8 byte limit as the download.
  Check this before changing the selected runtime or replacing the file. If a copy for a newer
  runtime is too large, still try the current runtime's copy. Only the displayed names are
  shortened. The catalog and its change record keep the full names.
- The Hub's catalog is not changed. Each sync downloads it in full, so an upgraded Codex gets it back.
- A row with a missing or malformed level list, or with an empty level name, makes every Codex reject
  the whole file. Only that row is left out, the user is told which one, and no other Codex is searched
  for it. A catalog without a usable model is still refused.
- A Codex that could not be asked for its levels or version loses only level names that are new to
  OpenCodex. The record then has `unknownCodex`, and no other Codex is searched.
See tests/clients/client-catalog-adjustment.test.ts.

Codex 0.177.0 and newer understand the Persistent turn budget even when the bundled rows predate
GPT-6.3 Astra. Blank level names and blank defaults provide no evidence of support.
A nonempty observed ladder on those versions therefore accepts `persistent` for
both sync and client compatibility checks. Accepting `persistent` in the supported set does not
add `persistent` to arbitrary models; for older or unknown versions, a nonempty ladder that omits
`persistent` makes a downloaded catalog using it incompatible, while an absent bundle or one
listing no efforts keeps client compatibility `unverified`. Known levels are then written unchanged.

For the shared local catalog on macOS, retained sync and convergence also allow `persistent`
when the observed CLI can parse custom names (0.138.0 or later), its ladder is nonempty and
any system or user ChatGPT.app or Codex.app reports a bundled CLI version of at least 0.177.0
in `Contents/Resources/codex-cli/codex-package.json`. A prerelease of 0.177.0 falls below that
threshold. Build metadata such as `+mac-arm64` does not affect version ordering.
Missing or malformed manifests do not prevent checking the next app.
Convergence records each consulted manifest before sealing its source observations, including
missing paths relative to the nearest existing directory. The clamp uses that observation.
Commit rechecks the selected paths, identities and contents before writing either catalog file.
Installing, replacing or removing a consulted app during a refresh invalidates the candidate.
Alternate `OPENCODEX_HOME` directories and injected CLI probes use only the CLI observation.
The desktop hint changes neither runtime selection nor downloaded catalog checks. The observed
CLI version alone governs all other level names.

On macOS, both full and fast discovery add a probe for the native executable at
`Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` only when a saved non-app
CLI with `origin: "discovered"` probes below 0.177.0. Fresh homes keep their normal discovery paths.
Only a conventional app location that passes the existing identity and execution checks and
reports 0.177.0 or later can supersede it. The selected CLI supplies both version and bundle.
An explicit override, a pin, or a deferred probe cannot trigger this handover. Refreshing the
same pinned command preserves its origin. See tests/codex-integration/codex-runtime-macos-desktop.test.ts.

Client catalog writes that prove the selected CLI incompatible may select a strictly newer
installed CLI only after observing a compatible ladder. A nonblank `CODEX_CLI_PATH` precludes automatic recovery;
otherwise the selected runtime's incompatibility is re-proven after the selection bytes and override
are captured, and they must still match under both selection locks before the
replacement is persisted. Discovery includes native npm vendors and the app-server-daemon/standalone
`current` links; release directories are added only for full discovery and limited to the three
newest per root even if those executables fail to probe. Under full discovery, a configured runtime
that no longer runs, pinned or not, hands over to the newest working candidate; a priority-only
resolve may first select an earlier valid candidate such as a PATH CLI. Connected sync and
readiness probe the runtime without saving the selection, so a temporary override cannot
overwrite a pin before recovery takes its snapshot. On a compatible catalog, the default
connected sync gate shares absolute discoveries with later launches, including on a fresh
profile. It preserves an unchanged configured command (including an existing bare command),
requires absolute paths for new selections and overrides, and confirms the effective
CLI without the temporary override. If an installed contender supersedes the saved discovery,
its ladder must also accept the catalog. Readiness never commits a selection. The gate passes the version
observed with the rejected ladder to recovery. Hub and Link enrollment in `src/cli/connect.ts`
leaves compatible ordinary PATH choices alone. Creating a discovery on first enrollment
would allow a later full resolver to supersede it. Overrides still require confirmation
without the temporary environment before the client can share a catalog. A preselected status
runtime can be reused for readiness but cannot authorize a catalog write. After recovery,
readiness resolves the current CLI again. Any replacement must be strictly newer
than that version, even when limited discovery finds a compatible installation first. With no
runnable configured selection and no observed version, recovery refuses the handover.
For recovery, `src/codex/runtime-recovery.ts` limits both discovery and
confirmation to absolute paths. Explicit pins are retained as operator choices. Other candidates
require a verified ownership chain before probing. A saved discovery whose ownership or version
cannot be verified blocks recovery unless its absolute path is missing. Shim records, PATH launchers, PATH-derived
npm roots and the bare fallback are excluded. On Windows, discovery reads `LOCALAPPDATA` and
`APPDATA` regardless of key casing. Recovery runs priority-only resolution against a proposed
discovery in memory. The proposed command and version must still verify, and the effective
runtime must accept the catalog. If an existing install could supersede the proposed discovery
but fails ownership verification, recovery refuses confirmation without probing that install.
Runtime selection writes take the process-local CLI update gate and a nonblocking advisory
file lock on `codex-runtime.json`. Pin, clear and conditional replacement share that lock
across cooperating processes. Recovery holds both from the selection comparison through
confirmation of the effective CLI and any rollback. It restores the previous selection or
absence only if the file still matches the bytes it wrote. A nonparticipating editor can
still race a final filesystem operation. Neither lock spans asynchronous publication.
If publication fails and the previous catalog is intact or restored, `src/client/connect.ts`
can undo its own confirmed selection once. The undo reacquires both locks and compares
the exact selection bytes again. A different operator choice or a replacement catalog survives.
The recovery and race cases are covered by tests/codex-integration/codex-runtime-recovery.test.ts.

Both catalog writers restore `persistent` on a retained native GPT-6.3 Astra row when the
local catalog allows it and the saved Persistent instructions and budget are structurally valid
and the remaining reasoning levels match the shipped row as a set. Account-bound native clones
receive the same repair. The default effort and other metadata stay intact, and routed, alias,
budgetless, and customized ladders are not repaired.
tests/codex-integration/gpt63-configured-fallback-promotion.test.ts and
tests/codex-integration/codex-convergence-account-selectors.test.ts cover recovery after a
runtime upgrade or lagging 0.177.1 bundle, repeated projection, and exclusion of routed and
customized rows.

Routed native-protocol rows advertise Persistent only when the provider's per-model ladder
explicitly opts in and the matching native pin supplies valid Persistent metadata. Only the two
Persistent message fields are copied. The same local catalog rules apply.
`configuredPersistentReasoning` admits the legacy effort on Chat and Responses builders and
their direct HTTP wrappers. A local or hosted agent session cannot gain that contract by adding
a model protocol override. Dynamic delegates with no fixed wire stay off. A Messages request
uses the separate policy below. These checks also apply to the Claude Code selector.

## Proxy-managed Persistent turns

`src/config/provider-persistent.ts` validates a separate, default-off `modelPersistent` policy on an exact provider/model.
[Persistent protocols](transports/persistent-protocols.md) lists the upstream protocols and the models and efforts each one
admits. Disabling the ordinary announcement retry with `terminalContinuationGuard: false` leaves explicitly enabled
Persistent reviews intact. This page describes the shared rules, with Messages as the example. Each model requires a fixed
effort and an explicit non-secret `target`. A custom `chatCompletionsPath` or `responsesPath` belongs to it as `path`. A
preset supplies its own path, which is left out. Match the normalized base URL (including path and port), authentication
transport and all configured header names and values. Treat header names case-insensitively and compare environment
references before resolution. Do not synthesize a new target from the provider row. A legacy editor can keep a policy while
changing that row. A mismatch or bad value on cold start drops that model's grant without changing the file. Only the two
builtin instance shapes can establish Anthropic OAuth ownership. A gateway with a custom name can use key authentication.
Project the budget and effort without the target. Model selection, declared capabilities, pins and effort lists can narrow
that contract. They cannot add an unsupported model or strength. Configuration changes apply to the original provider
destination and authentication mode. Renames and incompatible overwrites discard the grant. Concurrent saves carry the entire
model policy or drop it. With a multi-key pool, enabled round-robin request pacing hides the option. The API key path follows
the committed selection. A warm cache cannot override a manual switch. A changed selection revision, changed resolved
transport or cooling key stops the turn.

In `src/codex/catalog/persistent-reasoning.ts`, `catalogPersistentGrants` and `applyCatalogPersistentLevel` project a
directly routed row with a separate OpenCodex label showing the chosen effort. The two generated Codex message fields carry
the instructions from `src/config/provider-persistent-prompt.ts`, limits and a fixed deadline template. There is no refresh
interval. The default effort stays unchanged. The selected CLI must be at least 0.177. A newer Desktop manifest alone cannot
establish turn-budget support for this grant. A version stays known for as long as the same Codex is selected, also after its
bundled catalog has aged out. A row clamped below the chosen strength loses the mode. Retained rows, downloads and older
clients also remove the generated messages and label when they lose the projection. Alias, combo, native and generated-agent
rows cannot inherit this grant.

`src/server/responses/request-prepare-routing.ts` captures the original request identity and runs admission before recording
the selection or applying a compaction override. A raw Responses request carrying `reasoning.experimental.persistent` or a
flat `reasoning_effort: "persistent"` does not opt into the proxy controller. It is refused on a model that has a grant. The
receiving Responses endpoint owns native deadline validation. Without a grant entry for the exact model and without the
controller's own mode text in the input, a request keeps the effort handling it had before. Codex can carry Persistent from a
native model to a redirect, a fallback or a subagent, and those routes use their highest ordinary level. A subagent request
without a valid budget is ordinary as well, also on a model with a grant. The controller's instructions are removed from it,
because they promise a review it does not get. `src/server/responses/provider-persistent.ts` checks the original streamed
Codex request before routing. It requires a root user turn with matching selection, session, thread, turn, instructions and
rendered budget. The latest mode block must contain the configured profile, optionally preceded by Codex's exact replacement
notice. A withdrawal invalidates earlier instructions. A fresh user turn requires its own full budget after any previous
assistant or tool output, including two turns started in the same second. A deadline refresh is refused. The interactive
trigger is `user` in the terminal and `composer`, `composer_queue` or `edit_user_message` in Codex Desktop. These share one
authority scope. A CLI execution uses `exec` on a user thread, and app-server clients can omit the trigger. A title,
automation, Resume button, reconnect or update continuation supplies no new request and cannot inherit the selection. An
inherited Persistent title request is refused without affecting the root turn. A fixed title has separate accounting. See
[Remote Link](remote-link.md#client-link-transport) for HTTP cancellation and Home rollback checks. The built-in HTTP client
can insert a sampling UUID and optional predecessor IDs in the body metadata. For this opt-in only, removing the exact
serialized insertion must yield the original header byte for byte. The header still supplies every field used for authority.
This exception cannot write a hard-lock selection or affect a WebSocket frame. The disabled spelling of the Codex wire effort
is insufficient by itself. A pre-turn summary of ordinary history may omit the new mode instructions and selection fields.
After revocation, a summary is refused if its thread still holds the mode text. A thread without any trace gets one ordinary
summary, and the generation that follows brings the text and is refused. Either HTTP metadata copy or the current WebSocket
frame can signal the selection, even with a stale instruction template. Never use a socket upgrade header for this check.
These signals cannot grant a turn. The new instruction template first arrives with generation. While a grant and the previous
history proof are still valid, a pre-turn summary can consume a call before a template mismatch surfaces. The parsed request
takes the configured fixed effort. The physical send guard requires the selected destination, provider continuation owner,
live admission and exact request body, including the effective effort. A changed model, key, permission, config generation
during dispatch, or a lower effective cap stops the request. There is no model fallback, retry, sidecar, signature repair or
independent worker for this path. On a new user turn the [Messages ownership
check](transports/anthropic-thinking-recovery.md#messages-block-ownership) restores only the selected route's signed or
redacted blocks.

For these turns the SSE decoder rejects invalid UTF-8 and surfaces empty named frames. The parser rejects empty data except
for pings. Ordinary streams keep their existing behavior. `src/adapters/anthropic-persistent.ts` validates declarations,
Messages wire shape, usage, ordered stream blocks and the stop reason before releasing a tool batch. Fractional, unsafe or
decreasing cumulative token counters and inconsistent cache splits leave only that physical reading unsettled. A subsequent
valid frame cannot restore it. Direct calls that launch, wake or interrupt independent Codex work are disabled. Code-mode
execution and external tools remain client-owned. `effortCapAllows` in `src/server/effort-policy.ts` withdraws a grant above
`effortCap` on every collaboration surface, also where caps skip ordinary turns. The grant promises one fixed effort, so
nothing lowers it. On Chat models that use `thinking_budget`, a mapped name can select a different fraction of the output
limit. An unknown name uses Medium on ordinary requests. Persistent excludes remapped levels on those models and checks the
exact numeric budget against the granted level and each request’s output limit before sending. `catalogPersistentPolicy` applies the rule to gathers, Hub downloads and Child revisions. Admission, each
physical send and each tool delivery check the live cap again, because saving one does not advance the config generation.
`PUT /api/effort-caps` retries an outstanding refresh even on an unchanged save. After a successful applied
`POST /api/sync`, `src/server/catalog-download.ts` checks the written catalog against the affected grants on the live
server. A retained row without the level or with stale mode text leaves the refresh pending. The dashboard clears only
the warning present when Sync started, on a committed result with explicit `catalogRefreshPending: false`.
The dashboard keeps this warning in memory for the API base and logical target while the user visits other pages.
Only the latest cap save started for that target can change the warning, even across page visits.
A failed save or a missing refresh flag leaves the warning as it was. Polling the cap values does not settle it. Reloading the browser starts a new page session.
`subagentEffortCap` does not apply to a root turn, a
summary at a regular effort keeps the ordinary exemption, and native Persistent has no rank to compare. A separate in-memory
table of up to 16,384 keyed root ID digests vetoes duplicate or descendant requests for 24 hours, including ones that ask for
an ordinary effort or a different model. A digest cannot authorize any action. Unrelated fixed-effort turns keep their normal
policy.

Defaults are 10 continuations, 24 hours and 300 calls, because native Persistent also has 24 hours and calls bound the cost.
The byte limit is 2 MiB per allowed call unless it is set. `sameGrant` lets a running turn keep the limits it began with when
the dashboard changes them. An open Codex still sends the older numbers in its mode text. `shownPolicy` reads them only from
the exact generated wording, and `lowerLimits` takes the lower of shown and configured, so a text can never raise a limit. A
pre-turn summary can still carry the older text, so its turn takes the limits of the first real request.

One process owns up to 16,384 turn records. A new turn on a thread cancels an older one that still waits for a tool result
there. A turn starts after that process starts and expires at the original client start plus the configured seconds. A future
start is refused. All calls, including summaries and extra checks, consume a request slot and the actual serialized body size
before dispatch. Each call has an output ceiling. Time spent in tools and approval counts. The proxy cannot terminate an
already released client command or dismiss its approval dialog. A result returned after expiry cannot trigger a new send. The
server rechecks the deadline on return and before releasing tools. A disconnected active request cancels its send. An
explicit WebSocket cancel can also stop the previous delivered tool step on that socket. An idle disconnect alone permits a
matching HTTP tool return. A terminal or concurrent replay fails. Delayed duplicates do not claim the next pending tool step.
A restart cannot renew limits for a pre-existing turn. Ordinary accounting and per-hop spend admission still apply.

Resolve the selected key or instance-specific Anthropic OAuth account before the first spend admission. Each physical
request, even a verification using that same identity, needs a separate reservation. At the validated request boundary,
estimate input from the full serialized body and reserve its output cap. Commit the turn's bytes and send count only at
physical dispatch after local admission. Before an internal verification or resumption, settle the preceding physical send
with its own complete provider reading. Keep each seed and observation through cleanup so aggregate usage cannot settle it
twice. A partial reading holds the entire estimate until the ledger marks it lost. The estimate can differ from the invoice.
A model-scoped key budget can close between these sends. Deny verification locally, keep the already-sent model and charge
its tokens. The key's request counter counts successful client requests, including one for a successful two-send stream. See
[spend reservations](transports/responses-spend.md).

`src/server/responses/provider-persistent-context.ts` binds client declarations, instructions and approval settings.
Admission requires a self-contained transcript. Check the raw items before the ordinary parser can discard hosted calls,
unresolved approvals, references or opaque reasoning. Kiro, native and after-output signature carriers cannot supply a
Messages thinking block. The only accepted encrypted compaction formats are readable `ocx1:` and `ocx2:`. Preserve a local
`context_compaction` marker without ciphertext as history. A new marker, agent message or positional effort change cannot
join an outstanding client tool result. A rejected approval or unresolved action at that step closes the turn even if a retry
omits the item. Only Codex executes tools. A declined tool stops the turn. An appended user steer can supersede an unaccepted
tool batch without replacing acknowledged input. Labelled text amends the task, also beside a tool result or a summary.
Anything else gets one reply without tools. Codex can also discard a just-finished ordinary answer when a user update was
queued in flight. For five seconds a keyed receipt accepts one such explicit append to the unanswered input, under the
original deadline, caller, provider owner and budget. An accepted assistant answer, timeout, explicit checkpoint, refusal,
failure or cancellation cannot use this path. For an unaccepted independent revision or tool, bind the exact input prefix
from before the resumption. Only the same client can replace it with a user append. Discard the active review and all
automatic permissions, retain elapsed time and every charge, and allow a tool-free reply. There is no autonomous retry.
Automatic mid-turn compaction uses the same route and counters. The summary request has tool use disabled. Local summaries
restore the exact declarations from a bounded cache (512 KiB per list, 8 MiB total). Only a matching summary in the next
numbered window with unchanged user input and permissions resets signed history. Codex may move the exact environment block,
optionally paired with the same AGENTS.md instructions, before the last user prompt and append new steering after the
summary. The next summary preserves the previous projection, including its historical framing and system instruction. A
missing declaration set or ambiguous transition stops the turn. Up to 16,384 keyed tool ID digests and the no-progress count
remain in force across windows until the turn ends.

Across local midnight Codex may append a date-only environment item after a tool result or summary, or restore the full
environment with only the date changed. Bind the exact environment to the start date, including AGENTS.md, zone, network and
workspace. Compare its only possible next day with the proxy clock in that zone (UTC for `current_date_utc`). A new tagged
item must be the current turn's environment. For untagged appends also reject an absent or inconsistent UUIDv7 timestamp. A
timestamp cannot authenticate the sender. This exception requires an active verified history and no additional steering.
Unlabelled messages identical to this one wire event have no distinct source bit. A date item alone cannot open a task after
pre-turn compaction or reopen a completed answer.

Legacy `POST /v1/responses/compact` cannot carry a streaming proxy turn. Before the first routing override or a direct native
compact send, `src/server/responses/compact.ts` checks the original model, wire effort and both metadata copies. A proxy
selection or a linked task borrowing a Persistent root stops locally. An override could otherwise replace the effort before
validation or transfer the request to another provider. A new fixed summary can contain old instructions. A routed v1 handoff
uses the original Link binding for signed history without taking a streaming turn receipt. The listener and internal request
share this binding by Request identity only. A changed caller or missing declarations cannot recover a sealed checkpoint.
Direct native Astra compaction and ordinary v1 requests without a selected effort keep their existing paths.

The built-in provider can send `responses_compaction_v2` instead of a local prompt. It must repeat the declarations and carry
one bare `compaction_trigger` at the end. After checking their digest, apply the original restrictions to these declarations.
This allows lists above the cache limit within the same input budget. A rejected request cannot change a pending window into
a remote summary. The Messages summarizer retains its signed prefix and forbids tools. For both previous plaintext and
portable checkpoints, frame the old user history and set the same system note before verifying receipts. The normal SSE
bridge wraps the actual summary in one readable `ocx1:` item. The next window must replay that exact item, including its id.
No recovery snapshot, overflow resend or optional reasoning-retention rewrite runs on this path.

`src/server/responses/provider-persistent-summary.ts` also handles summaries of a previous response. Codex can ask for a
summary before it supplies the new user request, profile and deadline. A successful direct response on an opted-in model
retains a one-use proof and its client tool declarations for up to one hour. The store holds at most 512 frames, 512 KiB per
list and 4 MiB of declarations total. The proxy compares the root caller, permissions, window, instructions, input, delivered
output including carrier IDs and the exact local prompt or remote trigger. For v2 it checks the original turn ID and the
shape of client-added item metadata before matching the issued assistant items. Codex may add a null content or encrypted
field to a reasoning item or a trailing newline to the prompt. An earlier tool call needs one matching result on a fixed
follow-up. Only the serving owner can consume the proof. The fixed summary retains its requested effort. A thread that has
only used fixed efforts keeps the ordinary fixed-effort summary path.

When the new turn selects Persistent, its pre-turn summary and generation share the turn ID, start, deadline and budgets.
Only the next numbered window with the exact summary, current profile, fresh budget, original permissions, matching tools and
new user input can generate. Leaving the mode can also require a pre-turn summary of signed history. That one call uses the
new fixed effort. Subsequent ordinary generation uses its usual routing, admission and accounting rules. A standalone manual
summary can spend one call in its own turn. When a manual user request omits the trigger, only a matching interactive receipt
can substitute for that missing field. Entering Persistent for this summary accepts ordinary interactive history with the
same authority. A CLI execution receipt cannot substitute. The full history and owner checks still apply at dispatch. If the
resulting window is still too large, one matching pre-turn summary can compress it again. Summary calls never execute tools
or request verification. A changed owner, expired proof, restart or failed summary cannot authorize a fallback. A portable
signed transcript alone cannot recover these in-memory tool lists. Dispatch consumes a previous response's summary proof even
on interruption. An aborted turn can also add input to the next summary. A fresh thread can accept a readable handoff. Codex
may acknowledge steering before attaching it to a request. Only the request with the extra user input amends the task. Use
interrupt to cancel in-flight work.

`src/server/responses/provider-persistent-history.ts` compares keyed digests of the signed request prefix, actual assistant
blocks and tool results. The third identical call/result pair in succession stops the loop, including across compaction. Each
fresh call and result must retain the tool kind delivered for its ID. Check both individual and concatenated text for client
denials before normalizing results. A nonzero exit on an ordinary shell step permits diagnosis but cannot fund an automatic
check. A failed required check ends before another send. `src/server/responses/provider-persistent-authority.ts` binds the
final dispatch before spend. An Anthropic OAuth response belongs to the exact instance, account, login, credential generation
and selection line. A manual selection (even back to the same slot), pause, expiry, reauthentication requirement or
credential replacement invalidates it. Other OAuth logins bind the login and the selection line. A token refresh of the same
login keeps their response and permits one rebuild of the request. A switch of account, a new login, a pause or a
reauthentication requirement ends it. Another session's automatic placement on the same line does not revoke the serving
account. Read the OAuth store passively and recheck the admitted key reference or cached keychain incarnation without polling
the OS. A change outside OpenCodex is visible only once the underlying credential cache observes it. Keep only process-local
identity digests and the selection revision between requests. Never discard the cost of a dispatched leg on revocation.

During each physical response, `src/server/responses/provider-persistent-stream.ts` checks the active authorization before
releasing content. Up to 16 consecutive deltas of one type in the same event loop iteration can share Link and OAuth store
reads. Each event still checks the local configuration generation, turn and deadline. Tool releases and terminals revalidate
the binding. An active body also checks for revocation every 500 ms during silence. On loss of authority, retain already
published progress, withhold further items and allow at most 250 ms for a final usage reading before aborting that read. A
missing reading remains unresolved. The Responses bridge must not flush pending text, thinking or item completions on that
failure. Client cancellation and the original deadline take precedence.

`src/server/responses/provider-persistent-clock.ts` identifies the live deadline. Only a single fresh text request after that
boundary can supply a verification contract. A single complete project environment can intervene. Check the original item
shape, project instructions, environment type and any turn annotations. No project text supplies a step. An older request,
summary, quoted sample, tool output or steer cannot add one. A steer retires the active plan.
`src/server/responses/provider-persistent-checks.ts` commits to at most 16 user steps, including any file hops. The English
and Chinese short forms cover explicit local reads, literal shell checks and a separate verification sentence after a simple
work request. A whole `OCX-CHECKS` JSON message can specify an ordered array or a task with checks. Reject malformed,
duplicated or conflicting declarations. Keep only process-local keyed digests between requests.

The verifier compares the actual delivered call and its matching Codex result, in order. It accepts one exact `exec_command`
with only `cmd` and `login: false`, a complete exit-zero header and at most 64,000 UTF-16 code units of result. A file hop
can name one new local basename, never code. A final output digest covers UTF-8 bytes, including newlines. A successful read
alone proves a nonempty result. An expected digest or an actual test is needed to establish its value. A successful check
does not certify other prose goals. Ordinary implementation calls can precede the checks in a task. A running command can
finish via the harness and cannot fund a recheck on its own.

On a plain `end_turn`, missing evidence can require one more physical send within this Responses request, even after a claim
of success. Before any tool, a fresh plan can claim its initial slot once. Thereafter require fresh progress. A question,
permission request, blocker or refusal vetoes re-entry. Reserve enough calls to receive the outstanding results. The original
answer remains visible. The controller appends a fixed instruction and replays the signed response. A resumed tool batch must
contain only the next check and no visible prose. Validate the entire batch before releasing any tool. Codex owns approvals,
execution, results and cancellation. There is no extra worker, client turn or synthetic tool output.

For compatibility an entire visible `OpenCodex: verification pending.` after a fresh tool result can request the same bounded
path. It consumes the same allowance and cannot extend a satisfied plan. Other unrecognized tasks remain unchecked unless the
operator enables independent review. An assistant response cannot establish success. The next request reconstructs the
private instruction only with a receipt bound to the same root caller, policy, permissions, owner, frame and history. The
next genuine signed or redacted Messages carrier can hold the authenticated receipt. The proxy retains up to 4,096 local
digests for 24 hours, including order hints. An unsigned reply uses that memo until a signed carrier can take the proof. A
matching carrier permits historical reconstruction after eviction or restart. It cannot restore execution, quota or an
unfinished turn. A verified proof whose original prefix is unavailable stops the request. A Codex UTC reminder between the
result and checkpoint keeps the result association. Its exact text participates in the receipt. Fixed turns preserve prior
tool order across mode changes without enabling extra calls. The continuation limit, translator capacity, absent progress,
error, refusal or cancellation all take precedence.

### Independent review of ordinary tasks

`completionReview: "independent"` is a separate opt-in on one exact model policy. The catalog label and mode instructions
distinguish it from the earlier proxy profile. Omitting the field preserves the earlier bytes and behavior. The same user can
now ask a plain question or describe a task in prose. No tag, checkpoint or prompt pattern starts the review. It requires one
fresh user text after the clock and optional project context. An explicit `OCX-CHECKS` declaration retains its local
verification contract. Inferred checks still run first. An incompatible inferred shorthand can fall back to review of the
real actions. After confirmed checks only the answer can be revised. A failed check is final.

A clean `end_turn` without tools normally triggers a review in `src/server/responses/provider-persistent-review.ts`, even
when the answer reports an error. A user stop skips review. If a continuation repeats the preceding answer after trimming
leading and trailing whitespace, `src/server/responses/provider-persistent-stream.ts` stops for lack of progress without
calling the evaluator again. The review is a separate model request under the **same** effective
route, account, model and effort. This is an independent decision context on a fallible model. It is neither an independent
authority nor proof that the work succeeded. The evaluator has no tools, assistant history, project instructions, signed
thinking or other thread context. Its sole user message contains the original task, candidate, optional preceding answer and
paired calls and results from this turn. They are untrusted data. Verify the system, user frame, streaming response, model,
complete usage and one exact verdict. Publish only heartbeats during review. Neither the verdict nor the evaluator's
thoughts, arguments or provider diagnostics enter the actor's history, tool stream or completion text.

- `COMPLETE` requires at least one confirmed call and nonblank result in the review frame.
  For a purely textual deliverable with no tool evidence, require `ANSWER` followed by a
  literal, single-line excerpt of 1–48 characters from the current answer. Reject unsupported
  quotes and recognized bare status claims except an explicitly requested literal answer.
  A limited veto for direct external action requests (such as inspecting a repository)
  excludes a text-only completion or revision before the first tool result. Language
  heuristics never authorize work. Ambiguous requests can be missed or paused.
  The excerpt stays private. A mismatched verdict fails closed and can never authorize a new action.
  The model still judges relevance, completeness and whether an external action is needed.
  The proxy cannot prove arbitrary claims in natural language.
- `src/server/responses/provider-persistent-questions.ts` decides whose turn it is when the answer addresses
  the user. Only an offer to go on with ordered work can resume, such as "Shall I read the next file?". Any other
  question returns to the user, so a rare wording can ask once too often. `needsUser` also keeps approvals, choices,
  rulings, prices, denied permissions (also when a tool accompanies the answer), spent limits and reports of no progress with the user. The same holds for a change, a repeat run or a production system the original
  task never mentions. A deletion, lifecycle, outbound, payment or credential action also needs the same
  named target in the task. Once the task states a limit, a change also has to name a file that the task tells
  the model to change, so an unnamed change can ask once too often. A verb the rules do not know counts as a change.
  A short question such as "Shall I proceed?" is read with every step the answer proposes and every command it shows.
  An accepted offer resumes only after `CONTINUE` or `TEXT_ONLY` from the review and within the
  existing limits. A task that says to ask first is never resumed past a question. In every other case the
  turn ends normally with a paused ledger entry. The fixed instruction states that the request approves
  nothing else. No message is written in the user's name. Words such as "failed" or "confirm" inside a
  finding do not match, and a request for approval in the same message as a tool still withholds the batch.
  The rules read English and Chinese. `provider-persistent-languages.ts` folds Traditional onto Simplified Chinese
  and adds only stop, tool-ban and request wordings for the other dashboard languages, where any closing question
  returns to the user.
  Language matching can only withhold automatic work. Otherwise `BLOCKED` from the evaluator stops the unsupported answer with a fixed
  client error and a paused ledger entry. `UNKNOWN`, malformed, incomplete and failed reviews stop.
- `CONTINUE` permits one ordinary generation in this Responses request, under the existing tool
  declarations and approvals. `TEXT_ONLY` permits a revised answer without tools followed by
  its own final review. In both cases replay the **worker's** original signed output with a fixed
  instruction. No reviewer text becomes privileged input. Both the exact instruction and the
  original history enter the receipt. The earlier answer remains streamed as progress.
- A fresh task can fund one resumption before any tools. Thereafter require a new confirmed result.
  The call caused by re-entry must be one new operation. The request sets `disable_parallel_tool_use` and
  the proxy checks the reply. After its result, calls can be batched and an earlier check can run again
  once a different operation has run. An immediate repeat, a repeated answer, a request for approval
  alongside a tool, escalation or no new evidence stops the automatic path. A resumed worker that
  answers without a tool gets that revised answer reviewed once.
  Only Codex executes a tool. No synthetic output, new user turn, independent job or implicit retry.
- At most `maxContinuations + 1` reviews, plus one per amending steer, and `maxContinuations` resumptions can share a turn.
  Count every send against its original request count, serialized byte cap, deadline and spend budgets.
  A private verdict uses at most 4,096 output tokens on Messages and 8,192 elsewhere, and respects a smaller caller or policy ceiling.
  A provider floor above this ceiling disqualifies the grant. Reserve room for a result and verdict
  before releasing a tool. See [request accounting](transports/responses-spend.md).

Codex HTTP can disconnect during review to deliver an incoming steer. Desktop also does so while the worker is generating,
and appends one `current_time_reminder` developer note after the message. `src/server/responses/provider-persistent-steer.ts`
records hashes of the items enqueued for this client. Cancellation revokes all automatic work. After a closed stream on any
transport, a Remote Link included, for at most five seconds inside the original deadline, accept a single new user text with
a fresh message ID on the same owner, metadata and history. Match only a prefix of the observed reasoning, optional progress
message and subsequent signed blocks. Discard a pending resume instruction with its abandoned answer. Preserve an instruction
needed by retained signed history before the new user text. A replay, an automatic environment update or a disconnected
client alone cannot restart work. An explicit `response.cancel` closes that window too. Over a WebSocket, Codex lets the
current response finish before it sends the steer.

A steer amends the task when `steerTexts` finds only text that Codex labels `user.text` for this turn.
`IndependentReview.amend` binds it to the request, keeps earlier results and every earlier limit, and reseals the evidence
window. The worker keeps its tools. The new input supports one resumption and one extra review inside the original send, byte
and time budgets. `asksToStop`, an image, an unlabelled item, declared checks or a last call select one reply without tools
or review. Codex drops a proposed call that a steer crosses without running it, and it records every call that ran with its
result. A refused or stopping dialog answer ends the tools. Any other keeps them but bars automatic resumption until the user
writes.

`src/server/responses/provider-persistent-evidence.ts` bounds the complete review JSON at 192 KiB and the collector accepts
up to 8,192 results and 8 MiB. A nonzero exit, a truncated, empty or unframed output, an image placeholder or a command that
is still running is evidence with its own status or note. If the payload is too large, `fitEvidence` first shortens every
result alike, down to 2,048 characters. Beyond that the newest eight keep the most, and then the oldest are dropped and
counted in `omittedResults`. If a very large task still leaves too little room, all results are cut to 120 characters alike
before the oldest are dropped, so more than eight can remain. In tool data `masked` hides a secret up to the end of its line.
In the task and the answer `maskProse` hides only a value that looks like one, because a cut task could pass as complete. The
reviewer is the model that already holds this text. A missing result or one that reads like a refusal stops review. No answer
or summary can supply an exit receipt. Pre-turn compaction starts the new review only with the fresh task. For mid-turn
compaction, seal just the verified tool evidence under a process-only key and turn binding with the unretained original task
as associated data. The prior signed history must verify before sealing. Check the delivered summary, owner, original task
and user projection before reopening. Carry the consumed progress counters and only the last verified result slot across the
window. No summary text enters the evidence. Use at most 8 MiB of ciphertext across live turns. Refuse overflow, never evict
another active turn. Release on replacement, completion, cancellation, failure or deadline sweep. No file, resumable handle
or raw transcript survives.

One contract holds for every upstream protocol. Only a confirmed grant offers the mode, losing the grant withdraws it, and an
older Child or Home on a Remote Link never runs such a turn by accident. A compressed summary is the one [exception](remote-link.md).

## Claude Code Persistent turns

Claude Code has no Persistent effort, so `src/claude/persistent-mode.ts` gives the Claude ingress
two ways to ask for it: a `<selector>--persistent` model id and `persistent` in the generated-agent
effort directive. The suffix is decoded only when the full id names no real model (a model-map
entry, a Desktop alias, a native catalog row, or an id `knownEffortRowIds` in
`src/server/effort-row.ts` reserves from the synthetic suffix grammars, model aliases included) and
the router's destination for the base (`previewRouteModel`, with the same
`resolveWireProtocolOverride` the Messages send path applies) can run Persistent by the same rule as
`supportsPersistent`, `noReasoningModels` included. Discovery lists
the sibling only for readable native ids that the catalog pins with Persistent.

The suffix also composes with a synthetic Fast row, in that order only:
`<selector>--fast--persistent`. The Persistent decoder judges the route of the Fast row's bare model, model-map entry included, through
`parseFastOnlyRowId` (`src/server/fast-row.ts`) and returns the base with `--fast` still on it, so
the ingress Fast parser that runs next applies the tier. A real model named `x--fast` keeps its
own route even when a model-map entry names `x`, and is judged by its own ladder. `fastRows: false`
turns the composition off. Discovery lists the combined row only beside a listed native Fast row, and
only when that exact id decodes, its base still parses as a synthetic Fast row, and no model-map entry sends the bare model elsewhere
(`persistentRowSelectable`).

The Persistent texts are added per physical attempt, not at ingress. On an Anthropic Messages turn
(`_anthropicInbound`) bound for the canonical ChatGPT destination,
`src/adapters/openai-responses/persistent-mode-input.ts` adds the pinned `persistent_instructions`
and turn-budget developer messages after the leading developer messages only when the final wire
effort is `disabled`. A combo child or policy-fallback hop therefore receives the texts exactly when
it sends Persistent. The deadline starts at the current refresh window so the prefix stays
cacheable, and `count_tokens` appends the same texts when the destination supports Persistent.
tests/claude-integration/claude-persistent-mode.test.ts,
tests/claude-integration/claude-messages-persistent-effort.test.ts and
tests/responses/persistent-mode-input.test.ts cover decoding, collisions, placement and parity.

`persistEffortClamp` in `src/codex/runtime.ts` compares the existing diagnostic's runtime path and
version and the order-independent sets of removed efforts and affected models before writing.
An unchanged observation preserves file bytes and its timestamp and returns false; a new nonempty
observation is atomically persisted and returns true. An empty or absent diagnostic clears the
record. No schema or on-disk path changes.

The catalog caller emits the clamp notice only for a changed persisted observation. It still calls
`onEffortClamp` for every nonempty projection. Clearing a clamp allows a later recurrence to notify.
Injected command-candidate fixtures do not persist diagnostics and keep per-call notifications.
The sync clamp notice does not suggest doctor: supported-effort projection is not a broken
installation. Runtime-selection failure and status diagnostics keep their existing behavior.
On Windows, `src/codex/windows-store-codex.ts` resolves the current user's registered Microsoft Store `OpenAI.Codex` package (`OpenAI.Codex_2p2nqsd0c76g0`, Store publisher, `Status: Ok`, non-development, reparse-free ancestry) and exposes its bundled `app\resources\codex.exe` as an `installed` candidate in `src/codex/runtime.ts` during version-probed sync and async discovery. The lookup imports its system modules by path with auto-loading off (`src/lib/powershell-system-modules.ts`). When an unpinned discovered runtime expires (such as after a Store package update) or when multiple Windows `installed` candidates are probed, a strictly newer verified version is preferred while `CODEX_CLI_PATH` overrides and valid operator pins keep their precedence; deferred exec-free resolution (`probeVersion: false`) performs no Store package subprocess lookup (tests/codex-integration/codex-runtime-windows-store.test.ts).

tests/codex-integration/codex-clamp-notice.test.ts checks unchanged persistence, changed identity
fields, order-independent sets, callbacks, repeat notices, and clearing/recurrence with fake CLI
responses and disposable homes. It does not run the native CLI or verify live client rendering.

> Decision record: [ADR-7004](decisions/ADR-7004-effort-clamp-observation.md)
> Decision record: [ADR-6973](decisions/ADR-6973-macos-persistent-runtime.md)
> Decision record: [ADR-9832](decisions/ADR-9832-catalog-runtime-confirmation.md)
> Decision record: [ADR-9280](decisions/ADR-9280-catalog-runtime-authorization.md)
