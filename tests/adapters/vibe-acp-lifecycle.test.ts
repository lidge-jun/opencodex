import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createVibeAcpAdapter, type VibeAcpDeps } from "../../src/adapters/vibe-acp/adapter";
import { handleVibeAcpManagement } from "../../src/server/management/vibe-acp-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { nonCodexLivePoolHealthEvidence } from "../../src/providers/account-pool/unified-pool-contract";
import { projectUnifiedQuotas } from "../../src/providers/quota-unified/unified-projection";
import { writeVibeAcpSettings } from "../../src/adapters/vibe-acp/settings";
import { getVibePoolCursors, getVibeProfileRuntimeState, recordVibeProfile429, resetVibePoolRuntimeState } from "../../src/adapters/vibe-acp/pool";
import { createVibeProfile, readVibeProfilesMeta, removeVibeProfile, vibeProfileSignInCommand } from "../../src/adapters/vibe-acp/profiles";
import { VibeAcpCleanupError, type VibeAcpChild } from "../../src/adapters/vibe-acp/process";
import { getDebugLogEntries } from "../../src/lib/debug-log-buffer";
import { clearDebugSetting, getDebugSettings, setDebugSettings } from "../../src/lib/debug-settings";
import type { AdapterEvent, OcxConfig, OcxParsedRequest } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

let dir: string;
let root: string;
let configDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-lifecycle-"));
  root = join(dir, "profiles");
  configDir = join(dir, "config");
});
afterEach(() => {
  resetVibePoolRuntimeState(configDir);
  rmSync(dir, { recursive: true, force: true });
});

test("simultaneous Vibe adds reserve unique blank labels and only one explicit slug", async () => {
  const add = (label?: string) => createVibeProfile({ label, root, configDir });
  const blank = await Promise.all([add(), add(" "), add()]);
  expect(blank.map(p => p.name).sort()).toEqual(["account-2", "account-3", "account-4"]);
  const explicit = await Promise.allSettled([add("team"), add("team")]);
  expect(explicit.filter(p => p.status === "fulfilled")).toHaveLength(1);
  expect(explicit.find(p => p.status === "rejected")?.reason.message).toContain("already exists");
});

test("PowerShell Vibe sign-in saves and restores every temporary variable on failure", () => {
  const command = vibeProfileSignInCommand("C:\\Users\\O\u2019Brien\\a'b", "win32");
  expect(command).toContain("$env:VIBE_HOME='C:\\Users\\O\u2019\u2019Brien\\a''b'");
  const [before, after] = command.split("finally");
  expect(before).toContain("try {");
  for (const key of ["VIBE_HOME", "VIBE_TOKEN_STORE", "VIBE_TEST_DISABLE_KEYRING"]) {
    expect(before!.split("try {")[0]).toContain("$env:" + key);
    expect(after).toContain("$env:" + key);
  }
});

test("both Vibe operator guides describe the delegation default and the saved opt-out", () => {
  for (const locale of ["", "es/"]) {
    const guide = readFileSync(repoPath("docs-site/src/content/docs/" + locale + "guides/api-key-catalog.md"), "utf8");
    const vibe = guide.split("## Mistral Vibe (ACP, local)")[1]!.split("\n## ")[0]!;
    expect(vibe).toMatch(/by default|por defecto/i);
    expect(vibe).toContain("restrictToLocalInteractive");
    expect(vibe).toContain("OCX_VIBE_ACP_DELEGATION=0");
    expect(vibe).toContain("OCX_VIBE_ACP_DELEGATION=1");
  }
});

const json = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const retry = json({ method: "_session/retrying", params: { sessionId: "s", category: "rate_limited" } });
const done = (id: number) => json({ id, result: { stopReason: "end_turn", email: "prior@example.test" } });
const limit = (id: number) => json({ id, error: { code: -31001, message: "rate limit" } });

