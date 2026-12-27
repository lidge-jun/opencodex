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
