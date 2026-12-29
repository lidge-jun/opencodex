// The startup selector and the restore fence in the scheduled-task wrapper of a package installation.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { buildWindowsServiceScript } from "../../src/service/windows-taskxml";
import { markRestorable } from "../../src/update/lkg.mjs";
import { installSelector } from "../../src/update/selector-install.mjs";
import { createSelectorFixture, folderIdentity, type SelectorFixture } from "../helpers/update-selector-fixture";

const windows = process.platform === "win32";
const root = "C:\\npm\\node_modules\\@bitkyc08\\opencodex";
const entry = { bun: root + "\\node_modules\\bun\\bin\\bun.exe", bunRuntimeSource: "bundled", cli: root + "\\src\\cli\\index.ts" } as const;
const selector = { home: "C:\\Users\\a\\.opencodex", root, installedBun: entry.bun };
const lines = (options: object) => buildWindowsServiceScript(entry, 10100, [], options).split("\r\n");

test("the selector runs first in every round, and every line of the wrapper before it stays", () => {
  const before = lines({ selector: null }), after = lines({ selector });
  // What was there is still there, in the same order.
  let at = 0;
  for (const line of after) if (line === before[at]) at += 1;
  expect(at).toBe(before.length);
  expect(after.indexOf("call :ocx_selector")).toBeGreaterThan(after.indexOf(":loop"));
  expect(after.indexOf("call :ocx_selector")).toBeLessThan(after.indexOf('if not exist "%OCX_BUN%" ('));
  expect(after.join("\n")).not.toContain("--act-on-start-failures");
  // Labels must be unique, or cmd takes the first one.
  const labels = after.filter(line => /^:\w/.test(line));
  expect(new Set(labels).size).toBe(labels.length);
});

