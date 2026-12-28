# Integration Crash Recovery

This document owns what happens to a client configuration change whose process dies before it finished: the pending file,
when it is settled, and what the result is. Which process may write is owned by
[Integration Writer Lock](integration-writer-lock.md), and what a change contains by [Client Integrations](integrations.md).

## Order of a change

`commit` in `src/integrations/writer.ts` writes in this order, and flushes each file before the next one starts:

1. the backup of the client file;
2. the pending file;
3. the client file, as a private temporary file that replaces it in one step;
4. the ownership record in `records.json`;
5. the row in `journal.jsonl`, which commits the change;
6. the removal of the pending file.

An error between two steps is compensated in the process, as before. When the compensation fails as well, the pending file
stays. A flush that the file system refuses fails the change for a replaced file and is ignored for the row and for
directories.

Editors and the clients do not use the writer lock. So `fileIO` in `src/integrations/config-io.ts` compares the file once more right
before the call that replaces or removes it, also when an error is compensated and during recovery, and fails when somebody saved it
since. The pending file then stays. Cline's pair and the Copilot database have checks of their own.

## Pending file

`pending-<client id>-<key>.json` in the integration store. The key is a hash of the client file's path. Mode `0600`, because
it holds both texts of the client file and with them the user's credentials.

| Field | Meaning |
| --- | --- |
| `version` | `1`. |
| `pid` | The writing process. It is part of the name of its temporary files. |
| `backups` | The files in the client's backup folder when the change began. One of them is the empty marker `<operation id>.pending`. |
| `entry` | The history row this change will append. |
| `before`, `nextText` | The client file before and after. `null` means no file. |
| `record`, `priorRecord` | The ownership after and before. |

Rules for a reader:

- Unknown fields of `entry`, `record` and `priorRecord` are kept: recovery writes the objects it read. An unknown field at
  the top level lives as long as the pending file. Information that has to outlive the change belongs in the entry or
  the record.
- A field that an older reader may ignore needs no new version. A format it would misunderstand does. A reader never
  changes a file with a higher version, and refuses changes to that client file until the newer version ran again.
- A file that is not valid is renamed to `<name>.corrupt` and decides nothing.
- An existing pending file is never replaced by another change.

An older opencodex ignores pending files. A later change it makes wins. Two signs in the backup folder tell of one, and both
hold when that operation was interrupted as well or the history file was damaged:

- a file `backups` does not list, because every operation stores its backup before it touches anything;
- a missing marker, because a cleanup of the folder ran. It deletes what history does not list: the backup of an
  interrupted operation, and with it the marker.

## Settling

