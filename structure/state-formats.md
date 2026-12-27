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

## State manifest

`src/state/manifest.ts` copies the table into `state-manifest.json`, beside `config.json`. The file
holds `schema`, a random `homeId` that survives rewrites, `writtenBy` (version and engine) and the
`format`, `minReader`, `kind` and `rollback` of each store. No marker goes into a store itself: the
affinity database accepts only its exact table list.

- A missing manifest means a home last used by a build that predates it.
- A corrupt manifest is rebuilt from the table. Where the JSON is still readable, the home id, unknown
  rows and valid known rows are kept, and a higher recorded format is still guarded. No store file is
  opened or changed.
- Rows of stores this build does not know are copied through unchanged and never cause a refusal.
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
| `codex-reset-credit-journal` | No reset credit is redeemed automatically. |
| `api-key-budgets` | Every budget reads as unavailable (`storage`) and closes what it covers. New consumption is held in `api-key-budgets.unwritten.json`, which grows with every request of a configured key until the store can be written again. |
| `thought-signature-replay` | Signatures replay from memory until the process ends. |
| `responses-state`, `responses-state-delta` | The Responses store works as in `"memory-only"` mode until restart, so the snapshot, its journal and its spill files all stay. The check also runs before a spill file is deleted, and `ocx doctor` reports the refusal. A scheduled or waiting save is dropped, even if a snapshot this build supports is back by then. |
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
- The last writable connection to close checkpoints the WAL. A refused database is therefore closed while
  a read-only connection holds it. Each store sets a few file descriptors aside for that connection before
  it opens its database for writing. When none can be opened even so, the writable connection stays open until the next refusal or the exit of the process. Bun closes every
  database at exit, so a budget store that is still open then goes through the same check first.
- The check and the replacement are two steps. A newer build that replaces a JSON file between them is
  not seen. The journal and the cooldown file are checked and written under the config mutation lock.
- A JSON store is parsed when it is loaded, and before a save if it changed since. When it is not valid
  JSON, the plain members before its first object or array still count, and so does any `minReader`. In
  the delta journal every record is checked. A Responses snapshot above its size limit is judged by its
  first members alone. A file without a readable version is not a newer format, and each owner handles
  it as before.
- A thought-signature or Responses file that cannot be read at all has an unknown format, so it is not
  replaced either.

`tests/config/config-state-forward-format.test.ts` covers each store, and
`tests/cli/cli-start-forward-format.test.ts` starts, uses, inspects and stops OpenCodex on a home where
all of them are newer.

## Registry check

`bun run check:state-registry` (`scripts/check-state-registry.ts`) reads the string literals in
`src/` and collects names that end in `.json`, `.jsonl`, `.sqlite`, `.sqlite3` or `.db`. It fails on a
name that is neither in the table nor in `NON_STORE_GROUPS`, which gives the reason a name is not
OpenCodex state. It compares base names, so a new store that reuses a listed name such as
`settings.json` passes. A name assembled at run time is not caught either, and the output says so with
the number of literals it skipped. Stores with such names, and tokens, salts and keys without a
scanned extension, are added to the table by hand.

`tests/ci-workflows/repo-state-registry-ratchet.test.ts` runs the check on the repository,
`tests/config/config-state-manifest.test.ts` covers the manifest rules, and
`tests/cli/cli-start-state-manifest.test.ts` starts the CLI with an unwritable manifest and with a
home another process owns.
