import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { handleDisconnectCommand } from "../../src/cli/connect";
import { connectClient } from "../../src/client/connect";
import { withLinkApply } from "../../src/client/link-home";
import { tryHoldClientConnectAttempt, withClientConnectAttempt } from "../../src/client/lifecycle-lock";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

// #9425: a connect that died left client-connect-pending behind, and orphan recovery refused forever.
const linkId = "lnk_0123456789abcdef";
const key = `ocx_data_${"a".repeat(40)}`;
const marker = `${"c".repeat(64)}\n`;
const noService = () => ({ kind: "absent" as const });
/** The live Windows marker was two days old. */
function writeMarker(home: string, ageMs = 2 * 24 * 60 * 60 * 1000): void {
  const path = join(home, "client-connect-pending");
  writeFileSync(path, marker, { mode: 0o600 });
  const when = new Date(Date.now() - ageMs);
  utimesSync(path, when, when);
}

async function withHome(run: (home: string, lockPath: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ocx-orphan-pending-"));
  const codexHome = mkdtempSync(join(tmpdir(), "ocx-orphan-pending-codex-"));
  const previousHome = process.env.OPENCODEX_HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = codexHome;
  const aclSuccess = () => ({ success: true, exitCode: 0, timedOut: false, stdout: "" });
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  setIcaclsRunnerForTests(aclSuccess);
  setAsyncIcaclsRunnerForTests(async () => aclSuccess());
  try {
    const config = getDefaultConfig();
    config.port = 10100;
    saveConfig(config);
    await run(home, join(home, "lifecycle.sqlite"));
  } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    for (const path of [home, codexHome]) await removeTreeAfterBackgroundWork(path);
  }
}

async function recover(lockPath: string): Promise<{ code: number; out: string; err: string }> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await handleDisconnectCommand(["--orphaned-token", "--yes", "--json"], {
      lifecycleLockDeps: { lockPath },
      orphanRecoveryDeps: { inspectServiceManager: noService, acquireLease: () => ({ release() {} }), runtimeSafe: async () => true },
    } as never);
    return { code, out: log.mock.calls.flat().join(" "), err: err.mock.calls.flat().join(" ") };
  } finally { log.mockRestore(); err.mockRestore(); }
}

