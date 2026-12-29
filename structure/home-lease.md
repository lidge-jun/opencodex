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

The container image takes both locks before the CLI entry runs and passes them on with
`handOverServerOwnership`. The server releases them as soon as it holds its own references. A hook for the
second lock that is registered while the process already holds it runs at once, so stores that open with
the lock open when the server loads them.

A start against a running server fails at once. A restart replacement waits up to five seconds for its
own parent. A start against a CLI command, or against a holder the descriptor does not identify, retries
for up to five seconds and then exits with code 1. It must not exit 0, which service managers
read as an intentional stop.

## Taking over and the writer epoch

With the lock in hand, the new holder looks at the recorded `holder`. If the OS shows the same process
still running, by PID and start identity in the same PID space, the free lock proves nothing and the start
is refused. An unused PID, a PID that belongs to another process, or a holder that cannot be observed (a
crashed container, another machine) does not block the start.

The new `writer_epoch` is one above both the recorded one and the fence. The largest valid epoch is
`2 ** 48 - 1`. A claim above it fails with `HOME_LEASE_UNAVAILABLE` before publication, including
a claim on a home without locks or with a damaged fence database. The fence is the
`home_writer_epoch` table (`singleton`, `value`) in `config-mutation.sqlite`. It exists because nobody but
the holder can read `home-lease.sqlite`. It is raised first, so a crash in between skips an epoch and
never reuses one. A start that cannot raise it fails and gives the lock back. SQLite's `SQLITE_NOTADB` result preserves legacy startup, OAuth saves and spend compaction beside
a damaged database. Other nonbusy open and read failures on a lock-capable home refuse the write
with `HOME_LEASE_UNAVAILABLE`. Codex and the generic, xAI and Anthropic OAuth refresh paths
check the original home and epoch and probe fresh write authority before exchanging a grant.
Anthropic does this before recording the dispatch intent. A refusal stops the exchange.
The probe holds no lock over network I/O, so publication checks the fence again. If upstream
has already rotated the grant when the fence refuses publication, the caller sees the refusal.
The refresh retains the successor in memory and holds the grant lock while retrying the
generation-checked save with backoff. A
changed home, lease epoch or credential generation ends that attempt. The [account store](providers/openai-accounts.md)
defines refresh settlement and the limits of in-memory recovery. Every engine raises both the fence and its own record.

Authoritative writes check the epoch right before they commit. A higher fence, or a descriptor that names
another process with a higher epoch, refuses the write, and the process stays refused until it restarts.

- `src/config/mutation-lock.ts` checks inside the transaction, before the work and before COMMIT.
- `src/config/persist-unlocked.ts` checks before the rename that publishes `config.json`.
- `src/codex/account-store.ts` checks before the rename that publishes `codex-accounts.json`. A rotated token
  that waits for a busy config lock stops waiting once the home was taken over.
- `src/oauth/store.ts` checks before the write and again before the rename that publishes `auth.json`.
  A fence refusal after OAuth rotation ends the caller's wait. The [refresh owner](providers/generic-account-pool.md)
  retains the successor in memory and retries the guarded save without another token exchange.
- `src/lib/spend-ledger-owner.ts` checks on every access to the spend journal, its salt and the affinity store, and again before the rename that ends a journal compaction.

A takeover commits its epoch to `config-mutation.sqlite`, so it waits for a config transaction that is
still open. The two rename checks use `holdWriterEpoch()`, which keeps a read lock there until the rename is
done. A write that passed its check is therefore ordered before the takeover, as long as the filesystem
honors that lock. `usage.jsonl` and the caches are not fenced.

A new store calls `assertWriterEpoch()`, passing its open transaction if it writes to
`config-mutation.sqlite`, or `holdWriterEpoch()` around a rename. A rename that a CLI command can make beside a
server also runs in `withHomePublicationAuthority()`.

## Managed children

`src/runtime/owned-processes.ts` starts recovery synchronously after the server takes **both** locks.
Listeners in the same process share one registry. A failed start and the last listener's shutdown
detach it before releasing the locks. A CLI lease, an unavailable lock or a refused start never
authorizes a sweep.

The server registers Home SSH tunnels (`src/link/supervisor.ts`), Claude reverse tunnels, and managed
CLI and ACP leaders (including `src/adapters/acp-core/process.ts`) in `owned-processes.json`.
This private, atomically replaced coordination file has schema 1 and a `children` array. Records carry
the kind, optional tunnel key, home id, engine, epoch, PID space, boot id, owner PID and start identity,
and child PID and start identity. They contain no command arguments or credentials. Normal exit removes
the exact entry. A changed file, a later lease or a late callback cannot authorize a replacement.

