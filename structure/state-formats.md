# On-Disk State Formats

`src/state/formats.ts` lists the state OpenCodex keeps on disk: stores in the OpenCodex state root,
the files it owns in `CODEX_HOME`, its records directly under the user's home directory, and lock
databases in the per-user runtime directory. Files OpenCodex places inside any other program's directory,
such as the Antigravity profiles under `~/.gemini` or a lock beside a client's config, are out of scope. Each row gives the format this build writes, the oldest
format number a reader must understand (`minReader`), the kind of data, and what a rollback to an
older build may do with the file. The table describes stores. Reading and writing stay with the
module named in `ownerModule`.

| Field | Values |
| --- | --- |
| `kind` | `authoritative` is the only copy of a fact. `credential` holds a secret. `derived` can be recreated. |
| `rollback` | `keep` leaves the current file. `never` means no snapshot may replace it, because an older token copy can revoke the live login. `rebuild` lets the owner recreate it. `restore` puts the copy from before the update back. |

Lock databases and records of running processes are `derived` with `keep`: they hold nothing worth
saving, but a live process may have one open. `runtime-port.json` is a `credential`, because it carries
a secret of the running process. A store without a version field has format 1. A change
that makes an owner write a new shape raises `format` in the same change. Tests compare the rows of
owners that export a version constant with that constant.

`oldestReadable` is the oldest format this build still accepts: it reads it, converts it, or recreates
a store that may be rebuilt. It is 1 unless a row says otherwise. `minReader` answers a different
question, namely which older build can use the format written today.

## State manifest

`src/state/manifest.ts` copies the table into `state-manifest.json`, beside `config.json`. The file
holds `schema`, a random `homeId` that survives rewrites and is shared with the [home lease](home-lease.md), `writtenBy` (version and engine) and the
`format`, `minReader`, `kind` and `rollback` of each store. No marker goes into a store itself: the
affinity database accepts only its exact table list.

- A missing manifest means a home last used by a build that predates it.
- A corrupt manifest is rebuilt from the table. Where the JSON is still readable, the home id, unknown
  rows and valid known rows are kept, and a higher recorded format is still guarded. No store file is
  opened or changed.
- Rows of stores this build does not know are copied through unchanged and never stop the manifest
  from being written. The npm updater does read them, as described below.
- A write that would lower a recorded `format` is refused and leaves the bytes alone. Only a caller
  that passes `allowExportDowngrade`, an export that converted the store first, may lower one.
- A manifest with a later `schema` is left alone.
- The write syncs a private temporary file, renames it over the target and, on POSIX, syncs the
  directory. An unchanged manifest is not written again.

`ocx start` (`src/cli/index.ts`) records the manifest after the server holds the spend-ledger owner
lock, and `recordStateManifestAtStartup` checks that lock again, so a second server that lost it
cannot replace the live owner's file. A refusal, a damaged file or a failed write is logged and the
server keeps running. A machine that runs as a connected client starts no server of its own, so its
home gets no manifest. The lock itself needs a writable home, so a home on a read-only file system
still fails to start there, before the manifest is considered.

## Stores in a newer format

A build that reads a newer store as empty replaces it on its next save. The owners below compare the
version in the store with `format` in the table, through `src/state/format-guard.ts`, before they use the
content. JSON owners compare again right before they replace the file. The budget and
affinity stores compare in every transaction, because a newer build can upgrade a database that is
already open. A higher version, or a higher `minReader` field in a
JSON store, raises `StateStoreForwardFormatError`. The store is then neither read nor written: no
migration, no truncation, no WAL checkpoint. Each owner logs or returns the refusal and keeps the
failure behaviour it already had.

