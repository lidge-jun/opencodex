/**
 * settings.json and its NO_PROXY receipt are two files. A process that dies between them must not lose what proves
 * which part of NO_PROXY is ours, and must not make up a proof either.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import {
  applyClaudeInterceptSettings, buildClaudeInterceptEnv, captureClaudeInterceptSettingsRollback, migrateClaudeInterceptSettings,
  removeClaudeInterceptSettings, setClaudeSettingsPersistForTests,
} from "../../src/claude/intercept/settings";
import { removeDesktopFirstPartySettled } from "../../src/claude/desktop-first-party";
import { claudeInterceptCaCertPath } from "../../src/claude/intercept/local-ca";
import { ensureClaudeDesktopMatchesDesired } from "../../src/cli/ensure-desired-integrations";
import { claudeSettingsChangeInterrupted, claudeSettingsFree, settleInterruptedClaudeSettings } from "../../src/claude/intercept/settings-change";
import { setNoProxyReceiptIoForTests } from "../../src/claude/intercept/settings-no-proxy";
import * as atomicWrite from "../../src/config/atomic-write";
import { atomicWriteFile } from "../../src/config/atomic-write";
import { tryHoldWriterLockSync, releaseWriterLockSync } from "../../src/integrations/writer-lock";
import { killedItself } from "../helpers/crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import type { OcxConfig } from "../../src/types";

const LOOPBACK = "127.0.0.1,localhost,::1,0.0.0.0";
let dir: string;
let ca: string;
let settings: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocx-claude-recovery-"));
  ca = join(dir, "ca.pem");
  settings = join(dir, "settings.json");
});
afterEach(() => { removeTreeWithRetry(dir); });

const target = (port = 10200) => buildClaudeInterceptEnv(port, ca, "token");
const apply = (port?: number) => applyClaudeInterceptSettings(target(port), dir);
const remove = () => removeClaudeInterceptSettings(ca, dir);
const write = (env: Record<string, unknown>) => writeFileSync(settings, JSON.stringify({ model: "opus", env }));
const read = () => JSON.parse(readFileSync(settings, "utf8")) as { model?: string; env?: Record<string, string> };
const receipt = () => join(dir, "opencodex-no-proxy.json");

type Point = "before-settings" | "after-settings" | "before-receipt";

/** Run one operation in a process that dies at the given point, with no chance to clean up. */
function die(operation: "apply" | "remove", point: Point): void {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const settings = require("./src/claude/intercept/settings"), noProxy = require("./src/claude/intercept/settings-no-proxy");
    const { atomicWriteFile } = require("./src/config/atomic-write");
    const die = require("./tests/helpers/crash-child").killSelf;
    const point = ${JSON.stringify(point)}, dir = ${JSON.stringify(dir)}, ca = ${JSON.stringify(ca)};
    settings.setClaudeSettingsPersistForTests((path, content, hooks) => {
      if (point === "before-settings") die();
      atomicWriteFile(path, content, undefined, hooks);
      if (point === "after-settings") die();
    });
    noProxy.setNoProxyReceiptIoForTests({ write: () => { if (point === "before-receipt") die(); } });
    if (${JSON.stringify(operation)} === "apply") settings.applyClaudeInterceptSettings(settings.buildClaudeInterceptEnv(10200, ca, "token"), dir);
    else settings.removeClaudeInterceptSettings(ca, dir);
    process.exit(9);
  `], { cwd: repoRoot(), stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).not.toBe(9);
  expect(killedItself(child), child.stderr.toString()).toBe(true);
}

function expectNoLeftovers(): void {
  expect(readdirSync(dir).filter(name => !["settings.json", "opencodex-no-proxy.json"].includes(name) && !name.startsWith("cache"))).toEqual([]);
}

test.each<Point>(["after-settings", "before-receipt"])("apply killed at %s: disconnect puts NO_PROXY back", point => {
  write({ NO_PROXY: "corp.example" });
  die("apply", point);
  expect(read().env!.NO_PROXY).toBe(`corp.example,${LOOPBACK}`);
  expect(remove()).toMatchObject({ ok: true, changed: true });
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" } });
  expectNoLeftovers();
}, SPAWN_BUDGET_MS);

test("apply killed after settings.json, then edited by the user: the edit and the user's NO_PROXY survive", () => {
  write({ NO_PROXY: "corp.example" });
  die("apply", "after-settings");
  const now = read();
  write({ ...now.env, NO_PROXY: "mine.example", EXTRA: "1" });
  expect(remove()).toMatchObject({ ok: true, changed: true });
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "mine.example", EXTRA: "1" } });
}, SPAWN_BUDGET_MS);

test("apply killed before settings.json leaves the file as it was and claims nothing", () => {
  write({ NO_PROXY: "corp.example" });
  const before = readFileSync(settings, "utf8");
  die("apply", "before-settings");
  expect(remove()).toMatchObject({ ok: true, changed: false });
  expect(readFileSync(settings, "utf8")).toBe(before);
  expect(existsSync(receipt())).toBe(false);
  expectNoLeftovers();
}, SPAWN_BUDGET_MS);

test("a receipt the killed apply had dropped as outdated does not come back", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  const outdated = read().env!.NO_PROXY!;
  write({ ...read().env, NO_PROXY: "mine.example" });
  die("apply", "before-settings");
  // The user happens to choose the value the outdated receipt describes.
  write({ ...read().env, NO_PROXY: outdated });
  remove();
  expect(read().env).toEqual({ NO_PROXY: outdated });
}, SPAWN_BUDGET_MS);

test("remove killed before settings.json: repeating it still restores the user's value", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  die("remove", "before-settings");
  expect(remove()).toMatchObject({ ok: true, changed: true });
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" } });
  expectNoLeftovers();
}, SPAWN_BUDGET_MS);

test("remove killed before settings.json, then NO_PROXY edited: the old receipt stays gone", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  const applied = read().env!.NO_PROXY!;
  die("remove", "before-settings");
  write({ ...read().env, NO_PROXY: "mine.example" });
  apply();
  write({ ...read().env, NO_PROXY: applied });
  expect(existsSync(receipt())).toBe(true);
  remove();
  expect(read().env).toEqual({ NO_PROXY: applied });
}, SPAWN_BUDGET_MS);

test("remove killed after settings.json is finished by the next operation", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  die("remove", "after-settings");
  expect(remove()).toMatchObject({ ok: true, changed: false });
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" } });
  expectNoLeftovers();
}, SPAWN_BUDGET_MS);

test("every writer refuses while another process holds settings.json, and writes nothing", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  const rollback = captureClaudeInterceptSettingsRollback(target(10300), dir);
  expect(apply(10300)).toMatchObject({ ok: true, changed: true });
  const files = () => [settings, receipt()].map(path => readFileSync(path, "utf8"));
  const before = files();
  const held = tryHoldWriterLockSync(settings, "test");
  if (held.kind !== "held") throw new Error("setup");
  try {
    expect(apply(10400)).toMatchObject({ ok: false, reason: "busy" });
    expect(remove()).toMatchObject({ ok: false, reason: "busy" });
    expect(rollback()).toBe(false);
    expect(files()).toEqual(before);
  } finally { releaseWriterLockSync(held.lock); }
  // Each of them does it once the lock is free, so it was the lock that stopped them.
  expect(rollback()).toBe(true);
  expect(read().env!.HTTPS_PROXY).toBe(target().HTTPS_PROXY);
  expect(apply(10400)).toMatchObject({ ok: true, changed: true });
});

test("a step that fails after settings.json was replaced does not lose or bring back the receipt", () => {
  const failAfterReplacing = () => setClaudeSettingsPersistForTests((path, content, hooks) => {
    atomicWriteFile(path, content, undefined, hooks);
    throw new Error("the disk is full");
  });
  write({ NO_PROXY: "corp.example" });
  const restorePersist = failAfterReplacing();
  try {
    expect(() => apply()).toThrow("the disk is full");
    expect(read().env!.NO_PROXY).toBe(`corp.example,${LOOPBACK}`);
    expect(existsSync(receipt())).toBe(true);
    expect(() => remove()).toThrow("the disk is full");
  } finally { restorePersist(); }
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" } });
  expectNoLeftovers();
  expect(existsSync(receipt())).toBe(false);
});

/** Claude Code saves settings.json after a change of ours was prepared, "times" times. */
function whileClaudeSaves(times: number, run: () => void): void {
  let saves = 0;
  const restorePersist = setClaudeSettingsPersistForTests((path, content, hooks) => {
    if (saves < times) writeFileSync(settings, JSON.stringify({ ...read(), permissions: { allow: [`Saved ${++saves}`] } }));
    atomicWriteFile(path, content, undefined, hooks);
  });
  try { run(); } finally { restorePersist(); }
  expect(saves).toBe(times);
}

test("what Claude Code saves while a change is prepared stays, and the change is made on top of it", () => {
  const saved = { permissions: { allow: ["Saved 1"] } };
  write({ NO_PROXY: "corp.example" });
  whileClaudeSaves(1, () => expect(apply()).toMatchObject({ ok: true, changed: true }));
  expect(read()).toEqual({ model: "opus", env: { ...target(), NO_PROXY: `corp.example,${LOOPBACK}` }, ...saved });
  const rollback = captureClaudeInterceptSettingsRollback(target(10300), dir);
  expect(apply(10300)).toMatchObject({ ok: true, changed: true });
  writeFileSync(settings, JSON.stringify({ ...read(), permissions: undefined }));
  whileClaudeSaves(1, () => expect(rollback()).toBe(true));
  expect(read()).toEqual({ model: "opus", env: { ...target(), NO_PROXY: `corp.example,${LOOPBACK}` }, ...saved });
  writeFileSync(settings, JSON.stringify({ ...read(), permissions: undefined }));
  whileClaudeSaves(1, () => expect(remove()).toMatchObject({ ok: true, changed: true }));
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" }, ...saved });
  expectNoLeftovers();
});

test("a disconnect that starts over still puts NO_PROXY back when its receipt could not be restored at once", () => {
  write({ NO_PROXY: "corp.example" });
  apply();
  let failures = 1;
  const restore = setNoProxyReceiptIoForTests({ write: (path, content) => {
    if (failures-- > 0) throw Object.assign(new Error("injected"), { code: "EBUSY" });
    atomicWriteFile(path, content);
  } });
  try { whileClaudeSaves(1, () => expect(remove()).toMatchObject({ ok: true, changed: true })); } finally { restore(); }
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" }, permissions: { allow: ["Saved 1"] } });
  expectNoLeftovers();
});

/** The values of a change, during whose preparation "save" runs once: they are read after settings.json is. */
function valuesDuringWhich(save: () => void, port?: number): ReturnType<typeof target> {
  const values = target(port);
  let saved = false;
  return { ...values, get HTTPS_PROXY() { if (!saved) { saved = true; save(); } return values.HTTPS_PROXY; } };
}

test("a change starts over from what was saved right after it had read the file", () => {
  const corporate = { HTTPS_PROXY: "http://corp.example:8080" };
  const refused = { ok: false, reason: "foreign_env" };
  write({ NO_PROXY: "corp.example" });
  expect(applyClaudeInterceptSettings(valuesDuringWhich(() => write(corporate)), dir)).toMatchObject(refused);
  expect(read().env).toEqual(corporate);
  write({ ...target() });
  expect(applyClaudeInterceptSettings(valuesDuringWhich(() => write(corporate), 10300), dir)).toMatchObject(refused);
  expect(read().env).toEqual(corporate);
  // The repair at the start of the proxy does not connect Claude Code again.
  write({ ...target() });
  expect(migrateClaudeInterceptSettings(valuesDuringWhich(() => write({}), 10300), dir)).toMatchObject({ ok: true, changed: false });
  expect(read().env).toEqual({});
  expectNoLeftovers();
});

test("a change that could not be settled is not replaced by the next try", () => {
  const record = join(dir, "opencodex-settings-change.json"), newer = JSON.stringify({ version: 2 });
  write({});
  const restorePersist = setClaudeSettingsPersistForTests((path, content, hooks) => {
    writeFileSync(settings, JSON.stringify({ model: "sonnet" }));
    atomicWriteFile(path, content, undefined, { ...hooks, validateBeforeRename: destination => {
      writeFileSync(record, newer);
      hooks.validateBeforeRename!(destination);
    } });
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try { expect(apply()).toMatchObject({ ok: false, reason: "unreadable" }); } finally { restorePersist(); warn.mockRestore(); }
  expect(readFileSync(record, "utf8")).toBe(newer);
  expect(read()).toEqual({ model: "sonnet" });
});

test("a file that is saved again and again is left to whoever saves it", () => {
  write({ NO_PROXY: "corp.example" });
  whileClaudeSaves(3, () => expect(apply()).toMatchObject({ ok: false, reason: "busy" }));
  expect(read()).toEqual({ model: "opus", env: { NO_PROXY: "corp.example" }, permissions: { allow: ["Saved 3"] } });
  expect(apply()).toMatchObject({ ok: true, changed: true });
  whileClaudeSaves(3, () => expect(remove()).toMatchObject({ ok: false, reason: "busy" }));
  expect(read().env).toEqual({ ...target(), NO_PROXY: `corp.example,${LOOPBACK}` });
  // The proof of what is ours in NO_PROXY is still there for the next one.
  expect(remove()).toMatchObject({ ok: true, changed: true });
  expect(read().env).toEqual({ NO_PROXY: "corp.example" });
  expectNoLeftovers();
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("settings.json in a read-only directory: removal without our values succeeds, and a write is refused", () => {
  const store = join(dir, "store"), original = JSON.stringify({ model: "opus", env: { HTTPS_PROXY: "http://corp.example:8080" } });
  mkdirSync(store);
  writeFileSync(join(store, "settings.json"), original);
  symlinkSync(join(store, "settings.json"), settings);
  chmodSync(store, 0o555);
  try {
    expect(remove()).toMatchObject({ ok: true, changed: false });
    writeFileSync(settings, JSON.stringify({ model: "opus" }));
    expect(apply()).toMatchObject({ ok: false, reason: "unreadable" });
    expect(readFileSync(settings, "utf8")).toBe(JSON.stringify({ model: "opus" }));
    expect(readdirSync(store)).toEqual(["settings.json"]);
  } finally { chmodSync(store, 0o755); }
});

test.each(["named by a relative path", "moved since"])("an interrupted apply in a config directory %s keeps the user's NO_PROXY", how => {
  write({ NO_PROXY: "corp.example" });
  const original = dir, record = join(dir, "opencodex-settings-change.json");
  let moved = "";
  try {
    if (how === "moved since") {
      die("apply", "after-settings");
      moved = `${dir}-moved`;
      renameSync(dir, moved);
      dir = moved;
    } else {
      const absolute = dir;
      dir = relative(repoRoot(), absolute);
      die("apply", "after-settings");
      dir = absolute;
      expect((JSON.parse(readFileSync(record, "utf8")) as { configDir: string }).configDir).toBe(absolute);
    }
    expect(remove()).toMatchObject({ ok: true, changed: true });
    expect((JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { env: unknown }).env).toEqual({ NO_PROXY: "corp.example" });
  } finally {
    dir = original;
    if (moved) removeTreeWithRetry(moved);
  }
}, SPAWN_BUDGET_MS);

test.skipIf(process.platform === "win32")("settings.json linked elsewhere meanwhile is only written under the lock of the file it is now", async () => {
  const files = ["a", "b"].map(name => join(dir, `cache-${name}`, "settings.json"));
  for (const file of files) {
    mkdirSync(join(file, ".."));
    writeFileSync(file, "{}");
  }
  const [first, second] = files as [string, string];
  symlinkSync(first, settings);
  const relink = () => { rmSync(settings); symlinkSync(second, settings); };
  // While this waits for the lock of the first file.
  const busy = tryHoldWriterLockSync(first, "claude-settings"), taken = tryHoldWriterLockSync(second, "claude-settings");
  if (busy.kind !== "held" || taken.kind !== "held") throw new Error("setup");
  const waiting = claudeSettingsFree(dir);
  relink();
  releaseWriterLockSync(busy.lock);
  await waiting;
  expect(apply()).toMatchObject({ ok: false, reason: "busy" });
  releaseWriterLockSync(taken.lock);
  rmSync(settings);
  symlinkSync(first, settings);
  const restore = setClaudeSettingsPersistForTests((path, content, hooks) => { relink(); atomicWriteFile(path, content, undefined, hooks); });
  try { expect(apply()).toMatchObject({ ok: false, reason: "busy" }); } finally { restore(); }
  expect(files.map(file => readFileSync(file, "utf8"))).toEqual(["{}", "{}"]);
  for (const file of files) expect(readdirSync(join(file, ".."))).toEqual(["settings.json"]);
  expect(apply()).toMatchObject({ ok: true, changed: true });
  expect(readFileSync(first, "utf8")).toBe("{}");
  expect(readFileSync(second, "utf8")).toContain("HTTPS_PROXY");
});

test.skipIf(process.platform === "win32")("two config directories that link to one settings.json settle each other's interrupted change", () => {
  const shared = join(dir, "cache-shared"), other = join(dir, "cache-other");
  mkdirSync(shared);
  mkdirSync(other);
  write({ NO_PROXY: "corp.example" });
  renameSync(settings, join(shared, "settings.json"));
  for (const link of [settings, join(other, "settings.json")]) symlinkSync(join(shared, "settings.json"), link);
  die("apply", "after-settings");
  expect([claudeSettingsChangeInterrupted(dir), claudeSettingsChangeInterrupted(other)]).toEqual([true, true]);
  expect(existsSync(receipt())).toBe(false);
  expect(applyClaudeInterceptSettings(target(10300), other)).toMatchObject({ ok: true });
  expect([claudeSettingsChangeInterrupted(dir), claudeSettingsChangeInterrupted(other)]).toEqual([false, false]);
  expect(existsSync(receipt())).toBe(true);
  expect(readdirSync(shared)).toEqual(["settings.json"]);
  expect(remove()).toMatchObject({ ok: true });
  expect(read().env?.NO_PROXY).toBe("corp.example");
}, SPAWN_BUDGET_MS);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable linking config directory keeps the recovery record until it can be checked", () => {
  const shared = join(dir, "cache-shared"), other = join(dir, "cache-other"), linkedDir = join(dir, "cache-first");
  mkdirSync(shared);
  mkdirSync(other);
  mkdirSync(linkedDir);
  const originalDir = dir, originalSettings = settings;
  dir = linkedDir;
  settings = join(linkedDir, "settings.json");
  try {
    writeFileSync(join(shared, "settings.json"), JSON.stringify({ model: "opus", env: { NO_PROXY: "corp.example" } }));
    for (const link of [settings, join(other, "settings.json")]) symlinkSync(join(shared, "settings.json"), link);
    die("apply", "after-settings");
    chmodSync(linkedDir, 0o000);
    try {
      expect(applyClaudeInterceptSettings(target(10300), other)).toMatchObject({ ok: false, reason: "unreadable" });
      expect(existsSync(join(shared, "opencodex-settings-change.json"))).toBe(true);
      expect(claudeSettingsChangeInterrupted(other)).toBe(true);
    } finally { chmodSync(linkedDir, 0o755); }
    expect(applyClaudeInterceptSettings(target(10300), other)).toMatchObject({ ok: true });
    expect(existsSync(join(linkedDir, "opencodex-no-proxy.json"))).toBe(true);
    expect(remove()).toMatchObject({ ok: true });
    expect(read().env?.NO_PROXY).toBe("corp.example");
  } finally {
    dir = originalDir;
    settings = originalSettings;
  }
}, SPAWN_BUDGET_MS);

test("every damaged record is kept, not only the last one", () => {
  const record = join(dir, "opencodex-settings-change.json"), damaged = ["{ first", "{ second", "{ third",
    '{"version":1,"kind":"connect","next":"x","landed":false,"receipt":{}}',
    '{"version":1,"kind":"connect","holder":{"pid":1},"before":null,"identity":null,"next":"x","landed":false,"receipt":{"before":null,"beforeValid":false,"next":{}}}'];
  write({});
  for (const text of damaged) {
    writeFileSync(record, text);
    expect(settleInterruptedClaudeSettings(dir)).toMatchObject({ ok: true });
  }
  expect(readdirSync(dir).filter(name => name.includes(".corrupt")).map(name => readFileSync(join(dir, name), "utf8")).sort()).toEqual([...damaged].sort());
});

test("a receipt that cannot be written keeps the record, and the disconnect still puts NO_PROXY back", () => {
  write({ NO_PROXY: "corp.example" });
  const failing = (code: string) => setNoProxyReceiptIoForTests({ write: () => { throw Object.assign(new Error("injected"), { code }); } });
  let restore = failing("ENOSPC");
  try { expect(apply()).toMatchObject({ ok: true, changed: true }); } finally { restore(); }
  expect(claudeSettingsChangeInterrupted(dir)).toBe(true);
  expect(remove()).toMatchObject({ ok: true, changed: true });
  expect(read().env).toEqual({ NO_PROXY: "corp.example" });
  expectNoLeftovers();
  // Where no receipt can ever be written, nothing stays recovering and a disconnect is not refused.
  restore = failing("EACCES");
  try {
    expect(apply()).toMatchObject({ ok: true, changed: true });
    expect(claudeSettingsChangeInterrupted(dir)).toBe(false);
    expect(remove()).toMatchObject({ ok: true, changed: true });
  } finally { restore(); }
  expect(read().env).toEqual({ NO_PROXY: `corp.example,${LOOPBACK}` });
  expectNoLeftovers();
});

test("a disconnect that finds nothing of ours waits for a connection that has the lock", async () => {
  write({});
  const other = tryHoldWriterLockSync(settings, "claude-settings");
  if (other.kind !== "held") throw new Error("setup");
  try { expect(remove()).toMatchObject({ ok: false, reason: "busy" }); } finally { releaseWriterLockSync(other.lock); }
  expect(remove()).toMatchObject({ ok: true, changed: false });
  // The other one writes and lets go while this waits.
  const connecting = tryHoldWriterLockSync(settings, "claude-settings");
  if (connecting.kind !== "held") throw new Error("setup");
  // The timer of this process only fires when the wait does not block it.
  const timer = setTimeout(() => {
    write({ ...buildClaudeInterceptEnv(10200, claudeInterceptCaCertPath(dir), "token") });
    releaseWriterLockSync(connecting.lock);
  }, 60);
  try {
    expect(await removeDesktopFirstPartySettled(() => ({}), { opencodexConfigDir: dir, claudeConfigDir: dir })).toMatchObject({ ok: true, changed: true });
  } finally { clearTimeout(timer); }
  expect(read()).toEqual({ model: "opus" });
});

test("a rollback that cannot remove its receipt keeps the record, and the next writer removes it", () => {
  write({ NO_PROXY: "corp.example" });
  const rollback = captureClaudeInterceptSettingsRollback(target(), dir);
  expect(apply()).toMatchObject({ ok: true, changed: true });
  const restore = setNoProxyReceiptIoForTests({ unlink: () => { throw Object.assign(new Error("injected"), { code: "EBUSY" }); } });
  try { expect(rollback()).toBe(false); } finally { restore(); }
  expect(read().env).toEqual({ NO_PROXY: "corp.example" });
  expect(existsSync(receipt())).toBe(true);
  expect(claudeSettingsChangeInterrupted(dir)).toBe(true);
  expect(settleInterruptedClaudeSettings(dir)).toMatchObject({ ok: true });
  expect(existsSync(receipt())).toBe(false);
  expectNoLeftovers();
});

test("every file that recovery reads after a power loss is on the disk before the next one is written", () => {
  write({ NO_PROXY: "corp.example" });
  const writes = spyOn(atomicWrite, "atomicWriteFile");
  try {
    expect(apply()).toMatchObject({ ok: true });
    const flushed = writes.mock.calls.map(([path, , , hooks]) => [basename(path), hooks?.syncBeforeRename === true]);
    for (const name of ["opencodex-settings-change.json", "opencodex-no-proxy.json", "settings.json"]) expect(flushed).toContainEqual([name, true]);
    expect(flushed.filter(([, flush]) => !flush)).toEqual([]);
  } finally { writes.mockRestore(); }
});

test("a disconnect while a first-party refresh waits for its turn is not undone", async () => {
  for (const disconnected of [false, true]) {
    let loads = 0, connected = 0;
    await ensureClaudeDesktopMatchesDesired({
      loadConfig: () => ({ port: 10100, providers: {}, defaultProvider: "openai", claudeCode: { desktopMode: "first-party" },
        clientIntegrations: { "claude-desktop": ++loads === 1 || !disconnected } }) as unknown as OcxConfig,
      observeClaudeDesktopMode: () => "first-party",
      inspectDesktop3pConfigLibrary: () => ({ kind: "absent" }) as never,
      inspectDesktopFirstParty: () => ({ stale: true }) as never,
      applyDesktopFirstParty: () => { connected += 1; return { ok: true, changed: true, path: settings } as never; },
      stripGrokConfig: () => ({ ok: true, changed: false, message: "" }),
      syncGrokConfig: async () => ({ ok: true, changed: false, message: "" }),
      removeDesktop3pStandardPivot: () => ({ ok: true, changed: false, kind: "noop" }) as never,
      log: () => {}, error: message => { throw new Error(message); },
    });
    expect([disconnected, loads, connected]).toEqual([disconnected, 2, disconnected ? 0 : 1]);
  }
});