The OS creates a process before it gives the caller a PID. A crash between that operation and synchronous
registration can leave an unrecorded process. Recovery covers durably registered leaders. Before returning
a managed child to its caller, the server records its identity and syncs the temporary file. If publication
fails for a live or unverified child it immediately requests termination by handle and suspends launches. On Windows
it kills the process tree first, because the handle can be that of cmd.exe.
A probe whose exit is already confirmed by its handle or by an absent PID needs no registration.
The caller still receives the handle to collect its output and exit status. A failed identity lookup
alone never proves exit.

Recovery enumerates the file even for removed links. It requires the same home, a previous epoch, a dead
owner, the same PID space and exact OS creation identity. It checks the lease and the persisted record
again before signalling. Linux binds a pidfd. Windows x64 and ARM64 check creation time and account
on the terminating handle. The [Windows sentinel startup race](ops/service-health-recovery.md)
concerns binding a newly spawned sentinel to its parent.

macOS has a separate race. The server rechecks creation time immediately before sending SIGKILL
by numeric PID. If the original leader exits and the OS reassigns its PID in that interval, the signal
can reach the new occupant. The subsequent exit check cannot undo delivery. Operators who cannot
accept this risk can disable automatic cleanup and verify each process manually.

Normal shutdown retains the adapters' process-tree cleanup. Recovery never guesses a process group from
a dead leader. Setting `OPENCODEX_DISABLE_ORPHAN_CLEANUP=1` skips startup signalling while keeping tracking
and normal shutdown. Standalone client tunnels have their own adoption lifecycle.

Recovery removes a record only after an observation proves the exit. It waits up to one second for all
signalled children together, and an unknown state counts as not exited. Records left after that suspend
managed launches. A later launch attempt can remove only records with this home id, this PID space and an
earlier epoch. It checks each of those whose exit is not proved yet, without signalling it. The server remembers
a proved exit, so later reuse of that PID does not undo it. One unproved exit, or one record it cannot remove,
is enough to refuse the launch and leave the file unchanged. When every remaining record can be removed and every
exit is proved, the server removes the records and admits the launch. If a power loss
undoes that removal, the next recovery applies the same rules to the restored records.
An unreadable registry, a failed sweep or a failed registration suspends launches until restart.
With the opt-out set, recovery neither checks the recorded children nor suspends launches for them, except
that a tunnel still cannot start while a record with its key is not proved to have exited.

`tests/lib/owned-processes.test.ts` exercises crash recovery and refusal with real processes.
Windows ends children that are not detached together with a killed server, so there the test adds detached ones.
`tests/lib/owned-processes-recovery.test.ts` covers exits that are observed late or as unknown.

### Windows batch launchers

npm installs a CLI on Windows as a `.cmd` shim, and Bun refuses to start such a file directly (`EINVAL`). `spawnOwnedAcp` in
`src/runtime/owned-processes.ts` starts every ACP and app-server child: `codex-app-server`, `agy-acp`, `grok-acp`, `vibe-acp`,
`cursor-acp` and the Muse probe. It sends a batch file through `commandInvocation` in `src/lib/win-exec.ts`, and starts
everything else by its unchanged path, so a multi-call launcher keeps its `argv[0]`.

- cmd.exe is the leader, and the CLI is below it. Only a tree kill of the live leader ends both. Crash recovery signals the
  recorded leader alone. The CLI then ends at the end of its input, which closed with the proxy.
- A CLI leaves at the end of its input, and `taskkill` needs a live leader. The close of `codex-app-server` and the
  release of a kept `agy-acp` or `cursor-acp` session therefore end the input on Windows after the tree kill.
- A shim parses its arguments a second time, and a quote inside one of them moves what is quoted in all that follow.
  `commandInvocation` therefore looks at the whole line. If a command character would end up outside of the quotes, it
  writes every inner quote as `""`. An argument with a line break is refused for these children, because cmd.exe would
  drop everything after it.
- A parenthesis outside of the quotes gets a caret, which protects it for one shim. It is not protected in a shim of
  npm 6 or older behind another launcher.
- `ComSpec` comes from the scoped environment of the child in any casing, and otherwise is the cmd.exe in System32.

`tests/windows/windows-acp-cmd-shim.test.ts` and `tests/windows/win-exec.test.ts` run real shims on Windows.
`tests/adapters/acp-launcher-name.test.ts` covers the symlinked launcher elsewhere.

### Retiring records after a PID namespace change

A process in a replacement namespace cannot establish exit in the old one. A skipped record
continues to block launches on every restart. The operator stops all writers and automatic restarts
for the home, then uses the original host or container manager to verify teardown of **every**
recorded owner and child and checks that all SSH forwards have closed. A missing local PID or a
different namespace is insufficient. Only after that verification may the operator move the entire
`owned-processes.json` out of the home to a private location and start a single server. If any
record is unresolved, the file stays in place. The opt-out does not retire records.