| Store | While a newer version is on disk |
| --- | --- |
| `auth`, `codex-accounts` | No credential is served from the newer store. Refresh, account changes and login recovery leave it alone. |
| `codex-reset-credit-journal` | No reset credit is redeemed automatically. |
| `api-key-budgets` | Every budget reads as unavailable (`storage`) and closes what it covers. New consumption is held in `api-key-budgets.unwritten.json`, which grows with every request of a configured key until the store can be written again. |
| `thought-signature-replay` | Signatures replay from memory until the process ends. |
| `responses-state`, `responses-state-delta` | The Responses store works as in `"memory-only"` mode until restart, so the snapshot, its journal and its spill files all stay. The check also runs before a spill file is deleted, and `ocx doctor` reports the refusal. A scheduled or waiting save is dropped, even if a snapshot this build supports is back by then. Queued and running spill jobs end as well, and their continuations stay in memory within its limits. |
| `api-key-cooldowns` | Cooldowns stay in memory. The file is checked again when the next one is recorded. |
| `codex-coordinator` | The Codex write lock is refused, so Codex configuration is not written and `/readyz` reports `failed`. Requests are still served. |
| `codex-affinity` | Affinity stays in memory for the lease. |

- Only the version in the store decides. `state-manifest.json` is not consulted, so a stale or
  restored manifest neither blocks a readable store nor lets a newer one through.
- A writable SQLite open can replay and checkpoint a WAL. `src/state/sqlite-version-probe.ts` therefore
  reads the version first without writing, including one that so far exists only in the WAL. If a WAL
  has data but its `-shm` index is missing, SQLite recreates that index; the database and the WAL do
  not change. The version is never read through a plain file descriptor, because closing one drops the
  locks of a transaction the process has open on that file.
- The last writable connection to close checkpoints the WAL. The coordinator therefore reads the version again
  before the ordinary close after a commit. A refused database is therefore closed while
  a read-only connection holds it. Each store sets a few file descriptors aside for that connection before
  it opens its database for writing. When none can be opened even so, the writable connection stays open until the next refusal or the exit of the process. Bun closes every
  database at exit, so a budget store that is still open then goes through the same check first.
- The check and the replacement are two steps. A newer build that replaces a JSON file between them is
  not seen. The Responses and thought-signature stores write asynchronously, so they check again right before
  each rename attempt, and the Responses store also before it removes the delta journal. They check the
  path of the store and, when that is a link, the file the save is about to replace. The Responses store
  checks the journals beside both, since a save removes both. If the link points elsewhere by then, its save
  publishes nothing and is repeated. If the link moves right after the rename, the old file has the save,
  and it is repeated for the new one. A shutdown repeats it once. If that fails too, it reports a failure.
  The save stays pending until one succeeds. It follows the link only to an empty store or to an exact
  copy of the snapshot and journal this process has loaded or saved. If the link moves again right after
  such a save has replaced the file there, the state stays with the first store and its spill files until
  a later save succeeds, which may go to either place. A store with any other content is
  left unchanged, with its journal and spill files. In the meantime only spill files that no save
  has named yet are deleted, because both stores may name the others. If those others fill the size limit
  already, a new response that would spill is evicted at once. Two snapshots in one config directory
  share its spill files, so a save that did move can still end files the first one names. If the whole
  config directory is a link, spill files are read and written in the directory the store was loaded
  from, or not written if that is gone. A save then goes to another directory only when every spill file
  it names is there too. A replaced spill file that only waits for its deletion may be missing there.
  Otherwise saves wait until the link leads back, and a restart loads the other store. This also holds for a link that moved between two saves. A recorded refusal ends a save that is
  already under way: it tries to remove its temporary file, which can fail and leave the file behind, and
  its changes stay in memory.
  The journal and the cooldown file are checked and written under the config mutation lock.
- A JSON store is parsed when it is loaded, and before a save if it changed since. When it is not valid
  JSON, the plain members before its first object or array still count, and so does any `minReader`. In
  the delta journal every record is checked. A Responses snapshot above its size limit is judged by its
  first members alone. A file without a readable version is not a newer format, and each owner handles
  it as before.
- A thought-signature or Responses file that cannot be read at all has an unknown format, so it is not
  replaced either.

tests/oauth/oauth-store-preservation.test.ts and tests/codex-integration/codex-account-store-preservation.test.ts
cover the credential stores. tests/config/config-state-forward-format.test.ts covers the other stores, and
tests/cli/cli-start-forward-format.test.ts starts, uses, inspects and stops OpenCodex on a home where
those stores are newer.

