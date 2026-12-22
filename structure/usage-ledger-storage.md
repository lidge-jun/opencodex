# Usage Ledger Storage

`usage.jsonl` in the OpenCodex home is the canonical record of every request. It is one plain file by default.
With `usageLedgerCompression` on, its older rows move into compressed parts in `usage-segments/`.
What the rows mean is in [dashboard surfaces and usage](dashboard-and-usage.md).

## One reader, one numbering

Only `src/usage/ledger-file.ts` opens the ledger for reading (`tests/usage/usage-ledger-file.test.ts`). It joins the parts and `usage.jsonl` and addresses every byte by one offset that never changes when a file is renamed or compressed, so `usage-filter-index.sqlite` and `routing-history.sqlite` stay valid. `src/usage/ledger-layout.ts` derives the order from the file names alone: each names its offset range and the ledger it belongs to (device, file id and creation time of the first file). `manifest.json` only adds which range must be covered, because names cannot show that the oldest or newest part is gone. It carries a checksum, since parts before its start count as dropped and are deleted. A missing, overlapping, foreign or damaged part, or a renamed file that is shorter than its name says, makes the read fail with "usage history is incomplete" instead of returning smaller totals. There is one exception: without a valid manifest the ledger is read from the names alone, so if the oldest or the newest part is gone as well, nobody can tell, and the remaining history is returned without an error.

A renamed file owns 4 MiB of offsets after its last byte (`USAGE_LEDGER_GAP_BYTES`). An append that had already opened it lands there. Readers see the unused rest as a line feed and blank lines, and sizes, lag and progress leave it out (`storedBytes`). Late rows and dropped parts change the ledger identity, so every index rebuilds once.

## One row is at most 1 MiB

`src/usage/ledger-row.ts` keeps a row within `USAGE_LEDGER_MAX_ROW_BYTES`, which every reader already required. A longer row drops attempts, those without usage first. Each is folded into the newest attempt that counts the same way (same target, account, status and kind of usage): its usage is added there, and `merged` records how many attempts that one stands for and how long they took. So tokens and attempt counts stay exact in the totals, in every filter and in the breakdowns by provider, model and account. `droppedAttempts` records provider, model, count and sends of what was dropped. If a dropped attempt could have cost something, the cost of the request is unknown, and a folded attempt has no price. Only a request with thousands of different targets can lose the last attempt of some. Those are counted as `missing`, and the request is then reported as not measured under every filter they match. Request history and routing analytics filter by the provider and model of the request, as for any other row, and count dropped attempts in the attempt count. Health scoring sees the stored attempts only, each with its own duration.

## How rows are compressed

`src/usage/ledger-compaction.ts` does the work, `src/usage/ledger-compaction-worker.ts` runs it off the serving thread, and `src/server/usage-ledger-compaction.ts` decides when. The proxy holds the home's spend-ledger lease, so one process does this at a time.

1. `usage.jsonl` is flushed and renamed once it has 256 MiB. The next append creates a new one. If the disk has no hard links, this is refused, because a restore needs them.
2. The renamed file is written into parts of up to 512 MiB of rows (`src/usage/ledger-part.ts`): independent zstd frames of about 256 KiB, a description and a checksum. `zstd -dc` prints the rows.
3. Each part is flushed, read back, compared byte for byte and only then gets its final name.
4. The plain file stays until it has not changed for an hour. Then the parts are compared with it once more, it is renamed to an outgoing name, which readers ignore, and it is deleted.

While the plain file exists, readers use it and ignore the parts. A crash at any step loses no row and leaves none readable twice, and the next run continues from the files that are there (`tests/usage/usage-ledger-compaction.test.ts`). Rows that reached an old file late can be unreadable until then, see the end of the next section. `src/lib/durable-sync.ts` does the flushes: `F_FULLFSYNC` on macOS and a write-through move on Windows. If the disk does not confirm one, nothing is deleted.

## One row, one line

Any file can end in a cut-off row, and nothing that comes from elsewhere may join it. Bytes are put behind other bytes in three places, and each has one owner for that rule:

- Restoring: every range goes through `copy` in `restoreUsageLedger`, which first ends an open line. The finished file always ends in a line feed, because the next append does not look.
- Late rows: `appendRows` in `src/usage/ledger-outgoing.ts` writes the line feed and the rows in one call, needed or not, because another program can be cut off right before it. If the disk takes only a part, it starts the row again on a new line. Readers skip the empty line. One gap stays: if a write ends exactly between a row and its line feed, and another program appends before the next look at the file, within microseconds, that row is lost.
- Reading: `fillLedgerGap` puts a line feed behind every renamed file.

Parts copy the bytes of one file, and the size limit only removes whole parts. `tests/helpers/usage-ledger-line-ends.ts` goes through what each file can end with, for every pair of neighbours.

## How a plain file is deleted