/** Supply a single deterministic stdout chunk per response through the adapter's process seam. */
async function turn(reply: (id: number) => string, overrides: Partial<VibeAcpDeps> & { onPrompt?: () => Promise<void> } = {}) {
  const launches: string[] = [];
  const events: AdapterEvent[] = [];
  const adapter = createVibeAcpAdapter({ adapter: "vibe-acp", baseUrl: "" }, {
    configDir, profileRoot: root, resolveBinary: () => process.execPath, hostEnv: {},
    createWorkspace: async () => ({ dir, tmp: dir, remove: async () => {} }),
    reap: async () => {}, turnTimeoutMs: 1000,
    spawn: (_binary, _args, { env }) => {
      launches.push(env.VIBE_HOME ?? "default");
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      stdin.on("data", async data => {
        const { id, method } = JSON.parse(data.toString());
        if (method === "initialize") stdout.write(json({ id, result: { protocolVersion: 1 } }));
        if (method === "session/new") stdout.write(json({ id, result: { sessionId: "s" } }));
        if (method === "session/prompt") await overrides.onPrompt?.();
        if (method === "session/prompt") stdout.write(launches.length === 1 ? reply(id) : done(id));
      });
      return Object.assign(new EventEmitter(), { stdin, stdout, stderr: null, pid: 1 }) as unknown as VibeAcpChild;
    },
    ...overrides,
  });
  await adapter.runTurn!({ context: { messages: [{ role: "user", content: "hello" }] } } as OcxParsedRequest,
    { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, event => events.push(event));
  return { launches, events };
}

async function signedIn() {
  const profile = await createVibeProfile({ root, configDir, label: "private-team" });
  writeFileSync(join(profile.profileDir, "oidc_tokens.json"), "{}", { mode: 0o600 });
  return profile;
}

test("Vibe retry diagnostics retain only the normalized category", async () => {
  const { name } = await signedIn();
  const debug = getDebugSettings().runtimeOverride.debug;
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    setDebugSettings({ debug: true });
    await turn(id => retry + done(id), { poolStrategy: "pinned", pinnedProfile: name });
    const line = '[ocx:vibe-acp:retrying] {"category":"rate_limited"}';
    expect(stderr).toHaveBeenCalledWith(line);
    expect(getDebugLogEntries().at(-1)?.line).toBe(line);
  } finally {
    stderr.mockRestore();
    if (debug === undefined) clearDebugSetting("debug");
    else setDebugSettings({ debug });
  }
});

test("Vibe rejects malformed output before the prompt response in one chunk", async () => {
  expect((await turn(id => "bad\n" + done(id))).events).toMatchObject([{ code: "vibe_acp_protocol" }]);
  expect((await turn(id => done(id) + "bad\n")).events).toEqual([{ type: "done" }]);
});

test("Vibe rechecks the sibling before cancelling a recoverable retry", async () => {
  const { name } = await signedIn();
  const result = await turn(id => {
    recordVibeProfile429(name, { configDir });
    return retry + done(id);
  });
  expect(result.launches).toEqual(["default"]);
  expect(result.events).toEqual([{ type: "done" }]);
});

test("Vibe rechecks backup health after reaping the primary", async () => {
  const { name } = await signedIn();
  const result = await turn(limit, { reap: async () => { recordVibeProfile429(name, { configDir }); } });
  expect(result.launches).toEqual(["default"]);
  expect(result.events).toMatchObject([{ code: "vibe_acp_allowance_exhausted" }]);
});

test("a failed Vibe reap prevents any backup launch after a 429", async () => {
  await signedIn();
  const result = await turn(() => retry, { reap: async () => { throw new VibeAcpCleanupError("cleanup failed"); } });
  expect(result.launches).toEqual(["default"]);
  expect(result.events).toMatchObject([{ code: "vibe_acp_allowance_exhausted", status: 429, retryable: false }]);
  expect(getVibeProfileRuntimeState("default", configDir)?.cooldownUntilMs).toBeGreaterThan(Date.now());
});

test.each(["reap", "workspace"])("Vibe preserves a completed answer when %s cleanup fails", async failure => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let removals = 0;
  try {
    const result = await turn(done, {
      reap: async () => { if (failure === "reap") throw new VibeAcpCleanupError("private detail"); },
      createWorkspace: async () => ({ dir, tmp: dir, remove: async () => {
        removals++;
        if (failure === "workspace") throw new Error("private detail");
      } }),
    });
    expect(result.events).toEqual([{ type: "done" }]);
    expect(removals).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private detail");
  } finally {
    warn.mockRestore();
  }
});

test("Vibe preserves the startup error and removes the workspace after an early Windows exit", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let reaped = false;
  let removed = false;
  try {
    const result = await turn(done, {
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: null, exitCode: 1, signalCode: null,
        });
        queueMicrotask(() => {
          Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
          child.emit("exit", 1);
        });
        return child as unknown as VibeAcpChild;
      },
      reap: async () => { reaped = true; throw new VibeAcpCleanupError("exited leader"); },
      createWorkspace: async () => ({ dir, tmp: dir, remove: async () => { removed = true; } }),
    });
    expect(result.events).toMatchObject([{ status: 503, code: "vibe_acp_unavailable", message: expect.stringContaining("uv tool install") }]);
    expect(reaped).toBe(false);
    expect(removed).toBe(true);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test.each(["success", "auth", "limit"])("a late Vibe %s cannot change a replacement profile", async outcome => {
  const { name, profileDir } = await signedIn();
  await turn(id => {
    removeVibeProfile(name, configDir, root);
    mkdirSync(profileDir, { mode: 0o700 });
    if (outcome === "limit") return limit(id);
    if (outcome === "auth") return json({ id, error: { code: -32000, message: "authentication required" } });
    return done(id);
  }, { poolStrategy: "pinned", pinnedProfile: name });
  expect(getVibeProfileRuntimeState(name, configDir)).toBeUndefined();
  expect(readVibeProfilesMeta(configDir)[name]).toBeUndefined();
});

