# Home Lease

One process at a time may own an `OPENCODEX_HOME` as its writer, whichever engine it runs. This document
is the contract another engine implements. The TypeScript side is `src/runtime/home-lease.ts`,
`src/runtime/home-lease-descriptor.ts` and `src/runtime/writer-epoch.ts`.

## The lock decides

`home-lease.sqlite` is the lock. The holder opens it with `journal_mode=DELETE`, takes
`BEGIN EXCLUSIVE` and keeps an exclusive transaction open until it exits. SQLite and the OS drop it with
the process, so a crash leaves nothing to clean up. On POSIX, closing any other descriptor of the file in the
same process also drops its lock, so the holder must open it through SQLite only. No PID, timestamp or JSON content ever grants the
lease while the lock is held.

The single row of its `home_lease` table holds `home_id`, `writer_epoch` and `holder`, a JSON object with
`role`, `engine`, `pid`, `startId`, `bootId` and `ownerScope`. A clean release sets `holder` to NULL.

`home-lease.json` repeats this for people and tools and adds `schema: 1`, `homeId`, `version`,
`buildSha` (null while builds do not embed their commit) and `stateRead`, the oldest and newest format
this build reads for `config` and `auth`. The newest comes from the [state registry](state-formats.md).
`homeId` comes from `state-manifest.json`, then the `home_lease` row, then an earlier `home-lease.json`, and
is new only when none of them has one. A manifest written later takes it from the lease. Readers treat a
missing, torn or edited `home-lease.json` as an unknown holder. A clean release removes it, or, where locks do
not work, keeps it with `released: true`: it is then the only record of the epoch, and names no owner.

## Two locks for a server

A server takes `home-lease.sqlite` first and `spend-ledger-owner.sqlite` second
(`src/server/index/spend-ledger-lifecycle.ts`), holds both until it stops and releases them in reverse.
Releases up to 2.100.38 know only the second one, so an old and a new server refuse each other in either
start order. If the second lock is refused, the first is released again.

A start against a running server fails at once. A restart replacement waits up to five seconds for its
own parent. A start against a CLI command, or against a holder the descriptor does not identify, retries
for up to five seconds and then exits with code 1. It must not exit 0, which service managers
read as an intentional stop.

## Taking over and the writer epoch

With the lock in hand, the new holder looks at the recorded `holder`. If the OS shows the same process
still running, by PID and start identity in the same PID space, the free lock proves nothing and the start
is refused. An unused PID, a PID that belongs to another process, or a holder that cannot be observed (a
crashed container, another machine) does not block the start.

The new `writer_epoch` is one above both the recorded one and the fence. The fence is the
`home_writer_epoch` table (`singleton`, `value`) in `config-mutation.sqlite`. It exists because nobody but
the holder can read `home-lease.sqlite`. It is raised first, so a crash in between skips an epoch and
never reuses one. A start that cannot raise it fails and gives the lock back. Only a `config-mutation.sqlite` too damaged to
read is passed over, because it refuses every config write by itself. Every engine must raise the fence as well as its own record.

Authoritative writes check the epoch right before they commit. A higher fence, or a descriptor that names
another process with a higher epoch, refuses the write, and the process stays refused until it restarts.

- `src/config/mutation-lock.ts` checks inside the transaction, before the work and before COMMIT.
- `src/config/persist-unlocked.ts` checks before the rename that publishes `config.json`.
- `src/codex/account-store.ts` checks before the rename that publishes `codex-accounts.json`. A rotated token
  that waits for a busy config lock stops waiting once the home was taken over.
- `src/oauth/store.ts` checks before the write and again before the rename that publishes `auth.json`.
- `src/lib/spend-ledger-owner.ts` checks on every access to the spend journal, its salt and the affinity store, and again before the rename that ends a journal compaction.

A takeover commits its epoch to `config-mutation.sqlite`, so it waits for a config transaction that is
still open. The two rename checks use `holdWriterEpoch()`, which keeps a read lock there until the rename is
done. A write that passed its check is therefore ordered before the takeover, as long as the filesystem
honors that lock. `usage.jsonl` and the caches are not fenced.

A new store calls `assertWriterEpoch()`, passing its open transaction if it writes to
`config-mutation.sqlite`, or `holdWriterEpoch()` around a rename.

## CLI commands

`src/cli/index.ts` calls `enableCliHomeLease()`. From then on each config or credential write outside a
server takes the lease with role `cli` for that one write transaction. The command does not keep it until
it exits, because commands such as `ocx service install` and `ocx restart` start a server and wait for it.
Read-only commands take no lease.

Commands with a management route use it while a server runs. The others write directly beside a server of
the same engine, as before. `config-mutation.sqlite` orders those writes, and they carry the server's epoch.
A direct write is refused when another engine holds the home, or when the holder cannot be identified for
five seconds.

## Filesystems that cannot lock

Some network filesystems refuse the lock call itself (`SQLITE_IOERR_LOCK` and its siblings). The server
then starts with a warning, unless the descriptor names a server the OS shows running on this machine.
`engineSwitchBlocked: "home-lock-unsupported"` appears in `home-lease.json` and in the `homeLease` field
of `GET /api/system/health`, and an engine switch must refuse such a home. Config writes still fail
there, because the config mutation lock cannot be taken either, so startup migrations apply in memory only.
If locks work at a later start, that server must be gone first, and the next epoch is above its own.
If they worked at an earlier start, the server reads `home-lease.sqlite` and the fence
without a lock (`immutable=1`) and continues from the recorded id and the highest epoch it finds.
A fence too damaged to read counts as none, because nothing can repair it there and a refused start would be
permanent. If it becomes readable with a higher epoch, that server refuses its own writes until it restarts.

A filesystem that reports a held lock for every attempt cannot be told apart from a busy home and is refused.
One that grants every lock without excluding anyone is noticed only when the previous holder is still
running on the same machine.

`tests/lib/home-lease.test.ts` and `tests/cli/cli-start-home-lease.test.ts` cover this document.