`src/usage/ledger-outgoing.ts` owns this step, for compressing and restoring alike. The file is called `<name>.<covered>.retired`, and its first `<covered>` bytes are stored elsewhere. Rows after them, from a program that opened the file under its old name, move to `usage.jsonl` in rounds. The name records first that a move begins and how long `usage.jsonl` was (`@<position>`), and after the flush how far it got. Only the end that was really moved counts as covered, so a row that arrives meanwhile belongs to the next round. A round that was cut off is repeated and adds only the rows it does not find after that position. Only there can a row be left out by mistake: if another program appended a byte-identical one in between, nobody can tell whose it is. OpenCodex gives every request its own id, so it never writes such a row. A row without its line feed is left alone until the file has not changed for a minute.

The size is checked directly before the deletion, and the open handle once again after it. A row can still be lost, but only from a program that has had the file open since before the wait (an hour when compressing, two seconds after a restore switched files). OpenCodex opens the file for each row and closes it, so for it that means it was stopped in the middle of an append. The row is lost if that program writes it after the last check, or between the two checks if OpenCodex also ends before it has moved the row. No check can close this, because another write can always come before the deletion.

Bun opens files with delete sharing, so on Windows an open Bun handle does not prevent the rename or the deletion. A program that opens the file without it does. Then the file stays, and the next run continues.

A row that was cut off, for example by a crash or a full disk, joins a row appended right after it, and both are lost, as in any plain ledger. It never joins the next file. Rows that a run moves or restores are safe from that, whatever is there. When the move of late rows itself fails inside a row, it looks at the end of `usage.jsonl` and adds a line feed, for the next program. If the disk has no room even for that, it takes the started row back, which the old file still has. It does so only if the file ends exactly where its own write ended. So a full disk costs no row here. An ordinary append does not do this. Two cases stay: the process ends between the cut-off write and the repair, or another program appends in that moment. Its first row then continues the cut-off one. A second one is only lost if both come in the microseconds between the last check and the shortening.

Between a crash and the next run, such rows are in the old file only, and readers do not see them. `ocx storage ledger status` shows how many bytes wait, and `print` refuses until they are back.

## When it runs

There is a timer only while something is due. A pass starts 30 s after the append or the proxy start that made it due, waits for a moment without active requests for up to an hour, and rests three times as long as it works. A failed pass removes its compressed copies, is logged once per reason, stays visible in `ocx storage ledger status` and is tried again after a day or a restart. `usage.jsonl` is not renamed again meanwhile.

Compression does not start while `serving-runtimes.json` lists an install that served this home in the last 30 days, still exists and cannot read compressed parts. It does not start either if that file is missing or damaged. The next start writes the file again, but only with the install that starts. If the old file was damaged, it therefore notes `incompleteSince`, and compression waits 30 days from then. The same when a full list drops an install that cannot read parts, from the time it last served. If the file was missing, nobody can tell that from a new home, so an older install is not noticed until it serves again. The same goes for one that could not write its entry. Every other install has to be updated or removed before the file is deleted.

## Size limit

A plain ledger is trimmed as before (`src/usage/ledger-retention.ts`). Once the ledger is split, `usageLedgerMaxBytes` counts row bytes before compression, and whole parts go instead. A part is dropped only if at least 90% of the limit remains. Parts are then at most an eighth of the limit. A renamed file is never dropped, so while it cannot be compressed, the ledger can exceed the limit once the older parts are gone. This continues when compression is turned off, until the ledger is restored.

## The way back

`ocx storage ledger restore` (`src/cli/storage-ledger.ts`) writes all rows into one plain `usage.jsonl` and removes the parts. It needs the same lease and refuses while the proxy runs. It also refuses while an `ocx batch` or a proxy named by this home's pid file may still append without the lease, unless `--ignore-running` is given. Giving the finished file its name is the only point of change: the manifest already describes that file, so after a crash readers know whether the parts still count. If that manifest is then lost as well, readers notice that `usage.jsonl` starts with the rows of the oldest part and is long enough for all of them, and refuse, instead of counting every row twice. It also recovers a renamed file that outgrew its 4 MiB, which ordinary reads refuse. The replaced `usage.jsonl` gets a second name (a hard link) before the switch, so rows that still reach it are moved like those of any other old file. If there was no `usage.jsonl`, the finished file gets its name by a hard link, on Windows by a move that never replaces, so a file that another program has just created makes the restore stop. After the switch nothing is taken back: if the disk does not confirm it, all files stay, and the next run finishes the restore. That run first compares the whole file with the checksum in the manifest, because another program may have changed it meanwhile. Right before the first deletion, every run checks that the name still belongs to the compared file. If either differs, nothing is deleted. `tests/helpers/usage-ledger-faults.ts` stops and fails every single file operation, for the `usage-ledger-faults-*.test.ts` files. If a restore was cut off and another program then put its own `usage.jsonl` there, no run can bring the replaced rows back. They stay in the `replaced` file, and `status`, `print` and the restore say how to add them by hand. One case is not noticed: another program that replaces `usage.jsonl` by a file of its own in the moment of the switch. While the parts are being removed, `usageLedgerMaxBytes` does not trim, because the restored file is recognized by its oldest rows.