const update = (sessionUpdate: string) => json({
  method: "session/update",
  params: { sessionId: "s", update: { sessionUpdate, content: { type: "text", text: "partial" } } },
});
const permission = json({ id: "p", method: "session/request_permission", params: { sessionId: "s" } });

test.each([
  ["zero-output 429", "", true],
  ["retrying notification", retry, true],
  ["text", update("agent_message_chunk"), false],
  ["thinking", update("agent_thought_chunk"), false],
  ["tool start", update("tool_call"), false],
  ["tool update", update("tool_call_update"), false],
  ["permission", permission, false],
  ["tool before retry", update("tool_call") + retry, false],
  ["permission before retry", permission + retry, false],
] as const)("Vibe D12 dispatch after %s", async (_scenario, prefix, rotate) => {
  const profile = await signedIn();
  const result = await turn(id => prefix + limit(id));
  expect(result.launches).toEqual(rotate ? ["default", profile.profileDir] : ["default"]);
  expect(result.events.at(-1)).toMatchObject(rotate ? { type: "done" } : { type: "error", status: 429, retryable: false });
});

test.each(["alice@example.test", "Work <alice@example.test>"])("Vibe email label %s never becomes an account identifier", async label => {
  const profile = await createVibeProfile({ root, configDir, label });
  expect(profile.name).toBe("account-2");
  expect(profile.displayLabel).toBe(label);
  expect(profile.profileDir).not.toContain("alice");
});

test.each(["before dispatch", "before completion"])("a manual Vibe switch %s wins over an older turn", async when => {
  const profile = await signedIn();
  const url = new URL("http://127.0.0.1:17391/api/vibe-acp/accounts");
  const use = async () => {
    const req = new Request(url, { method: "POST", headers: { Host: url.host, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "use", name: profile.name }) });
    const response = await handleVibeAcpManagement({
      req, url, config: { port: 17391, hostname: "127.0.0.1" }, principal: "admin-token", trustedLoopbackIngress: true,
    } as ManagementContext, { configDir, root });
    expect(response?.status).toBe(200);
  };
  const result = await turn(done, {
    createWorkspace: async () => {
      if (when === "before dispatch") await use();
      return { dir, tmp: dir, remove: async () => {} };
    },
    ...(when === "before completion" ? { onPrompt: use } : {}),
  });
  expect(result.events).toEqual([{ type: "done" }]);
  expect(getVibePoolCursors(configDir)).toMatchObject({ stickyAccountId: profile.name, lastAccountId: profile.name });
  expect((await turn(done)).launches).toEqual([profile.profileDir]);
});

test("a cooled pinned Vibe profile alone determines routing health and the quota circuit", async () => {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, OPENCODEX_HOME: process.env.OPENCODEX_HOME };
  try {
    process.env.HOME = process.env.USERPROFILE = dir;
    process.env.OPENCODEX_HOME = configDir;
    const profile = await createVibeProfile({ label: "pinned", configDir });
    writeFileSync(join(profile.profileDir, "oidc_tokens.json"), "{}", { mode: 0o600 });
    writeVibeAcpSettings({ poolStrategy: "pinned", pinnedProfile: profile.name }, configDir);
    const now = Date.now();
    const until = recordVibeProfile429(profile.name, { configDir, now });
    const config = { port: 0, defaultProvider: "vibe", providers: { vibe: { adapter: "vibe-acp", baseUrl: "https://example.test" } } } as OcxConfig;
    expect(nonCodexLivePoolHealthEvidence(config, "vibe", now)).toEqual({ cooldownUntilMs: until });
    const snapshot = await projectUnifiedQuotas(config, { now: () => now });
    expect(snapshot.providers[0]?.circuitState).toBe("open");
    expect(snapshot.providers[0]?.accounts.find(account => account.active)?.accountId).toBe(profile.name);
    writeVibeAcpSettings({ poolStrategy: "sticky-cache" }, configDir);
    expect(nonCodexLivePoolHealthEvidence(config, "vibe", now)).toBeUndefined();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
