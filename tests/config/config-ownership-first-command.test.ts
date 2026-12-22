/**
 * A new home can only be claimed while it is empty, and the first thing `ocx start` and `ocx sync`
 * created there was a lock, so homes made by OpenCodex 2.100.30 and earlier stayed unowned and
 * `ocx uninstall` refused them. These commands now claim the home first. Homes already in that state
 * cannot be told apart from a directory holding someone's own files, so they are never adopted: the
 * refusal explains the cause and prints a command that moves it aside.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_OWNER_FILE, CONFIG_UNINSTALL_MANIFEST, recordOwnedConfigPath, removeOwnedConfigState } from "../../src/lib/config-ownership";
import { setAsideCommand, unownedConfigRefusal } from "../../src/lib/config-ownership-refusal";
import { acquireHomeMutationLease } from "../../src/service/home-mutation-lease";
import { acquireOwnershipMutationLease } from "../../src/service/ownership-mutation-lease.mjs";
import { acquireSyncGuard } from "../../src/update/sync-update-mutex.mjs";
import { repoPath } from "../helpers/repo-root";

let root = "";
let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-first-command-")));
  home = join(root, "home");
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function syncLock(): { release(): void } {
  const lease = acquireSyncGuard(home, []);
  if (lease.kind !== "acquired") throw new Error("sync guard refused");
  return lease;
}

const commands = { start: acquireHomeMutationLease, sync: syncLock } as const;

/** What a command does while it holds its lock: register a state file and write it. */
function writeState(name: string): void {
  recordOwnedConfigPath(home, join(home, name));
  writeFileSync(join(home, name), "{}\n");
}

for (const [command, takeLock] of Object.entries(commands)) {
  for (const state of ["missing", "empty"] as const) {
    test(`ocx ${command} claims a new home (${state}) before it takes its lock, and uninstall removes it`, () => {
      if (state === "empty") mkdirSync(home);
      const lease = takeLock();
      writeState("quota-pool-identity.json");
      lease.release();
      expect(existsSync(join(home, CONFIG_OWNER_FILE))).toBe(true);
      expect(removeOwnedConfigState(home)).toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(home)).toBe(false);
    });
  }

  test(`ocx ${command} never claims a directory that already holds someone's files`, () => {
    mkdirSync(home);
    // Names OpenCodex uses too: the name proves nothing about who wrote the file.
    writeFileSync(join(home, "config.json"), "mine\n");
    writeFileSync(join(home, "notes.txt"), "mine\n");
    const lease = takeLock();
    writeState("quota-pool-identity.json");
    lease.release();
    expect(existsSync(join(home, CONFIG_OWNER_FILE))).toBe(false);
    expect(existsSync(join(home, CONFIG_UNINSTALL_MANIFEST))).toBe(false);
    expect(removeOwnedConfigState(home)).toMatchObject({ status: "refused", residualPaths: [home] });
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(home, "notes.txt"), "utf8")).toBe("mine\n");
  });
}

test("a home a 2.100.30 first start left unowned is not adopted, and the refusal says why and what to do", () => {
  // That release's order: the service-state lock first, then state files while it is held.
  const oldStart = acquireOwnershipMutationLease([join(home, "service-state.json")]);
  writeState("codex-runtime.json");
  writeState("admin-api-token");
  oldStart.release();
  const before = readdirSync(home).sort();
  expect(before).toEqual(["admin-api-token", "codex-runtime.json"]);

  for (const takeLock of Object.values(commands)) takeLock().release();
  const result = removeOwnedConfigState(home);
  expect(result).toMatchObject({ status: "refused", residualPaths: [home] });
  expect(result.reason).toBe(unownedConfigRefusal(home, "missing"));
  expect(result.reason).toContain("2.100.30 and earlier could create a config directory without it");
  expect(result.reason).toContain("removed nothing");
  expect(readdirSync(home).sort()).toEqual(before);
});

test("a normal owned home is still removed whole", () => {
  writeState("config.json");
  expect(removeOwnedConfigState(home)).toEqual({ status: "removed", residualPaths: [] });
});

test("damaged ownership metadata gets its own explanation", () => {
  writeState("config.json");
  writeFileSync(join(home, CONFIG_OWNER_FILE), "{");
  const result = removeOwnedConfigState(home);
  expect(result.status).toBe("refused");
  expect(result.reason).toBe(unownedConfigRefusal(home, "invalid"));
  expect(existsSync(join(home, "config.json"))).toBe(true);
});

test.skipIf(process.platform === "win32")("the printed command moves exactly the config directory, whatever its path", () => {
  const odd = join(root, "it's $HOME `x` dir");
  mkdirSync(odd);
  writeFileSync(join(odd, "config.json"), "kept\n");
  const run = spawnSync("/bin/sh", ["-c", setAsideCommand(odd)!], { cwd: root });
  expect(run.status).toBe(0);
  expect(existsSync(odd)).toBe(false);
  expect(readdirSync(`${odd}.removed`)).toEqual([basename(odd)]);
  expect(readFileSync(join(`${odd}.removed`, basename(odd), "config.json"), "utf8")).toBe("kept\n");
});

test.skipIf(process.platform === "win32")("the printed command changes nothing when the new name is already taken", () => {
  writeState("config.json");
  const taken = `${home}.removed`;
  mkdirSync(taken);
  writeFileSync(join(taken, "mine.txt"), "kept\n");
  // The name has to be claimed by the step that fails when it exists. A separate check could go stale.
  expect(setAsideCommand(home, "linux")).toBe(`mkdir '${taken}' && mv -n '${home}' '${taken}'/`);
  expect(spawnSync("/bin/sh", ["-c", setAsideCommand(home)!], { cwd: root }).status).not.toBe(0);
  expect(readdirSync(taken)).toEqual(["mine.txt"]);
  expect(existsSync(join(home, "config.json"))).toBe(true);
});

test("no command is printed for a path a shell could read differently", () => {
  expect(setAsideCommand("C:\\Users\\me\\.opencodex", "win32")).toBe('ren "C:\\Users\\me\\.opencodex" ".opencodex.removed"');
  for (const path of ["C:\\Users\\%me%\\.opencodex", "C:\\Users\\J`x\\.opencodex", "C:\\Users\\정\\.opencodex", "C:\\a[1]\\.opencodex"]) {
    expect(setAsideCommand(path, "win32")).toBeNull();
    expect(unownedConfigRefusal(path, "missing", "win32")).toContain("rename it by hand");
  }
  expect(setAsideCommand("/tmp/a\nb", "linux")).toBeNull();
});

const node = Bun.which("node");
test.skipIf(!node)("the npm launcher's Node process claims the home before the sync lock", () => {
  const moduleUrl = pathToFileURL(repoPath("src/update/sync-update-mutex.mjs")).href;
  const run = spawnSync(node!, ["--input-type=module", "-e",
    `import { acquireSyncGuard } from ${JSON.stringify(moduleUrl)}; const l = acquireSyncGuard(${JSON.stringify(home)}, []); console.log(l.kind); l.release();`],
  { encoding: "utf8", env: { ...process.env, OPENCODEX_HOME: home } });
  expect(run.stdout.trim(), run.stderr).toBe("acquired");
  // Checked before this process writes: releasing the lock leaves an unclaimed home empty, and the
  // write below would then claim it and hide a launcher that did not.
  expect(readdirSync(home).sort()).toEqual([CONFIG_OWNER_FILE, CONFIG_UNINSTALL_MANIFEST].sort());
  writeState("quota-pool-identity.json");
  expect(removeOwnedConfigState(home).status).toBe("removed");
});
