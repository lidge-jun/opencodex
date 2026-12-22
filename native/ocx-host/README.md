# ocx-host usage ledger

The native host preserves accounting history in `usage.jsonl` under its home
directory. The in-memory request list can evict old rows, but the ledger never
rolls over automatically. The writer refuses an append that would exceed
128 MiB including its newline. Smaller rows may still fit. The host continues
serving and counting requests in memory, so a restart can lose totals for rows
that never reached disk.

## Recovering append capacity

Check `usagePersistenceWarning` on `/api/logs` or `/api/usage` and the host's
diagnostics. A warning can also indicate other write or replay problems. On
startup the host warns conservatively from 112 MiB because a large row may
already have been refused.

1. Stop new traffic, drain active requests and check the live usage totals
   against your accounting records. Preserve any discrepancies for reconciliation.
   A warning cannot reconstruct a refused row.
2. Shut down the host and confirm all writers for this home have exited. Never
   rotate the file while a writer is active.
3. Archive the complete ledger to a protected, unused path outside the active
   home. Verify the archive's byte count and checksum against the original
   before removing the original from the active path. If verification fails,
   leave the original in place and keep traffic stopped.
4. Restart with the same home. The first successful append creates a fresh
   `usage.jsonl`. Confirm the new row persists and check the warning again.
   The APIs report only the new ledger's history. Keep the verified archive
   for earlier periods and reconcile missing rows separately.
