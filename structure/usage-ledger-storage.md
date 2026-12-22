# Usage Ledger Storage

`usage.jsonl` in the OpenCodex home is the canonical record of every request. It is one plain file by default.
With `usageLedgerCompression` on, its older rows move into compressed parts in `usage-segments/`.
What the rows mean is in [dashboard surfaces and usage](dashboard-and-usage.md).

## One reader, one numbering

Only `src/usage/ledger-file.ts` opens the ledger for reading (`tests/usage/usage-ledger-file.test.ts`). It joins the parts and `usage.jsonl` and addresses every byte by one offset that never changes when a file is renamed or compressed, so `usage-filter-index.sqlite` and `routing-history.sqlite` stay valid. `src/usage/ledger-layout.ts` derives the order from the file names alone: each names its offset range and the ledger it belongs to (device, file id and creation time of the first file). `manifest.json` only adds which range must be covered, because names cannot show that the oldest or newest part is gone. A missing, overlapping, foreign or damaged part makes the read fail with "usage history is incomplete". It never returns smaller totals.

A renamed file owns 4 MiB of offsets after its last byte (`USAGE_LEDGER_GAP_BYTES`). An append that had already opened it lands there. Readers see the unused rest as a line feed and blank lines, and sizes, lag and progress leave it out (`storedBytes`). Late rows and dropped parts change the ledger identity, so every index rebuilds once.

## One row is at most 1 MiB

`src/usage/ledger-row.ts` keeps a row within `USAGE_LEDGER_MAX_ROW_BYTES`, which every reader already required. A longer row loses its oldest attempts, those without usage first. `droppedAttempts` records provider, model, count and sends of what was dropped. Tokens, request spend and the attempt count stay those of the whole request. If a dropped attempt could have cost something, the cost of the request is unknown. Usage totals and their provider and model filters count dropped attempts under their own provider and model. Request history and routing analytics filter by the provider and model of the request, as for any other row, and count dropped attempts in the attempt count. Health scoring sees the stored attempts only.

## How rows are compressed

`src/usage/ledger-compaction.ts` does the work, `src/usage/ledger-compaction-worker.ts` runs it off the serving thread, and `src/server/usage-ledger-compaction.ts` decides when. The proxy holds the home's spend-ledger lease, so one process does this at a time.

1. `usage.jsonl` is flushed and renamed once it has 256 MiB. The next append creates a new one.
2. The renamed file is written into parts of up to 512 MiB of rows (`src/usage/ledger-part.ts`): independent zstd frames of about 256 KiB, a description and a checksum. `zstd -dc` prints the rows.
3. Each part is flushed, read back, compared byte for byte and only then gets its final name.
4. The plain file stays until it has not changed for an hour. Then the parts are compared with it once more, it is renamed to `*.retired`, which readers ignore, and it is deleted after any row that still reached it is in `usage.jsonl`. The file name records where in `usage.jsonl` such a move started, so a repeated move adds only the rows that are missing after that point.

While the plain file exists, readers use it and ignore the parts. A crash at any step leaves every row readable exactly once, and the next run continues from the files that are there (`tests/usage/usage-ledger-compaction.test.ts`). `src/lib/durable-sync.ts` does the flushes: `F_FULLFSYNC` on macOS and a write-through move on Windows. If the disk does not confirm one, nothing is deleted.

A process that opened `usage.jsonl` before the rename, was suspended for more than an hour in the middle of one append and writes after the deletion loses that row. A row that was cut off, for example by a crash, joins a row appended right after it, as in any plain ledger. It never joins the next file.

## When it runs

There is a timer only while something is due. A pass starts 30 s after the append or the proxy start that made it due, waits for a moment without active requests for up to an hour, and rests three times as long as it works. A failed pass removes its compressed copies, is logged once per reason, stays visible in `ocx storage ledger status` and is tried again after a day or a restart. `usage.jsonl` is not renamed again meanwhile.

Compression does not start while `serving-runtimes.json` lists an install that served this home in the last 30 days, still exists and cannot read compressed parts.

## Size limit

A plain ledger is trimmed as before (`src/usage/ledger-retention.ts`). Once the ledger is split, `usageLedgerMaxBytes` counts row bytes before compression, and whole parts go instead. A part is dropped only if at least 90% of the limit remains. Parts are then at most an eighth of the limit. This continues when compression is turned off, until the ledger is restored.

## The way back

`ocx storage ledger restore` (`src/cli/storage-ledger.ts`) writes all rows into one plain `usage.jsonl` and removes the parts. It needs the same lease and refuses while the proxy runs. The rename of the finished file is the only point of change: the manifest already describes that file, so after a crash readers know whether the parts still count. It also recovers a renamed file that outgrew its 4 MiB, which ordinary reads refuse. Rows that another program appends while it runs are moved to the new file before the old ones are deleted. There is no grace period, so a program that is still in the middle of an append when the command ends loses that row.
