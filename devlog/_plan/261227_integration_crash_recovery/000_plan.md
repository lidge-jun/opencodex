# Integration crash recovery: a durable record of the change in progress

Status: open. Stacked on `261227_integration_writer_lock`. Class C4: it changes persisted state and decides ownership.

## Problem

A mutation replaces the client file, then writes `records.json`, then appends the `journal.jsonl` row. An error between two
steps is compensated in the process. A process that dies there leaves:

| Killed after | Left behind |
| --- | --- |
| writing the temporary file | a private copy of the client config beside the config |
| replacing the client file | our block without an ownership record, so it reads as somebody else's |
| writing the ownership record | no history row, so no undo, and the backup is collected later |
| half of the history row | a torn line that swallows the next row appended to it |

## Wiring

| Layer | Step | Where |
| --- | --- | --- |
| Format | `pending-<client>-<path hash>.json`: version, pid, backups, entry, before, nextText, record, priorRecord | `journal.ts` |
| Format | Unknown fields of the entry and the record reach the row and `records.json` unchanged | `journal.ts`, `recovery.ts` |
| Format | Newer version: untouched, mutation refused. Damaged file: set aside as `.corrupt` | `journal.ts`, `writer.ts` |
| Format | A row starts on its own line and is flushed | `journal.ts` |
| Store | begin, list, end and set aside, bound to one root and reachable through the guarded stores | `store.ts` |
| Commit | Pending file, client file, ownership, row, remove pending file; each flushed before the next | `writer.ts`, `config-io.ts`, `ownership.ts` |
| Commit | A pending file is never overwritten | `journal.ts` |
| Recovery | Decide from the client file's bytes, then from the values at the managed paths | `recovery.ts` |
| Recovery | Runs with every lock held and before the confirmation is validated again | `writer.ts` |
| Recovery | Never writes the client file, so it cannot lose an edit | `recovery.ts` |
| Entry | Next mutation of the client | `writer.ts` |
| Entry | `ocx start`: root store, Aside profiles, Hermes profiles, the Cline pair | `interrupted.ts`, `cli/index.ts` |
| Entry | `ocx uninstall`, before it reads who owns what | `cli/uninstall-integrations.ts` |

## Decision table

The history row is the commit point. With it, or with a sign of a later operation of the client, only the pending file
goes. The signs are a file in the backup folder that `backups` does not list, and a missing marker. Otherwise:

| Client file | Ownership record | Result |
| --- | --- | --- |
| is the new text, or holds the new managed values | before or after the change | finish: write the record and the row |
| is the old text, or holds the old managed values | before or after the change | undo: restore the old record, drop the backup |
| neither | after the change | finish, because the record is only written after the file |
| neither | before the change | keep file and record, add the row so the backup stays reachable |
| any | neither of the two | keep file and record, drop the pending file |
| unreadable, or the record or history cannot be read | any | keep everything and refuse the mutation |

## Not changed

Cline replaces two files and keeps its own marker (`cline-io.ts`). Only its entry points grow: `ocx start` and uninstall
recover it too. `records.json` is still shared by clients that hold different locks.

## Diff audit

Six rounds found these defects, each fixed with a test that failed before:

- an uninstall went on while a client directory was away, and deleted the only record of its block;
- any line with the operation ID counted as the commit;
- history showed damaged lines that recovery did not count;
- a stored backup without a path, and an unknown field named `tombstone`, were classified differently by two readers;
- correcting ownership of a committed change took over a block the user had written again after a later disable;
- the same was possible without a row, also when the later operation was killed itself, the history file was shortened, or
  a cleanup deleted the backup that told of it. `backups` and the marker close all of these.

The review after the rebase onto the merged lock found one more: a ZCode data root that changed between the last look at
what to lock and the recovery let it settle a file another process held.

## Verification

Real processes killed with SIGKILL at every step, each followed by a restart in this process. The same cases run with the
recovery disabled once, to prove they fail without it.
