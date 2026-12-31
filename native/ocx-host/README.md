# ocx-host usage ledger

The native host preserves accounting history in `usage.jsonl` under its home
directory. The in-memory request list can evict old rows, but the ledger never
rolls over automatically. The writer refuses an append that would exceed
128 MiB including its newline. Smaller rows may still fit. The host continues
serving and counting requests in memory, so a restart can lose totals for rows
that never reached disk. Each serialized JSON row must also fit the 4 MiB
replay limit, excluding the newline. A larger row counts toward live usage,
raises a warning and queues a best-effort gap marker. A fresh file cannot
fix oversized rows. Check the size of the source fields in that case.

The last 16 MiB is reserved for rows with upstream sends or usage. A local
refusal with neither, including a policy attempt with zero sends, cannot
cross 112 MiB. These refusals still count in live totals. The writer tries
to record a single gap marker below that threshold. When even the marker
and newline no longer fit there, file size alone triggers the warning on
reload. Markers never consume the reserve.

The limit controls storage. Reaching it does not shut down the server or
reject new requests. Writers share one budget per home, so sends by one
caller can exhaust space for others. A ledger already over the limit still
loads on startup. Use independent records for any totals that must be
complete across restarts.

The writer also limits pending request strings to 16 MiB and 4,096 entries,
including the write in progress. A row without sends or usage may bring the
shared queue up to 8 MiB or 3,584 entries. This leaves space for accounting
rows during a burst of local refusals. The native writer trims unused encoding
capacity before counting the row and its separate request ID. If writes stall,
accounting rows alone can reach 16 MiB before 4,096 entries, even with plenty
of disk space. A separate slot holds a warning when records are dropped.
A later successful flush drains accepted rows only. It does not retry dropped
rows or restore their totals after restart. Reduce incoming traffic while
the writer catches up and reconcile any gap against independent records.
The native ledger writes its own gap markers. Custom `spawn_with_sink`
callbacks receive only caller records. The writer's `failures()` counter
includes refused rows, write errors and expired flush waits.
Their payloads use the queue's count and byte limits, including the allocated
capacity of the ID and line. The 4 MiB replay limit applies only to native rows.
A single record can exceed 16 MiB even when the queue is empty. Use
`try_enqueue_line` to get the original ID and line back immediately if refused.
Only accepted rows can reach the callback. A later I/O failure still increments
`failures()`. The existing `enqueue_line` discards a refused row.

## Before upgrading

Check that the host can open and read an existing `usage.jsonl` file. A replay
I/O error on the file stops startup before the listener binds. Restore read
access, resolve file locks or repair storage, then restart. An absent ledger
is valid. Do not remove an unreadable ledger to make startup succeed.

If `usage.jsonl` is a directory, the host starts with an empty store and sets
`usagePersistenceWarning`. Appends fail while the directory occupies that
path. Check the warning on `/api/usage` or `/api/logs`, stop the host and
inspect the storage before correcting the path. Preserve any ledger data,
restart and confirm that new rows persist.

The 1,024-byte routing limit includes the provider prefix and slash.
The dashboard keeps longer model selectors visible but marks them disabled.
Shorten the configured selector before using it with the native host.

Check each combo target's `model` in `config.json`, including fallback targets.
The native host now checks every target model ID at startup. Previously the
check ran only when a request used the combo. An ID over 1,024 UTF-8 bytes,
including whitespace, prevents startup. The error identifies the combo and
zero-based target index. Set that field to a valid provider model ID within
the limit before restarting.

An embedder can reuse a drained state with local records only if it owned
the home and every queued write had completed without failure when ownership
was released. Call `acquire_home_lock()` before resuming direct accounting.
It reloads the ledger under the lock, including any work another owner
completed in between. It does not restart the listener. If writes were pending
or had failed at release, a later flush cannot make that state reusable.
Preserve the live totals, reconcile any gaps and use a fresh state.

## Recovering append capacity

Check for `usagePersistenceWarning: true` on `/api/logs` or `/api/usage` and
check the host's diagnostics. The field is absent on a healthy snapshot.
A flush timeout warns until the writer finishes the rows covered by that
wait. A later successful flush cannot clear a real write or replay failure.
Only write failures and refusals count toward `usage_write_failures()`.
On startup the host warns conservatively near 112 MiB because a large row
may already have been refused.

1. Stop incoming traffic and direct producers. Drain active turns and confirm
   `activeTurnCount` is zero on `/api/system/memory`. Save the live
   `/api/usage?range=all` summary and warning before shutting down.
2. Check the flush result. Embedders should await `flush_usage_log_bounded`
   and check `usage_write_failures()`. A true result means the queue drained,
   even if an append failed. Both HTTP endpoints always read from memory.
   Neither they nor the CLI report the flush result. Check diagnostics for
   failures and timeouts and reconcile any unconfirmed writes. An accounting
   row must be the first loss, with no earlier gap, and the last queued row
   to qualify for a marker retry. If its marker fails and the queue is empty,
   the writer waits 25 ms and retries only the marker if the queue is still
   empty. A later settlement can still record a pending gap. Persistent
   storage failure can prevent any warning on restart.
3. Request normal shutdown. Confirm all writers have exited and released the
   home before rotating. A bounded shutdown can return while an admitted turn
   or blocked write still holds the home lock in a running process. Let it
   finish, restore storage access or free space elsewhere and recheck. If
   still blocked, keep traffic stopped and the ledger in place. Do not kill
   the writer, delete the lock file or start a competing host.
4. Copy the complete ledger to a protected, unused archive path outside the
   active home. Verify its byte count and checksum against the original.
   Compare request counts and token totals from the archived rows with the
   saved live summary before restarting. Exclude warning markers. Reconcile
   differences with independent accounting records and retain any unresolved
   discrepancy. A warning cannot reconstruct a refused row.
5. Only after verifying the archive and accounting for any differences, move
   the original out of the active path. Otherwise keep the original in place
   and traffic stopped. Restart with the same home. The first successful append
   creates a fresh `usage.jsonl`. Confirm the new row persists and check the
   warning again. The APIs report only the new ledger's history. Retain the
   verified archive for earlier periods.

## Before a downgrade

Save the live summary and `usagePersistenceWarning` and reconcile against
the archived ledger as above before rolling back. Older readers skip the
gap marker and report a skipped-line warning. The marker represents missing
history and contributes no usage. Keep it in the archive.
