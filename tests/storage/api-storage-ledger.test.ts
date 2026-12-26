import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managementFetch as fetch } from "../helpers/management-auth";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { usageLogPath } from "../../src/usage/log";
import { compactUsageLedger, writeCompactionFailure } from "../../src/usage/ledger-compaction";
import { usageSegmentsDir } from "../../src/usage/ledger-layout";
import { outgoingName } from "../../src/usage/ledger-outgoing";

let activeServer: ReturnType<typeof startServer> | undefined;
let fixtureCleanup: Promise<void> | undefined;
let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

function baseConfig(usageLedgerCompression = false): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    usageLedgerCompression,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "forward",
      },
    },
  } as OcxConfig;
}

function sampleRows(count: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(JSON.stringify({
      ts: 1_770_000_000_000 + i,
      requestId: `req-${i}`,
      provider: "openai",
      model: "gpt-5",
      inputTokens: 100,
      outputTokens: 50,
    }));
  }
  return `${lines.join("\n")}\n`;
}

beforeEach(() => {
  if (fixtureCleanup) throw new Error("The previous storage ledger API fixture is still stopping.");
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-api-storage-ledger-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-api-storage-ledger-"));
  process.env.OPENCODEX_HOME = testDir;
  saveConfig(baseConfig(false));
}, SERVER_BUDGET_MS);

async function releaseFixture(): Promise<void> {
  if (activeServer) {
    await activeServer.stop(true);
    activeServer = undefined;
  }
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
  testDir = "";
}

afterEach(() => {
  fixtureCleanup ??= releaseFixture().then(() => { fixtureCleanup = undefined; });
  return fixtureCleanup;
}, SERVER_BUDGET_MS);

describe("GET /api/storage/ledger", () => {
  test("reports plain ledger status and compression savings matching the CLI contract", async () => {
    const initial = sampleRows(5_000);
    writeFileSync(usageLogPath(), initial);
    await compactUsageLedger({
      ledgerPath: usageLogPath(),
      rotate: true,
      rotateBytes: 4_000,
      graceMs: 0,
    });
    const extra = sampleRows(1);
    appendFileSync(usageLogPath(), extra);
    saveConfig(baseConfig(true));

    activeServer = startServer(0);
    const res = await fetch(new URL("/api/storage/ledger", activeServer.url));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      compression: true,
      historyBytes: Buffer.byteLength(initial) + Buffer.byteLength(extra),
      compressedParts: 1,
      waitingFiles: 0,
      waitingRowBytes: 0,
    });
    expect(body.storedBytes).toBeLessThan(body.historyBytes / 2);
    expect(body.problem).toBeUndefined();
    expect(body.strandedRows).toBeUndefined();
  }, SERVER_BUDGET_MS);

  test("reports stuck problem, waiting files, waitingRowBytes, and strandedRows", async () => {
    const ledgerPath = usageLogPath();
    const initial = sampleRows(2_000);
    writeFileSync(ledgerPath, initial);
    await compactUsageLedger({
      ledgerPath,
      rotate: true,
      rotateBytes: 4_000,
      graceMs: 60 * 60_000,
    });
    const stuckAt = Date.parse("2026-12-22T14:10:00.000Z");
    writeCompactionFailure(ledgerPath, "another program keeps usage.jsonl open", stuckAt);

    // Simulate a late row waiting in a retired outgoing file.
    const lateFile = join(usageSegmentsDir(ledgerPath), outgoingName("pending-old", 10));
    writeFileSync(lateFile, "0123456789{\"late\":true}\n");

    saveConfig(baseConfig(true));
    activeServer = startServer(0);
    const res = await fetch(new URL("/api/storage/ledger", activeServer.url));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.compression).toBe(true);
    expect(body.waitingFiles).toBe(1);
    expect(body.waitingRowBytes).toBe(Buffer.byteLength("{\"late\":true}\n"));
    expect(body.problem).toEqual({
      since: "2026-12-22T14:10:00.000Z",
      reason: "another program keeps usage.jsonl open",
    });

    // Now also simulate a stranded replaced file from an interrupted restore.
    mkdirSync(usageSegmentsDir(ledgerPath), { recursive: true });
    const replacedFile = join(usageSegmentsDir(ledgerPath), outgoingName("replaced", 0));
    writeFileSync(replacedFile, "{\"stranded\":1}\n");
    const res2 = await fetch(new URL("/api/storage/ledger", activeServer.url));
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(typeof body2.strandedRows).toBe("string");
    expect(body2.strandedRows).toContain("replaced");
    expect(body2.waitingRowBytes).toBeGreaterThan(0);
  }, SERVER_BUDGET_MS);
});
