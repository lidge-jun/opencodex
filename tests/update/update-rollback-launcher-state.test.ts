import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CRASH, useRollbackProxy, type ProxyFixture } from "../helpers/update-rollback-proxy";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  let isolated: ProxyFixture["isolated"], scopeDir: string, live: string, staged: string, port: number, node: string;
  const { writePackage, versionOf, health, until, launch, snapshots } = useRollbackProxy(current => {
    ({ isolated, scopeDir, live, staged, port, node } = current);
  });

  test("four updates of a stopped proxy leave only the snapshot of the last one", () => {
    // Without a runtime record there is nothing to stop, so nothing is started after the swap either.
    rmSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"));
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const seen = new Set<string>();
    for (let round = 1; round <= 4; round++) {
      const run = launch("update");
      expect(run.status, run.output).toBe(0);
      expect(run.output).not.toContain("Stopping the running proxy");
      expect(versionOf(live)).toBe("2.0.0");
      expect(snapshots(), run.output).toHaveLength(1);
      seen.add(snapshots()[0]!);
      expect(seen.size).toBe(round);
      const manifest = join(live, "package.json");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"version":"2.0.0"', '"version":"1.0.0"'));
      expect(versionOf(live)).toBe("1.0.0");
    }
  }, 240_000);

  test("a rollback whose state cannot be restored keeps the new package and starts nothing", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const config = join(isolated.env.OPENCODEX_HOME!, "config.json");
    writeFileSync(join(staged, "src", "cli", "index.ts"), 'import { writeFileSync } from "node:fs"; ' + CRASH + 'writeFileSync(' + JSON.stringify(config) + ', "damaged"); process.exit(41);\n');
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("could not be restored");
    expect(run.output).toContain("They are saved in this folder: " + realpathSync.native(join(isolated.env.OPENCODEX_HOME!, "backups", snapshots()[0]!)));
    expect(run.output.slice(run.output.indexOf("v2.0.0 did not start"))).not.toContain("ocx start");
    expect(versionOf(live)).toBe("2.0.0");
    expect(versionOf(join(scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect(readFileSync(config, "utf8")).toBe("damaged");
    expect(await health()).toBeNull();
    const refused = launch("start", "--port", String(port));
    expect(refused.status, refused.output).toBe(10);
    expect(refused.output).toContain("They are saved in this folder: ");
    expect(refused.output).not.toContain("Run 'ocx stop' and start again");
    writeFileSync(config, JSON.stringify({ port }));
  }, 120_000);

  test("the launcher starts nothing while a state restore is unfinished", async () => {
    writePackage(live, "2.0.0", '"absent"');
    const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    for (const args of [["start", "--port", String(port)], ["restart"], ["service", "start"]]) {
      const run = launch(...args);
      expect(run.status, run.output).toBe(10);
      expect(run.output).toContain("Nothing was started");
      expect(run.output).toContain(realpathSync.native(attempt));
    }
    expect(await health()).toBeNull();
    expect(launch("status", "--json").output).toContain('"proxy"');
    // systemd and launchd may run this launcher, and they repeat a failed start within seconds.
    const service = spawnSync(node, [join(live, "bin", "ocx.mjs"), "start", "--port", String(port)], { cwd: isolated.root, encoding: "utf8", timeout: 40_000,
      env: { ...isolated.env, PATH: join(isolated.root, "fake-bin") + ":" + (isolated.env.PATH ?? ""), OCX_SERVICE: "1", OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(service.status, service.stdout + service.stderr).toBe(10);
    expect(service.stderr).toContain("waiting 5s before exiting");
  }, 60_000);

  test("a home that only a project .env names is checked as well", async () => {
    writePackage(live, "2.0.0", '"absent"');
    const project = join(isolated.root, "project"), home = join(isolated.root, "fenced-home"), attempt = join(home, "backups", "update-attempt-0001");
    mkdirSync(project);
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ port }));
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    writeFileSync(join(project, ".env"), "OPENCODEX_HOME=" + home + "\n");
    const { OPENCODEX_HOME: _unset, ...env } = isolated.env;
    const run = spawnSync(node, [join(live, "bin", "ocx.mjs"), "start", "--port", String(port)], { cwd: project, encoding: "utf8", timeout: 40_000,
      env: { ...env, PATH: `${join(isolated.root, "fake-bin")}:${env.PATH ?? ""}`, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(run.stderr).toContain(realpathSync.native(attempt));
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(await health()).toBeNull();
  }, 60_000);

  test.each(["before the update began", "while the update looked up the new version"])("an update changes nothing and leaves the proxy running if a state restore was cut off %s", async when => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    expect(launch("ensure").output).toContain(String(port));
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    const fence = join(attempt, "update-snapshot-fence.json"), failed = JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" });
    if (when.startsWith("before")) writeFileSync(fence, failed);
    else {
      const npm = join(isolated.root, "fake-bin", "npm");
      writeFileSync(npm, readFileSync(npm, "utf8").replace("view) ", () => "view) echo '" + failed + "' > '" + fence + "'; "));
    }
    const run = launch("update");
    expect(run.status, run.output).toBe(when.startsWith("before") ? 10 : 1);
    expect(run.output).toContain("Nothing was started or updated");
    expect(versionOf(live)).toBe("1.0.0");
    expect(snapshots()).toEqual(["update-attempt-0001"]);
    expect((await health())?.version).toBe("1.0.0");
  }, 120_000);
});