## Update contract

The npm package carries `update-contract.json`, which states the formats the packaged build reads and
writes. `scripts/update-contract.ts` builds it from the table during `prepare:package`. The file names
the commit it was built from, so it is ignored by git and exists only in packages and after a local
`prepare:package`.

| Field | Value |
| --- | --- |
| `schema` | 1. A change that an older updater must not ignore raises it. |
| `version`, `buildSha` | The version in the package's `package.json` and the source commit. |
| `engines` | `["ts"]`. |
| `reads` | For each store, `[oldestReadable, format]`. |
| `writes` | For each store, `format`. |
| `rollbackFloor` | `null`. Nothing sets or acts on it yet. |

`desktop/scripts/verify-release-assets.ts` checks the file inside the packed tarball in the
`verify-release` job, which `publish` needs. The contract has to be there once, be valid and name the
released version and commit. Its store list is compared with the table of the trusted workflow
revision if the packed `src/state/formats.ts` is the same file. If the workflow revision has a
different table, the job says in its log that the list was not compared.

Before the npm updater replaces the live package, `src/update/state-compatibility.mjs` compares the
contract of the staged package with the manifest of the active home. The staged version is refused in
these cases.

- A recorded format is outside the range the package reads. `minReader` is not consulted, because the
  package would also write the store.
- The package does not list an `authoritative` or `credential` store that the manifest records, and the
  store is past format 1 or belongs to the fixed record described below.
- The contract is damaged, has a later `schema` or names another version than `package.json`.
- The manifest is damaged, unreadable or has a later `schema`. A manifest without one of the stores that
  every build records counts as damaged. The next start repairs a damaged one, except for a bad row of a
  store that build does not know, which it copies through.

A store with the rollback rule `rebuild` never causes a refusal, and neither does a `derived` store the
package does not list. For the stores in the fixed record below, the kind comes from that record and
not from the manifest. `src/update/pre-contract-stores.mjs` is a fixed record of the stores and formats of
the last builds without a contract. A package without a contract is taken to know and read exactly
those, and a home without a manifest is taken to hold them. That includes a connected client, because
its home gets no manifest.

A store added after that record does not stop a downgrade while it is at format 1 only when the target
does not know the store. A target that knows the store but reads only a later format is still refused.
An older package never opens an unknown format-1 file, and the manifest lists every store of the table,
whether or not the home has the file. If an older build must not ignore a new store, its owner checks
the file before a downgrade, as `src/link/child-replant.ts` does for linked Children when an update
passes `--allow-downgrade`. An authoritative or credential store that starts at format 2 makes the npm
updater refuse such a package. An unknown derived store never blocks on this rule, and the other
installers do not perform this npm check. This format-2 protection does not apply to a home without
`state-manifest.json`, such as a connected client, because the updater then checks only the fixed
pre-contract record. Check the real file wherever ignoring it would cause harm.

