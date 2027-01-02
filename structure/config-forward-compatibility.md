# Config From a Later Build

A user can go back to an older OpenCodex after a newer one wrote `config.json`. The older build then
meets fields it does not know, or a version it cannot read. It must not lose the first and must not
touch the second.

## Unknown fields

An object in the config is open or closed. The document root and a provider row are open: the parse
keeps unknown keys, so memory carries them and a save writes them back. A closed object has a fixed
key list, from `.strict()`, from zod's default strip mode, or from a hand-written validator.
`src/config/schema/unknown-field-shapes.ts` builds the full list of closed objects from
`configSchema` and from the key lists the hand-written validators export.

- **Load.** Reading is unchanged for a block that contains the damage: `privacy`, `metricsExport`,
  `agyDelegation`, a provider's `requestPacing` and most others read as unset while they hold an unknown
  field. An opt-in therefore stays off when a later build added a condition this one cannot honour.
  Where one unknown key would cost more than its block, `ignoreUnknownConfigFields` in
  `src/config/unknown-config-fields.ts` removes it from the parsed copy first. That covers strict
  provider blocks without a fallback, combo sub-blocks, the Claude client settings,
  the telemetry decision, the Codex model visibility list and the client link.
- **Account routes.** An unknown field in a pool account's `egress` can restrict where its credential may
  go. The rest of the config loads, but that route loads as `{ unreadable: <the block> }`, and
  `resolveProviderEgress` refuses every send with it. Every write and `ocx config export` put the block itself back,
  `ocx config import` reads it the same way, and `config show` does not print it.
- **Persistent grants.** An unknown condition on a model or its target disables the provider's
  whole `modelPersistent` map. Preserve the original map on unrelated writes, including header
  maps with arbitrary names.
- **Messages.** One warning per distinct set names the key paths. Values are never logged, and names shaped
  like a secret, a UUID or an email address are redacted. A list row is named by its position. A map row shows as
  `*` unless its map is in `PRINTABLE_ROW_NAMES` of `src/config/schema/unknown-field-shapes.ts`, which holds only maps named
  by provider, model or combo. So a map keyed by account or device never prints an id, and a new one is hidden
  until someone lists it. The refusal errors use the same names and keep the real path out of what a logger prints.
- **Save.** `persistConfigUnlocked` reads the file under the mutation lock, and
  `restoreUnknownConfigFields` puts back what this build could not see. A block the writer left as it
  read it keeps the file's own content. In a block the writer changed, the unknown fields are added to
  the new value. Runtime registries receive the typed config without those fields.
- **Edit of an unreadable block.** A new value for a block that reads as unset, or as a substitute like
  `protocols`, would be merged with the unknown fields and lost at the next load. So `assertReadableEdits`
  throws `ConfigUnreadableBlockError` before anything is written, unless the value is what this build reads
  there. A live save checks before its merge with the file, and only what differs from its baseline, which
  is what the server last loaded, saved or adopted. So code that commits a scoped write and copies the
  result into the live config also calls `rebaseAdoptedKeys` or `rebaseAdoptedProvider`. A change someone else made to the file therefore never
  stops a running server. As in the merge itself, sending the value the server already had is no change,
  and the file wins. A refused edit is taken back out of memory. `src/config/write-refusal.ts` names the
  refusals: the management API answers them with 409, and an account selection stays in memory.
- **Refused management request.** `withConfigRefusalBoundary` encloses every management route. It takes the
  request's edits back out of the live config, pending deletions included, because most handlers edit before they
  save. `src/config/live-undo.ts` goes back to what the file has if that was saved since the baseline, and to the baseline
  otherwise, because some writers save a setting without moving the baseline. Edits that were unsaved
  before the request stay. A proxied request that changes a selection in memory meanwhile calls `keepUnsavedEdits`.
- **Other stores.** The boundary only undoes config edits. So a handler that also writes elsewhere checks the
  version after its last wait and before that write, as `runLogin` does inside the credential store's own lock,
  or saves the config first, as `commitAccountPause` does before it releases threads and picks a fallback. A pause also checks
  before it marks the account, because that ends a retained main login. A keychain move that is
  refused puts back an entry only while it still holds what the move wrote, since another home can share it.
- **Server state.** `codexAccountPauseState`, `codexQuotaActivationHolds` and a provider's
  `initialModelSelection` are written by the server itself. Untouched, they keep their unknown fields. A
  changed row replaces the old one as a whole, because those fields described the old state. The rows of
  other accounts stay.
- **Deletion.** A key the build could see and the candidate lacks was deleted, and stays deleted along
  with its unknown children. A block returns only when this build's own reading of the file lacks it, or
  when it was added to the file after a running server armed its baseline. It does not return when this
  writer deleted it. A deletion an earlier writer recorded does not count. For a running server, whatever its
  baseline has and its config lacks was deleted, also when the file has since become unreadable there. The telemetry block follows
  `carryPersistedTelemetry`, and `openaiBatch` does not return beside `openaiBatchAccess`.
  `ocx config unset <name>` removes a top-level block this build cannot read and refuses a nested one, and `ocx config import` names the
  blocks it kept.
