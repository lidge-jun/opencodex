import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync,
  truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setWindowsHardeningForTests } from "../../src/config/atomic-write";
import { GATEWAY_CLIENTS, gatewayClientsStatus, type GatewayClientContext } from "../../src/integrations/gateway-clients";
import * as atomicReplace from "../../src/lib/windows-atomic-replace";
import { setIcaclsRunnerForTests, setPlatformForTests } from "../../src/lib/windows-secret-acl";

const target = { url: "http://127.0.0.1:10100", apiKey: "opencodex-local" };
const originals = { antigravity: '{"theme":"dark","models":{"defaultModelId":"mine"}}\n', agy: "# original\n" };
let root: string;
let ctx: GatewayClientContext;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-gw-safety-")));
  ctx = { home: join(root, "home"), platform: "linux", env: { SHELL: "/bin/zsh" },
    stateDir: join(root, "state"), adminSettingsPath: join(root, "admin.json") };
  mkdirSync(join(ctx.home, ".antigravity"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const read = (path: string) => readFileSync(path, "utf8");
const recordPath = (id: string) => join(ctx.stateDir, "gateway-clients", id + ".json");
const settings = () => join(ctx.home, ".antigravity", "settings.json");
const modernSettings = () => join(ctx.home, ".gemini", "config", "config.json");
const profile = () => join(ctx.home, ".zshrc");

for (const [id, pathOf] of [["antigravity", settings], ["agy", profile]] as const) {
  const client = GATEWAY_CLIENTS[id];
  test(id + " refuses an out-of-scope restore path and retains its record", () => {
    const path = pathOf();
    writeFileSync(path, originals[id]);
    expect(client.connect(ctx, target).ok).toBe(true);
    const connected = read(path);
    const other = join(root, "unrelated");
    writeFileSync(other, connected);
    const record = JSON.parse(read(recordPath(id)));
    const entry = record.files.find((file: { path: string }) => file.path === path);
    entry.path = other;
    const invalidRecord = JSON.stringify(record);
    writeFileSync(recordPath(id), invalidRecord);
    const modernBefore = id === "antigravity" ? read(modernSettings()) : undefined;
    expect(client.disconnect(ctx)).toMatchObject({ ok: false, changed: false });
    expect(read(other)).toBe(connected);
    expect(read(path)).toBe(connected);
    if (id === "antigravity") expect(read(modernSettings())).toBe(modernBefore);
    expect(read(recordPath(id))).toBe(invalidRecord);
  });

  for (const action of ["connect", "disconnect"] as const) {
    test(id + " refuses a concurrent edit before " + action + " publishes", () => {
      const path = pathOf();
      writeFileSync(path, originals[id]);
      if (action === "disconnect") expect(client.connect(ctx, target).ok).toBe(true);
      const edit = id === "antigravity" ? '{"theme":"new"}\n' : "# new edit\n";
      const originalRename = atomicReplace.renameAtomicFile;
      const rename = spyOn(atomicReplace, "renameAtomicFile").mockImplementation((...args) => {
        if (args[1] === path) writeFileSync(path, edit);
        return originalRename(...args);
      });
      try {
        const result = action === "connect" ? client.connect(ctx, target) : client.disconnect(ctx);
        const changedFiles = id === "antigravity" ? [modernSettings()] : [];
        expect(result).toMatchObject({ ok: false, code: "io-error", changed: changedFiles.length > 0, changedFiles });
      } finally { rename.mockRestore(); }
      expect(read(path)).toBe(edit);
      expect(existsSync(recordPath(id))).toBe(true);
    });
  }
}

test("both connector mutations obey the shared config lock", () => {
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
  const db = new Database(join(ctx.stateDir, "config-mutation.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  try {
    expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: false, code: "io-error" });
    expect(GATEWAY_CLIENTS.antigravity.disconnect(ctx)).toMatchObject({ ok: false, code: "io-error" });
    expect(existsSync(profile())).toBe(false);
    expect(existsSync(recordPath("antigravity"))).toBe(true);
  } finally { db.close(); }
});

test.skipIf(process.platform === "win32")("agy refuses a symlinked profile outside the home", () => {
  const actual = join(root, "dotfiles-zshrc");
  writeFileSync(actual, originals.agy);
  symlinkSync(actual, profile());
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({
    ok: false, changed: false, message: expect.stringContaining("outside the allowed client paths"),
  });
  expect(read(actual)).toBe(originals.agy);
  expect(lstatSync(profile()).isSymbolicLink()).toBe(true);
  expect(existsSync(recordPath("agy"))).toBe(false);
});

test.skipIf(process.platform === "win32")("agy refuses a profile symlink to an unlisted in-home file", () => {
  const actual = join(ctx.home, "dotfiles-zshrc");
  writeFileSync(actual, originals.agy);
  symlinkSync(actual, profile());
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: false, code: "io-error", changed: false });
  expect(read(actual)).toBe(originals.agy);
  expect(readlinkSync(profile())).toBe(actual);
  expect(existsSync(recordPath("agy"))).toBe(false);
});

