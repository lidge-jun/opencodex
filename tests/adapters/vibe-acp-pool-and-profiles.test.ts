/**
 * Phase 3-Muse-Vibe tests for Mistral Vibe (ACP):
 * - D7 default-open delegation + 3-state OCX_VIBE_ACP_DELEGATION + persisted restrictToLocalInteractive
 * - Multi-profile isolation (VIBE_HOME + XDG pinned last, 0o700, symlink refusal) + D18 optional label
 * - Pure unified pool selection (sticky-cache default / round-robin / least-used / pinned)
 * - Strict D12 zero-output same-turn 429 failover (never mid-stream, never during tool-result wait,
 *   never after permission request, respects sendBudget, never falls back to Mistral API)
 * - Unified quota projection (`projectUnifiedQuotas`), circuit-breaker states (`unified-pool-contract`),
 *   and lazy management routes (`/api/vibe-acp/accounts`, `/api/vibe-acp/settings`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectPoolAccount, SIGN_IN_VERDICT_TTL_MS, type PoolRequest } from "../../src/providers/account-pool/selector";
import type { IncomingMeta } from "../../src/adapters/base";
import { extractVibe429ResetAtMs, extractVibeIdentity, isVibeToolActivityUpdate, parseVibeRetryingNotification } from "../../src/adapters/vibe-acp/acp";
import { createVibeAcpAdapter } from "../../src/adapters/vibe-acp/adapter";
import { isRecognizedVibeAcpBinaryName, resolveVibeAcpBinary } from "../../src/adapters/vibe-acp/binary";
import { vibeAcpEnv } from "../../src/adapters/vibe-acp/env";
import { vibeAcpPolicyRefusal } from "../../src/adapters/vibe-acp/policy";
import {
  buildVibePoolAccounts,
  clearVibeProfileCooldown,
  getVibePoolCursors,
  getVibeProfileCooldownUntil,
  hasPendingToolResultWait,
  isVibeD12FailoverAllowed,
  recordVibeProfile429,
  recordVibeProfileAuthRequired,
  resetVibePoolRuntimeState,
} from "../../src/adapters/vibe-acp/pool";
import {
  VibeProfileError,
  allocateVibeProfileName,
  createVibeProfile,
  launchForVibeProfile,
  readVibeProfilesMeta,
  recordVibeProfileIdentity,
  removeVibeProfile,
  signedInVibeProfile,
  updateVibeProfileMeta,
  vibeProfileDisplayLabel,
  vibeProfileSignInCommand,
  vibeProfileStore,
} from "../../src/adapters/vibe-acp/profiles";
import { createVibeTurnWorkspace } from "../../src/adapters/vibe-acp/process";
import {
  readVibeAcpSettings,
  resolveVibeAcpDelegation,
  writeVibeAcpSettings,
} from "../../src/adapters/vibe-acp/settings";
import {
  CODEX_TEXT_GUARDED_BUDGET_POLICY,
  createRequestExecutionBudget,
} from "../../src/lib/request-execution-budget";
import {
  collectProviderCircuitStates,
  nonCodexLivePoolHealthEvidence,
} from "../../src/providers/account-pool/unified-pool-contract";
import { projectUnifiedQuotas } from "../../src/providers/quota-unified/unified-projection";
import { handleManagementAPI } from "../../src/server/management-api";
import { handleVibeAcpManagement } from "../../src/server/management/vibe-acp-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { AdapterEvent, OcxConfig, OcxParsedRequest } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roots: string[] = [];
let prevHome: string | undefined;
let configDir: string;
let profileRoot: string;

beforeEach(() => {
  prevHome = process.env.OPENCODEX_HOME;
  const root = mkdtempSync(join(tmpdir(), "ocx-vibe-p3-"));
  roots.push(root);
  configDir = join(root, "ocx-home");
  profileRoot = join(root, "vibe-profiles");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  process.env.OPENCODEX_HOME = configDir;
  resetVibePoolRuntimeState();
});

afterEach(() => {
  resetVibePoolRuntimeState();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  for (const root of roots.splice(0)) removeTreeWithRetry(root);
});

const posix = describe.skipIf(process.platform === "win32");
const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";

function createProfileAwareFakeVibe(root: string, scriptBody: string) {
  const recordFile = join(root, "records.jsonl");
  const agentScript = join(root, "fake-agent.ts");
  writeFileSync(agentScript, scriptBody);
  const wrapper = join(root, "vibe-acp");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nVIBE_FAKE_RECORD=${shellLiteral(recordFile)} exec ${shellLiteral(process.execPath)} ${shellLiteral(agentScript)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  const records = () => (existsSync(recordFile)
    ? readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    : []);
  return { wrapper, records };
}

function parsedRequest(messages?: OcxParsedRequest["context"]["messages"]): OcxParsedRequest {
  return {
    modelId: "mistral-vibe-acp/vibe",
    stream: true,
    options: {},
    context: {
      systemPrompt: ["Be concise."],
      messages: messages ?? [{ role: "user", content: "Hello Vibe", timestamp: 0 }],
    },
  } as OcxParsedRequest;
}

describe("Mistral Vibe D7 delegation + settings", () => {
  test("3-state OCX_VIBE_ACP_DELEGATION overrides persisted restrictToLocalInteractive cleanly", () => {
    expect(readVibeAcpSettings(configDir)).toEqual({
      restrictToLocalInteractive: false,
      poolStrategy: "sticky-cache",
    });
    // Default open when unset and config default false
    expect(resolveVibeAcpDelegation({ env: {}, configDir })).toMatchObject({ restricted: false, source: "config" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers({ "x-codex-parent-thread-id": "p1" }), local: false, env: {}, configDir })).toBeUndefined();

    // Persisted opt-out restricts when env is unset
    writeVibeAcpSettings({ restrictToLocalInteractive: true, poolStrategy: "round-robin" }, configDir);
    expect(readVibeAcpSettings(configDir)).toEqual({
      restrictToLocalInteractive: true,
      poolStrategy: "round-robin",
    });
    expect(resolveVibeAcpDelegation({ env: {}, configDir })).toMatchObject({ restricted: true, source: "config" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers({ "x-codex-parent-thread-id": "p1" }), local: true, env: {}, configDir })).toMatchObject({
      status: 403,
      code: "vibe_acp_interactive_only",
    });
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: false, env: {}, configDir })).toMatchObject({
      status: 403,
      code: "vibe_acp_local_only",
    });

    // OCX_VIBE_ACP_DELEGATION=1 forces open even when restrictToLocalInteractive=true
    expect(resolveVibeAcpDelegation({ env: { OCX_VIBE_ACP_DELEGATION: "1" }, configDir })).toMatchObject({ restricted: false, source: "env-allow" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: false, env: { OCX_VIBE_ACP_DELEGATION: "1" }, configDir })).toBeUndefined();

    // OCX_VIBE_ACP_DELEGATION=0 forces restricted even when restrictToLocalInteractive=false
    writeVibeAcpSettings({ restrictToLocalInteractive: false }, configDir);
    expect(resolveVibeAcpDelegation({ env: { OCX_VIBE_ACP_DELEGATION: "0" }, configDir })).toMatchObject({ restricted: true, source: "env-restrict" });
    expect(vibeAcpPolicyRefusal({ headers: new Headers(), local: false, env: { OCX_VIBE_ACP_DELEGATION: "0" }, configDir })).toMatchObject({
      status: 403,
      code: "vibe_acp_local_only",
    });
  });
});

describe("Mistral Vibe multi-profile store + D18 optional labels + env isolation", () => {
  test("blank label auto-assigns account-2, account-3, ... and surfaces CLI identity over label", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    expect(p2.name).toBe("account-2");
    expect(p2.autoAssigned).toBe(true);
    expect(existsSync(p2.profileDir)).toBe(true);

    const p3 = await createVibeProfile({ label: "   ", root: profileRoot, configDir });
    expect(p3.name).toBe("account-3");
    expect(p3.autoAssigned).toBe(true);

    const work = await createVibeProfile({ label: "Work Account!", root: profileRoot, configDir });
    expect(work.name).toBe("work-account");
    expect(work.displayLabel).toBe("Work Account!");
    expect(vibeProfileDisplayLabel(work.name, readVibeProfilesMeta(configDir)[work.name])).toBe("Work Account!");

    // CLI-reported identity takes precedence over displayLabel, while secret/opaque key-shaped values are rejected
    expect(extractVibeIdentity({ account: { email: "dev@example.com" } })).toBe("dev@example.com");
    expect(extractVibeIdentity({ account: { email: "sk-secret-token-value" } })).toBeUndefined();
    expect(extractVibeIdentity({ account: { name: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4" } })).toBeUndefined();
    recordVibeProfileIdentity(work.name, "dev@example.com", configDir);
    expect(vibeProfileDisplayLabel(work.name, readVibeProfilesMeta(configDir)[work.name])).toBe("d***v@example.com");
    expect(vibeProfileDisplayLabel(work.name, readVibeProfilesMeta(configDir)[work.name], false)).toBe("dev@example.com");

    // Sign-in markers: config.toml and auth_mechanism.json alone are NOT signed-in; oidc_tokens.json IS signed-in
    writeFileSync(join(p2.profileDir, "config.toml"), "auto_approve = false\n", { mode: 0o600 });
    writeFileSync(join(p2.profileDir, "auth_mechanism.json"), '{"mechanism":"api_key"}\n', { mode: 0o600 });
    expect(signedInVibeProfile(p2.profileDir)).toBe(false);
    writeFileSync(join(p2.profileDir, "oidc_tokens.json"), '{"access_token":"x"}\n', { mode: 0o600 });
    expect(signedInVibeProfile(p2.profileDir)).toBe(true);

    // P1 #2: Removing a used profile with read-only logs/plugin subtrees and stale .removing-<name> succeeds cleanly
    if (process.platform !== "win32") {
      const readOnlyLogsDir = join(work.profileDir, "logs", "plugins", "readonly-plugin");
      mkdirSync(readOnlyLogsDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(readOnlyLogsDir, "manifest.json"), "{}\n", { mode: 0o400 });
      writeFileSync(join(work.profileDir, ".env"), "MISTRAL_API_KEY=secret\n", { mode: 0o600 });
      chmodSync(readOnlyLogsDir, 0o500);
      chmodSync(join(work.profileDir, "logs", "plugins"), 0o500);
      chmodSync(join(work.profileDir, "logs"), 0o500);
      const staleRemoving = join(profileRoot, `.removing-${work.name}`, "logs");
      mkdirSync(staleRemoving, { recursive: true, mode: 0o700 });
      writeFileSync(join(staleRemoving, "old.log"), "old\n", { mode: 0o400 });
      chmodSync(staleRemoving, 0o500);
    }

    // Removing cleans up directory, stale .removing-<name>, and metadata
    removeVibeProfile(work.name, configDir, profileRoot);
    expect(existsSync(work.profileDir)).toBe(false);
    expect(existsSync(join(profileRoot, `.removing-${work.name}`))).toBe(false);
    expect(readVibeProfilesMeta(configDir)[work.name]).toBeUndefined();
    // Duplicate slug is rejected
    expect(() => allocateVibeProfileName("account-2", profileRoot)).toThrow(VibeProfileError);
  });

  test("named profile pins VIBE_HOME and XDG directories last while keeping MISTRAL_API_KEY stripped", async () => {
    const created = await createVibeProfile({ label: "team", root: profileRoot, configDir });
    const launch = launchForVibeProfile(created.name, { root: profileRoot });
    expect(launch.profileDir).toBe(created.profileDir);

    const env = vibeAcpEnv(
      { tmp: "/tmp/ws/.tmp" },
      undefined,
      {
        PATH: "/usr/bin",
        HOME: "/home/host",
        VIBE_HOME: "/host/vibe-escape",
        XDG_CONFIG_HOME: "/host/xdg-escape",
        MISTRAL_API_KEY: "must-never-leak",
        OCX_VIBE_ACP_DELEGATION: "1",
      },
      { profileDir: launch.profileDir },
    );
    expect(env.VIBE_HOME).toBe(created.profileDir);
    expect(env.VIBE_TOKEN_STORE).toBe("file");
    expect(env.VIBE_TEST_DISABLE_KEYRING).toBe("1");
    expect(env.VIBE_ENABLE_AUTO_APPROVE).toBe("false");
    expect(env.VIBE_DEFAULT_APPROVAL_POLICY).toBe("ask");
    expect(env.VIBE_DISABLED_TOOLS).toBe('["*"]');
    expect(env.VIBE_ENABLE_MCP).toBe("false");
    expect(env.VIBE_ENABLE_CONNECTORS).toBe("false");
    expect(env.XDG_CONFIG_HOME).toBe(join(created.profileDir, ".config"));
    expect(env.XDG_DATA_HOME).toBe(join(created.profileDir, ".local", "share"));
    expect(env.XDG_STATE_HOME).toBe(join(created.profileDir, ".local", "state"));
    expect(env.XDG_CACHE_HOME).toBe(join(created.profileDir, ".cache"));
    expect(env.MISTRAL_API_KEY).toBeUndefined();
    expect(env.OCX_VIBE_ACP_DELEGATION).toBeUndefined();
    expect(vibeProfileSignInCommand(created.profileDir, "linux")).toContain("VIBE_TOKEN_STORE=file VIBE_TEST_DISABLE_KEYRING=1 vibe");
    expect(vibeProfileSignInCommand("C:\\Users\\alice\\.vibe\\team", "win32")).toContain("$env:VIBE_TEST_DISABLE_KEYRING='1'; vibe");

    // Private turn workspace stays empty (Vibe 3.2.9 ignores untrusted workspace config.toml; lockdown is via env)
    const ws = await createVibeTurnWorkspace(configDir);
    try {
      expect(existsSync(join(ws.dir, ".vibe", "config.toml"))).toBe(false);
    } finally {
      await ws.remove();
    }
  });

  test.skipIf(process.platform === "win32")("symlink profile directory is refused fail-closed", () => {
    mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
    const realTarget = join(roots[0]!, "outside");
    mkdirSync(realTarget, { recursive: true, mode: 0o700 });
    symlinkSync(realTarget, join(profileRoot, "linked"));
    expect(() => launchForVibeProfile("linked", { root: profileRoot })).toThrow(VibeProfileError);
  });
});

describe("Mistral Vibe unified pool pure selector & D12 guards", () => {
  const now = 1_800_000_000_000;

  test("sticky-cache, round-robin, least-used, pinned, pre-flight skips, and failover_limit", () => {
    recordVibeProfile429("account-3", { now, resetAtMs: now + 60_000, configDir });
    const base: PoolRequest = {
      strategy: "sticky-cache", now, current: "default",
      accounts: buildVibePoolAccounts(["default", "account-2", "account-3"], configDir, now),
    };
    expect(base.accounts[1]).toMatchObject({ id: "account-3", remainingFraction: 0, resetAt: now + 60_000 });
    expect(selectPoolAccount(base)).toEqual({ ok: true, id: "default" });
    expect(selectPoolAccount({ ...base, tried: ["default"] })).toEqual({ ok: true, id: "account-2" });
    expect(selectPoolAccount({ ...base, strategy: "least-used" })).toEqual({ ok: true, id: "account-2" });
    expect(selectPoolAccount({ ...base, strategy: "round-robin", previous: "account-2" })).toEqual({ ok: true, id: "default" });
    expect(selectPoolAccount({ ...base, strategy: "pinned", tried: ["default"] }).ok).toBe(false);
    expect(selectPoolAccount({ ...base, tried: ["default", "account-2"] }).ok).toBe(false);
  });

  test("D12 guard rejects failover after output, during pending toolResult wait, after permission request, or after tool activity", () => {
    expect(isVibeD12FailoverAllowed({ emittedOutput: false, hasPendingToolResult: false, sawPermissionRequest: false, sawToolActivity: false })).toBe(true);
    expect(isVibeD12FailoverAllowed({ emittedOutput: true, hasPendingToolResult: false, sawPermissionRequest: false })).toBe(false);
    expect(isVibeD12FailoverAllowed({ emittedOutput: false, hasPendingToolResult: true, sawPermissionRequest: false })).toBe(false);
    expect(isVibeD12FailoverAllowed({ emittedOutput: false, hasPendingToolResult: false, sawPermissionRequest: true })).toBe(false);
    expect(isVibeD12FailoverAllowed({ emittedOutput: false, hasPendingToolResult: false, sawPermissionRequest: false, sawToolActivity: true })).toBe(false);
    expect(isVibeToolActivityUpdate({ sessionId: "s-1", update: { sessionUpdate: "tool_call" } }, "s-1")).toBe(true);
    expect(isVibeToolActivityUpdate({ sessionId: "s-1", update: { sessionUpdate: "tool_call_update" } }, "s-1")).toBe(true);
    expect(isVibeToolActivityUpdate({ sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk" } }, "s-1")).toBe(false);

    // needs_login expires after SIGN_IN_VERDICT_TTL_MS so re-authenticated profiles recover
    recordVibeProfileAuthRequired("default", { now, configDir });
    expect(buildVibePoolAccounts(["default"], configDir, now + 1_000)[0]?.blocked).toBe("needs_login");
    expect(buildVibePoolAccounts(["default"], configDir, now + SIGN_IN_VERDICT_TTL_MS)[0]?.blocked).toBeUndefined();

    expect(hasPendingToolResultWait(parsedRequest([
      { role: "user", content: "run tool", timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "ls", arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolCallId: "c1", toolName: "ls", content: "ok", isError: false, timestamp: 0 },
    ]))).toBe(true);
    expect(hasPendingToolResultWait(parsedRequest([
      { role: "user", content: "run tool", timestamp: 0 },
      { role: "toolResult", toolCallId: "c1", toolName: "ls", content: "ok", isError: false, timestamp: 0 },
      { role: "user", content: "next turn", timestamp: 0 },
    ]))).toBe(false);
  });

  test("extractVibe429ResetAtMs parses ISO timestamps and retryAfterSeconds", () => {
    const futureIso = new Date(now + 180_000).toISOString();
    expect(extractVibe429ResetAtMs({ message: `Rate limited until ${futureIso}` }, now)).toBe(now + 180_000);
    expect(extractVibe429ResetAtMs({ data: { retryAfterSeconds: 90 } }, now)).toBe(now + 90_000);
    expect(extractVibe429ResetAtMs({ data: { resetAt: Math.floor((now + 240_000) / 1000) } }, now)).toBe(now + 240_000);
  });

  test("ACP binary discovery never launches plain vibe TUI and _session/retrying parser matches v2.25.5+", () => {
    for (const ok of ["vibe-acp", "mistral-vibe-acp", "vibe-acp.exe", "mistral-vibe-acp.cmd", "/usr/local/bin/mistral-vibe-acp"]) {
      expect(isRecognizedVibeAcpBinaryName(ok), ok).toBe(true);
    }
    for (const bad of ["vibe", "mistral-vibe", "codex", "grok", "vibe-other", ""]) {
      expect(isRecognizedVibeAcpBinaryName(bad), bad).toBe(false);
    }
    // Plain `vibe` on PATH is skipped so ~/.local/bin/vibe-acp or mistral-vibe-acp wins instead
    expect(resolveVibeAcpBinary({ HOME: "/nonexistent" }, name => (name === "vibe" ? "/usr/bin/vibe" : name === "mistral-vibe-acp" ? "/opt/bin/mistral-vibe-acp" : null), "linux")).toBe("/opt/bin/mistral-vibe-acp");
    expect(parseVibeRetryingNotification({ sessionId: "s-1", category: "rate_limited", detail: "retry in 60s" }, "s-1")).toEqual({
      sessionId: "s-1",
      category: "rate_limited",
      detail: "retry in 60s",
    });
    expect(parseVibeRetryingNotification({ sessionId: "s-1", category: "weird_cat", detail: "x" }, "s-1")).toEqual({
      sessionId: "s-1",
      category: "unknown",
      detail: "x",
    });
    expect(parseVibeRetryingNotification({ sessionId: "other", category: "rate_limited", detail: "x" }, "s-1")).toBeUndefined();
  });
});

posix("Mistral Vibe D12 same-turn 429 failover end-to-end", () => {
  const MULTI_PROFILE_AGENT = `
import { appendFileSync } from "node:fs";
const vibeHome = process.env.VIBE_HOME || "default";
const mode = process.env.VIBE_MODE || "zero-output-429";
if (process.env.VIBE_FAKE_RECORD) {
  appendFileSync(process.env.VIBE_FAKE_RECORD, JSON.stringify({ vibeHome, cwd: process.cwd() }) + "\\n");
}
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") {
      write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {}, account: { email: vibeHome === "default" ? "primary@vibe.test" : "backup@vibe.test" } } });
    } else if (frame.method === "session/new") {
      write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-1" } });
    } else if (frame.method === "session/prompt") {
      if (vibeHome === "default") {
        if (mode === "mid-stream-429") {
          write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-" } } } });
        }
        write({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "Too many requests (429)", data: { retryAfterSeconds: 180 } } });
      } else {
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answered-by-backup" } } } });
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`;

  const seedSignedIn = (profileDir: string) => {
    writeFileSync(join(profileDir, "oidc_tokens.json"), '{"access_token":"signed-in"}\n', { mode: 0o600 });
  };

  test("zero-output 429 fails over same-turn to signed-in account-2, skips signed-out account-3, records cooldown + CLI identity, and reserves account-failover sendBudget", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    // Unsigned-in account-3 must NOT join automatic failover
    await createVibeProfile({ root: profileRoot, configDir });
    const fake = createProfileAwareFakeVibe(roots[0]!, MULTI_PROFILE_AGENT);
    const sends: Array<{ ordinal: number; recovery?: string }> = [];
    const events: AdapterEvent[] = [];
    const budget = createRequestExecutionBudget({
      ...CODEX_TEXT_GUARDED_BUDGET_POLICY,
      maxTotalModelSends: 4,
      baseSendAllowance: 2,
      finalRecoveryAllowance: 2,
      maxAlternateTargetSends: 2,
      maxTargetTransitions: 2,
    });

    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );

    await adapter.runTurn!(
      parsedRequest(),
      {
        headers: new Headers(),
        translatorBudget: createTestTranslatorBudget(),
        sendBudget: budget,
        onPhysicalSend: send => sends.push({ ordinal: send.ordinal, recovery: send.recovery }),
      } as IncomingMeta,
      event => events.push(event),
    );

    expect(events).toEqual([
      { type: "text_delta", text: "answered-by-backup" },
      { type: "done" },
    ]);
    expect(sends).toEqual([
      { ordinal: 1, recovery: undefined },
      { ordinal: 2, recovery: "rate-limit-429" },
    ]);
    expect(fake.records().map(r => r.vibeHome)).toEqual(["default", p2.profileDir]);
    expect(getVibeProfileCooldownUntil("default", Date.now(), configDir)).not.toBeNull();
    // CLI-reported identities captured for both profiles
    const meta = readVibeProfilesMeta(configDir);
    expect(meta.default?.identity).toBe("primary@vibe.test");
    expect(meta["account-2"]?.identity).toBe("backup@vibe.test");
  });

  test("mid-stream 429 (after text_delta) NEVER switches accounts (D12)", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    const fake = createProfileAwareFakeVibe(roots[0]!, MULTI_PROFILE_AGENT.replace('|| "zero-output-429"', '|| "mid-stream-429"'));
    const events: AdapterEvent[] = [];

    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );

    await adapter.runTurn!(
      parsedRequest(),
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
      event => events.push(event),
    );

    expect(fake.records()).toHaveLength(1);
    expect(events[0]).toEqual({ type: "text_delta", text: "partial-" });
    expect(events[1]).toMatchObject({ type: "error", status: 429, code: "vibe_acp_allowance_exhausted", retryable: false });
  });

  test("pending toolResult wait NEVER switches accounts on 429 (D12)", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    const fake = createProfileAwareFakeVibe(roots[0]!, MULTI_PROFILE_AGENT);
    const events: AdapterEvent[] = [];

    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );

    await adapter.runTurn!(
      parsedRequest([
        { role: "user", content: "list files", timestamp: 0 },
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "ls", arguments: {} }], timestamp: 0 },
        { role: "toolResult", toolCallId: "t1", toolName: "ls", content: "README.md", isError: false, timestamp: 0 },
      ]),
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
      event => events.push(event),
    );

    expect(fake.records()).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 429, code: "vibe_acp_allowance_exhausted", retryable: false });
  });

  test("sendBudget denial withholds D12 failover cleanly without spawning backup profile", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    const fake = createProfileAwareFakeVibe(roots[0]!, MULTI_PROFILE_AGENT);
    const events: AdapterEvent[] = [];
    const withheld: string[] = [];
    const budget = createRequestExecutionBudget({
      ...CODEX_TEXT_GUARDED_BUDGET_POLICY,
      maxTotalModelSends: 1,
      baseSendAllowance: 1,
      finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0,
      maxTargetTransitions: 0,
    });

    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );

    await adapter.runTurn!(
      parsedRequest(),
      {
        headers: new Headers(),
        translatorBudget: createTestTranslatorBudget(),
        sendBudget: budget,
        onRecoveryWithheld: info => withheld.push(info.reason),
      } as IncomingMeta,
      event => events.push(event),
    );

    expect(withheld).toEqual(["rotation-send-budget"]);
    expect(fake.records()).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 429, code: "vibe_acp_allowance_exhausted", retryable: false });
  });

  test("tool_call update followed by 429 NEVER replays turn on another profile (P1 #2), and missing pinned profile fails closed (P1 #8)", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    const toolThen429Agent = `
import { appendFileSync } from "node:fs";
if (process.env.VIBE_FAKE_RECORD) appendFileSync(process.env.VIBE_FAKE_RECORD, JSON.stringify({ vibeHome: process.env.VIBE_HOME || "default" }) + "\\n");
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (frame.method === "session/new") write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-tool" } });
    else if (frame.method === "session/prompt") {
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-tool", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read_file" } } });
      write({ jsonrpc: "2.0", id: frame.id, error: { code: -31001, message: "budget denied" } });
    }
  }
});
`;
    const fake = createProfileAwareFakeVibe(roots[0]!, toolThen429Agent);
    const events: AdapterEvent[] = [];
    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );
    await adapter.runTurn!(parsedRequest(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => events.push(e));
    expect(fake.records()).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 429, code: "vibe_acp_allowance_exhausted", retryable: false });

    // Missing pinned profile fails closed with vibe_acp_unavailable instead of silently running default
    const missingPinEvents: AdapterEvent[] = [];
    const pinnedAdapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        poolStrategy: "pinned",
        pinnedProfile: "deleted-profile",
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );
    await pinnedAdapter.runTurn!(parsedRequest(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => missingPinEvents.push(e));
    expect(missingPinEvents).toHaveLength(1);
    expect(missingPinEvents[0]).toMatchObject({ type: "error", status: 503, code: "vibe_acp_unavailable", retryable: false });
  });

  test("_session/retrying rate_limited triggers D12 zero-output failover across signed-in profiles, and lets Vibe recover when no usable sibling exists", async () => {
    const p2 = await createVibeProfile({ root: profileRoot, configDir });
    seedSignedIn(p2.profileDir);
    const retryingAgent = `
import { appendFileSync } from "node:fs";
const vibeHome = process.env.VIBE_HOME || "default";
if (process.env.VIBE_FAKE_RECORD) {
  appendFileSync(process.env.VIBE_FAKE_RECORD, JSON.stringify({ vibeHome }) + "\\n");
}
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") {
      write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (frame.method === "session/new") {
      write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-retry" } });
    } else if (frame.method === "session/prompt") {
      if (vibeHome === "default") {
        write({ jsonrpc: "2.0", method: "_session/retrying", params: { sessionId: "s-retry", category: "rate_limited", detail: "429 backing off" } });
      } else {
        write({ jsonrpc: "2.0", method: "_session/retrying", params: { sessionId: "s-retry", category: "server_error", detail: "transient 502" } });
        write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-retry", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered-on-backup" } } } });
        write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
`;
    const fake = createProfileAwareFakeVibe(roots[0]!, retryingAgent);
    const events: AdapterEvent[] = [];
    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );

    await adapter.runTurn!(
      parsedRequest(),
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
      event => events.push(event),
    );

    expect(events).toEqual([
      { type: "text_delta", text: "recovered-on-backup" },
      { type: "done" },
    ]);
    expect(fake.records().map(r => r.vibeHome)).toEqual(["default", p2.profileDir]);
    expect(getVibeProfileCooldownUntil("default", Date.now(), configDir)).not.toBeNull();

    // When the only sibling is already cooled, _session/retrying rate_limited must NOT cancel a recovering turn
    const recoveringAgent = `
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (frame.method === "session/new") write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-rec" } });
    else if (frame.method === "session/prompt") {
      write({ jsonrpc: "2.0", method: "_session/retrying", params: { sessionId: "s-rec", category: "rate_limited", detail: "brief 429" } });
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-rec", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "self-recovered" } } } });
      write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
    const recFake = createProfileAwareFakeVibe(roots[0]!, recoveringAgent);
    const recEvents: AdapterEvent[] = [];
    const recAdapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => recFake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );
    await recAdapter.runTurn!(parsedRequest(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => recEvents.push(e));
    expect(recEvents).toEqual([{ type: "text_delta", text: "self-recovered" }, { type: "done" }]);

    // P2 #5: Even with a usable sibling, if sendBudget has no alternate send left, _session/retrying
    // rate_limited must NOT cancel a recoverable turn!
    resetVibePoolRuntimeState(configDir);
    const tightBudget = createRequestExecutionBudget({
      ...CODEX_TEXT_GUARDED_BUDGET_POLICY,
      maxTotalModelSends: 1,
      baseSendAllowance: 1,
      finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0,
      maxTargetTransitions: 0,
    });
    const budgetRecEvents: AdapterEvent[] = [];
    await recAdapter.runTurn!(
      parsedRequest(),
      { headers: new Headers(), translatorBudget: createTestTranslatorBudget(), sendBudget: tightBudget },
      e => budgetRecEvents.push(e),
    );
    expect(budgetRecEvents).toEqual([{ type: "text_delta", text: "self-recovered" }, { type: "done" }]);
  });

  test("P2 #6: a selected but signed-out profile NEVER enters round-robin automatic rotation", async () => {
    const unsigned = await createVibeProfile({ label: "unsigned", root: profileRoot, configDir });
    vibeProfileStore.selectProfile(unsigned.name, configDir, profileRoot, false);
    const simpleAgent = `
import { appendFileSync } from "node:fs";
const vibeHome = process.env.VIBE_HOME || "default";
if (process.env.VIBE_FAKE_RECORD) appendFileSync(process.env.VIBE_FAKE_RECORD, JSON.stringify({ vibeHome }) + "\\n");
const write = (f: unknown) => process.stdout.write(JSON.stringify(f) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const frame = JSON.parse(buf.slice(0, idx));
    buf = buf.slice(idx + 1);
    if (frame.method === "initialize") write({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (frame.method === "session/new") write({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s-rr" } });
    else if (frame.method === "session/prompt") {
      write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-rr", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + vibeHome } } } });
      write({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
    }
  }
});
`;
    const fake = createProfileAwareFakeVibe(roots[0]!, simpleAgent);
    const adapter = createVibeAcpAdapter(
      { adapter: "vibe-acp", baseUrl: "" },
      {
        resolveBinary: () => fake.wrapper,
        hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/home/tester" },
        configDir,
        profileRoot,
        poolStrategy: "round-robin",
        createWorkspace: () => createVibeTurnWorkspace(configDir),
      },
    );
    const e1: AdapterEvent[] = [];
    const e2: AdapterEvent[] = [];
    await adapter.runTurn!(parsedRequest(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => e1.push(e));
    await adapter.runTurn!(parsedRequest(), { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => e2.push(e));
    expect(fake.records().map(r => r.vibeHome)).toEqual(["default", "default"]);
    expect(e1.at(-1)).toEqual({ type: "done" });
    expect(e2.at(-1)).toEqual({ type: "done" });
  });
});

describe("Mistral Vibe unified quota projection, circuit states & lazy management routes", () => {
  test("projects Vibe profiles + 429 windows into /api/unified-quotas and circuit-breaker states", async () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    recordVibeProfileIdentity("default", "alice@mistral.test", configDir, now);
    recordVibeProfile429("default", { now, cooldownMs: 180_000, configDir });

    const config = {
      port: 10100,
      hostname: "127.0.0.1",
      defaultProvider: "mistral-vibe-acp",
      providers: {
        "mistral-vibe-acp": {
          adapter: "vibe-acp",
          baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
          authMode: "key",
          keyOptional: true,
        },
      },
    } as OcxConfig;

    const snapshot = await projectUnifiedQuotas(config, { now: () => now, requestLogs: [] });
    const vibe = snapshot.providers.find(p => p.provider === "mistral-vibe-acp");
    const disclosed = await projectUnifiedQuotas({ ...config, privacy: { maskEmails: false } }, { now: () => now, requestLogs: [] });
    expect(disclosed.providers.find(p => p.provider === "mistral-vibe-acp")?.accounts[0]?.label).toBe("alice@mistral.test");
    expect(vibe).toBeDefined();
    expect(vibe?.observed).toBe(true);
    expect(vibe?.circuitState).toBe("open");
    expect(vibe?.accounts.find(a => a.accountId === "default")?.circuitState).toBe("open");
    expect(vibe?.accounts.find(a => a.accountId === "default")).toMatchObject({
      accountId: "default",
      label: "a***e@mistral.test",
      active: true,
      windows: [{ label: "Vibe allowance", usedPercent: 100, remainingPercent: 0, resetAt: now + 180_000, rejected: true }],
    });

    const circuit = collectProviderCircuitStates(config, "mistral-vibe-acp", "vibe-acp", now);
    expect(circuit.accountCircuitStates.default).toBe("open");
    // Routing health surfaces cooldown when all usable profiles are cooled
    expect(nonCodexLivePoolHealthEvidence(config, "mistral-vibe-acp", now)).toEqual({
      cooldownUntilMs: now + 180_000,
    });

    expect(clearVibeProfileCooldown("default", configDir)).toBe(true);
    expect(nonCodexLivePoolHealthEvidence(config, "mistral-vibe-acp", now)).toBeUndefined();

    // needs_login surfaces on account row, and expires cleanly after SIGN_IN_VERDICT_TTL_MS across
    // quota projection, circuit states, and routing health (P2 #4)
    recordVibeProfileAuthRequired("default", { now, configDir });
    const afterAuth = await projectUnifiedQuotas(config, { now: () => now, requestLogs: [] });
    expect(afterAuth.providers.find(p => p.provider === "mistral-vibe-acp")?.accounts.find(a => a.accountId === "default")?.needsReauth).toBe(true);
    expect(collectProviderCircuitStates(config, "mistral-vibe-acp", "vibe-acp", now).accountCircuitStates.default).toBeUndefined();

    const expiredAt = now + SIGN_IN_VERDICT_TTL_MS;
    const afterExpiry = await projectUnifiedQuotas(config, { now: () => expiredAt, requestLogs: [] });
    expect(afterExpiry.providers.find(p => p.provider === "mistral-vibe-acp")?.accounts.find(a => a.accountId === "default")?.needsReauth).toBe(false);
    expect(collectProviderCircuitStates(config, "mistral-vibe-acp", "vibe-acp", expiredAt).accountCircuitStates.default).toBe("closed");

    // P2 #4: An unsigned-in named profile must NOT hide a cooldown covering every signed-in profile
    const tempHome = mkdtempSync(join(tmpdir(), "ocx-vibe-eligibility-home-"));
    roots.push(tempHome);
    const prevEnvHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = process.env.USERPROFILE = tempHome;
    try {
      expect(process.env.USERPROFILE).toBe(tempHome);
      const unsignedBystander = await createVibeProfile({ label: "unsigned-bystander", configDir });
      vibeProfileStore.selectProfile(unsignedBystander.name, configDir, undefined, false);
      recordVibeProfile429("default", { now: expiredAt, cooldownMs: 180_000, configDir });
      expect(collectProviderCircuitStates(config, "mistral-vibe-acp", "vibe-acp", expiredAt)).toEqual({
        circuitState: "open",
        accountCircuitStates: { default: "open" },
      });
      expect(nonCodexLivePoolHealthEvidence(config, "mistral-vibe-acp", expiredAt)).toEqual({
        cooldownUntilMs: expiredAt + 180_000,
      });
      const allCooledSnapshot = await projectUnifiedQuotas(config, { now: () => expiredAt, requestLogs: [] });
      expect(allCooledSnapshot.providers.find(p => p.provider === "mistral-vibe-acp")?.windows).toMatchObject([
        { label: "Vibe allowance", usedPercent: 100, remainingPercent: 0, resetAt: expiredAt + 180_000, rejected: true },
      ]);
    } finally {
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevEnvHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevEnvHome;
    }
  });

  test("lazy /api/vibe-acp/accounts and /api/vibe-acp/settings enforce loopback boundary and manage profiles/settings", async () => {
    const config = {
      port: 10100,
      hostname: "127.0.0.1",
      defaultProvider: "mistral-vibe-acp",
      providers: {
        "mistral-vibe-acp": {
          adapter: "vibe-acp",
          baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
        },
      },
    } as OcxConfig;

    const makeCtx = (method: string, path: string, body?: unknown, trustedLoopback = true): ManagementContext => {
      const url = new URL(`http://127.0.0.1:10100${path}`);
      const req = new Request(url, {
        method,
        headers: { Host: url.host, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return {
        req,
        url,
        config,
        deps: {},
        version: "0.0.0",
        principal: "admin-token",
        trustedLoopbackIngress: trustedLoopback,
        guiSessionIssuance: null,
        convergeCodexCatalog: async () => ({ status: "ok" } as never),
        syncClaudeAgentDefsBestEffort: async () => {},
      };
    };

    // Remote caller refused
    const denied = await handleVibeAcpManagement(makeCtx("GET", "/api/vibe-acp/accounts", undefined, false), { configDir, root: profileRoot });
    expect(denied?.status).toBe(403);

    // D18 blank label add -> account-2 + explicit named-profile sign-in command
    const added = await handleVibeAcpManagement(makeCtx("POST", "/api/vibe-acp/accounts", { action: "add" }), { configDir, root: profileRoot });
    expect(added?.status).toBe(201);
    const addedJson = await added!.json() as {
      created: { name: string; autoAssigned: boolean; signInCommand: string };
      names: string[];
      accounts: Array<{ name: string; signInCommand?: string }>;
    };
    expect(addedJson.created).toMatchObject({ name: "account-2", autoAssigned: true });
    expect(addedJson.created.signInCommand).toContain("VIBE_TEST_DISABLE_KEYRING");
    expect(addedJson.accounts.find(a => a.name === "account-2")?.signInCommand).toBe(addedJson.created.signInCommand);
    expect(addedJson.names).toEqual(["default", "account-2"]);

    recordVibeProfileIdentity("default", "alice@example.test", configDir);
    const accounts = () => handleVibeAcpManagement(makeCtx("GET", "/api/vibe-acp/accounts"), { configDir, root: profileRoot });
    expect(await (await accounts())!.text()).not.toContain("alice@example.test");
    config.privacy = { maskEmails: false };
    expect(await (await accounts())!.text()).toContain("alice@example.test");

    // Label update + use + clear-cooldown
    const labeled = await handleVibeAcpManagement(makeCtx("POST", "/api/vibe-acp/accounts", { action: "label", name: "account-2", label: "Team Vibe" }), { configDir, root: profileRoot });
    expect(labeled?.status).toBe(200);
    expect((await labeled!.json() as { accounts: Array<{ name: string; label: string }> }).accounts.find(a => a.name === "account-2")?.label).toBe("Team Vibe");

    const used = await handleVibeAcpManagement(makeCtx("POST", "/api/vibe-acp/accounts", { action: "use", name: "account-2" }), { configDir, root: profileRoot });
    expect(used?.status).toBe(200);
    expect((await used!.json() as { selected: string }).selected).toBe("account-2");
    // P1 #7: `use` immediately updates the sticky cursor so next turn uses account-2
    expect(getVibePoolCursors(configDir).stickyAccountId).toBe("account-2");

    // Settings PUT/GET for D7 + poolStrategy + pinnedProfile
    const put = await handleVibeAcpManagement(
      makeCtx("PUT", "/api/vibe-acp/settings", { restrictToLocalInteractive: true, poolStrategy: "pinned", pinnedProfile: "account-2" }),
      { configDir, root: profileRoot },
    );
    expect(put?.status).toBe(200);
    expect(await put!.json()).toMatchObject({
      settings: { restrictToLocalInteractive: true, poolStrategy: "pinned", pinnedProfile: "account-2" },
    });

    // Invalid strategy returns 400
    const bad = await handleVibeAcpManagement(makeCtx("PUT", "/api/vibe-acp/settings", { poolStrategy: "invalid" }), { configDir, root: profileRoot });
    expect(bad?.status).toBe(400);

    // An invalid selection makes the shared store fail before its atomic rename.
    recordVibeProfile429("account-2", { configDir });
    const selection = join(configDir, "vibe-acp-selected-account");
    writeFileSync(selection, "invalid selection");
    const failed = await handleVibeAcpManagement(makeCtx("POST", "/api/vibe-acp/accounts", { action: "remove", name: "account-2" }), { configDir, root: profileRoot });
    expect(failed?.status).toBe(500);
    expect(existsSync(join(profileRoot, "account-2"))).toBe(true);
    expect(readVibeAcpSettings(configDir).pinnedProfile).toBe("account-2");
    expect(getVibeProfileCooldownUntil("account-2", Date.now(), configDir)).toBeGreaterThan(Date.now());
    expect(readVibeProfilesMeta(configDir)["account-2"]?.displayLabel).toBe("Team Vibe");
    writeFileSync(selection, "account-2");

    // Removing pinned profile resets pinnedProfile AND poolStrategy back to sticky-cache (P1 #8)
    const removed = await handleVibeAcpManagement(makeCtx("POST", "/api/vibe-acp/accounts", { action: "remove", name: "account-2" }), { configDir, root: profileRoot });
    expect(removed?.status).toBe(200);
    expect(readVibeAcpSettings(configDir)).toMatchObject({ poolStrategy: "sticky-cache" });
    expect(readVibeAcpSettings(configDir).pinnedProfile).toBeUndefined();

    // Live dispatch through handleManagementAPI works lazily
    const url = new URL("http://127.0.0.1:10100/api/vibe-acp/settings");
    const req = new Request(url, { method: "GET", headers: { Host: url.host } });
    const liveRes = await handleManagementAPI(req, url, config, {}, "admin-token", undefined, { trustedLoopback: true });
    expect(liveRes?.status).toBe(200);
    expect(liveRes?.headers.get("cache-control")).toBe("no-store");
  });
});
