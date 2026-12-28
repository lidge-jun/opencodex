import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GATEWAY_CLIENTS, connectGatewayClient, disconnectGatewayClient, gatewayClientsStatus, resolveGatewayTarget,
  type GatewayClientContext, type GatewayTarget,
} from "../../src/integrations/gateway-clients";

const target: GatewayTarget = { url: "http://127.0.0.1:10100", apiKey: "opencodex-local" };
let root: string;
let ctx: GatewayClientContext;
const settings = () => join(ctx.home, ".antigravity", "settings.json");
const modernSettings = () => join(ctx.home, ".gemini", "config", "config.json");
const read = (p: string) => readFileSync(p, "utf8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-gw-"));
  mkdirSync(join(root, "home"));
  ctx = { home: join(root, "home"), platform: "linux", env: { SHELL: "/bin/zsh" }, stateDir: join(root, "state"), lifecycleLockPath: join(root, "runtime", "lifecycle.sqlite"), adminSettingsPath: join(root, "admin_settings.json") };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const USER_SETTINGS = `{\n    "theme": "dark",\n    "gateway": { "enabled": true, "url": "https://corp.example", "apiKey": "user-key", "customHeaders": { "x": "1" } },\n    "models": { "defaultModelId": "mine", "list": [{ "modelId": "mine" }] },\n    "other": [1, 2]\n}\n`;