test.skipIf(process.platform === "win32")("agy updates a symlinked profile resolving to an allowed profile once", () => {
  const actual = join(ctx.home, ".bashrc");
  writeFileSync(actual, originals.agy);
  symlinkSync(actual, profile());
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: true, changedFiles: [actual] });
  expect(read(profile())).toContain("opencodex agy");
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: true, changed: false });
  expect(GATEWAY_CLIENTS.agy.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact", changedFiles: [actual] });
  expect(readlinkSync(profile())).toBe(actual);
  expect(read(actual)).toBe(originals.agy);
  expect(existsSync(recordPath("agy"))).toBe(false);
});

test.skipIf(process.platform === "win32")("agy restores a recorded profile beside a dangling untracked profile", () => {
  writeFileSync(profile(), originals.agy);
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target).ok).toBe(true);
  const bash = join(ctx.home, ".bashrc");
  const missing = join(ctx.home, "missing-profile");
  symlinkSync(missing, bash);
  ctx.env.SHELL = "/bin/bash";
  expect(GATEWAY_CLIENTS.agy.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact", changedFiles: [profile()] });
  expect(read(profile())).toBe(originals.agy);
  expect(readlinkSync(bash)).toBe(missing);
  expect(existsSync(missing)).toBe(false);
  expect(existsSync(recordPath("agy"))).toBe(false);
});

test.skipIf(process.platform === "win32")("restore refuses a recorded profile redirected to a different allowed file", () => {
  writeFileSync(profile(), originals.agy);
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target).ok).toBe(true);
  const connected = read(profile());
  const second = join(ctx.home, ".bashrc");
  writeFileSync(second, connected);
  rmSync(profile());
  symlinkSync(second, profile());
  expect(GATEWAY_CLIENTS.agy.disconnect(ctx)).toMatchObject({ ok: false, changed: false });
  expect(readlinkSync(profile())).toBe(second);
  expect(read(second)).toBe(connected);
  expect(existsSync(recordPath("agy"))).toBe(true);
});