A rollback to a build without the child registry also requires [verified child exit](home-lease.md#rollback)
before that server starts. The updater's format check cannot detect a live SSH forward.

Two rules for the table follow from this. The row of a released store stays even when its feature is
removed, and `oldestReadable` rises only when an update from the older format may be refused.
tests/update/update-contract-gate.test.ts holds the table to that fixed record. It does not cover
stores added later.

`homeCompatibilityRefusal` in the same file is the comparison without a package. The container image calls it
with the ranges of its own table before it starts, see
[container state](ops/container-state.md).

The check covers npm installations. pnpm and Bun replace the active package themselves, without a
stage to inspect, so `ocx update` does not check the contract there. The desktop app and standalone
builds carry no contract. After a failed npm start, the launcher restores the state first, then
puts the previous package back and restarts it. A failed state restore keeps the new package installed,
the previous one in its backup and the runtime stopped.

## Registry check

`bun run check:state-registry` (`scripts/check-state-registry.ts`) reads the string literals in
`src/` and collects names that end in `.json`, `.jsonl`, `.sqlite`, `.sqlite3` or `.db`. It fails on a
name that is neither in the table nor in `NON_STORE_GROUPS`, which gives the reason a name is not
OpenCodex state. It compares base names, so a new store that reuses a listed name such as
`settings.json` passes. A name assembled at run time is not caught either, and the output says so with
the number of literals it skipped. Stores with such names, and tokens, salts and keys without a
scanned extension, are added to the table by hand.

tests/ci-workflows/repo-state-registry-ratchet.test.ts runs the check on the repository,
tests/config/config-state-manifest.test.ts covers the manifest rules,
tests/ci-workflows/update-contract-package.test.ts covers the contract in the package, and
tests/cli/cli-start-state-manifest.test.ts starts the CLI with an unwritable manifest and with a
home another process owns.

## Unified SQLite store foundation (`ocx.db`)

`src/state/db/` and `native/ocx-store/` share a single SQL source of truth under
`native/ocx-store/migrations/ocx/0001_init.sql` (verified against LF-normalized SHA-256 digests in
`native/ocx-store/migrations/ocx/manifest.json` and packaged in the npm tarball). Every table in
schema 1 (`ocx_meta`, `schema_migration`, `store_state`, `store_file`, `outbox`, `store_conflict`,
`cache_doc`, `state_doc`) is declared `STRICT`, tagged with `PRAGMA application_id = 1329813572`,
and holds zero secrets.

- Before any writable open or DDL, `open` probes `PRAGMA application_id`, `PRAGMA user_version`,
  and `ocx_meta` through SQLite read-only URIs so newer or foreign databases (including
  uncheckpointed WAL upgrades) are refused with zero byte changes to the database or WAL.
- Upgrading an existing initialized database creates a verified atomic `VACUUM INTO` backup under
  `backups/db/` checked by `PRAGMA quick_check` before executing any migration SQL; backup failure
  aborts with zero migration statements run.
- All write transactions use `BEGIN IMMEDIATE`. All live stores remain on the `legacy` phase until
  per-store cutover work begins.
- Routing, affinity, quota, companion, route-intent, and advisor-budget DAOs live under
  `src/state/db/dao/` with legacy codecs under `src/state/db/legacy/`:
  - `cooldown.ts` + `legacy/cooldown.ts`: API-key cooldowns store key-generation fingerprints only
    (zero raw API keys), per-provider/all-epoch clear counters, and `extraJson`; combo cooldowns
    collapse `\0ocx-exhaustion-only\0` companion rows in `ocx.db` and reconstruct them in the legacy
    mirror codec, normalizing fractional `Retry-After` deadlines with `Math.ceil` for `STRICT`
    integer columns.
  - `affinity.ts` + `anthropic-affinity.ts`: Codex affinity keeps its 32-byte HMAC key strictly
    outside `ocx.db` in 0600 `codex-affinity.key` (`O_NOFOLLOW` + atomic hard-link publication),
    enforces clean-close discard on dirty sessions, and refuses legacy SQLite import on HMAC key
    mismatch; Anthropic session affinity isolates OAuth instances by instance digest and rejects
    stale login-generation rows.
  - `quota.ts` + `quota-reset.ts`: Quota account-tag salt lives strictly outside `ocx.db` in 0600
    `quota-tag.salt` (stripped during legacy `quota-reset-state.json` import); covers Codex quota
    cache, provider account quota cache, atomic reset-seen deduplication across engine switches,
    JEV pacing history, and Claude CLI usage state.
  - `route-intent.ts` + `advisor-budget.ts`: Companion settings and route-intent DAOs preserve
    unknown forward fields in `state_doc` while legacy mirror serializers emit strictly the closed
    key sets accepted by legacy readers; advisor budget preserves non-sliding 24h windows and
    protects consumption high-water marks when reconciling crash gaps.
- Covered by `tests/state/ocx-db-foundation.test.ts`,
  `tests/state/ocx-db-cooldown-affinity-daos.test.ts`,
  `tests/state/ocx-db-quota-route-intent-daos.test.ts`, and
  `native/ocx-store/tests/store_foundation.rs`.