describe("orphan recovery and a pending connect marker", () => {
  test("archives a marker left by a dead connect together with the token", async () => {
    await withHome(async (home, lockPath) => {
      writeFileSync(join(home, "service-api-token"), `${key}\n`, { mode: 0o600 });
      writeMarker(home);
      const result = await recover(lockPath);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      const backup = JSON.parse(result.out) as { backupDir: string; files: string[] };
      expect(backup.files).toEqual(["service-api-token", "client-connect-pending"]);
      expect(existsSync(join(home, "service-api-token"))).toBe(false);
      expect(existsSync(join(home, "client-connect-pending"))).toBe(false);
      expect(readFileSync(join(backup.backupDir, "service-api-token"), "utf8")).toBe(`${key}\n`);
      expect(readFileSync(join(backup.backupDir, "client-connect-pending"), "utf8")).toBe(marker);
    });
  });

  test("archives a dead connect's marker when no token is left", async () => {
    await withHome(async (home, lockPath) => {
      writeMarker(home);
      const result = await recover(lockPath);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      expect((JSON.parse(result.out) as { files: string[] }).files).toEqual(["client-connect-pending"]);
      expect(existsSync(join(home, "client-connect-pending"))).toBe(false);
    });
  });

  test("refuses a recent marker that a connect from an older version may still own", async () => {
    await withHome(async (home, lockPath) => {
      writeFileSync(join(home, "service-api-token"), `${key}\n`, { mode: 0o600 });
      writeMarker(home, 5 * 60 * 1000);
      const result = await recover(lockPath);
      expect(result.code).toBe(1);
      expect(result.err).toContain("client connect is pending");
      expect(result.err).toContain("over an hour old");
      expect(readFileSync(join(home, "client-connect-pending"), "utf8")).toBe(marker);
      expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe(`${key}\n`);
    });
  });

  test("refuses a marker replaced during the liveness check, even when backdated", async () => {
    await withHome(async (home, lockPath) => {
      writeFileSync(join(home, "service-api-token"), `${key}\n`, { mode: 0o600 });
      writeMarker(home);
      const replacement = `${"d".repeat(64)}\n`;
      // Windows cannot replace a name recovery holds open (EPERM): the swap is impossible there.
      let replaced = false;
      const log = spyOn(console, "log").mockImplementation(() => {});
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        const code = await handleDisconnectCommand(["--orphaned-token", "--yes", "--json"], {
          lifecycleLockDeps: { lockPath },
          orphanRecoveryDeps: { inspectServiceManager: noService, acquireLease: () => ({ release() {} }), runtimeSafe: async () => {
            const next = join(home, "next-marker");
            writeFileSync(next, replacement, { mode: 0o600 });
            const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
            utimesSync(next, old, old);
            try { renameSync(next, join(home, "client-connect-pending")); replaced = true; }
            catch (error) { if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error; }
            return true;
          } },
        } as never);
        if (!replaced) {
          expect(code).toBe(0);
          expect(existsSync(join(home, "client-connect-pending"))).toBe(false);
          return;
        }
        expect(code).toBe(1);
        expect(err.mock.calls.flat().join(" ")).toContain("token file changed");
        expect(readFileSync(join(home, "client-connect-pending"), "utf8")).toBe(replacement);
        expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe(`${key}\n`);
      } finally { log.mockRestore(); err.mockRestore(); }
    });
  });

  test("refuses while a link connect from an older version holds only the link apply lock", async () => {
    await withHome(async (home, lockPath) => {
      writeFileSync(join(home, "service-api-token"), `${key}\n`, { mode: 0o600 });
      writeMarker(home);
      // A pre-A link connect, suspended for hours, holds the apply lock and never takes A.
      const result = await withLinkApply(() => recover(lockPath));
      expect(result.code).toBe(1);
      expect(result.err).toContain("client connect is pending");
      expect(readFileSync(join(home, "client-connect-pending"), "utf8")).toBe(marker);
      expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe(`${key}\n`);
    });
  });

  test("refuses while a connect attempt holds its lock", async () => {
    await withHome(async (home, lockPath) => {
      writeFileSync(join(home, "service-api-token"), `${key}\n`, { mode: 0o600 });
      writeMarker(home);
      const result = await withClientConnectAttempt(() => recover(lockPath), { lockPath });
      expect(result.code).toBe(1);
      expect(result.err).toContain("client connect is pending");
      expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe(`${key}\n`);
      expect(readFileSync(join(home, "client-connect-pending"), "utf8")).toBe(marker);
      // Recovery released its probe: a later attempt can take the lock.
      const probe = tryHoldClientConnectAttempt({ lockPath });
      expect(probe).not.toBeNull();
      probe!.release();
    });
  });

  test("a real link connect holds the attempt lock until it finishes", async () => {
    await withHome(async (home, lockPath) => {
      let entered!: () => void;
      let release!: () => void;
      const inFlight = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const connecting = connectClient({
        serverUrl: "http://127.0.0.1:34567", managementUrl: "http://127.0.0.1:34567", managementTransport: "direct",
        transport: "link", link: { tunnelPort: 34567, linkId }, credential: { kind: "link", apiKeyId: "key-1", key },
        selectedClients: ["claude"], noSync: true,
      }, {
        lifecycleLockDeps: { lockPath },
        catalogCompatibility: { supportedEfforts: () => new Set() },
        fetchImpl: async input => {
          if (String(input).endsWith("/readyz")) { entered(); await gate; }
          return String(input).endsWith("/readyz")
            ? Response.json({ service: "opencodex", version: "0.0.0", uptime: 1, pid: 1, port: 34567, status: "ready", protocol: 1, minimumClientProtocol: 1, managementUrl: "http://127.0.0.1:34567" })
            : Response.json({ models: [] });
        },
      } as never);
      try {
        await inFlight;
        expect(existsSync(join(home, "client-connect-pending"))).toBe(true);
        expect(tryHoldClientConnectAttempt({ lockPath })).toBeNull();
        const result = await recover(lockPath);
        expect(result.code).toBe(1);
        expect(result.err).toContain("client connect is pending");
        expect(readFileSync(join(home, "service-api-token"), "utf8")).toBe(`${key}\n`);
      } finally { release(); }
      expect((await connecting).apiKeyId).toBe("key-1");
      expect(existsSync(join(home, "client-connect-pending"))).toBe(false);
      const probe = tryHoldClientConnectAttempt({ lockPath });
      expect(probe).not.toBeNull();
      probe!.release();
    });
  });
});