test.skipIf(process.platform === "win32")("Antigravity refuses settings outside its own directory even inside the home", () => {
  const actual = join(ctx.home, "other-settings.json");
  writeFileSync(actual, originals.antigravity);
  symlinkSync(actual, settings());
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
    ok: false, changed: false, message: expect.stringContaining("outside the allowed client paths"),
  });
  expect(read(actual)).toBe(originals.antigravity);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test.skipIf(process.platform === "win32")("Antigravity refuses to create settings through a redirected directory", () => {
  const dir = dirname(settings());
  rmSync(dir, { recursive: true });
  const outside = join(root, "other-settings-dir");
  mkdirSync(outside);
  symlinkSync(outside, dir, "dir");
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
    ok: false, changed: false, message: expect.stringContaining("outside the allowed client directory"),
  });
  expect(existsSync(join(outside, "settings.json"))).toBe(false);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test("client reads refuse an oversized profile and a non-regular settings file", () => {
  writeFileSync(profile(), "");
  truncateSync(profile(), 4 * 1024 * 1024);
  writeFileSync(profile(), " ", { flag: "a" });
  mkdirSync(settings());
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: false, changed: false });
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({ ok: false, changed: false });
  expect(existsSync(recordPath("agy"))).toBe(false);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test("Windows ACL hardening applies to restore records and leaves client files inherited", () => {
  ctx.platform = "win32";
  const ps = join(ctx.home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
  mkdirSync(dirname(ps), { recursive: true });
  writeFileSync(ps, originals.agy);
  writeFileSync(settings(), originals.antigravity);
  const aclPaths: string[] = [];
  setPlatformForTests("win32");
  setWindowsHardeningForTests(true);
  setIcaclsRunnerForTests(args => {
    if (args.includes("/inheritance:r")) aclPaths.push(args[0]!);
    return { success: true, exitCode: 0, timedOut: false, stdout: "" };
  });
  try {
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    expect(GATEWAY_CLIENTS.agy.connect(ctx, target).ok).toBe(true);
    expect(GATEWAY_CLIENTS.antigravity.disconnect(ctx).ok).toBe(true);
    expect(GATEWAY_CLIENTS.agy.disconnect(ctx).ok).toBe(true);
    const under = (dir: string) => aclPaths.some(path => dirname(path) === dir);
    expect(under(join(ctx.stateDir, "gateway-clients"))).toBe(true);
    expect(under(dirname(settings()))).toBe(false);
    expect(under(dirname(modernSettings()))).toBe(false);
    expect(under(dirname(ps))).toBe(false);
  } finally {
    setWindowsHardeningForTests(null);
    setIcaclsRunnerForTests(null);
    setPlatformForTests(null);
  }
  expect(read(ps)).toBe(originals.agy);
  expect(read(settings())).toBe(originals.antigravity);
});

test("agy keeps an undecodable tracked profile and its restore record", () => {
  writeFileSync(profile(), originals.agy);
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target).ok).toBe(true);
  const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(read(profile()), "utf16le").swap16()]);
  writeFileSync(profile(), utf16be);
  expect(GATEWAY_CLIENTS.agy.disconnect(ctx)).toMatchObject({ ok: false, code: "unsupported-file" });
  expect(existsSync(recordPath("agy"))).toBe(true);
  expect(readFileSync(profile())).toEqual(utf16be);
});

test("Antigravity settings that are not UTF-8 are left alone, and so is their restore record", () => {
  const client = GATEWAY_CLIENTS.antigravity;
  // "한글" in the Korean code page, in a value OpenCodex does not manage.
  const damage = () => {
    const [before, after] = read(settings()).split("dark");
    const bytes = Buffer.concat([Buffer.from(before!), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from(after!)]);
    writeFileSync(settings(), bytes);
    return bytes;
  };
  const refused = { ok: false, code: "unsupported-file", changed: false, message: expect.stringContaining("not UTF-8 text") };

  writeFileSync(settings(), originals.antigravity);
  const original = damage();
  expect(client.connect(ctx, target)).toMatchObject(refused);
  expect(readFileSync(settings()).equals(original)).toBe(true);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
  expect(client.status(ctx, target).notes.map(note => note.code)).toContain("settings-not-utf8");

  writeFileSync(settings(), originals.antigravity);
  expect(client.connect(ctx, target).ok).toBe(true);
  const connected = damage(), record = read(recordPath("antigravity"));
  expect(client.disconnect(ctx)).toMatchObject(refused);
  expect(readFileSync(settings()).equals(connected)).toBe(true);
  expect(read(recordPath("antigravity"))).toBe(record);
});

test("agy refuses BOM-less UTF-16 instead of appending a different encoding", () => {
  const utf16 = Buffer.from(originals.agy, "utf16le");
  writeFileSync(profile(), utf16);
  expect(GATEWAY_CLIENTS.agy.connect(ctx, target)).toMatchObject({ ok: false, code: "unsupported-file" });
  expect(readFileSync(profile())).toEqual(utf16);
});

