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

Google Colab's settings and client configuration backups can contain secrets. A rollback leaves
them untouched. It also keeps the current runtime ledger and the client entry records so cleanup
uses the latest ownership information. The JSON path passed to setup is an external input.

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

A store added after that record does not stop a downgrade while it is at format 1. An older package
never opens the file, and the manifest lists every store of the table, whether or not the home has the
file. If an older build must not ignore a new store, its owner checks the file before a downgrade, as
`src/link/child-replant.ts` does for linked Children when an update passes `--allow-downgrade`. A store
that starts at format 2 makes the npm updater refuse such a package, but not the other installers.

Two rules for the table follow from this. The row of a released store stays even when its feature is
removed, and `oldestReadable` rises only when an update from the older format may be refused.
`tests/update/update-contract-gate.test.ts` holds the table to that fixed record. It does not cover
stores added later.

The check covers npm installations. pnpm and Bun replace the active package themselves, without a
stage to inspect, so `ocx update` does not check the contract there. The desktop app and standalone
builds carry no contract. Restoring the previous npm version after a failed start is not checked either.

## Registry check

`bun run check:state-registry` (`scripts/check-state-registry.ts`) reads the string literals in
`src/` and collects names that end in `.json`, `.jsonl`, `.sqlite`, `.sqlite3` or `.db`. It fails on a
name that is neither in the table nor in `NON_STORE_GROUPS`, which gives the reason a name is not
OpenCodex state. It compares base names, so a new store that reuses a listed name such as
`settings.json` passes. A name assembled at run time is not caught either, and the output says so with
the number of literals it skipped. Stores with such names, and tokens, salts and keys without a
scanned extension, are added to the table by hand.

`tests/ci-workflows/repo-state-registry-ratchet.test.ts` runs the check on the repository,
`tests/config/config-state-manifest.test.ts` covers the manifest rules,
`tests/ci-workflows/update-contract-package.test.ts` covers the contract in the package, and
`tests/cli/cli-start-state-manifest.test.ts` starts the CLI with an unwritable manifest and with a
home another process owns.
