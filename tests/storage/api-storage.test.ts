import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { managementFetch as fetch } from "../helpers/management-auth";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForNativeMainStartupGate } from "../../src/codex/native-profile-startup";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

let activeServer: ReturnType<typeof startServer> | undefined;
let fixtureCleanup: Promise<void> | undefined;
let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

function baseConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "forward",
      },
    },
  } as OcxConfig;
}

/** Seed the isolated CODEX_HOME with a known sessions tree the endpoint must report. */
function writeSessionsFixture(codexHome: string): void {
  mkdirSync(join(codexHome, "sessions", "2026", "07", "01"), { recursive: true });
  writeFileSync(join(codexHome, "sessions", "2026", "07", "01", "rollout-x.jsonl"), "x".repeat(500));
  mkdirSync(join(codexHome, "archived_sessions"));
  writeFileSync(join(codexHome, "archived_sessions", "rollout-y.jsonl"), "y".repeat(120));
}

function inventoryCodexHome(codexHome: string): { bytes: number; fileCount: number; paths: string[] } {
  const inventory = { bytes: 0, fileCount: 0, paths: [] as string[] };
  const walk = (dir: string, relPrefix = "", root = false): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (root && entry.name === ".trash") continue;
      const filePath = join(dir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(filePath, relPath);
      } else if (entry.isFile()) {
        inventory.bytes += statSync(filePath).size;
        inventory.fileCount += 1;
        inventory.paths.push(relPath);
      }
    }
  };
  walk(codexHome, "", true);
  inventory.paths.sort();
  return inventory;
}

beforeEach(() => {
  if (fixtureCleanup) throw new Error("The previous storage API fixture is still stopping.");
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-api-storage-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-api-storage-"));
  process.env.OPENCODEX_HOME = testDir;
  saveConfig(baseConfig());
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

describe("GET /api/storage", () => {
  test("returns the scan report with buckets and totals, no error field", async () => {
    const codexHome = isolatedCodexHome!.path;
    writeSessionsFixture(codexHome);
    activeServer = startServer(0);
    const serverUrl = activeServer.url;
    // Native-main startup takes its CODEX_HOME owner lock and runs its first exclusive claim
    // in the background after startServer() returns; on Windows the lock's ACL hardening is a
    // subprocess. In dev batch run 43818098370 the owner journal and the claim database landed
    // between the scan and the inventory below. The startup gate settles only after both, and
    // nothing writes into CODEX_HOME after it, so the scan and the inventory see the same tree.
    await waitForNativeMainStartupGate();
    const settledInventory = inventoryCodexHome(codexHome);
    const res = await fetch(new URL("/api/storage", serverUrl));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.codexHome).toBe(codexHome);
    expect(body.generatedAt).toBeGreaterThan(0);
    expect(body.error).toBeUndefined();
    expect(Array.isArray(body.buckets)).toBe(true);

    const sessions = body.buckets.find((b: { key: string }) => b.key === "sessions");
    expect(sessions.bytes).toBe(500);
    expect(sessions.fileCount).toBe(1);
    const archived = body.buckets.find((b: { key: string }) => b.key === "archived_sessions");
    expect(archived.bytes).toBe(120);
    expect(archived.fileCount).toBe(1);
    const other = body.buckets.find((b: { key: string }) => b.key === "other");
    expect(other).toBeDefined();
    expect(other.fileCount).toBeGreaterThanOrEqual(1);

    // config.toml and live native-main coordination files legitimately land in
    // "other"; compare against the filesystem without fixing their exact count.
    const inventory = inventoryCodexHome(codexHome);
    expect(inventory).toEqual(settledInventory);
    expect(body.total).toEqual({ bytes: inventory.bytes, fileCount: inventory.fileCount });
    const fixturePaths = [
      "archived_sessions/rollout-y.jsonl",
      "config.toml",
      "sessions/2026/07/01/rollout-x.jsonl",
    ];
    const coordinationDatabases = [
      ".opencodex-native-main.claim.sqlite",
      ".opencodex-native-main.owner.sqlite",
      ".opencodex-native-profile.lock.sqlite",
    ];
    const sqliteSidecars = ["-journal", "-wal", "-shm"];
    expect(inventory.paths).toEqual(expect.arrayContaining(fixturePaths));
    expect(inventory.paths.filter(path =>
      !fixturePaths.includes(path)
      && !coordinationDatabases.some(database =>
        path === database || sqliteSidecars.some(suffix => path === `${database}${suffix}`)
      )
    )).toEqual([]);
    expect(body.total.fileCount).toBeGreaterThanOrEqual(3);
    expect(body.total.bytes).toBeGreaterThan(620);
  }, SERVER_BUDGET_MS);

  test("scan failure returns the fallback envelope with scan_failed", async () => {
    activeServer = startServer(0);
    const serverUrl = activeServer.url;
    // Point CODEX_HOME at a regular file: resolveCodexHomeDir() accepts it, the
    // scanner's root readdir then fails with ENOTDIR — the endpoint must answer
    // with the documented fallback envelope instead of a 500.
    const brokenHome = join(testDir, "codex-home-is-a-file");
    writeFileSync(brokenHome, "not a directory");
    process.env.CODEX_HOME = brokenHome;

    const res = await fetch(new URL("/api/storage", serverUrl));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.error).toBe("scan_failed");
    expect(body.total).toEqual({ bytes: 0, fileCount: 0 });
    expect(body.buckets).toEqual([]);
    expect(typeof body.codexHome).toBe("string");
  }, SERVER_BUDGET_MS);
});
