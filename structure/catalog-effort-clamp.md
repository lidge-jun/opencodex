# Effort-clamp observations

`src/codex/catalog/effort.ts` projects each catalog onto the selected Codex runtime's supported
efforts. This projection runs on each sync; its diagnostic is an observation, not a heartbeat.

The CLI probe, retained sync and convergence pair each bundled catalog with its runtime version.
Codex 0.177.0 and newer understand the Persistent turn budget even when the bundled rows predate
GPT-6.3 Astra. A nonempty observed ladder on those versions therefore accepts `persistent` for
both sync and client compatibility checks. Accepting `persistent` in the supported set does not
add `persistent` to arbitrary models; for older or unknown versions, a nonempty ladder that omits
`persistent` makes a downloaded catalog using it incompatible, while an absent bundle or one
listing no efforts keeps client compatibility `unverified`.

On macOS, both full and fast discovery add a probe for the native executable at
`Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex` only when a saved non-app
CLI with `origin: "discovered"` probes below 0.177.0. Fresh homes keep their normal discovery paths.
Only a conventional app location that passes the existing identity and execution checks and
reports 0.177.0 or later can supersede it. The selected CLI supplies both version and bundle.
An explicit override, a pin, or a deferred probe cannot trigger this handover. Refreshing the
same pinned command preserves its origin. See `tests/codex-integration/codex-runtime-macos-desktop.test.ts`.

Client catalog writes that prove the selected CLI incompatible may select a strictly newer
installed CLI only after observing a compatible ladder. A valid `CODEX_CLI_PATH` stays authoritative;
otherwise the selected runtime's incompatibility is re-proven after the selection bytes and override
are captured, and they must still match under the (process-local) selection gate before the
replacement is persisted. Discovery includes native npm vendors and the app-server-daemon/standalone
`current` links; release directories are added only for full discovery and limited to the three
newest per root even if those executables fail to probe. Under full discovery, a configured runtime
that no longer runs, pinned or not, hands over to the newest working candidate; a priority-only
resolve may first select an earlier valid candidate (an older PATH CLI), and catalog recovery then
records the newer one. Recovery reports success only when the runtime the priority-only resolver
then selects also accepts the catalog; otherwise the existing catalog is kept (`unstable_selection`).
The recovery and race cases are covered by `tests/codex-integration/codex-runtime-recovery.test.ts`.

Both catalog writers restore `persistent` on a retained native GPT-6.3 Astra row when the
selected runtime supports it and the saved Persistent instructions and budget are structurally valid
and the remaining reasoning levels match the shipped row as a set. Account-bound native clones
receive the same repair. The default effort and other metadata stay intact, and routed, alias,
budgetless, and customized ladders are not repaired.
`tests/codex-integration/gpt63-configured-fallback-promotion.test.ts` and
`tests/codex-integration/codex-convergence-account-selectors.test.ts` cover recovery after a
runtime upgrade or lagging 0.177.1 bundle, repeated projection, and exclusion of routed and
customized rows.

Routed rows advertise Persistent only when the provider's per-model ladder explicitly opts in
and the matching native pin supplies valid Persistent metadata. Only the two Persistent message
fields are copied, and the runtime compatibility clamp removes the level on older clients.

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

The Persistent texts are added per physical attempt, not at ingress. On an Anthropic Messages turn
(`_anthropicInbound`) bound for the canonical ChatGPT destination,
`src/adapters/openai-responses/persistent-mode-input.ts` adds the pinned `persistent_instructions`
and turn-budget developer messages after the leading developer messages only when the final wire
effort is `disabled`. A combo child or policy-fallback hop therefore receives the texts exactly when
it sends Persistent. The deadline starts at the current refresh window so the prefix stays
cacheable, and `count_tokens` appends the same texts when the destination supports Persistent.
`tests/claude-integration/claude-persistent-mode.test.ts`,
`tests/claude-integration/claude-messages-persistent-effort.test.ts` and
`tests/responses/persistent-mode-input.test.ts` cover decoding, collisions, placement and parity.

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
On Windows, `src/codex/windows-store-codex.ts` resolves the current user's registered Microsoft Store `OpenAI.Codex` package (`OpenAI.Codex_2p2nqsd0c76g0`, Store publisher, `Status: Ok`, non-development, reparse-free ancestry) and exposes its bundled `app\resources\codex.exe` as an `installed` candidate in `src/codex/runtime.ts` during version-probed sync and async discovery. When an unpinned discovered runtime expires (such as after a Store package update) or when multiple Windows `installed` candidates are probed, a strictly newer verified version is preferred while `CODEX_CLI_PATH` overrides and valid operator pins keep their precedence; deferred exec-free resolution (`probeVersion: false`) performs no Store package subprocess lookup (`tests/codex-integration/codex-runtime-windows-store.test.ts`).

`tests/codex-integration/codex-clamp-notice.test.ts` checks unchanged persistence, changed identity
fields, order-independent sets, callbacks, repeat notices, and clearing/recurrence with fake CLI
responses and disposable homes. It does not run the native CLI or verify live client rendering.

> Decision record: [ADR-7004](decisions/ADR-7004-effort-clamp-observation.md)
> Decision record: [ADR-6973](decisions/ADR-6973-macos-persistent-runtime.md)
