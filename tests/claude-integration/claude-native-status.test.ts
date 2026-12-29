/** The six states of Claude Code in GET /api/native-integrations, each from real files. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopFirstParty } from "../../src/claude/desktop-first-party";
import { handleManagementAPI } from "../../src/server/management-api";
import { releaseWriterLockSync, tryHoldWriterLockSync } from "../../src/integrations/writer-lock";
import type { OcxConfig } from "../../src/types";
import { findDeadPid } from "../helpers/dead-pid";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root: string;
let settings: string;
const previous = { claude: process.env.CLAUDE_CONFIG_DIR, ocx: process.env.OPENCODEX_HOME };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-claude-status-"));
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.OPENCODEX_HOME = join(root, "ocx");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  mkdirSync(process.env.OPENCODEX_HOME);
  settings = join(process.env.CLAUDE_CONFIG_DIR, "settings.json");
});
afterEach(() => {
  for (const [key, value] of [["CLAUDE_CONFIG_DIR", previous.claude], ["OPENCODEX_HOME", previous.ocx]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  removeTreeWithRetry(root);
});

function config(claudeCode: OcxConfig["claudeCode"] = { cliFirstParty: true }): OcxConfig {
  return { port: 10100, hostname: "127.0.0.1", defaultProvider: "a", providers: {}, claudeCode } as OcxConfig;
}

async function claude(current = config()): Promise<{ unifiedState: string; safetyState: string; desiredEnabled: boolean }> {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations");
  const response = await handleManagementAPI(new Request(url, { headers: { Host: url.host } }), url, current);
  if (!response) throw new Error("not routed");
  const body = await response.json() as { clients: { clientId: string; unifiedState: string; safetyState: string; desiredEnabled: boolean }[] };
  const row = body.clients.find(client => client.clientId === "claude")!;
  expect(Object.keys(row)).not.toContain("interrupted");
  return row;
}

test("on, modified, conflict and unavailable follow settings.json while first-party mode is wanted", async () => {
  expect(applyDesktopFirstParty(config()).ok).toBe(true);
  expect(await claude()).toMatchObject({ unifiedState: "on", desiredEnabled: true });
  writeFileSync(settings, "{}");
  expect(await claude()).toMatchObject({ unifiedState: "modified", desiredEnabled: true });
  writeFileSync(settings, JSON.stringify({ env: { HTTPS_PROXY: "http://corp.example:3128" } }));
  expect(await claude()).toMatchObject({ unifiedState: "conflict", desiredEnabled: true });
  writeFileSync(settings, "{ broken");
  expect(await claude()).toMatchObject({ unifiedState: "unavailable", desiredEnabled: true });
});

test("without first-party mode settings.json is not ours to judge, and off stays off", async () => {
  writeFileSync(settings, "{ broken");
  expect(await claude(config({}))).toMatchObject({ unifiedState: "on", desiredEnabled: true });
  expect(await claude(config({ enabled: false, cliFirstParty: true }))).toMatchObject({ unifiedState: "off", desiredEnabled: false });
});

test("an interrupted change is recovering until a writer settles it, and a running one is not", async () => {
  const change = (pid: number) => writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "opencodex-settings-change.json"), JSON.stringify({
    version: 1, kind: "connect", holder: { pid }, at: "2026-01-01T00:00:00.000Z", before: null, next: "x", identity: null, landed: false,
    receipt: { before: null, beforeValid: false, next: null },
  }));
  change(process.pid);
  const lock = tryHoldWriterLockSync(settings, "claude-settings");
  if (lock.kind !== "held") throw new Error(lock.kind);
  expect((await claude()).unifiedState).not.toBe("recovering");
  // It gave up and could not settle its own change. The process is alive, but nobody is inside the lock.
  releaseWriterLockSync(lock.lock);
  expect((await claude()).unifiedState).toBe("recovering");
  change(findDeadPid());
  expect(await claude()).toMatchObject({ unifiedState: "recovering", desiredEnabled: true,
    recovery: { code: "claude-settings" }, recoveryReason: expect.stringContaining("Claude Code settings was interrupted") });
  expect(applyDesktopFirstParty(config()).ok).toBe(true);
  expect(await claude()).toMatchObject({ unifiedState: "on" });
});

test.each([false, true])("switching Claude Code to %s finishes an interrupted change, also when it is there already", async enabled => {
  const record = join(process.env.CLAUDE_CONFIG_DIR!, "opencodex-settings-change.json");
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude");
  const current = config({ enabled });
  const put = () => handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }) }), url, current, { saveConfigPreservingClaudeCode: () => {} });
  writeFileSync(settings, "{}");
  writeFileSync(record, JSON.stringify({
    version: 1, kind: "connect", holder: { pid: findDeadPid() }, at: "2026-01-01T00:00:00.000Z", before: null, next: "x", identity: null, landed: false,
    receipt: { before: null, beforeValid: false, next: null },
  }));
  expect((await claude(current)).unifiedState).toBe("recovering");
  expect((await put())!.status).toBe(200);
  expect(existsSync(record)).toBe(false);
  expect((await claude(current)).unifiedState).toBe(enabled ? "on" : "off");

  writeFileSync(record, JSON.stringify({ version: 2 }));
  const refused = (await put())!;
  expect([refused.status, (await refused.json() as { reason: string }).reason]).toEqual([409, enabled ? "metadata_unreadable" : "write_failed"]);
  expect(existsSync(record)).toBe(true);
});

test("switching Claude Code on is refused as a whole while an interrupted change cannot be settled, and a retry does all of it", async () => {
  const record = join(process.env.CLAUDE_CONFIG_DIR!, "opencodex-settings-change.json");
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude");
  const current = config({ enabled: false });
  let starts = 0;
  const put = async () => (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }) }), url, current, {
    saveConfigPreservingClaudeCode: () => {},
    ensureClaudeIntercept: async () => { starts++; return { ok: true, state: { proxyPort: 10200, caCertPath: join(root, "ca.pem"), pickerProxyPort: null } }; },
  }, "admin-token", undefined, { trustedLoopback: true }))!;
  writeFileSync(record, JSON.stringify({ version: 2 }));
  expect((await put()).status).toBe(409);
  expect([current.claudeCode?.enabled, starts]).toEqual([false, 0]);
  rmSync(record);
  expect((await put()).status).toBe(200);
  expect([current.claudeCode?.enabled, starts]).toEqual([true, 1]);
});

const interrupted = () => writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "opencodex-settings-change.json"), JSON.stringify({
  version: 1, kind: "connect", holder: { pid: findDeadPid() }, at: "2026-01-01T00:00:00.000Z", before: null, next: "x", identity: null, landed: false,
  receipt: { before: null, beforeValid: false, next: null },
}));

test("switching Claude Code on writes the first-party settings an interrupted write never got to, also when it is on already", async () => {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude"), current = config({ enabled: true, cliFirstParty: true });
  let proxyPort = 10201;
  const put = async () => {
    const response = (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }) }), url, current, {
      saveConfigPreservingClaudeCode: () => {},
      ensureClaudeIntercept: async () => ({ ok: true, state: { proxyPort, caCertPath: join(root, "ca.pem"), pickerProxyPort: null } }),
    }, "admin-token", undefined, { trustedLoopback: true }))!;
    return { status: response.status, ...await response.json() as object };
  };
  writeFileSync(settings, "{}");
  interrupted();
  // The proxy listens elsewhere than the settings would say, so they are not written, and the answer does not claim it.
  expect(await put()).toMatchObject({ status: 200, changed: false, state: "stale", interceptReason: "port_mismatch", reason: "apply_incomplete" });
  expect(await claude(current)).toMatchObject({ unifiedState: "modified" });
  proxyPort = 10200;
  const applied = await put();
  expect(applied).toMatchObject({ status: 200, changed: true, state: "current", interceptReason: null });
  expect(applied).not.toHaveProperty("reason");
  expect(await claude(current)).toMatchObject({ unifiedState: "on" });
  expect(await put()).toMatchObject({ status: 200, changed: false, state: "current" });
});

test.each([
  [true, "a proxy of the user", JSON.stringify({ env: { HTTPS_PROXY: "http://corp.example:3128" } }), "conflict"],
  [false, "a proxy of the user", JSON.stringify({ env: { HTTPS_PROXY: "http://corp.example:3128" } }), "conflict"],
  [true, "a damaged file", "{ damaged", "unsafe"],
  [false, "a damaged file", "{ damaged", "unsafe"],
])("switching Claude Code on, with it on before: %s, reports %s in settings.json and does not claim success", async (enabled, _what, mine, state) => {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude"), current = config({ enabled, cliFirstParty: true });
  writeFileSync(settings, mine);
  const response = (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }) }), url, current, {
    saveConfigPreservingClaudeCode: () => {},
    ensureClaudeIntercept: async () => ({ ok: true, state: { proxyPort: 10200, caCertPath: join(root, "ca.pem"), pickerProxyPort: null } }),
  }, "admin-token", undefined, { trustedLoopback: true }))!;
  expect(await response.json()).toMatchObject({ ok: true, changed: !enabled, state, desiredEnabled: true, reason: "apply_incomplete" });
  expect(readFileSync(settings, "utf8")).toBe(mine);
});

test("switching Claude Code off is saved and prunes our agents even when the interrupted write cannot be finished", async () => {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude"), current = config({ enabled: true });
  const agents = join(process.env.CLAUDE_CONFIG_DIR!, "agents"), ours = join(agents, "ocx-old.md"), theirs = join(agents, "mine.md");
  mkdirSync(agents);
  writeFileSync(ours, "---\nname: ocx-old\n---\n<!-- generated-by: opencodex -->\n");
  writeFileSync(theirs, "mine");
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "opencodex-settings-change.json"), JSON.stringify({ version: 2 }));
  const response = (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }) }), url, current, { saveConfigPreservingClaudeCode: () => {} }))!;
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ clientId: "claude", reason: "write_failed", desiredEnabled: false, message: expect.stringMatching(/^The choice was saved, but/) });
  expect(current.claudeCode?.enabled).toBe(false);
  expect([existsSync(ours), existsSync(theirs)]).toEqual([false, true]);
});

test.each([true, false])("another process writing Claude Code's settings: switching to %s is saved, and the answer says so", async enabled => {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude"), current = config({ enabled: !enabled, cliFirstParty: true });
  writeFileSync(settings, "{}");
  if (!enabled) interrupted();
  const other = tryHoldWriterLockSync(settings, "claude-settings");
  if (other.kind !== "held") throw new Error(other.kind);
  try {
    const response = (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }) }), url, current, {
      saveConfigPreservingClaudeCode: () => {},
      ensureClaudeIntercept: async () => ({ ok: true, state: { proxyPort: 10200, caCertPath: join(root, "ca.pem"), pickerProxyPort: null } }),
    }, "admin-token", undefined, { trustedLoopback: true }))!;
    expect(response.status).toBe(409);
    // The dashboard shows this message. It has a text of its own for "config_busy", which says that nothing was changed.
    expect(await response.json()).toMatchObject({ reason: "write_failed", desiredEnabled: enabled, message: expect.stringMatching(/^The (switch|choice) was saved, but/) });
    expect(current.claudeCode?.enabled).toBe(enabled);
  } finally { releaseWriterLockSync(other.lock); }
});

test("first-party mode that is switched off while the intercept starts is not written back", async () => {
  const url = new URL("http://127.0.0.1:10100/api/native-integrations/claude"), current = config({ enabled: true, cliFirstParty: true });
  writeFileSync(settings, "{}");
  const response = (await handleManagementAPI(new Request(url, { method: "PUT", headers: { Host: url.host, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }) }), url, current, {
    saveConfigPreservingClaudeCode: () => {},
    ensureClaudeIntercept: async () => {
      delete current.claudeCode!.cliFirstParty;
      return { ok: true, state: { proxyPort: 10200, caCertPath: join(root, "ca.pem"), pickerProxyPort: null } };
    },
  }, "admin-token", undefined, { trustedLoopback: true }))!;
  expect([response.status, await response.json()]).toMatchObject([200, { ok: true, changed: false }]);
  expect(readFileSync(settings, "utf8")).toBe("{}");
});