### Rollback

Before starting a build that expects per-link PID files, stop the current server and verify that
its managed children have exited and every remote forward has closed. After a crash, recover
with the registry-aware version first or verify teardown manually. An older server cannot see
a registered tunnel and may start another route while the previous tunnel still holds its port.
The [state format check](state-formats.md#update-contract) does not establish process exit.

## CLI commands

`src/cli/index.ts` calls `enableCliHomeLease()`. From then on each config or credential write outside a
server takes the lease with role `cli` for that one write transaction. The command does not keep it until
it exits, because commands such as `ocx service install` and `ocx restart` start a server and wait for it.
Read-only commands take no lease.

A transaction that only checks state uses `withConfigMutationCheckSync()`. `ocx stop` repeats its ownership check
before each client file it restores and before it ends a process. A check tries to lock `home-lease.sqlite` with
`BEGIN IMMEDIATE`. On a free home that lock excludes every owner and other check. On a busy home the check joins
a running server of the same engine without holding the lock, and refuses another engine's server immediately.
It waits for the same owners and open config transactions, and has the same refusals, as a write.
It leaves the epoch, the `holder` record,
`home-lease.json` and the fence alone, because they order writes and it makes no authoritative one.
Claiming the home costs three synced commits, about 0.2
seconds on a hosted Windows runner. A mutation started inside a check is refused. Loading the config is allowed
and can save its backup of a damaged file, which takes no lease anywhere.
`tests/lib/home-lease-check.test.ts` covers it.

`BEGIN IMMEDIATE` still admits readers and an owner's `BEGIN EXCLUSIVE` does not. A command that finds the lock
busy therefore tries to read `home-lease.sqlite` before it trusts `home-lease.json`. Unless that read is refused as
busy or for want of locks, no server is known to hold the home, and the command retries even when a crash left a
descriptor whose server cannot be observed. A server can also exit after a write joined it. A check keeps the
transaction of `config-mutation.sqlite` open while it runs, so a joined `auth.json` save holds that transaction too
(`withHomePublicationAuthority()`). It takes it before the [credential-publication fence](remote-link.md), the order
in which a config save takes the two. The opposite order would let them wait for each other. A command waits up to
five seconds for that transaction, also for a config write or a check. A server does not wait for it, so that its
event loop keeps running.

Commands with a management route use it while a server runs. The others write directly beside a server of
the same engine, as before. `config-mutation.sqlite` orders those writes, and they carry the server's epoch.
A direct write is refused when another engine holds the home, or when the holder cannot be identified for
five seconds.

## Filesystems that cannot lock

On a home where SQLite reports unsupported locks, managed launches still require synchronous
durable registration. Each server uses a private `owned-processes-<digest>.json` file, keyed by
its PID space, PID, creation identity, boot and writer epoch. It never sweeps a shared registry
or another owner's file. Normal exit removes the exact child record and the last exit removes
that owner's file. A crash can leave both the file and live children for manual inspection.
A later start, even one with locks, does not sweep those private files. The [Claude doctor](clients/claude-remote-1p.md)
may read them to identify surviving tunnels. That observation cannot authorize a signal or file removal.
A busy lock never selects this mode.

Some network filesystems refuse the lock call itself (`SQLITE_IOERR_LOCK` and its siblings). The server
then starts with a warning, unless the descriptor names a server the OS shows running on this machine.
`engineSwitchBlocked: "home-lock-unsupported"` appears in `home-lease.json` and in the `homeLease` field
of `GET /api/system/health`, and an engine switch must refuse such a home. Config writes still fail
there, because the config mutation lock cannot be taken either, so startup migrations apply in memory only.
A descriptor marked `released: true` retains its epoch but no longer vetoes a CLI engine change.
The CLI rechecks the acquired lease before writing, so unsupported locking still blocks the change.
If locks work at a later start, that server must be gone first, and the next epoch is above its own.
If they worked at an earlier start, the server reads `home-lease.sqlite` and the fence
without a lock (`immutable=1`) and continues from the recorded id and the highest epoch it finds.
A fence too damaged to read counts as none, because nothing can repair it there and a refused start would be
permanent. If it becomes readable with a higher epoch, that server refuses its own writes until it restarts.

A filesystem that reports a held lock for every attempt cannot be told apart from a busy home and is refused.
One that grants every lock without excluding anyone is noticed only when the previous holder is still
running on the same machine.

`tests/lib/home-lease.test.ts` and `tests/cli/cli-start-home-lease.test.ts` cover this document.