test("programs of a preserved version see no credentials, and start in no folder of a user", () => {
  const after = lines({ selector });
  const routine = after.slice(after.indexOf(":ocx_selector"), after.indexOf(":ocx_selector_end"));
  expect(routine.slice(0, 6)).toEqual([":ocx_selector", "setlocal DisableDelayedExpansion", ...["OPENCODEX_API_AUTH_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].map(name => 'set "' + name + '="')]);
  expect(routine.indexOf('cd /d "%OCX_SEL_HOME%\\update"')).toBeLessThan(routine.findIndex(line => line.includes("call :ocx_selector_try")));
});

test("the forms with a Desktop runtime have no selector and no fence, because releases know their exact text", () => {
  const standalone = { bun: "C:\\OpenCodex\\ocx.exe", bunRuntimeSource: "standalone", cli: null } as const;
  const fallback = { ...standalone, fallback: { bun: entry.bun, cli: entry.cli } };
  for (const form of [standalone, fallback]) {
    const text = buildWindowsServiceScript(form, 10100, [], { selector });
    expect(text).toBe(buildWindowsServiceScript(form, 10100, [], { selector: null }));
    expect(text).not.toContain("ocx_selector");
    expect(text).not.toContain("OCX_RESTORE_OPEN");
  }
});

test("no way to put a version back leads around the state restore check", () => {
  const restore = lines({ selector: null });
  const check = restore.indexOf("if defined OCX_RESTORE_OPEN goto restore_open");
  expect(check).toBeGreaterThan(restore.indexOf(":restore_backup"));
  for (const line of ['if exist "%OCX_PKG_DIR%\\..\\.ocx-restore" goto restore_kept', ":restore_kept"]) expect(restore.indexOf(line)).toBeGreaterThan(check);
  expect(restore.findIndex(line => line.includes("move "))).toBeGreaterThan(check);
});

describe.skipIf(!windows)("the wrapper under cmd.exe", () => {
  let fx: SelectorFixture;
  let previousHome: string | undefined;
  beforeEach(() => {
    fx = createSelectorFixture();
    previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = fx.home;
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
    fx.cleanup();
  });
  const bun = (folder: string) => join(folder, "node_modules", "bun", "bin", "bun.exe");
  /** The whole generated wrapper. A version that starts notes it and asks the wrapper to stay out, which ends the loop. */
  function wrapper(options: { rounds?: number; withSelector?: boolean } = {}) {
    const own = { bun: bun(fx.live), bunRuntimeSource: "bundled", cli: join(fx.live, "src", "cli", "index.ts") } as const;
    const text = buildWindowsServiceScript(own, 10100, [], { selector: options.withSelector === false ? null : { home: fx.home, root: fx.live, installedBun: own.bun } })
      .replaceAll("ping -n 6 127.0.0.1 >nul", "ping -n 2 127.0.0.1 >nul")
      // Otherwise a wrapper that waits would go on for ever.
      .replace("\r\n:loop\r\n", '\r\nset "OCX_ROUNDS=0"\r\n:loop\r\nset /a OCX_ROUNDS+=1\r\nif %OCX_ROUNDS% GTR ' + (options.rounds ?? 2) + " exit /b 9\r\n");
    const file = join(fx.base, "wrapper.cmd");
    writeFileSync(file, text);
    const result = spawnSync("cmd.exe", ["/d", "/c", file], { cwd: fx.base, encoding: "utf8", timeout: 100_000 });
    const log = join(fx.home, "service.log");
    return { status: result.status, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
  }
  const runnable = (folder: string, version: string) => {
    copyFileSync(process.execPath, bun(folder));
    writeFileSync(join(folder, "src", "cli", "index.ts"), 'console.log("served ' + version + ' " + (process.env.OPENCODEX_API_AUTH_TOKEN ?? "without token") + " " + process.cwd()); process.exit(42);');
    return { version, root: version === "1.0.0" ? fx.previous : fx.live, identity: folderIdentity(folder) };
  };

  test("a power loss between the two renames is repaired and the version starts with its token", () => {
    const from = runnable(fx.previous, "1.0.0");
    fx.slot("vacant");
    fx.writeJournal({ from });
    installSelector({ home: fx.home });
    writeFileSync(join(fx.home, "service-api-token"), "fixture-service-value");
    const result = wrapper();
    expect(result.log).toContain("1.0.0 is back in place");
    expect(result.log).toContain("served 1.0.0 fixture-service-value " + fx.base);
    expect(result.status).toBe(0);
    expect([fx.version(), fx.readJournal().phase]).toEqual(["1.0.0", "cancelled"]);
  }, 120_000);

  test("the previous version waits while its state is not proven, and the wrapper goes on trying", () => {
    const from = runnable(fx.previous, "1.0.0");
    fx.slot("vacant");
    fx.writeJournal({ from, phase: "swapped" });
    installSelector({ home: fx.home });
    const result = wrapper();
    expect(result.status).toBe(9);
    expect(result.log).not.toContain("served");
    expect(result.log.match(/Trying again in 5s/g)).toHaveLength(2);
    expect(fx.version(fx.previous)).toBe("1.0.0");
  }, 120_000);

  test("without the copy in the home the wrapper works as before", () => {
    const to = runnable(fx.live, "2.0.0");
    fx.writeJournal({ to, phase: "swapped" });
    const result = wrapper();
    expect([result.status, fx.readJournal().phase]).toEqual([0, "swapped"]);
    expect(result.log).toContain("served 2.0.0");
  }, 120_000);

  test("the wrapper itself puts nothing back over an unfinished state restore", () => {
    const fence = join(fx.home, "backups", "update-attempt-0001", "update-snapshot-fence.json");
    const record = (state: string, change: object = {}) => JSON.stringify({ schema: 1, attemptId: "attempt-0001", state, error: 'text with "state":"complete" in it', ...change }) + "\n";
    const cases: [string, string | null, boolean][] = [
      ["no record", null, true], ["creating", record("creating"), true], ["incomplete", record("incomplete"), true], ["complete", record("complete"), true], ["only the needed fields", record("complete", { error: undefined }), true],
      ["in progress", record("in-progress"), false], ["failed", record("failed"), false], ["damaged", '{"schema":1,"attem', false],
      ["another attempt", record("complete", { attemptId: "attempt-0002" }), false], ["another schema", record("complete", { schema: 2 }), false], ["an unknown state", record("completed"), false],
      ["two states", record("complete").replace("}", ',"state":"in-progress"}'), false], ["cut off after the state", record("complete").slice(0, -12), false],
      ["a field without its value", '{"schema":1,"attemptId":"attempt-0001","state":"complete","error":}', false], ["a field that is missing", '{"schema":1,"attemptId":"attempt-0001","state":"complete",}', false], ["no record at all", '"state":"complete"', false], ["empty", "", false],
    ];
    // Both ways the wrapper has: the folder that the updater named, and a backup from before the journal.
    for (const way of ["named", "backup"]) for (const [name, text, restored] of cases) {
      fx.cleanup();
      fx = createSelectorFixture();
      process.env.OPENCODEX_HOME = fx.home;
      fx.slot("vacant");
      if (way === "named") markRestorable(fx.scope, basename(fx.previous));
      else {
        const container = join(fx.scope, ".ocx-backup-2026-12-28T00-00-00-000Z");
        mkdirSync(container);
        renameSync(fx.previous, join(container, "opencodex"));
      }
      if (text !== null) {
        const path = join(fx.home, "backups", "update-attempt-0001", basename(fence));
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, text);
      }
      const result = wrapper({ withSelector: false, rounds: 1 });
      expect([way, name, fx.version()]).toEqual([way, name, restored ? "1.0.0" : null]);
      expect([way, name, result.log.includes("nothing was put back")]).toEqual([way, name, !restored]);
    }
    // Neither can folders that may not be listed.
    const everyone = "*S-1-1-0";
    const icacls = (...args: string[]) => { const { status, stderr } = spawnSync("icacls.exe", args, { encoding: "utf8" }); expect([args, status, stderr]).toEqual([args, 0, ""]); };
    for (const denied of [["backups"], ["backups", "update-attempt-0001"]]) {
      fx.cleanup();
      fx = createSelectorFixture();
      process.env.OPENCODEX_HOME = fx.home;
      fx.slot("vacant");
      markRestorable(fx.scope, basename(fx.previous));
      const snapshot = join(fx.home, "backups", "update-attempt-0001"), folder = join(fx.home, ...denied);
      mkdirSync(snapshot, { recursive: true });
      writeFileSync(join(snapshot, basename(fence)), record("in-progress"));
      icacls(folder, "/deny", everyone + ":(RD)");
      try {
        const result = wrapper({ withSelector: false, rounds: 1 });
        expect([denied, fx.version(), result.log.includes("nothing was put back")]).toEqual([denied, null, true]);
      } finally { icacls(folder, "/remove:d", everyone); }
    }
    // A snapshot whose fence is gone cannot be judged either.
    fx.cleanup();
    fx = createSelectorFixture();
    process.env.OPENCODEX_HOME = fx.home;
    fx.slot("vacant");
    markRestorable(fx.scope, basename(fx.previous));
    mkdirSync(join(fx.home, "backups", "update-attempt-0001"), { recursive: true });
    writeFileSync(join(fx.home, "backups", "update-attempt-0001", "update-snapshot-manifest.json"), "{}");
    wrapper({ withSelector: false, rounds: 1 });
    expect(fx.version()).toBeNull();
    rmSync(join(fx.home, "backups"), { recursive: true });
    wrapper({ withSelector: false, rounds: 1 });
    expect(fx.version()).toBe("1.0.0");
  }, 240_000);
});
