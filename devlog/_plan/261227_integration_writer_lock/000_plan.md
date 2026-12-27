# Integration writer lock: holder identity and stale-lock takeover

Status: open. Scope: the lock only. Journal ordering in `writer.ts` and the classifier in `state.ts` are later steps.

## Problem

1. `<config>.lock` is taken for four clients (DSH, MCode, Command Code, Cline). Every other client is serialized
   only by the in-process `mutation-flight.ts`, so the server and a CLI process can write the same file at once.
2. The lock holds a bare PID. A process that dies while holding it leaves a lock nobody removes, so extending the
   lock to every client as it is would spread that dead end.

## External contract

DSH (`@deepseek-ai/dsh-atomic-write`) uses the same path. It creates `<file>.lock` with `wx`, writes `<pid>\n`,
reads nothing back, waits two seconds and never removes another holder's lock. The path must stay a regular file whose
existence means "held", and bare PID locks will keep arriving from DSH after opencodex stops writing them.

## Record

One line of JSON, mode 0600:

```json
{"version":1,"token":"<uuid>","pid":4242,"processStartTime":"darwin:1700000000:123456","pidSpace":{"host":"<digest>"},"ownerScope":"integration:opencode","acquiredAt":"2026-12-27T00:00:00.000Z"}
```

`processStartTime` and `pidSpace` are `selfHolderIdentity()` from `src/lib/process-holder.mjs`. `pidSpace` holds
digests, so no host name is stored. `processStartTime` is null where the OS identity cannot be read.

## Algorithm

- **Publish.** Write a private staged file, then hard-link it to `<config>.lock`. Readers see no lock or a whole one.
  A file system without hard links falls back to `wx` plus a read-back of our own bytes.
- **Judge.** Abandoned only when:
  - version 1 record: `observeRecordedHolder` answers `gone` (ESRCH, or another start time, in a proven PID space);
  - bare PID, or JSON with a PID that is not a valid record: ESRCH and at least 10 min old, because it cannot prove its
    PID space;
  - empty, truncated or unrecognized: at least 10 min old, the bound after which `mutation-flight.ts` also gives up;
  - a newer version, a non-regular file, an unreadable file or another user's file: never.
- **Take over.** Publish our own record at `<lock>.takeover`, judge the lock again and require the same file (device, inode,
  mtime, bytes), remove it, release the claim.
  Only a claim holder removes an abandoned lock, and a gone owner cannot come back, so nothing can replace the lock
  between the second look and the removal. An abandoned claim is recovered by the same function one level down.
- **Release.** Remove the lock unless it now holds another record. A failed removal is remembered in this process, so its
  own leftover does not block it until exit.

## Callers

- The lock becomes unconditional in `writer.ts`; `writerLock` leaves the registry, so a new client cannot omit it.
- The four clients keep refusing to restore into a missing home through `restoreRequiresHome`; the others keep
  restoring as today.
- Every file the mutation may write is locked: the resolved config, the recorded or journaled file when it differs, and
  the client's current store (ZCode's store itself, DSH's `package.json`). The list is computed again inside the transaction.
- An apply into an installed home and an undo create a missing config directory before locking it and remove it again when
  it stays empty. A directory that accepts no new file needs no lock, because a commit there fails too.
- Guarded IO and stores (Aside, Hermes profiles) are asked again before each lock file change.

## Plan audit

No P0. Folded: exact locked target, same-file check and uid check on takeover, own leftover locks, directory creation,
read-only directories, boundary checks, busy diagnostic. Accepted and documented in
`structure/clients/integration-writer-lock.md`: the age-based verdicts for locks that prove nothing, the cases that stay
held, the advisor's separate MCP writes, and the shared `records.json`.

## Diff audit

First round found one regression: a ZCode home reached through a link named one config by two paths, and the mutation
waited for its own lock. Locks are now compared by directory identity. The same round closed three smaller gaps: a config
directory that appears or disappears while a mutation waits, a config file written while only the store was locked, and a
create that reports an error after it made the lock.

## Pull request review

Folded: an undo into an absent home is validated under the lock; a required home is not recreated after a wait; a
directory that could not be created is never written without its lock; ZCode's data root is read again for the locks as it
is for the write; a bare PID needs 10 minutes instead of 30 seconds; the busy message names a leftover claim. Not changed:
the moment between a boundary check and the path-based file call, which every write in this subsystem has.

## Verification

Unit tests for each verdict, a takeover race between processes, and two processes toggling the same config for each
client. Fresh runs of typecheck, structure, privacy, layout, ratchet and integration suites.