- An armed `claudeCode` save merges independent changes against the instance baseline under the mutation
  lock (`src/config/claude-code-later-fields.ts`). A live edit or deletion wins on the same field. Edited
  sidecar choices, the Desktop profile and forced subagent selection stay intact as validated units.
  Each edited CLI or Desktop visibility selection keeps its mode and routes together.
  A removed disk block drops unknown fields and tiers while a pending live edit retains the known settings.
  A settings request with `tierModels` replaces all four known defaults. Only `tierModels: null` also clears
  unknown tiers. A `tierModelEdits` request changes just the named tiers on disk.
- **Salvaged entries.** A combo, routing profile or Claude client setting the load left out is written
  back as it was. If a new entry now claims its alias, only the entry in conflict is dropped, and a warning
  names it.
- **Lists.** Entries are matched by `id`, trimmed as the schemas trim it, and an unchanged list is kept as it is. Emptying a list removes the
  entries this build could read. The ones the load left out stay. Only when an entry that
  holds unknown fields has no unique `id` and the list was edited does the save throw
  `ConfigUnknownFieldConflictError`, before anything is written.
- **Provider form.** A form save rebuilds the row from the fields it knows. `carryProviderCompatFields`
  copies unknown row fields from the live row while the destination is unchanged.

A direct write that carries an unknown key of a closed object is still rejected by
`validateConfigCandidate`, so a typo in `ocx config set` is reported.

JSON numbers pass through a double, so an unknown integer above 2^53 is rounded, as it is for every
other field of the file.

## Newer versions

`src/config/newer-version.ts` holds the version fields that change what the rest of the file means.
Today that is `openaiProviderTierVersion`, whose limit equals the `config` row in
[`state-formats.md`](state-formats.md). A higher number makes `loadConfig` throw
`ConfigNewerVersionError`. There is no fallback to defaults, no backup copy and no write. Startup and
every command that reads the config print the reason and the path, and exit with 1.
`readConfigDiagnostics` does not throw, because status surfaces read it. It returns `source: "fallback"`
with `newerVersion` set. The write boundary checks the bytes again.

A management request that writes `config.json` while the file is already newer is refused with 409 before it
changes anything outside the file. `src/server/management/config-write-routes.ts` lists the routes where every
request does, and `src/server/management/config-refusal-boundary.ts` checks them before the handler runs. A
new route belongs on that list only if all its requests save the config. Otherwise the handler calls
`assertPersistedConfigNotNewer` before its first change, so that cancelling a sign-in, revoking an ephemeral
lease or a decision for one Child still works. The save checks the file again, because it can change while a
request runs. Such a late 409 does not always mean that nothing happened: when the file turns newer while
`POST /api/claude-remote` provisions the remote host, the host stays set up. The answer then has
`provisioned: true`, the host record is not saved and no new tunnel starts. A credential from a sign-in is stored only after
another check, and a refused move of a provider key to the keychain tries to put the keychain back. That can
fail when the OS keychain refuses it, and then a console warning says how many new keys were left there. A
caller that may only switch accounts gets the same 409 without the path of the file. The defaults a Child
inherits are saved once and for good, so they are never taken from the memory of a server whose file is newer.

Two readers get an answer from `src/config/newer-config-view.ts` instead, and neither may write:

- A server that was running when the file changed keeps its own config, so its requests finish. An
  account or API key it selects for a request stays in memory. A server that starts reads the file itself,
  and if that start fails, a server already running in the same process keeps its config.
- `ocx stop`, `uninstall`, `update` and the service stop commands read the settings this build's schema
  understands. A provider row or setting whose format changed is left out, and defaults stand in for it.
  Going back to an older build must not leave the newer one's proxy unstoppable. A connected client's
  link is still verified from the readable part of the file, and a link this build cannot verify is refused.
  The permission ends with the command. A Link client that runs when the file changes takes the same permission
  for its own teardown. Every other reader of the client state, such as `ocx sync`, gets "invalid"
  for a newer file, before it changes anything it could not record.

A config returned either way is marked and can never be saved, even after the file changes back.
`ocx restore` records a switch in the file, so it is refused and names `ocx stop` as the way to restore Codex.

`googleAntigravityStaticCatalogVersion` only marks a finished migration. A higher value reads as
absent and is kept on save, never lowered.

## One-time migrations

`src/config/migration-gate.ts` decides whether a one-time migration may be persisted. The update
journal registers its state there. `absent` and `committed` allow migrations. `pending`, or a journal
that cannot be read, holds them back: startup skips the migration chain, the Antigravity catalog
migration waits, and `projectPersistedConfigMigrations` starts none, while state an earlier write
recorded is still carried.
No journal is registered yet, so the state is `absent`.

tests/config/config-unknown-fields.test.ts plants an unknown field in every closed object and fails
when a new one is missing from its fixture. tests/config/config-newer-version.test.ts covers the
refusal, the commands and the gate.
