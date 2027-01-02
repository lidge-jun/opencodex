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

Routed rows advertise Persistent only when the provider's per-model ladder explicitly opts in
and the matching native pin supplies valid Persistent metadata. Only the two Persistent message
fields are copied, and the same local catalog rules govern whether the level survives.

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
