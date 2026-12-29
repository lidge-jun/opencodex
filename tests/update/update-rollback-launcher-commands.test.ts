import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { useRollbackProxy, type ProxyFixture } from "../helpers/update-rollback-proxy";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  let isolated: ProxyFixture["isolated"], scopeDir: string, live: string, staged: string, node: string;
  const { writePackage, versionOf, health, until, launch } = useRollbackProxy(current => {
    ({ isolated, scopeDir, live, staged, node } = current);
  });

  describe("commands other than start", () => {
    let container: string;
    beforeEach(() => {
      // An updater unpacks the new package before it makes this folder.
      container = join(scopeDir, ".ocx-backup-" + new Date(Date.now() + 60_000).toISOString().replace(/[:.]/g, "-"));
      writePackage(live, "2.0.0", '"absent"');
      writePackage(join(container, "opencodex"), "1.0.0", '"absent"');
      writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0" }));
    });
    const backupVersion = () => versionOf(join(container, "opencodex"));
    // Without its dependencies the tree fails verification, as when Bun went missing.
    const breakLive = () => rmSync(join(live, "node_modules"), { recursive: true });

    // The installed launcher decides this for a start. Starting a real proxy or service is not needed for it.
    const recover = () => runLauncherUpdateStartup({ home: isolated.env.OPENCODEX_HOME!, packageDir: live, argv: [node, "ocx", "start"], warn() {} });

    test("status never deletes the backup", () => {
      expect(launch("status", "--json").output).toContain('"proxy"');
      expect(versionOf(live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("a third version installed by hand cancels the swap and is left alone", () => {
      writeFileSync(join(live, "package.json"), readFileSync(join(live, "package.json"), "utf8").replace('"2.0.0"', '"2.0.1"'));
      breakLive();
      expect(recover().action).toBe("retained");
      expect(versionOf(live)).toBe("2.0.1");
      expect(readFileSync(join(container, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies do not bring the previous version back while a state restore is unfinished", () => {
      const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
      mkdirSync(attempt, { recursive: true });
      writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" }));
      breakLive();
      expect(recover()).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
      expect(versionOf(live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
      rmSync(attempt, { recursive: true });
      expect(recover().action).toBe("restored");
      expect(versionOf(live)).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies bring the previous version back only while the swap is open", () => {
      breakLive();
      writeFileSync(join(container, ".ocx-swap-closed"), "committed");
      expect(recover().action).toBe("retained");
      expect(versionOf(live)).toBe("2.0.0");
      rmSync(join(container, ".ocx-swap-closed"));
      launch("status");
      expect(versionOf(live)).toBe("2.0.0");
      expect(recover().action).toBe("restored");
      expect(versionOf(live)).toBe("1.0.0");
    }, 60_000);
  });

  test("a staged version that cannot run its service check never replaces the live one", async () => {
    writePackage(live, "1.0.0", 'launcherPath.includes(".ocx-staging-") ? "unknown" : "absent"');
    writePackage(staged, "2.0.0", '"absent"');
    launch("ensure");
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const serving = () => JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid as number;
    const before = serving();
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).not.toContain("Stopping the running proxy");
    expect(run.output).toContain("the staged version could not run its own service check");
    expect(versionOf(live)).toBe("1.0.0");
    expect(existsSync(join(live, "bin", "ocx.mjs"))).toBe(true);
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
    expect((await health())?.version).toBe("1.0.0");
    expect(serving()).toBe(before);
    expect(() => process.kill(before, 0)).not.toThrow();
  }, 120_000);
});
