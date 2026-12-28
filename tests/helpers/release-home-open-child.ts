/**
 * Open OPENCODEX_HOME with this build's own stores at the time FIXTURE_NOW, and print what is left:
 * the accounts pinned to the captured conversation and the number of spend scopes dropped as too old.
 * It also writes through both stores and reads the files again after closing them, so that a store
 * that did nothing cannot look like one that kept or removed the right records.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURE_CONVERSATION } from "../../scripts/capture-fixture-home";
import { codexPoolAffinityKey } from "../../src/codex/auth-context";
import { adoptStoredThreadRows } from "../../src/codex/routing/thread-affinity-store";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { SPEND_LEDGER_JOURNAL_FILENAME, sharedSpendLedger } from "../../src/lib/spend-reservation-ledger";

const now = Number(process.env.FIXTURE_NOW);
if (!Number.isSafeInteger(now)) throw new Error("FIXTURE_NOW must be a time in milliseconds");
Date.now = () => now;

const lease = acquireSpendLedgerOwner();
const key = codexPoolAffinityKey(new Headers(FIXTURE_CONVERSATION));
if (!key) throw new Error("the conversation has no affinity key");
const pins = adoptStoredThreadRows(key, now).map(row => row.accountId);
const ledger = sharedSpendLedger();
ledger.prune(now);
const decision = ledger.reserve({ sendId: "fixture-open-check", scopes: { rootId: "fixture-root" }, inputTokens: 1, outputCeilingTokens: 1 });
const damaged = ledger.degraded;
lease.release();

const home = process.env.OPENCODEX_HOME!;
const journal = readFileSync(join(home, SPEND_LEDGER_JOURNAL_FILENAME), "utf8").trim().split("\n").map(line => JSON.parse(line) as { kind: string; at: number });
const database = new Database(join(home, "codex-affinity.sqlite"), { readonly: true });
const { rows } = database.query("SELECT count(*) AS rows FROM threads").get() as { rows: number };
const { value: closedCleanly } = database.query("SELECT value FROM meta WHERE name = 'clean'").get() as { value: number };
database.close(true);
console.log(JSON.stringify({
  pins, storedPins: rows, closedCleanly, damaged,
  droppedScopes: journal.filter(record => record.kind === "drop").length,
  spendWritten: decision.reserved && decision.durable && journal.some(record => record.kind === "reserve" && record.at === now),
}));