test("Antigravity reconnect retains matching pending defaults after unrelated edits", () => {
  mkdirSync(dirname(modernSettings()), { recursive: true });
  for (const path of [modernSettings(), settings()]) writeFileSync(path, originals.antigravity);
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
  const old = JSON.parse(read(recordPath("antigravity")));
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, { ...target, defaultModel: "pending" }).ok).toBe(true);
  const applied = JSON.parse(read(recordPath("antigravity")));
  for (const entry of old.files) {
    const next = applied.files.find((file: { path: string }) => file.path === entry.path);
    entry.pending = { written: next.written, writtenSha256: next.writtenSha256 };
    const doc = JSON.parse(read(entry.path));
    writeFileSync(entry.path, JSON.stringify({ ...doc, theme: "light" }));
  }
  writeFileSync(recordPath("antigravity"), JSON.stringify(old));
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
  expect(GATEWAY_CLIENTS.antigravity.disconnect(ctx).restore).toBe("path-wise");
  for (const path of [modernSettings(), settings()]) {
    expect(JSON.parse(read(path))).toEqual({ theme: "light", models: { defaultModelId: "mine" } });
  }
});

for (const [label, pathOf] of [["modern", modernSettings], ["legacy", settings]] as const) {
  test.each([false, true])("Antigravity preflights malformed " + label + " settings before edits with an existing record = %s", connected => {
    mkdirSync(dirname(modernSettings()), { recursive: true });
    for (const path of [modernSettings(), settings()]) writeFileSync(path, originals.antigravity);
    const app = GATEWAY_CLIENTS.antigravity;
    if (connected) expect(app.connect(ctx, target).ok).toBe(true);
    const saved = connected ? read(recordPath("antigravity")) : null;
    writeFileSync(pathOf(), '{"theme":');
    const before = [modernSettings(), settings()].map(path => read(path));
    expect(app.connect(ctx, { ...target, defaultModel: "new-model" })).toMatchObject({
      ok: false, code: "unsupported-file", changed: false, changedFiles: [],
    });
    expect([modernSettings(), settings()].map(path => read(path))).toEqual(before);
    expect(existsSync(recordPath("antigravity"))).toBe(connected);
    if (connected) expect(read(recordPath("antigravity"))).toBe(saved);
  });

  test("Antigravity validates the exact " + label + " restore path before any restore", () => {
    mkdirSync(dirname(modernSettings()), { recursive: true });
    for (const path of [modernSettings(), settings()]) writeFileSync(path, originals.antigravity);
    const app = GATEWAY_CLIENTS.antigravity;
    expect(app.connect(ctx, target).ok).toBe(true);
    const before = [modernSettings(), settings()].map(path => read(path));
    const sibling = pathOf() + ".backup";
    writeFileSync(sibling, read(pathOf()));
    const saved = JSON.parse(read(recordPath("antigravity")));
    const entry = saved.files.find((file: { path: string }) => file.path === pathOf());
    entry.path = sibling;
    entry.resolvedPath = sibling;
    const invalid = JSON.stringify(saved);
    writeFileSync(recordPath("antigravity"), invalid);
    expect(app.disconnect(ctx)).toMatchObject({ ok: false, changed: false, changedFiles: [] });
    expect([modernSettings(), settings()].map(path => read(path))).toEqual(before);
    expect(read(sibling)).toBe(read(pathOf()));
    expect(read(recordPath("antigravity"))).toBe(invalid);
  });
}

