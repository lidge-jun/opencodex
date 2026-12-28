/**
 * Services, Desktop and helpers run src/cli/index.ts without the Node launcher. The CLI itself refuses a start
 * while an update has not finished putting the user state back, before it reads any of that state.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { createIsolatedTestEnvironment } from "../../scripts/test";
import { repoPath } from "../helpers/repo-root";

let isolated: ReturnType<typeof createIsolatedTestEnvironment>;
let home: string, attempt: string, port: number;
beforeEach(async () => {
  isolated = createIsolatedTestEnvironment();
  home = isolated.env.OPENCODEX_HOME!;
  attempt = join(home, "backups", "update-attempt-0001");
  mkdirSync(attempt, { recursive: true });
  // A restore that was cut off left this file damaged. Reading it as the config would move it aside.
  writeFileSync(join(home, "config.json"), '{"port":');
  writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
  // Should the refusal ever break, the start must still not reach the service manager of this host.
  mkdirSync(join(isolated.root, "fake-bin"));
  for (const name of ["systemctl", "launchctl", "sudo"]) writeFileSync(join(isolated.root, "fake-bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  port = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")));
    });
  });
});
afterEach(() => isolated.cleanup());

const files = () => (readdirSync(home, { recursive: true }) as string[]).map(name => name.replaceAll("\\", "/")).sort();
const cli = (args: string[], env: Record<string, string> = {}) => {
  const run = spawnSync(process.execPath, [repoPath("src/cli/index.ts"), ...args], {
    cwd: isolated.root, encoding: "utf8", timeout: 40_000, windowsHide: true,
    env: { ...isolated.env, PATH: join(isolated.root, "fake-bin") + delimiter + (isolated.env.PATH ?? ""), OCX_NO_DESKTOP_HANDOFF: "1", ...env },
  });
  return { status: run.status, output: run.stdout + run.stderr };
};
const BEFORE = ["backups", "backups/update-attempt-0001", "backups/update-attempt-0001/update-snapshot-fence.json", "config.json"];

test("a direct start is refused before the config is read", () => {
  const run = cli(["start", "--port", String(port)]);
  expect(run.status, run.output).toBe(1);
  expect(run.output).toContain("Nothing was started");
  expect(run.output).toContain(realpathSync.native(attempt));
  expect(files()).toEqual(BEFORE);
  expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"port":');
}, 60_000);

test("a refused service start waits, so that its manager does not repeat it at once", () => {
  const run = cli(["start", "--port", String(port)], { OCX_SERVICE: "1" });
  expect(run.status, run.output).toBe(1);
  const log = run.output + (files().includes("service.log") ? readFileSync(join(home, "service.log"), "utf8") : "");
  expect(log).toContain("Nothing was started");
  expect(log).toContain("waiting 5s before exiting");
  expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"port":');
}, 60_000);

test("help still works", () => {
  const run = cli(["start", "--help"]);
  expect(run.status, run.output).toBe(0);
  expect(files()).toEqual(BEFORE);
}, 60_000);