describe("antigravity connector", () => {
  test("connect then disconnect restores a user file byte for byte, and re-connect is idempotent", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    const a = GATEWAY_CLIENTS.antigravity;
    expect(a.connect(ctx, { ...target, defaultModel: "gemini-3" }).ok).toBe(true);
    const doc = JSON.parse(read(settings()));
    expect(doc.gateway).toEqual({ enabled: true, url: target.url, apiKey: "opencodex-local", wireProtocol: "openai" });
    expect(doc.models).toEqual({ defaultModelId: "gemini-3" });
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target).defaultModel).toBe("gemini-3");
    expect(doc.theme).toBe("dark");
    expect(read(settings())).toContain('\n    "theme"');
    const once = read(settings());
    expect(a.connect(ctx, { ...target, defaultModel: "gemini-3" }).changed).toBe(false);
    expect(read(settings())).toBe(once);
    expect(a.status(ctx, target).state).toBe("connected");
    const result = a.disconnect(ctx);
    expect(result.restore).toBe("exact");
    expect(read(settings())).toBe(USER_SETTINGS);
    expect(a.status(ctx, target).state).toBe("disconnected");
    expect(existsSync(join(ctx.stateDir, "gateway-clients", "antigravity.json"))).toBe(false);
  });

  test.each([false, true])("creates both settings files and cleans up with an existing Gemini directory = %s", existingDirectory => {
    const a = GATEWAY_CLIENTS.antigravity;
    if (existingDirectory) mkdirSync(join(ctx.home, ".gemini"));
    expect(a.connect(ctx, target)).toMatchObject({
      ok: true, changed: true, changedFiles: [modernSettings(), settings()],
    });
    for (const path of [modernSettings(), settings()]) {
      expect(JSON.parse(read(path)).gateway).toEqual({ enabled: true, ...target, wireProtocol: "openai" });
    }
    expect(a.status(ctx, target)).toMatchObject({
      state: "connected",
      files: [{ path: modernSettings(), exists: true }, { path: settings(), exists: true }],
    });
    expect(a.disconnect(ctx)).toMatchObject({ ok: true, restore: "exact" });
    expect(existsSync(join(ctx.home, ".gemini", "config"))).toBe(false);
    expect(existsSync(join(ctx.home, ".gemini"))).toBe(existingDirectory);
    expect(existsSync(join(ctx.home, ".antigravity"))).toBe(false);
    expect(existsSync(join(ctx.stateDir, "gateway-clients"))).toBe(false);
  });

  test("an upgraded legacy-only connection is drifted until connect creates modern settings", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    const legacy = JSON.stringify({ gateway: { enabled: true, ...target, wireProtocol: "openai" } });
    writeFileSync(settings(), legacy);
    const a = GATEWAY_CLIENTS.antigravity;
    expect(a.status(ctx, target)).toMatchObject({
      state: "drifted",
      files: [{ path: modernSettings(), exists: false }, { path: settings(), exists: true }],
    });
    expect(a.connect(ctx, target).ok).toBe(true);
    expect(JSON.parse(read(modernSettings())).gateway).toEqual({ enabled: true, ...target, wireProtocol: "openai" });
    expect(a.status(ctx, target).state).toBe("connected");
    expect(a.disconnect(ctx).ok).toBe(true);
    expect(read(settings())).toBe(legacy);
    expect(existsSync(join(ctx.home, ".gemini"))).toBe(false);
  });

  test("a user edit after connect is kept and only the three stashed paths are restored", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    const a = GATEWAY_CLIENTS.antigravity;
    a.connect(ctx, { ...target, defaultModel: "gemini-3" });
    const edited = JSON.parse(read(settings()));
    edited.theme = "light";
    edited.added = true;
    writeFileSync(settings(), JSON.stringify(edited, null, 4));
    const result = a.disconnect(ctx);
    expect(result.restore).toBe("path-wise");
    const doc = JSON.parse(read(settings()));
    expect(doc.theme).toBe("light");
    expect(doc.added).toBe(true);
    expect(doc.gateway.apiKey).toBe("user-key");
    expect(doc.models).toEqual({ defaultModelId: "mine", list: [{ modelId: "mine" }] });
  });

  test("a connection to an earlier target is modified, also where the app cannot be found", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    const moved = { ...target, url: "http://127.0.0.1:10200" };
    expect(gatewayClientsStatus(ctx, moved).find(row => row.id === "antigravity")).toMatchObject({ safetyState: "drifted", unifiedState: "modified" });
  });

  test("an edit made while connected survives a reconnect and the later disconnect", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    const a = GATEWAY_CLIENTS.antigravity;
    a.connect(ctx, target);
    writeFileSync(settings(), read(settings()).replace('"theme": "dark"', '"theme": "light"'));
    expect(a.connect(ctx, { ...target, url: "http://127.0.0.1:10200" }).ok).toBe(true);
    expect(a.disconnect(ctx).restore).toBe("path-wise");
    const doc = JSON.parse(read(settings()));
    expect(doc.theme).toBe("light");
    expect(doc.gateway.apiKey).toBe("user-key");
  });

  test.each([false, true])("a pending reconnect is restorable with settings writes landed = %s", landed => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    const a = GATEWAY_CLIENTS.antigravity;
    const record = join(ctx.stateDir, "gateway-clients", "antigravity.json");
    expect(a.connect(ctx, target).ok).toBe(true);
    const appliedA = JSON.parse(read(record));
    const before = new Map([modernSettings(), settings()].map(path => [path, read(path)]));
    expect(a.connect(ctx, { ...target, url: "http://127.0.0.1:10200" }).ok).toBe(true);
    const appliedB = JSON.parse(read(record));
    if (!landed) {
      for (const [path, bytes] of before) writeFileSync(path, bytes);
    }
    for (const entry of appliedA.files) {
      const next = appliedB.files.find((file: { path: string }) => file.path === entry.path);
      entry.pending = { written: next.written, writtenSha256: next.writtenSha256 };
    }
    writeFileSync(record, JSON.stringify(appliedA));
    expect(a.disconnect(ctx).restore).toBe("exact");
    expect(read(settings())).toBe(USER_SETTINGS);
    expect(existsSync(join(ctx.home, ".gemini"))).toBe(false);
    expect(existsSync(record)).toBe(false);
  });

  test.each([
    ["neither file", false, false, "disconnected"],
    ["modern only", true, false, "drifted"],
    ["legacy only", false, true, "drifted"],
    ["both files", true, true, "connected"],
  ] as const)("status reports the gateway match for %s", (_label, modernMatches, legacyMatches, state) => {
    mkdirSync(join(ctx.home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(ctx.home, ".antigravity"));
    const gateway = { enabled: true, ...target, wireProtocol: "openai" };
    writeFileSync(modernSettings(), JSON.stringify({ gateway: modernMatches ? gateway : { enabled: false } }));
    writeFileSync(settings(), JSON.stringify({ gateway: legacyMatches ? gateway : { enabled: false } }));
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target)).toMatchObject({
      state, files: [{ path: modernSettings(), exists: true }, { path: settings(), exists: true }],
    });
  });

  test("unreadable or non-regular settings evidence projects unavailable", () => {
    mkdirSync(join(ctx.home, ".gemini", "config"), { recursive: true });
    mkdirSync(modernSettings());
    const status = gatewayClientsStatus(ctx, target).find(row => row.id === "antigravity");
    expect(status).toMatchObject({ unifiedState: "unavailable" });
  });

  test("a pending settings stash projects recovering", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    const a = GATEWAY_CLIENTS.antigravity;
    expect(a.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "antigravity.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.pending = { written: { gateway: null, defaultModelId: null }, writtenSha256: "a".repeat(64) };
    writeFileSync(record, JSON.stringify(stash));
    writeFileSync(modernSettings(), "{broken");
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "antigravity")).toMatchObject({ unifiedState: "recovering", pending: true });
  });

  test("valid pending evidence wins over a malformed sibling stash", () => {
    mkdirSync(join(ctx.home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(modernSettings(), USER_SETTINGS);
    writeFileSync(settings(), USER_SETTINGS);
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "antigravity.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.pending = { written: { gateway: null, defaultModelId: null }, writtenSha256: "a".repeat(64) };
    stash.files[1]!.originalBytes = "not-base64@@";
    writeFileSync(record, JSON.stringify(stash));
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "antigravity")).toMatchObject({ unifiedState: "recovering", pending: true });
  });

  test("an invalid restore record projects unavailable", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    writeFileSync(join(ctx.stateDir, "gateway-clients", "antigravity.json"), JSON.stringify({ version: 1, files: "bad" }));
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "antigravity")).toMatchObject({ unifiedState: "unavailable" });
  });

  test("malformed Antigravity original bytes are unavailable evidence", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "antigravity.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.originalBytes = "not-base64@@";
    writeFileSync(record, JSON.stringify(stash));
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target)).toMatchObject({ unavailableEvidence: true });
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "antigravity")).toMatchObject({ unifiedState: "unavailable" });
  });

  test("an incomplete Antigravity prior value is unavailable evidence", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), USER_SETTINGS);
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "antigravity.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.prior = { gateway: { present: true }, defaultModelId: { present: false }, list: { present: false }, modelsPresent: false };
    writeFileSync(record, JSON.stringify(stash));
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target)).toMatchObject({ unavailableEvidence: true });
  });

  test("malformed agy markers are unavailable evidence", () => {
    mkdirSync(ctx.home, { recursive: true });
    writeFileSync(join(ctx.home, ".bashrc"), "# >>> opencodex agy >>>\n");
    expect(GATEWAY_CLIENTS.agy.status(ctx, target)).toMatchObject({ unavailableEvidence: true });
  });

  test.each([undefined, "modern-model"])("status prefers the modern default model when it is %s", modernModel => {
    mkdirSync(join(ctx.home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(modernSettings(), JSON.stringify({ models: { defaultModelId: modernModel } }));
    writeFileSync(settings(), JSON.stringify({ models: { defaultModelId: "legacy-model" } }));
    expect(GATEWAY_CLIENTS.antigravity.status(ctx, target)).toMatchObject({
      state: "disconnected", defaultModel: modernModel ?? "legacy-model",
    });
  });

  test("a file with comments is refused and left untouched; disconnect without a record changes nothing", () => {
    mkdirSync(join(ctx.home, ".antigravity"));
    writeFileSync(settings(), '{\n  // note\n  "a": 1\n}\n');
    const a = GATEWAY_CLIENTS.antigravity;
    const result = a.connect(ctx, target);
    expect(result).toMatchObject({ ok: false, code: "unsupported-file" });
    expect(read(settings())).toBe('{\n  // note\n  "a": 1\n}\n');
    expect(a.disconnect(ctx)).toMatchObject({ ok: true, changed: false, restore: "none" });
  });

  test("admin_settings and env overrides surface in status without leaking secrets", () => {
    writeFileSync(ctx.adminSettingsPath!, JSON.stringify({ gateway: { url: "https://corp.example", apiKey: "SECRET" } }));
    ctx.env.AGY_LLM_GATEWAY_URL = "https://other.example/path?token=SECRET";
    const status = GATEWAY_CLIENTS.antigravity.status(ctx, target);
    expect(status.overrides.map(o => o.source).sort()).toEqual(["admin_settings", "env"]);
    expect(status.overrides.map(o => o.code).sort()).toEqual(["admin-gateway", "env-gateway"]);
    expect(status.notes.map(n => n.code)).toEqual(["restart-app", "no-google-sign-in", "agy-follows-app"]);
    expect(JSON.stringify(status)).not.toContain("SECRET");
  });

  test("an admin_settings.json that exists but cannot be read is an admin-unreadable override, not a throw", () => {
    mkdirSync(ctx.adminSettingsPath!); // reading a directory fails with EISDIR, standing in for EACCES
    for (const id of ["antigravity", "agy"] as const) {
      expect(GATEWAY_CLIENTS[id].status(ctx, target).overrides.map(o => o.code)).toEqual(["admin-unreadable"]);
    }
    expect(GATEWAY_CLIENTS.antigravity.connect(ctx, target)).toMatchObject({ ok: true });
  });
});

