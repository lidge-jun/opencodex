/** Put a store back to the moment after the client file was replaced: no ownership, no history row, only the pending file. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JournalEntry } from "../../src/integrations/journal";
import type { OwnershipRecord } from "../../src/integrations/ownership";
import type { IntegrationClientId } from "../../src/integrations/registry";
import type { IntegrationStateStore } from "../../src/integrations/store";

export function interruptLatestChange(
  store: IntegrationStateStore,
  clientId: IntegrationClientId,
  nextText: string | null,
): { entry: JournalEntry; record: OwnershipRecord | null } {
  const entry = store.listOperations(clientId)[0]!;
  const record = store.readRecordsStrict()[clientId] ?? null;
  const snapshot = store.readSnapshot(entry);
  const journal = join(store.root, "journal.jsonl");
  writeFileSync(journal, readFileSync(journal, "utf8").split("\n").filter(line => line && !line.includes(`{"opId":"${entry.opId}"`)).map(line => `${line}\n`).join(""));
  store.beginPendingOperation({
    entry, record, priorRecord: entry.priorRecord, nextText, before: snapshot.kind === "stored" ? snapshot.text : null,
  });
  if (entry.priorRecord) store.putRecord(entry.priorRecord);
  else store.dropRecord(clientId);
  return { entry, record };
}