test.skipIf(process.platform === "win32")("Antigravity refuses a modern symlink to the allowed legacy settings file", () => {
  const app = GATEWAY_CLIENTS.antigravity;
  writeFileSync(settings(), originals.antigravity);
  mkdirSync(dirname(modernSettings()), { recursive: true });
  symlinkSync(settings(), modernSettings());
  expect(app.status(ctx, target)).toMatchObject({
    state: "drifted", files: [{ path: modernSettings() }, { path: settings() }],
  });
  expect(app.connect(ctx, target)).toMatchObject({ ok: false, code: "io-error", changed: false, changedFiles: [] });
  expect(read(settings())).toBe(originals.antigravity);
  expect(readlinkSync(modernSettings())).toBe(settings());
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test.skipIf(process.platform === "win32")("Antigravity refuses a dangling modern settings symlink before touching legacy", () => {
  writeFileSync(settings(), originals.antigravity);
  mkdirSync(dirname(modernSettings()), { recursive: true });
  const missing = join(ctx.home, "missing-settings.json");
  symlinkSync(missing, modernSettings());
  expect(GATEWAY_CLIENTS.antigravity.status(ctx, target).state).toBe("drifted");
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
    ok: false, code: "io-error", changed: false, changedFiles: [],
  });
  expect(read(settings())).toBe(originals.antigravity);
  expect(readlinkSync(modernSettings())).toBe(missing);
  expect(existsSync(missing)).toBe(false);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test.skipIf(process.platform === "win32")("Antigravity refuses a redirected modern config directory even when config.json is absent", () => {
  writeFileSync(settings(), originals.antigravity);
  mkdirSync(join(ctx.home, ".gemini"));
  const outside = join(root, "redirected-config");
  mkdirSync(outside);
  symlinkSync(outside, dirname(modernSettings()), "dir");
  expect(GATEWAY_CLIENTS.antigravity.status(ctx, target).state).toBe("drifted");
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
    ok: false, code: "io-error", changed: false, changedFiles: [],
  });
  expect(read(settings())).toBe(originals.antigravity);
  expect(readlinkSync(dirname(modernSettings()))).toBe(outside);
  expect(existsSync(join(outside, "config.json"))).toBe(false);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test("Antigravity refuses a non-regular modern settings file before touching legacy", () => {
  writeFileSync(settings(), originals.antigravity);
  mkdirSync(modernSettings(), { recursive: true });
  expect(GATEWAY_CLIENTS.antigravity.status(ctx, target).state).toBe("drifted");
  expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
    ok: false, code: "io-error", changed: false, changedFiles: [],
  });
  expect(read(settings())).toBe(originals.antigravity);
  expect(lstatSync(modernSettings()).isDirectory()).toBe(true);
  expect(existsSync(recordPath("antigravity"))).toBe(false);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("Antigravity treats an unreadable modern directory as drifted and leaves legacy untouched", () => {
  writeFileSync(settings(), originals.antigravity);
  const modernDirectory = dirname(modernSettings());
  mkdirSync(modernDirectory, { recursive: true });
  writeFileSync(modernSettings(), originals.antigravity);
  chmodSync(modernDirectory, 0);
  try {
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target).state).toBe("drifted");
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({
      ok: false, code: "io-error", changed: false, changedFiles: [],
    });
    expect(read(settings())).toBe(originals.antigravity);
    expect(existsSync(recordPath("antigravity"))).toBe(false);
  } finally {
    chmodSync(modernDirectory, 0o755);
  }
  expect(read(modernSettings())).toBe(originals.antigravity);
});

describe("agy connector", () => {
  test("a Windows override counts as installed only when Windows can start it", () => {
    const win: GatewayClientContext = { ...ctx, platform: "win32", env: { PATH: join(root, "empty") } };
    for (const [name, expected] of [["agy", "unavailable"], ["agy.txt", "unavailable"], ["agy.exe", "off"]] as const) {
      const override = join(root, name);
      writeFileSync(override, "fixture");
      win.env.OPENCODEX_AGY_BIN = override;
      expect({ name, state: gatewayClientsStatus(win, target).find(row => row.id === "agy")?.unifiedState }).toEqual({ name, state: expected });
    }
  });

  test.skipIf(process.platform === "win32")("an agy on PATH counts as installed beside an override that is missing, relative or valid", () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "agy"), "#!/bin/sh\n", { mode: 0o755 });
    const state = () => gatewayClientsStatus(ctx, target).find(row => row.id === "agy")?.unifiedState;
    ctx.env.PATH = bin;
    for (const override of [undefined, join(root, "missing", "agy"), "agy"]) {
      if (override === undefined) delete ctx.env.OPENCODEX_AGY_BIN; else ctx.env.OPENCODEX_AGY_BIN = override;
      expect({ override, state: state() }).toEqual({ override, state: "off" });
    }
    ctx.env.PATH = join(root, "empty");
    ctx.env.OPENCODEX_AGY_BIN = join(bin, "agy");
    expect(state()).toBe("off");
  });
});