describe("agy connector", () => {
  test("malformed agy original bytes are unavailable evidence", () => {
    const agy = GATEWAY_CLIENTS.agy;
    writeFileSync(join(ctx.home, ".bashrc"), "echo hi\n");
    expect(agy.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "agy.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.originalBytes = "not-base64@@";
    writeFileSync(record, JSON.stringify(stash));
    expect(agy.status(ctx, target)).toMatchObject({ unavailableEvidence: true });
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "agy")).toMatchObject({ unifiedState: "unavailable" });
  });

  test("valid agy pending evidence wins over a malformed sibling stash", () => {
    const agy = GATEWAY_CLIENTS.agy;
    writeFileSync(join(ctx.home, ".bashrc"), "echo bash\n");
    writeFileSync(join(ctx.home, ".zshrc"), "echo zsh\n");
    expect(agy.connect(ctx, target).ok).toBe(true);
    const record = join(ctx.stateDir, "gateway-clients", "agy.json");
    const stash = JSON.parse(read(record)) as { files: Array<Record<string, unknown>> };
    stash.files[0]!.pendingSha256 = "a".repeat(64);
    stash.files[1]!.originalBytes = "not-base64@@";
    writeFileSync(record, JSON.stringify(stash));
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "agy")).toMatchObject({ unifiedState: "recovering", pending: true });
  });

  test("a nonexistent agy override does not count as installed", () => {
    ctx.env.OPENCODEX_AGY_BIN = join(ctx.home, "missing", "agy");
    expect(gatewayClientsStatus(ctx, target).find(row => row.id === "agy")).toMatchObject({ unifiedState: "unavailable" });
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

  test("zsh profile created when none exists, then removed with its file on disconnect", () => {
    const agy = GATEWAY_CLIENTS.agy;
    expect(agy.connect(ctx, target).ok).toBe(true);
    const zshrc = join(ctx.home, ".zshrc");
    expect(read(zshrc)).toContain("agy() { AGY_LLM_GATEWAY_URL='http://127.0.0.1:10100'");
    expect(read(zshrc)).toContain("AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'");
    expect(agy.status(ctx, target).state).toBe("connected");
    expect(agy.disconnect(ctx).restore).toBe("exact");
    expect(existsSync(zshrc)).toBe(false);
  });

  test("existing CRLF profile gets a CRLF block, is replaced in place, and restores byte for byte", () => {
    const zshrc = join(ctx.home, ".zshrc");
    const original = "export A=1\r\nalias x=y\r\n";
    writeFileSync(zshrc, original);
    const agy = GATEWAY_CLIENTS.agy;
    agy.connect(ctx, target);
    const first = read(zshrc);
    expect(first).toContain("# >>> opencodex agy >>>\r\n");
    expect(first.replace(/\r\n/g, "").includes("\n")).toBe(false);
    agy.connect(ctx, { ...target, url: "http://127.0.0.1:10200" });
    expect(read(zshrc).match(/opencodex agy >>>/g)).toHaveLength(1);
    expect(agy.status(ctx, target).state).toBe("drifted");
    agy.disconnect(ctx);
    expect(read(zshrc)).toBe(original);
  });

  test("a profile edited after connect loses only the marked block", () => {
    const bashrc = join(ctx.home, ".bashrc");
    writeFileSync(bashrc, "echo hi\n");
    const agy = GATEWAY_CLIENTS.agy;
    agy.connect(ctx, target);
    writeFileSync(bashrc, `${read(bashrc)}echo later\n`);
    expect(agy.disconnect(ctx).restore).toBe("path-wise");
    expect(read(bashrc)).toBe("echo hi\n\necho later\n");
  });

  test("zsh gets its own .zshrc even when a .bashrc already exists", () => {
    writeFileSync(join(ctx.home, ".bashrc"), "echo hi\n");
    const agy = GATEWAY_CLIENTS.agy;
    expect(agy.connect(ctx, target).ok).toBe(true);
    expect(read(join(ctx.home, ".zshrc"))).toContain("# >>> opencodex agy >>>");
    expect(read(join(ctx.home, ".bashrc"))).toContain("# >>> opencodex agy >>>");
    agy.disconnect(ctx);
    expect(existsSync(join(ctx.home, ".zshrc"))).toBe(false);
    expect(read(join(ctx.home, ".bashrc"))).toBe("echo hi\n");
  });

  test("a profile edited while connected keeps the edit through a reconnect and disconnect", () => {
    const zshrc = join(ctx.home, ".zshrc");
    writeFileSync(zshrc, "echo hi\n");
    const agy = GATEWAY_CLIENTS.agy;
    agy.connect(ctx, target);
    writeFileSync(zshrc, `${read(zshrc)}echo later\n`);
    agy.connect(ctx, { ...target, url: "http://127.0.0.1:10200" });
    expect(agy.disconnect(ctx).restore).toBe("path-wise");
    expect(read(zshrc)).toBe("echo hi\n\necho later\n");
  });

  test("a UTF-16LE PowerShell profile stays UTF-16LE; UTF-16BE is refused untouched", () => {
    const win: GatewayClientContext = { ...ctx, platform: "win32", env: {} };
    const ps = join(win.home, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");
    mkdirSync(join(win.home, "Documents", "WindowsPowerShell"), { recursive: true });
    const original = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Set-Alias ll Get-ChildItem\r\n", "utf16le")]);
    writeFileSync(ps, original);
    const agy = GATEWAY_CLIENTS.agy;
    expect(agy.connect(win, target).ok).toBe(true);
    const written = readFileSync(ps);
    expect([written[0], written[1]]).toEqual([0xff, 0xfe]);
    const text = written.subarray(2).toString("utf16le");
    expect(text).toContain("Set-Alias ll Get-ChildItem\r\n");
    expect(text).toContain("function agy {\r\n");
    expect(agy.status(win, target).state).toBe("connected");
    writeFileSync(ps, Buffer.concat([written, Buffer.from("Set-Alias g git\r\n", "utf16le")]));
    expect(agy.disconnect(win).restore).toBe("path-wise");
    const after = readFileSync(ps);
    expect([after[0], after[1]]).toEqual([0xff, 0xfe]);
    expect(after.subarray(2).toString("utf16le")).toBe("Set-Alias ll Get-ChildItem\r\n\r\nSet-Alias g git\r\n");
    const be = Buffer.from([0xfe, 0xff, 0x00, 0x41]);
    writeFileSync(ps, be);
    expect(agy.connect(win, target)).toMatchObject({ ok: false, code: "unsupported-file", changed: false });
    expect(readFileSync(ps).equals(be)).toBe(true);
  });

  test("Windows writes PowerShell 7 profile and only an existing .bashrc", () => {
    const win: GatewayClientContext = { ...ctx, platform: "win32", env: {} };
    const agy = GATEWAY_CLIENTS.agy;
    agy.connect(win, target);
    const ps = join(win.home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
    expect(read(ps)).toContain("Get-Command agy -CommandType Application");
    expect(existsSync(join(win.home, ".bashrc"))).toBe(false);
    agy.disconnect(win);
    expect(existsSync(join(win.home, "Documents"))).toBe(false);
  });
});

describe("target resolution and actions", () => {
  test("a bind that needs an admission token is refused before any file is written", () => {
    const config = { hostname: "100.64.0.9" } as Parameters<typeof resolveGatewayTarget>[0];
    expect(resolveGatewayTarget(config, 10100)).toMatchObject({ ok: false, code: "requires-admission-token" });
    expect(connectGatewayClient("antigravity", ctx, config, 10100)).toMatchObject({ ok: false });
    expect(existsSync(join(ctx.home, ".antigravity"))).toBe(false);
  });

  test("loopback resolves to a placeholder key and actions return status", () => {
    const config = {} as Parameters<typeof resolveGatewayTarget>[0];
    const outcome = connectGatewayClient("antigravity", ctx, config, 10100, "gemini-3");
    expect(outcome).toMatchObject({ ok: true, id: "antigravity", action: "connect", status: { state: "connected" } });
    expect(gatewayClientsStatus(ctx).map(s => s.id)).toEqual(["antigravity", "agy"]);
    expect(disconnectGatewayClient("antigravity", ctx)).toMatchObject({ ok: true, restore: "exact" });
  });
});