`src/integrations/recovery.ts` settles one change. It never writes the client file: that file is always whole, and it may
hold edits made after the crash. The one exception is [Gemini CLI](#gemini-cli), which has two.

With the row of the change in history, or a sign of a later operation of the same client, only the pending file is removed.
Ownership stays as it is, even when the client file holds the text of the change: the user may have written it again after
a later disable. Ownership that is missing costs a question. Ownership that is wrong would let the next disable delete the
user's own block. Otherwise:

| Client file | Ownership record | Result |
| --- | --- | --- |
| Is the new text, or holds the new managed values | Before or after the change | Finished: ownership and row are written |
| Is the old text, or holds the old managed values | Before or after the change | Undone: the old ownership is put back and the unused backup dropped |
| Neither | After the change | Finished, because ownership is only written after the client file |
| Neither | Before the change | Client file and ownership stay. The row is added, so the backup can be reached by an undo, which asks for confirmation |
| Any | Neither of the two | Everything stays, the pending file is removed |
| Unreadable, or `records.json` or `journal.jsonl` cannot be read | Any | Nothing changes and the change that asked is refused |

A change that only gave up ownership ([below](#entries-the-user-removed)) writes no client file, so no text tells it apart. The
stored record does. While it is there, the change counts as undone, and the next disable looks at the file again. Gemini CLI's is
finished instead when none of its settings is still ours. Without the record the change is finished, unless the file was edited since
and holds the recorded entries again or cannot be read, or another file [the client reads or the record names](#entries-the-user-removed)
can hold them. Then this change is the only trace of them: it stays pending and is refused,
which also stops an uninstall. Cline's marker follows its own rules below, and recovery writes neither of its files for such a change.

A recovery can give up values ([Gemini CLI](#gemini-cli)) and die before it added the row. The smaller record it left counts as the one it
came from, so the next attempt still adds the row and the undo with it.

Managed values are the values at the recorded fragment paths. When old and new hold the same values there, or the current
ones match neither, the presence of the paths is compared the same way.

Temporary files of the dead process beside the client file are removed when the name carries its PID and the content is the
beginning of one of the two texts.

## Entries the user removed

When a disable finds none of the recorded entries in the client's file any more, it gives up the ownership and does not write the file
(`retiresOwnership` in `src/integrations/mutation-plan.ts`). `ocx uninstall`, `ocx client off` and the dashboard switch share this, and a
preview names only the backup, the ownership and the history. It applies to every client. [Gemini CLI](gemini-cli.md) has single
settings and also gives up the ones that were changed.

The record is the only proof of what OpenCodex wrote, so it stays while an entry could still exist. This is checked again directly
before the record goes, because no write to the client's file would notice an entry that came back meanwhile:

- A changed or partly removed block, a blocked container, an ambiguous selector and a file that cannot be read are refused as before.
- The record finds an entry by names the person can change, such as a provider key or the display name of a Droid row. A file without
  the recorded entry that still uses the proxy's address is refused (`namesProxy` in `src/integrations/moved-entry.ts`), also when
  the person wrote that entry, because it would stop working too.
- When the directory of the recorded file is missing, a disable changes nothing and an uninstall stops, because the entries come back
  with the directory. Gemini CLI is the exception and gives up the ownership.
- Kilo and OpenCode read several global files. An entry in another one, or another one that cannot be read, is refused by
  `src/integrations/moved-entry.ts`, which names the file.
- A record can name a file the client does not use any more, such as DSH's `settings.yaml` after its import. It is given up only when
  neither that file nor the one in use holds an entry. A path this home and environment do not name is never judged.

`tests/integrations/uninstall-removed-block.test.ts` runs this for every file client.

## When it runs

| Entry | Scope |
| --- | --- |
| Every coordinated change, with all locks held and before the confirmation is validated again | This client |
| Retry in the dashboard and `ocx client recover` (`src/integrations/settle.ts`) | This client, or one Aside or Hermes profile |
| `ocx client doctor --retry` | The same request for every client and profile it reads as `recovering` |
| `ocx start` (`src/cli/start-interrupted-integrations.ts`), also on a machine connected to a hub, there under the start lease and before its runtime | Every store: the root, Aside profiles, named Hermes profiles, and every Cline marker |
| `ocx uninstall` (`src/cli/uninstall-integrations.ts`), before it reads ownership | Every store. A change that cannot be settled stops the uninstall |

The file of a pending change is one of the files the change locks, and a pending change is only settled while the lock of
its own file is held. When ZCode's data root changes in between, the lock is taken first and everything starts over.
`src/integrations/interrupted.ts` goes through the same
locks and profile guards as an ordinary change, and reports what it could not settle without stopping the other clients. A
client whose directory is missing keeps its pending file: a start leaves it silently, and an uninstall refuses and names
the pending file, because the block would come back with the directory. That is judged by what is left at the end, so a
directory that disappears during the recovery counts as missing too. Reading a status never settles anything, because it
holds no lock. What a person does about a refusal is in the [public guide](../../docs-site/src/content/docs/guides/integrations.md).

A start is bounded, because the runtime of a connected machine and others wait for it: all lock waits together take at most two
seconds, after which every lock still gets one attempt, and no further change is begun after five seconds. What is left keeps
its pending file and is reported. An uninstall has no such limit.

## Cline

Cline replaces two files, so its change can stop between them. `src/integrations/cline-io.ts` keeps its own marker and has no
pending file. A change whose row is in history is committed: when the pair and the ownership still are its result, the pair stays
and only the marker is removed. Without the row the pair is rolled back, as long as each file still holds one of the two texts.
Anything else is refused. `ocx start` and `ocx uninstall` run that recovery too, and only while they hold
the lock of the settings file. So does every coordinated change. They look at every marker in the store, because `CLINE_DIR`
and its relatives can have changed since. A marker names its settings file, and the pair is locked and settled there, while
a new change goes to the file Cline uses now. Rolling back also takes back the ownership record the interrupted change had
written, which for an undo can name another directory. A record some other change wrote for another settings file by then stays
as it is. A damaged marker that names no file, and a marker whose directory is missing, stay and are reported. Both stop every
change to Cline until the directory is back or a person deletes the marker: the change would report success while the status
still waits for the earlier one. Without a marker, a Cline path that cannot be used matters to nobody.

## Gemini CLI

[Gemini CLI](gemini-cli.md) keeps the connection in `.env` and `settings.json`, written in this order. A change to both can stop between
them, and so can putting both back after an error, which starts with `.env` as well. It uses the ordinary pending file, whose texts hold
both files. `settlePartialWrite` in `src/integrations/gemini-cli-io.ts` answers. Two files that both hold the exact old or both the exact new text
follow the table above, without being parsed. A change to only one of the files is judged by that file alone. Otherwise the first
row that matches counts:

| `.env` | `settings.json` | Result |
| --- | --- | --- |
| Is the old text, or was edited and holds the old managed values | Is the new text | `settings.json` gets its old text back, then the last two rows |
| Anything else | Is the new text | Finished, because `.env` is written before it |
| Is the new text | Edited since, no valid JSON, and has a managed path | Refused, and the change stays pending |
| Edited since, and still holds a value the change brought | Anything else | Refused, and the change stays pending. The message names the lines to take out |
| Is the new text, or was edited and holds the new managed values | The same | Finished |
| Is the new text | Is the old text, or was edited and its managed values tell the two texts apart | `.env` gets its old text back, then the last two rows |
| Is the old text, or was edited and holds the old managed values | Does not hold the new managed values | Undone, when nothing the backup holds can be missing |
| Anything else | Anything else | Nothing tells. Both files and the ownership stay, and the row is added, so the backup can be reached by an undo |

Undone drops the backup, so it needs both files. A file that is exactly the old text needs no backup. An edited one after a restore always does:
the restore replaced the whole text, and an edit in it can look like the old values. The other changes only touch the managed values, so there
the backup can go when each old managed value is still in place. An old `.env` alone never undoes a change.

That is for the ownership from before the change. The one after it proves that both files were written. Then nothing is refused, `.env` is not put
back, and what is not undone is finished. A recovery that gave up all values and died before the row leaves no trace of that ownership,
so the next attempt has to reach the same result without it.

Managed values only answer for a file that has a managed path. A restore between two states without an owner has none, so only its exact
texts count.

The ownership that is kept, from before or after the change, claims no value nobody can attribute: none in `.env` that is not the one of the
result, no sign-in mode when `settings.json` was edited, because that mode is an ordinary word a user writes too, and nothing the user had
changed before. The files are read one by one for this, so a broken `settings.json` gives up its own value and none in `.env`. As for every client,
a file that holds exactly the text or the values of the change counts as written by it.

## Clients of a newer version

A version reads only the pending files of the clients it knows. For any other client `listUnknownPendingOperations` in
`src/integrations/journal.ts` names the file, in the root store and in the profile stores. A start reports it, and `ocx uninstall`
refuses before it disconnects anything, because the file can be the only trace of a half-written change. Nothing settles or deletes it.
The strict history reader the Cline recovery uses skips the rows of unknown clients. A damaged row of a known client still stops it.

Version 2.100.38 and older have neither rule, and no pending files at all. Their uninstall refuses for the ownership record of an
unknown client, but deletes a pending file without a word, and one history row of Gemini CLI stops their Cline recovery. So before such a
downgrade every pending change has to be settled and Gemini CLI disconnected, both with the newer version. Disconnecting leaves rows in
the history. A Cline change that is interrupted under the older version afterwards waits until a newer one runs again. The
[public guide](../../docs-site/src/content/docs/guides/integrations.md) tells users the same.

## Retry

A status is `recovering` while a pending file or a Cline marker is left. Retry in the dashboard and `ocx client recover` send
`POST /api/client-integrations/recover`, or the `recover` path of one Aside profile. Both run `src/integrations/settle.ts`, which
settles under the same locks as a change, starts no other change and needs no model list. A preview comes only afterwards:
until then it would describe half-changed files, and Cline's is refused.

- When the interrupted operation was undone, the answer names it in `resume` and the dashboard opens its ordinary confirmation. The CLI prints the command that repeats it.
  There is none for a file the client no longer uses. An apply is also named when the client reaches the same file through
  another path. The other operations depend on records of the path as it was written.
- An undo has an ID of its own that never reached history. Its entry therefore keeps the operation it undoes in `restores`, and
  `resume` names that one. An undo without the field, or whose backup expired, is settled and not offered again.
- An Aside profile never gets a `resume` and its saved preference is not touched. The preference can say the opposite of the
  interrupted operation, and it decides what happens next.
- What cannot be settled is a refusal that names the record.

## History file

A process killed during an append leaves a torn row. Clients that hold different locks share the file, so every row brings the
newline before it along instead of looking for a torn one. Readers skip the blank lines. A line is a history row when
it holds the fields every reader uses: `opId`, `clientId`, `configPath`, `at`, `snapshot.kind`, and `snapshot.relPath` for a stored
backup. History shows exactly these lines, and recovery counts exactly these as committed, so it never adds a second row and
never leaves none. A row with a kind only a newer version knows is one of them, and its backup is kept. A line with these
fields is a row even when it also has a `tombstone` field. The Cline recovery and the removal of a backup are stricter: any
line that is neither a valid row nor torn keeps them waiting.

## Not covered

- No file system replaces or removes a file on the condition of its content. A save between the last comparison and the system call after
  it is lost, on every platform and for every client.
- A process that dies between the backup and the pending file leaves the backup and the marker. The next change to that
  client collects them.
- The signs of a later operation can also come from this version: deleting a history entry of the client cleans the backup
  folder, and undoing an imported Aside operation adds a backup to it. When that happens before the change is settled, the
  block stays without an owner. The client then reports a conflict, which an explicit overwrite resolves.
- A power loss is covered as far as the file system keeps the order of flushed writes. Windows has no directory flush.
- `records.json` is shared by clients that hold different locks.

## Verification

`tests/integrations/integration-crash-recovery.test.ts` kills real processes at every step and compares the restarted state
with the untouched and the completed one, with and without edits in between.
`tests/integrations/gemini-cli-crash-recovery.test.ts` does the same for both files of Gemini CLI.
`tests/integrations/gemini-cli-recovery-matrix.test.ts` stops every change to them at every step, edits them in every way, and checks the rules above.
`tests/integrations/uninstall-removed-block.test.ts` covers a change that only gives up ownership.
`tests/integrations/pending-operation.test.ts` covers the format, versions, damage and failures inside the process.
`tests/integrations/interrupted-integrations.test.ts` covers start, uninstall, profile stores, the Copilot database and Cline.
`tests/cli/cli-client-command.test.ts` covers recovery from the terminal, and `tests/integrations/settle-interrupted.test.ts` and `gui/tests/integrations-recovery-retry.test.tsx` cover Retry.
