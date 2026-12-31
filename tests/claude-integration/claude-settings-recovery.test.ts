/** A crash between settings.json and its receipt must neither lose nor invent proof of which part of NO_PROXY is ours. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { applyClaudeInterceptSettings, buildClaudeInterceptEnv, captureClaudeInterceptSettingsRollback, migrateClaudeInterceptSettings,
  removeClaudeInterceptSettings, setClaudeSettingsPersistForTests } from "../../src/claude/intercept/settings";
import { removeDesktopFirstPartySettled } from "../../src/claude/desktop-first-party";
import { claudeInterceptCaCertPath } from "../../src/claude/intercept/local-ca";
import { ensureClaudeDesktopMatchesDesired } from "../../src/cli/ensure-desired-integrations";
import { claudeSettingsChangeInterrupted, claudeSettingsFree, settleInterruptedClaudeSettings } from "../../src/claude/intercept/settings-change";
import { setNoProxyReceiptIoForTests } from "../../src/claude/intercept/settings-no-proxy";
import * as atomicWrite from "../../src/config/atomic-write";
import { tryHoldWriterLockSync, releaseWriterLockSync } from "../../src/integrations/writer-lock";
import { killedItself } from "../helpers/crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import type { OcxConfig } from "../../src/types";

const corp = { NO_PROXY: "corp.example" }, combined = "corp.example,127.0.0.1,localhost,::1,0.0.0.0";
const changed = { ok: true, changed: true }, unchanged = { ok: true, changed: false } as const;
const busy = { ok: false, reason: "busy" }, unreadable = { ok: false, reason: "unreadable" };
let dir: string;
const file = (name: string) => (base = dir) => join(base, name);
const ca = file("ca.pem"), settings = file("settings.json"), receipt = file("opencodex-no-proxy.json"), record = file("opencodex-settings-change.json");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ocx-claude-recovery-")); });
afterEach(() => { removeTreeWithRetry(dir); });
const target = (port = 10200) => buildClaudeInterceptEnv(port, ca(), "token");
const apply = (port?: number) => applyClaudeInterceptSettings(target(port), dir);
const remove = (base = dir) => removeClaudeInterceptSettings(ca(), base);
const text = (path: string) => readFileSync(path, "utf8");
const opus = (env: Record<string, unknown> = corp) => ({ model: "opus", env });
const write = (env: Record<string, unknown> = corp, path = settings()) => writeFileSync(path, JSON.stringify(opus(env)));
const read = (path = settings()) => JSON.parse(text(path)) as { model?: string; env?: Record<string, string> };
const editProxy = (NO_PROXY: string) => write({ ...read().env, NO_PROXY });
const fromCorp = (run: () => void) => () => { write(); run(); };
const connected = (run: () => void) => fromCorp(() => { apply(); run(); });
const expectNoLeftovers = () => expect(readdirSync(dir).filter(f => !["settings.json", "opencodex-no-proxy.json"].includes(f) && !f.startsWith("cache"))).toEqual([]);
function expectCleanSettings() { expect(read()).toEqual(opus()); expectNoLeftovers(); }
function expectRestored(result = changed) { expect(remove()).toMatchObject(result); expectCleanSettings(); }
function expectCleanEnv(env = corp) { expect(read().env).toEqual(env); expectNoLeftovers(); }
function expectCorpDisconnect() { expect(remove()).toMatchObject(changed); expectCleanEnv(); }

type Point = "before-settings" | "after-settings" | "before-receipt";
function die(operation: "apply" | "remove", point: Point, base = dir): void {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const settings = require("./src/claude/intercept/settings"), noProxy = require("./src/claude/intercept/settings-no-proxy");
    const { atomicWriteFile } = require("./src/config/atomic-write"), die = require("./tests/helpers/crash-child").killSelf;
    const { point, dir, ca, operation } = ${JSON.stringify({ point, dir: base, ca: ca(), operation })};
    settings.setClaudeSettingsPersistForTests((path, content, hooks) => {
      if (point === "before-settings") die();
      atomicWriteFile(path, content, undefined, hooks);
      if (point === "after-settings") die();
    });
    noProxy.setNoProxyReceiptIoForTests({ write: () => { if (point === "before-receipt") die(); } });
    if (operation === "apply") settings.applyClaudeInterceptSettings(settings.buildClaudeInterceptEnv(10200, ca, "token"), dir);
    else settings.removeClaudeInterceptSettings(ca, dir);
    process.exit(9);
  `], { cwd: repoRoot(), stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).not.toBe(9);
  expect(killedItself(child), child.stderr.toString()).toBe(true);
}
function interruptApply(point: Point, base = dir) { write(); die("apply", point, base); }
test.each<Point>(["after-settings", "before-receipt"])("apply killed at %s: disconnect puts NO_PROXY back", point => {
  interruptApply(point);
  expect(read().env!.NO_PROXY).toBe(combined);
  expectRestored();
}, SPAWN_BUDGET_MS);
test("apply killed after settings.json, then edited by the user: the edit and the user's NO_PROXY survive", () => {
  interruptApply("after-settings");
  const edits = { NO_PROXY: "mine.example", EXTRA: "1" };
  write({ ...read().env, ...edits });
  expect(remove()).toMatchObject(changed);
  expect(read()).toEqual(opus(edits));
}, SPAWN_BUDGET_MS);
test("apply killed before settings.json leaves the file as it was and claims nothing", fromCorp(() => {
  const before = text(settings());
  die("apply", "before-settings");
  expect(remove()).toMatchObject(unchanged);
  expect(text(settings())).toBe(before);
  expectNoReceipt();
}), SPAWN_BUDGET_MS);
function expectProxyKept(NO_PROXY: string) { remove(); expect(read().env).toEqual({ NO_PROXY }); }
function expectNoReceipt() { expect(existsSync(receipt())).toBe(false); expectNoLeftovers(); }
test("a receipt the killed apply had dropped as outdated does not come back", connected(() => {
  const outdated = read().env!.NO_PROXY!;
  editProxy("mine.example");
  die("apply", "before-settings");
  // The user happens to choose the value the outdated receipt describes.
  editProxy(outdated);
  expectProxyKept(outdated);
}), SPAWN_BUDGET_MS);
const interruptedRemoval = (point: Point, result: typeof changed) => connected(() => { die("remove", point); expectRestored(result); });
test("remove killed before settings.json: repeating it still restores the user's value", interruptedRemoval("before-settings", changed), SPAWN_BUDGET_MS);
test("remove killed before settings.json, then NO_PROXY edited: the old receipt stays gone", connected(() => {
  const applied = read().env!.NO_PROXY!;
  die("remove", "before-settings");
  editProxy("mine.example");
  apply();
  editProxy(applied);
  expect(existsSync(receipt())).toBe(true);
  expectProxyKept(applied);
}), SPAWN_BUDGET_MS);
test("remove killed after settings.json is finished by the next operation", interruptedRemoval("after-settings", unchanged), SPAWN_BUDGET_MS);

function hold(path = settings(), owner: "test" | "claude-settings" = "claude-settings") {
  const held = tryHoldWriterLockSync(path, owner);
  if (held.kind !== "held") throw new Error("setup");
  return () => releaseWriterLockSync(held.lock);
}
function applyWithRollback(port?: number) {
  const rollback = captureClaudeInterceptSettingsRollback(target(port), dir);
  expect(apply(port)).toMatchObject(changed);
  return rollback;
}
test("every writer refuses while another process holds settings.json, and writes nothing", connected(() => {
  const rollback = applyWithRollback(10300), files = () => [settings(), receipt()].map(text), before = files();
  withCleanup(hold(settings(), "test"), () => {
    for (const attempt of [() => apply(10400), remove]) expect(attempt()).toMatchObject(busy);
    expect(rollback()).toBe(false);
    expect(files()).toEqual(before);
  });
  // Success after release isolates the lock as the cause.
  expect(rollback()).toBe(true);
  expect(read().env!.HTTPS_PROXY).toBe(target().HTTPS_PROXY);
  expect(apply(10400)).toMatchObject(changed);
}));

function withCleanup(restore: () => void, run: () => void) { try { run(); } finally { restore(); } }
type Persist = Parameters<typeof setClaudeSettingsPersistForTests>[0];
const withPersist = (persist: Persist, run: () => void) => withCleanup(setClaudeSettingsPersistForTests(persist), run);
const fail = (code: string): never => { throw Object.assign(new Error("injected"), { code }); };
const failReceipt = (code: string, run: () => void) => withCleanup(setNoProxyReceiptIoForTests({ write: () => fail(code) }), run);
test("a step that fails after settings.json was replaced does not lose or bring back the receipt", fromCorp(() => {
  const failAfterWrite: Persist = (path, content, hooks) => { atomicWrite.atomicWriteFile(path, content, undefined, hooks); throw new Error("the disk is full"); };
  withPersist(failAfterWrite, () => {
    expect(() => apply()).toThrow("the disk is full");
    expect(read().env!.NO_PROXY).toBe(combined);
    expect(existsSync(receipt())).toBe(true);
    expect(() => remove()).toThrow("the disk is full");
  });
  expectCleanSettings();
  expect(existsSync(receipt())).toBe(false);
}));
const saved = (count: number) => ({ permissions: { allow: [`Saved ${count}`] } });
function whileClaudeSaves(times: number, run: () => void): void {
  let saves = 0;
  withPersist((path, content, hooks) => {
    if (saves < times) writeFileSync(settings(), JSON.stringify({ ...read(), ...saved(++saves) }));
    atomicWrite.atomicWriteFile(path, content, undefined, hooks);
  }, run);
  expect(saves).toBe(times);
}
const connectedEnv = () => ({ ...target(), NO_PROXY: combined });
const expectSaved = (env: Record<string, unknown>, count = 1) => expect(read()).toEqual({ ...opus(env), ...saved(count) });
const disconnectDuringSave = () => whileClaudeSaves(1, () => expect(remove()).toMatchObject(changed));
function expectSavedDisconnect() { expectSaved(corp); expectNoLeftovers(); }
test("what Claude Code saves while a change is prepared stays, and the change is made on top of it", fromCorp(() => {
  const clearPermissions = () => writeFileSync(settings(), JSON.stringify({ ...read(), permissions: undefined }));
  const saveWhileConnected = (run: () => void) => { whileClaudeSaves(1, run); expectSaved(connectedEnv()); };
  saveWhileConnected(() => expect(apply()).toMatchObject(changed));
  const rollback = applyWithRollback(10300);
  clearPermissions();
  saveWhileConnected(() => expect(rollback()).toBe(true));
  clearPermissions();
  disconnectDuringSave();
  expectSavedDisconnect();
}));
test("a concurrent non-UTF-8 save that decodes to the same replacement character is not overwritten", () => {
  const pair = (env: Record<string, unknown>) => {
    const tail = `","env":${JSON.stringify(env)}}`;
    return [Buffer.from(`{"note":"a\uFFFD${tail}`, "utf8"), Buffer.concat([Buffer.from('{"note":"a'), Buffer.from([0x80]), Buffer.from(tail)])] as const;
  };
  for (const [env, op] of [[corp, () => apply()], [{ ...target(), NO_PROXY: combined }, () => remove()]] as const) {
    const [utf8, invalid] = pair(env);
    expect(invalid.toString("utf8")).toBe(utf8.toString("utf8"));
    writeFileSync(settings(), utf8);
    let swapped = false;
    withPersist((path, content, hooks) => {
      if (!swapped) { swapped = true; writeFileSync(settings(), invalid); }
      atomicWrite.atomicWriteFile(path, content, undefined, hooks);
    }, () => expect(op()).toMatchObject(unreadable));
    expect(swapped).toBe(true);
    expect(readFileSync(settings()).equals(invalid)).toBe(true);
    expectNoLeftovers();
  }
});
test("a disconnect that starts over still puts NO_PROXY back when its receipt could not be restored at once", connected(() => {
  let failures = 1;
  withCleanup(setNoProxyReceiptIoForTests({ write(path, content) {
    if (failures-- > 0) fail("EBUSY");
    atomicWrite.atomicWriteFile(path, content);
  } }), disconnectDuringSave);
  expectSavedDisconnect();
}));

/** The proxy values are read after settings.json, so the first access can simulate a concurrent save. */
test("a change starts over from what was saved right after it had read the file", () => {
  const corporate = { HTTPS_PROXY: "http://corp.example:8080" };
  // Startup repair must not reconnect Claude Code.
  for (const [port, replacement, repair] of [[undefined, corporate, false], [10300, corporate, false], [10300, {}, true]] as const) {
    write(port ? { ...target() } : corp);
    const values = target(port), change = repair ? migrateClaudeInterceptSettings : applyClaudeInterceptSettings;
    let saved = false;
    const env = { ...values, get HTTPS_PROXY() { if (!saved) { saved = true; write(replacement); } return values.HTTPS_PROXY; } };
    expect(change(env, dir)).toMatchObject(repair ? unchanged : { ok: false, reason: "foreign_env" });
    expect(read().env).toEqual(replacement);
  }
  expectNoLeftovers();
});
test("a change that could not be settled is not replaced by the next try", () => {
  const newer = JSON.stringify({ version: 2 });
  write({});
  const restore = setClaudeSettingsPersistForTests((path, content, hooks) => {
    writeFileSync(settings(), JSON.stringify({ model: "sonnet" }));
    atomicWrite.atomicWriteFile(path, content, undefined, { ...hooks,
      validateBeforeRename: destination => { writeFileSync(record(), newer); hooks.validateBeforeRename!(destination); } });
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try { expect(apply()).toMatchObject(unreadable); } finally { restore(); warn.mockRestore(); }
  expect(text(record())).toBe(newer);
  expect(read()).toEqual({ model: "sonnet" });
});
test("a file that is saved again and again is left to whoever saves it", fromCorp(() => {
  whileClaudeSaves(3, () => expect(apply()).toMatchObject(busy));
  expectSaved(corp, 3);
  expect(apply()).toMatchObject(changed);
  whileClaudeSaves(3, () => expect(remove()).toMatchObject(busy));
  expect(read().env).toEqual(connectedEnv());
  // The next writer still has proof of what is ours.
  expectCorpDisconnect();
}));

const onWindows = process.platform === "win32", skipPermissions = () => onWindows || process.getuid?.() === 0;
function folder(name: string) { const path = join(dir, name); mkdirSync(path); return path; }
function withMode(path: string, mode: number, run: () => void) { chmodSync(path, mode); withCleanup(() => chmodSync(path, 0o755), run); }
test.skipIf(skipPermissions())("settings.json in a read-only directory: removal without our values succeeds, and a write is refused", () => {
  const store = folder("store"), model = JSON.stringify({ model: "opus" });
  write({ HTTPS_PROXY: "http://corp.example:8080" }, settings(store));
  symlinkSync(settings(store), settings());
  withMode(store, 0o555, () => {
    expect(remove()).toMatchObject(unchanged);
    writeFileSync(settings(), model);
    expect(apply()).toMatchObject(unreadable);
    expect(text(settings())).toBe(model);
    expect(readdirSync(store)).toEqual(["settings.json"]);
  });
});
test.each(["named by a relative path", "moved since"])("an interrupted apply in a config directory %s keeps the user's NO_PROXY", how => {
  const moved = how === "moved since", base = moved ? `${dir}-moved` : dir;
  interruptApply("after-settings", moved ? dir : relative(repoRoot(), dir));
  try {
    if (moved) renameSync(dir, base);
    else expect((JSON.parse(text(record())) as { configDir: string }).configDir).toBe(dir);
    expect(remove(base)).toMatchObject(changed);
    expect(read(settings(base)).env).toEqual(corp);
  } finally { if (moved) removeTreeWithRetry(base); }
}, SPAWN_BUDGET_MS);
test.skipIf(onWindows)("settings.json linked elsewhere meanwhile is only written under the lock of the file it is now", async () => {
  const emptyFile = (name: string) => { const path = settings(folder(name)); writeFileSync(path, "{}"); return path; };
  const first = emptyFile("cache-a"), second = emptyFile("cache-b"), files = [first, second];
  symlinkSync(first, settings());
  const relink = (path: string) => { rmSync(settings()); symlinkSync(path, settings()); };
  const releaseFirst = hold(first), releaseSecond = hold(second);
  const waiting = claudeSettingsFree(dir);
  relink(second);
  releaseFirst();
  await waiting;
  expect(apply()).toMatchObject(busy);
  releaseSecond();
  relink(first);
  withPersist((path, content, hooks) => { relink(second); atomicWrite.atomicWriteFile(path, content, undefined, hooks); }, () => expect(apply()).toMatchObject(busy));
  expect(files.map(text)).toEqual(["{}", "{}"]);
  for (const file of files) expect(readdirSync(join(file, ".."))).toEqual(["settings.json"]);
  expect(apply()).toMatchObject(changed);
  expect(text(first)).toBe("{}");
  expect(text(second)).toContain("HTTPS_PROXY");
});
function sharedChange(separate: boolean) {
  const shared = folder("cache-shared"), other = folder("cache-other"), first = separate ? folder("cache-first") : dir;
  if (separate) write(corp, settings(shared));
  else { write(); renameSync(settings(), settings(shared)); }
  for (const base of [first, other]) symlinkSync(settings(shared), settings(base));
  die("apply", "after-settings", first);
  return { shared, other, first, retry: () => applyClaudeInterceptSettings(target(10300), other) };
}
function expectSharedDisconnect(base: string) { expect(remove(base)).toMatchObject({ ok: true }); expect(read(settings(base)).env?.NO_PROXY).toBe("corp.example"); }
test.skipIf(onWindows)("two config directories that link to one settings.json settle each other's interrupted change", () => {
  const { shared, other, first, retry } = sharedChange(false);
  const interrupted = () => [claudeSettingsChangeInterrupted(dir), claudeSettingsChangeInterrupted(other)];
  const check = (pending: boolean) => { expect(interrupted()).toEqual([pending, pending]); expect(existsSync(receipt())).toBe(!pending); };
  check(true);
  expect(retry()).toMatchObject({ ok: true });
  check(false);
  expect(readdirSync(shared)).toEqual(["settings.json"]);
  expectSharedDisconnect(first);
}, SPAWN_BUDGET_MS);
test.skipIf(skipPermissions())("an unreadable linking config directory keeps the recovery record until it can be checked", () => {
  const { shared, other, first, retry } = sharedChange(true);
  withMode(first, 0o000, () => {
    expect(retry()).toMatchObject(unreadable);
    expect(existsSync(record(shared))).toBe(true);
    expect(claudeSettingsChangeInterrupted(other)).toBe(true);
  });
  expect(retry()).toMatchObject({ ok: true });
  expect(existsSync(receipt(first))).toBe(true);
  expectSharedDisconnect(first);
}, SPAWN_BUDGET_MS);

test("every damaged record is kept, not only the last one", () => {
  const damaged = ["{ first", "{ second", "{ third", '{"version":1,"kind":"connect","next":"x","landed":false,"receipt":{}}',
    '{"version":1,"kind":"connect","holder":{"pid":1},"before":null,"identity":null,"next":"x","landed":false,"receipt":{"before":null,"beforeValid":false,"next":{}}}'];
  write({});
  for (const value of damaged) { writeFileSync(record(), value); expect(settleInterruptedClaudeSettings(dir)).toMatchObject({ ok: true }); }
  expect(readdirSync(dir).filter(name => name.includes(".corrupt")).map(name => text(join(dir, name))).sort()).toEqual([...damaged].sort());
});
test("a receipt that cannot be written keeps the record, and the disconnect still puts NO_PROXY back", fromCorp(() => {
  failReceipt("ENOSPC", () => expect(apply()).toMatchObject(changed));
  expect(claudeSettingsChangeInterrupted(dir)).toBe(true);
  expectCorpDisconnect();
  // Permanent denial must not leave recovery pending or block disconnect.
  failReceipt("EACCES", () => {
    expect(apply()).toMatchObject(changed);
    expect(claudeSettingsChangeInterrupted(dir)).toBe(false);
    expect(remove()).toMatchObject(changed);
  });
  expectCleanEnv({ NO_PROXY: combined });
}));
test("a disconnect that finds nothing of ours waits for a connection that has the lock", async () => {
  write({});
  withCleanup(hold(), () => expect(remove()).toMatchObject(busy));
  expect(remove()).toMatchObject(unchanged);
  const release = hold(), dirs = { opencodexConfigDir: dir, claudeConfigDir: dir };
  // Only a nonblocking wait lets this timer run.
  const timer = setTimeout(() => { write({ ...buildClaudeInterceptEnv(10200, claudeInterceptCaCertPath(dir), "token") }); release(); }, 60);
  try { expect(await removeDesktopFirstPartySettled(() => ({}), dirs)).toMatchObject(changed); } finally { clearTimeout(timer); }
  expect(read()).toEqual({ model: "opus" });
});
test("a rollback that cannot remove its receipt keeps the record, and the next writer removes it", fromCorp(() => {
  const rollback = applyWithRollback();
  withCleanup(setNoProxyReceiptIoForTests({ unlink: () => fail("EBUSY") }), () => expect(rollback()).toBe(false));
  expect(read().env).toEqual(corp);
  expect(existsSync(receipt())).toBe(true);
  expect(claudeSettingsChangeInterrupted(dir)).toBe(true);
  expect(settleInterruptedClaudeSettings(dir)).toMatchObject({ ok: true });
  expectNoReceipt();
}));
test("every file that recovery reads after a power loss is on the disk before the next one is written", fromCorp(() => {
  const writes = spyOn(atomicWrite, "atomicWriteFile");
  try {
    expect(apply()).toMatchObject({ ok: true });
    const flushed = writes.mock.calls.map(([path, , , hooks]) => [basename(path), hooks?.syncBeforeRename === true]);
    for (const name of ["opencodex-settings-change.json", "opencodex-no-proxy.json", "settings.json"]) expect(flushed).toContainEqual([name, true]);
    expect(flushed.filter(([, flush]) => !flush)).toEqual([]);
  } finally { writes.mockRestore(); }
}));

test("a disconnect while a first-party refresh waits for its turn is not undone", async () => {
  for (const disconnected of [false, true]) {
    let loads = 0, connected = 0;
    await ensureClaudeDesktopMatchesDesired({
      loadConfig: () => ({ port: 10100, providers: {}, defaultProvider: "openai", claudeCode: { desktopMode: "first-party" },
        clientIntegrations: { "claude-desktop": ++loads === 1 || !disconnected } }) as unknown as OcxConfig,
      observeClaudeDesktopMode: () => "first-party", inspectDesktop3pConfigLibrary: () => ({ kind: "absent" }) as never,
      inspectDesktopFirstParty: () => ({ stale: true }) as never,
      applyDesktopFirstParty: () => { connected += 1; return { ok: true, changed: true, path: settings() } as never; },
      stripGrokConfig: () => ({ ...unchanged, message: "" }), syncGrokConfig: async () => ({ ...unchanged, message: "" }),
      removeDesktop3pStandardPivot: () => ({ ok: true, changed: false, kind: "noop" }) as never,
      log: () => {}, error: message => { throw new Error(message); },
    });
    expect([disconnected, loads, connected]).toEqual([disconnected, 2, disconnected ? 0 : 1]);
  }
});
