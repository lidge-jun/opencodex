import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUpdateContract } from "../../scripts/update-contract";
import { runDbCommand } from "../../src/cli/db";
import {
  enqueueMirrorWrite,
  flushMirrorOutbox,
  getStoreState,
  ocxDbPathForHome,
  openOcxDb,
} from "../../src/index";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let home = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocx-cli-db-")));
});

afterEach(() => {
  if (home) removeTreeWithRetry(home);
});

async function runDbJson(args: string[]): Promise<{ code: number; json: Record<string, unknown> }> {
  const out: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
  console.error = () => {};
  try {
    const code = await runDbCommand([...args, "--json"], { homeDir: home });
    return { code, json: JSON.parse(out.join("\n")) as Record<string, unknown> };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("ocx db CLI subcommands", () => {
  test("status reports uninitialized home read-only without creating ocx.db", async () => {
    const res = await runDbJson(["status"]);
    expect(res.code).toBe(0);
    expect(res.json.ok).toBe(true);
    expect(res.json.exists).toBe(false);
    expect(existsSync(ocxDbPathForHome(home))).toBe(false);
  });

  test("phase, verify, backup, restore, and export work end-to-end with --json", async () => {
    const p1 = await runDbJson(["phase", "companion-settings", "shadow"]);
    expect(p1.code).toBe(0);
    expect(p1.json.phase).toBe("shadow");

    const p2 = await runDbJson(["phase", "companion-settings", "db"]);
    expect(p2.code).toBe(0);
    expect(p2.json.phase).toBe("db");
    expect(p2.json.dbPhase).toBe("sqlite_primary");

    const secretRefused = await runDbJson(["phase", "auth", "shadow"]);
    expect(secretRefused.code).toBe(1);
    expect(secretRefused.json.ok).toBe(false);

    const dbPath = ocxDbPathForHome(home);
    const bodyV1 = JSON.stringify({ theme: "cli-v1" }) + "\n";
    const handle = openOcxDb({ path: dbPath });
    enqueueMirrorWrite(handle, {
      storeId: "companion-settings",
      relPath: "companion.json",
      pendingBody: bodyV1,
    });
    flushMirrorOutbox(handle, { homeDir: home });
    handle.close();

    const verified = await runDbJson(["verify"]);
    expect(verified.code).toBe(0);
    expect(verified.json.ok).toBe(true);

    const backedUp = await runDbJson(["backup", "--reason", "cli-test"]);
    expect(backedUp.code).toBe(0);
    expect(backedUp.json.ok).toBe(true);
    const backupPath = (backedUp.json.backup as { path: string; reason: string }).path;
    expect((backedUp.json.backup as { reason: string }).reason).toBe("cli-test");
    expect(existsSync(backupPath)).toBe(true);

    const handle2 = openOcxDb({ path: dbPath });
    enqueueMirrorWrite(handle2, {
      storeId: "companion-settings",
      relPath: "companion.json",
      pendingBody: JSON.stringify({ theme: "cli-v2" }) + "\n",
    });
    flushMirrorOutbox(handle2, { homeDir: home });
    handle2.close();

    const restored = await runDbJson(["restore", backupPath]);
    expect(restored.code).toBe(0);
    expect(restored.json.ok).toBe(true);
    expect(restored.json.verified).toBe(true);
    expect(restored.json.markedDirtyStores).toEqual(["companion-settings"]);

    const statusAfter = await runDbJson(["status"]);
    expect(statusAfter.code).toBe(0);
    expect(statusAfter.json.exists).toBe(true);
    expect(statusAfter.json.pendingOutboxCount).toBeGreaterThanOrEqual(1);

    const contractPath = join(home, "target-contract.json");
    const contract = buildUpdateContract({ version: "2.99.0", buildSha: "b".repeat(40) });
    writeFileSync(contractPath, JSON.stringify(contract, null, 2));

    const dryExport = await runDbJson(["export", "--for", "2.99.0", "--contract", contractPath, "--dry-run"]);
    expect(dryExport.code).toBe(0);
    expect(dryExport.json.ok).toBe(true);
    expect(dryExport.json.dryRun).toBe(true);

    const liveExport = await runDbJson(["export", "--for", "2.99.0", "--contract", contractPath]);
    expect(liveExport.code).toBe(0);
    expect(liveExport.json.ok).toBe(true);
    expect(liveExport.json.dryRun).toBe(false);
    expect(readFileSync(join(home, "companion.json"), "utf8")).toBe(bodyV1);

    const checkDb = openOcxDb({ path: dbPath, readOnly: true, autoMigrate: false });
    try {
      expect(getStoreState(checkDb, "companion-settings")?.phase).toBe("legacy");
    } finally {
      checkDb.close();
    }
  });

  test("rejects malformed CLI usage with exit code 2, refuses secrets without creating ocx.db, and works through ocx CLI entrypoint", async () => {
    expect((await runDbJson([])).code).toBe(2);
    expect((await runDbJson(["unknown-sub"])).code).toBe(2);
    expect((await runDbJson(["export"])).code).toBe(2);
    expect((await runDbJson(["export", "--for"])).code).toBe(2);
    expect((await runDbJson(["backup", "--reason"])).code).toBe(2);
    expect((await runDbJson(["restore"])).code).toBe(2);
    expect((await runDbJson(["phase", "companion-settings", "invalid_phase"])).code).toBe(2);
    expect((await runDbJson(["phase", "auth", "shadow"])).code).toBe(1);
    expect(existsSync(ocxDbPathForHome(home))).toBe(false);

    const proc = Bun.spawnSync([process.execPath, "run", repoPath("src", "cli", "index.ts"), "db", "status", "--json"], {
      cwd: repoPath(),
      env: { ...process.env, OPENCODEX_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString()) as { ok: boolean; exists: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.exists).toBe(false);
  });
});
