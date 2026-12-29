import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  clearClaudeProfileHealth,
  getClaudeProfileRuntimeHealth,
  isClaudeProfileCooledDown,
  noteClaudeProfileTurnSucceeded,
  recordClaudeProfileFailure,
  resetClaudeAccountPoolStateForTests,
  selectClaudeCliCandidateProfiles,
} from "../../src/adapters/claude-cli/account-pool";
import {
  createClaudeCliProfile,
  listClaudeCliProfiles,
  readClaudeCliSettings,
  readLiveClaudeAccountKey,
  removeClaudeCliProfile,
  resolveClaudeCliProfile,
  selectClaudeCliProfile,
  updateClaudeCliSettings,
  type ClaudeCliAccountProfile,
  type ClaudeCliProfileStoreOptions,
} from "../../src/adapters/claude-cli/account-profiles";
import { createClaudeCliAdapter, withClaudeLoginHint, type ClaudeCliAdapterDeps } from "../../src/adapters/claude-cli/adapter";
import { setClaudeDelegationEnvStateForTests } from "../../src/adapters/claude-cli/delegation";
import { claudeLoginCommand } from "../../src/adapters/claude-cli/login-command";
import { claudeConfigDirKeychainService, type KeychainDeleteOutcome } from "../../src/adapters/claude-cli/named-keychain";
import { computeCanonicalClaudeIdentityKey } from "../../src/adapters/claude-cli/profile-identity";
import { acquireClaudeProfileLease, ClaudeProfileInUseError, trackClaudeProfileProcess } from "../../src/adapters/claude-cli/profile-leases";
import { CLAUDE_CLI_PROFILE } from "../../src/adapters/claude-cli/profiles";
import { parseClaudeRateLimitEvent, probeClaudeProfileQuota, recordClaudeProfileRateLimitObservation } from "../../src/adapters/claude-cli/quota-probe";
import { clearClaudeCliSessionsForTests, keepClaudeSession } from "../../src/adapters/claude-cli/session-pool";
import {
  claudeToolCallOwnerPath,
  lookupClaudeToolCallOwner,
  persistClaudeToolCallOwners,
  rememberClaudeToolCallOwner,
  resetClaudeToolCallOwnersForTests,
  TOOL_CALL_OWNER_TTL_MS,
} from "../../src/adapters/claude-cli/tool-call-owners";
import { checkClaudeUsageAdmission, claudeUsagePreflight, recordClaudeUsageRefusal, setClaudeIdentityForTests } from "../../src/adapters/claude-cli/usage-admission";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import {
  claudeProfileUsageStatePath,
  clearClaudeProfileUsageMemoryForTests,
  peekClaudeProfileUsageObservation,
  recordClaudeSignedInIdentity,
  saveClaudeProfileUsageSnapshot,
} from "../../src/providers/claude-cli-usage-state";
import { handleClaudeCliAccounts, type ClaudeCliAccountRoutesDeps } from "../../src/server/management/claude-cli-account-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOUR = 3_600_000;
const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5";

let workDir: string;
let configDir: string;
let profileStatePath: string;
let store: ClaudeCliProfileStoreOptions;

function resetProcessState(): void {
  resetClaudeAccountPoolStateForTests();
  resetClaudeToolCallOwnersForTests();
  clearClaudeProfileUsageMemoryForTests();
}

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ocx-claude-safety-"));
  configDir = join(workDir, "ocx-home");
  profileStatePath = join(configDir, "claude-cli-profile-quotas.json");
  const defaultClaudeHome = join(workDir, "default-claude");
  for (const dir of [configDir, defaultClaudeHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  store = { configDir, defaultClaudeHome };
  resetProcessState();
  setClaudeDelegationEnvStateForTests();
});

afterEach(async () => {
  await clearClaudeCliSessionsForTests();
  resetProcessState();
  setClaudeDelegationEnvStateForTests();
  setClaudeIdentityForTests();
  removeTreeWithRetry(workDir);
});

function signIn(profile: ClaudeCliAccountProfile, account: string): ClaudeCliAccountProfile {
  const dir = profile.configDir!;
  writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: account, emailAddress: account + "@example.com" } }), { mode: 0o600 });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: account + "-access", refreshToken: account + "-refresh", expiresAt: Date.now() + HOUR },
  }), { mode: 0o600 });
  return resolveClaudeCliProfile(profile.name, store)!;
}

const accountKey = (account: string): string => computeCanonicalClaudeIdentityKey(account)!;

type Frame = Record<string, unknown>;

const textTurn: Frame[] = [
  { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
  { type: "assistant", message: { id: "msg", content: [{ type: "text", text: "ok" }] } },
  { type: "result", subtype: "success", is_error: false, result: "ok" },
];

const toolTurn = (id: string): Frame[] => [
  { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
  { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__opencodex__ping" } } },
  { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } },
  { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
  { type: "stream_event", event: { type: "message_stop" } },
];

const limitTurn = (message: string): Frame[] => [{ type: "result", subtype: "error", is_error: true, result: message }];

function fakeChild(frames: Frame[]): ChildProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: 42424, exitCode: null as number | null, kill: () => true });
  stdin.on("finish", () => {
    for (const frame of frames) stdout.write(JSON.stringify(frame) + "\n");
    stdout.end();
    stderr.end();
    child.exitCode = 0;
    queueMicrotask(() => {
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
  });
  return child as unknown as ChildProcess;
}

const tools = [{ name: "ping", description: "Ping", parameters: { type: "object", properties: {} } }];

function userTurn(modelId = SONNET): OcxParsedRequest {
  return { modelId, context: { messages: [{ role: "user", content: "Ping", timestamp: 1 }], tools }, options: {} } as unknown as OcxParsedRequest;
}

function toolResultTurn(id: string): OcxParsedRequest {
  return {
    modelId: SONNET,
    context: {
      messages: [
        { role: "user", content: "Ping", timestamp: 1 },
        { role: "assistant", content: [{ type: "toolCall", id, name: "ping", arguments: {} }], timestamp: 2 },
        { role: "toolResult", toolCallId: id, toolName: "ping", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
      ],
      tools,
    },
    options: {},
  } as unknown as OcxParsedRequest;
}

/** An adapter over the real profile store that records which profile directory each CLI ran in. */
function harness(script: (dir: string | undefined, run: number) => Frame[], deps: Partial<ClaudeCliAdapterDeps> = {}) {
  const ran: Array<string | undefined> = [];
  const adapter = createClaudeCliAdapter({ adapter: "claude-cli", baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl } as OcxProviderConfig, {
    configDir,
    profileStatePath,
    usageAdmission: async () => ({ state: "available", checkedAt: Date.now() }),
    which: () => "/usr/local/bin/claude",
    spawn: (_cmd, _args, options) => {
      ran.push(options?.env?.CLAUDE_CONFIG_DIR);
      return fakeChild(script(options?.env?.CLAUDE_CONFIG_DIR, ran.length));
    },
    ...deps,
  });
  const turn = async (parsed: OcxParsedRequest): Promise<AdapterEvent[]> => {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTranslatorBudget() }, event => events.push(event));
    return events;
  };
  return { ran, turn };
}

/** The directory the CLI gets for the default sign-in: whatever this process inherited. */
const defaultDir = (): string | undefined => process.env.CLAUDE_CONFIG_DIR;

const errorOf = (events: AdapterEvent[]) => events.find(e => e.type === "error") as Extract<AdapterEvent, { type: "error" }> | undefined;

describe("a tool result stays with the account that issued the call", () => {
  test("a successful quota refresh does not release an outstanding call", async () => {
    const p2 = signIn(await createClaudeCliProfile({}, store), "acct-2");
    signIn(await createClaudeCliProfile({}, store), "acct-3");
    noteClaudeProfileTurnSucceeded(p2.name);
    const { ran, turn } = harness((_dir, run) => run === 1 ? toolTurn("tc_refresh") : textTurn, { strategy: "sticky-cache" });
    await turn(userTurn());

    const probed = await probeClaudeProfileQuota(p2, {
      configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => ({ fiveHourPercent: 10, updatedAt: Date.now() }),
    });
    expect(probed.status).toBe("ok");
    const refreshed = await handleClaudeCliAccounts(ctx("POST", "/api/claude-cli/accounts/refresh-quota", { name: p2.name }), {
      storeOptions: store, profileStatePath, probeProfile: async () => probed,
    });
    expect(refreshed.status).toBe(200);

    noteClaudeProfileTurnSucceeded("account-3");
    await turn(toolResultTurn("tc_refresh"));
    expect(ran).toEqual([p2.configDir, p2.configDir]);
  });

  test("the issuing account is still known after a proxy restart", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    await createClaudeCliProfile({}, store);
    noteClaudeProfileTurnSucceeded(p2.name);
    const { ran, turn } = harness((_dir, run) => run === 1 ? toolTurn("tc_restart") : textTurn, { strategy: "sticky-cache" });
    await turn(userTurn());

    resetProcessState();
    noteClaudeProfileTurnSucceeded("account-3");
    await turn(toolResultTurn("tc_restart"));
    expect(ran).toEqual([p2.configDir, p2.configDir]);
  });

  test("the record on disk holds neither the call id nor the profile path", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    const path = claudeToolCallOwnerPath(configDir);
    rememberClaudeToolCallOwner("tc_private", p2, { path });
    persistClaudeToolCallOwners(path);
    const saved = await Bun.file(path).text();
    expect(saved).toContain(p2.name);
    expect(saved).not.toContain("tc_private");
    expect(saved).not.toContain(configDir);
  });

  test("a record outlives a long-running tool and ends with its lifetime", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    const path = claudeToolCallOwnerPath(configDir);
    rememberClaudeToolCallOwner("tc_ttl", p2, { path, now: 1_000 });
    expect(lookupClaudeToolCallOwner(["tc_ttl"], { path, now: 1_000 + 12 * HOUR })?.profileName).toBe(p2.name);
    expect(lookupClaudeToolCallOwner(["tc_ttl"], { path, now: 1_000 + TOOL_CALL_OWNER_TTL_MS })).toBeUndefined();
  });

  test.each(["removed", "removed and created again"])("the turn is refused when the issuing profile was %s", async change => {
    const p2 = await createClaudeCliProfile({}, store);
    await createClaudeCliProfile({}, store);
    noteClaudeProfileTurnSucceeded(p2.name);
    const { ran, turn } = harness((_dir, run) => run === 1 ? toolTurn("tc_gone") : textTurn, { strategy: "sticky-cache" });
    await turn(userTurn());
    await removeClaudeCliProfile(p2.name, store);
    if (change !== "removed") expect((await createClaudeCliProfile({}, store)).name).toBe(p2.name);

    const error = errorOf(await turn(toolResultTurn("tc_gone")));
    expect(error).toMatchObject({ status: 409, code: "claude_cli_account_unavailable", retryable: false });
    expect(ran).toHaveLength(1);
  });

  test("a call from another provider is answered, without failover", async () => {
    await createClaudeCliProfile({}, store);
    const { ran, turn } = harness(() => limitTurn("You've hit your 5-hour limit · resets 3pm (UTC)"), { strategy: "sticky-cache" });
    const error = errorOf(await turn(toolResultTurn("call_from_elsewhere")));
    expect(error?.status).toBe(429);
    expect(ran).toHaveLength(1);
  });

  test("the pinned strategy never falls back to the default sign-in", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(p2.name, store);
    renameSync(p2.configDir!, join(workDir, "moved-away"));
    const { ran, turn } = harness(() => textTurn, { strategy: "pinned" });
    expect(errorOf(await turn(userTurn()))).toMatchObject({ status: 409, code: "claude_cli_account_unavailable" });
    expect(ran).toEqual([]);

    // An unpinned pool has other accounts to use, so the same missing selection is not an error.
    expect(selectClaudeCliCandidateProfiles({ ...store, strategy: "sticky-cache" }).candidates.map(p => p.name)).toEqual(["default"]);
  });
});

describe("cooldowns follow the signed-in account", () => {
  test("a profile signed in to another account is eligible again", async () => {
    const created = await createClaudeCliProfile({}, store);
    const before = signIn(created, "acct-old");
    const now = Date.now();
    recordClaudeProfileFailure(before.name, "quota", { now, resetAt: now + 100 * HOUR, identityKey: before.accountKey, profileStatePath });
    const pool = () => selectClaudeCliCandidateProfiles({ ...store, profileStatePath, strategy: "round-robin", advanceCursor: false })
      .candidates.map(p => p.name);
    expect(pool()).toEqual(["default"]);

    // The same account on the same profile stays excluded.
    signIn(created, "acct-old");
    expect(pool()).toEqual(["default"]);

    signIn(created, "acct-new");
    expect(pool()).toEqual(["default", before.name]);
  });

  test("a cooldown stays in force while the sign-in cannot be read", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
    const now = Date.now();
    recordClaudeProfileFailure(profile.name, "quota", { now, resetAt: now + HOUR, identityKey: profile.accountKey, profileStatePath });
    expect(isClaudeProfileCooledDown(profile.name, now, profileStatePath, SONNET, undefined)).toBe(true);
  });
});

describe("an account that only its credentials identify", () => {
  function signInWithoutUuid(profile: ClaudeCliAccountProfile, account: string): void {
    signIn(profile, account);
    writeFileSync(join(profile.configDir!, ".claude.json"), "{}", { mode: 0o600 });
  }

  test("leaves its cooldown behind when a named profile switches accounts", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    signInWithoutUuid(p2, "acct-old");
    selectClaudeCliProfile(p2.name, store);
    const { ran, turn } = harness(dir => dir === p2.configDir && ran.length === 1
      ? limitTurn("You've hit your 5-hour limit · resets 3pm (UTC)") : textTurn, { strategy: "sticky-cache" });
    await turn(userTurn());
    expect(ran).toEqual([p2.configDir, defaultDir()]);

    signInWithoutUuid(p2, "acct-new");
    expect(selectClaudeCliCandidateProfiles({ ...store, profileStatePath, strategy: "round-robin" }).candidates.map(p => p.name))
      .toContain(p2.name);
  });

  test("leaves its cooldown behind when the default sign-in switches accounts", async () => {
    await createClaudeCliProfile({}, store);
    const first = { key: accountKey("acct-old"), access: "t" };
    const second = { key: accountKey("acct-new"), access: "t" };
    setClaudeIdentityForTests(() => first);
    const { ran, turn } = harness((_dir, run) => run === 1
      ? limitTurn("You've hit your 5-hour limit · resets 3pm (UTC)") : textTurn, { strategy: "round-robin" });
    await turn(userTurn());
    expect(ran).toHaveLength(2);
    ran.length = 0;

    setClaudeIdentityForTests(() => first);
    await turn(userTurn());
    await turn(userTurn());
    expect(ran).not.toContain(defaultDir());

    setClaudeIdentityForTests(() => second);
    await turn(userTurn());
    await turn(userTurn());
    expect(ran).toContain(defaultDir());
  });
});

test("a limit seen while the sign-in was unreadable does not block the account read later", async () => {
  await createClaudeCliProfile({}, store);
  setClaudeIdentityForTests(() => null);
  const { ran, turn } = harness(dir => dir === defaultDir() ? [
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((Date.now() + 50 * HOUR) / 1000) } },
    ...limitTurn("You've hit your weekly limit"),
  ] : textTurn, { strategy: "sticky-cache" });
  await turn(userTurn());
  expect(ran).toHaveLength(2);
  const pool = (key?: string) => isClaudeProfileCooledDown("default", Date.now(), profileStatePath, SONNET, key);
  expect(pool()).toBe(true);
  expect(pool(accountKey("acct-later"))).toBe(false);
});

test("a limit of an unknown account is not saved over a known account's reading", () => {
  const reading = { identity: accountKey("acct-1"), checkedAt: 1, quota: { fiveHourPercent: 3, updatedAt: 1 } };
  saveClaudeProfileUsageSnapshot(profileStatePath, "default", reading);
  const observation = parseClaudeRateLimitEvent({
    type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((Date.now() + HOUR) / 1000) },
  })!;
  recordClaudeProfileRateLimitObservation("default", undefined, observation, { profileStatePath });
  recordClaudeProfileFailure("default", "quota", { profileStatePath });
  expect(peekClaudeProfileUsageObservation("default", { statePath: profileStatePath })).toMatchObject(reading);
});

test("a token renewed during a turn costs one more refused launch, then the limit holds", async () => {
  const p2 = await createClaudeCliProfile({}, store);
  selectClaudeCliProfile(p2.name, store);
  const renew = (token: string): void => {
    signIn(p2, token);
    writeFileSync(join(p2.configDir!, ".claude.json"), "{}", { mode: 0o600 });
  };
  renew("token-1");
  const { ran, turn } = harness(dir => {
    if (dir !== p2.configDir) return textTurn;
    renew("token-2");
    return limitTurn("You've hit your 5-hour limit · resets 3pm (UTC)");
  }, { strategy: "sticky-cache" });
  await turn(userTurn());
  resetClaudeAccountPoolStateForTests();
  setClaudeIdentityForTests();
  await turn(userTurn());
  await turn(userTurn());
  expect(ran.filter(dir => dir === p2.configDir)).toHaveLength(2);
});

test.each(["default", "named"] as const)("a limit reported after the %s profile changed accounts is dropped", async kind => {
  const named = signIn(await createClaudeCliProfile({}, store), "acct-old");
  const name = kind === "default" ? "default" : named.name;
  if (kind === "named") selectClaudeCliProfile(name, store);
  const next = { key: accountKey("acct-new"), access: "t" };
  setClaudeIdentityForTests(() => ({ key: accountKey("acct-old"), access: "t" }));
  const reading = { identity: next.key, checkedAt: 1, quota: { fiveHourPercent: 3, updatedAt: 1 } };
  const { ran, turn } = harness((_dir, run) => {
    if (run > 1) return textTurn;
    if (kind === "named") signIn(named, "acct-new");
    setClaudeIdentityForTests(() => next);
    recordClaudeSignedInIdentity(next.key);
    saveClaudeProfileUsageSnapshot(profileStatePath, name, reading);
    return [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: Math.floor((Date.now() + 50 * HOUR) / 1000) } },
      ...limitTurn("You've hit your weekly limit · resets 3pm (UTC)"),
    ];
  }, { strategy: "sticky-cache" });
  expect((await turn(userTurn())).some(e => e.type === "done")).toBe(true);
  await Bun.sleep(5);
  expect(ran).toHaveLength(2);
  expect(peekClaudeProfileUsageObservation(name, { statePath: profileStatePath })).toMatchObject(reading);
  expect(isClaudeProfileCooledDown(name, Date.now(), profileStatePath, SONNET, next.key)).toBe(false);
});

test("a refusal is not saved for an account that signed in after the turn started", async () => {
  const profile = signIn(await createClaudeCliProfile({}, store), "acct-new");
  const deps = { profile, configDir, profileStatePath };
  await recordClaudeUsageRefusal("", { ...deps, dispatchedAccountKey: accountKey("acct-old") }, Date.now() + HOUR);
  expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })).toBeNull();
  await recordClaudeUsageRefusal("", { ...deps, dispatchedAccountKey: accountKey("acct-new") }, Date.now() + HOUR);
  expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })?.refusalUntil).toBeGreaterThan(Date.now());
});

describe("a limit reported for one model", () => {
  const quota = (claudeExtraUsage: "enabled" | "disabled") => ({ fiveHourPercent: 5, weeklyPercent: 5, updatedAt: Date.now(), claudeExtraUsage });

  test.each(["disabled", "enabled"] as const)("outlives a later usage reading (extra usage %s)", async extra => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
    let now = Date.now();
    const reset = now + 50 * HOUR;
    const deps = { profile, configDir, profileStatePath, now: () => now, probe: async () => quota(extra) };
    await recordClaudeUsageRefusal("", { ...deps, modelFamily: "opus" }, reset);

    // Past the cache window, a Sonnet launch reads usage again and replaces the measured windows.
    now += 5 * 60_000;
    expect((await checkClaudeUsageAdmission(SONNET, deps)).state).toBe("available");
    expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })?.quota?.customWindows).toBeUndefined();

    expect(await checkClaudeUsageAdmission(OPUS, deps)).toMatchObject({ state: "exhausted", scope: "model", modelFamily: "opus", resetAt: reset });
    expect(isClaudeProfileCooledDown(profile.name, now, profileStatePath, OPUS, profile.accountKey)).toBe(true);
    expect(isClaudeProfileCooledDown(profile.name, now, profileStatePath, SONNET, profile.accountKey)).toBe(false);

    now = reset + 1;
    expect((await checkClaudeUsageAdmission(OPUS, deps)).state).toBe("available");
  });

  test("outlives a manual quota refresh when it came from a rate limit event", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
    const reset = Math.floor((Date.now() + 50 * HOUR) / 1000) * 1000;
    const observation = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "seven_day_opus", resetsAt: reset / 1000 },
    })!;
    recordClaudeProfileRateLimitObservation(profile.name, profile.accountKey, observation, { profileStatePath });
    const probed = await probeClaudeProfileQuota(profile, { configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => quota("enabled") });
    expect(probed.status).toBe("ok");
    const health = getClaudeProfileRuntimeHealth(profile.name, Date.now(), profileStatePath, OPUS, profile.accountKey);
    expect(health.cooldownUntil).toBe(reset);
  });
});

test("a reset time inside the requested model id does not become an account cooldown", async () => {
  const p2 = await createClaudeCliProfile({}, store);
  noteClaudeProfileTurnSucceeded(p2.name);
  const clock = new Date(Date.now() + 20 * 24 * HOUR);
  const date = clock.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const modelId = "claude-sonnet-5 resets " + date + " (UTC)";
  const { ran, turn } = harness(
    dir => dir === p2.configDir ? limitTurn("You've reached your usage limit for " + modelId) : textTurn,
    { strategy: "sticky-cache" },
  );
  await turn(userTurn(modelId));
  expect(ran).toHaveLength(2);
  const until = peekClaudeProfileUsageObservation(p2.name, { statePath: profileStatePath })?.refusalUntil;
  expect(until).toBeLessThan(Date.now() + HOUR);
});

describe("removing a profile", () => {
  /** Keep an idle session whose CLI process ignores the release until `exit` is called. */
  function keepStubbornSession(profile: ClaudeCliAccountProfile): { releasing: Promise<void>; exit: () => void } {
    const child = Object.assign(new EventEmitter(), { pid: 4242 });
    trackClaudeProfileProcess(profile, child);
    const releasing = Promise.withResolvers<void>();
    keepClaudeSession({ key: "owner", signal: new AbortController().signal }, {
      sessionId: "session",
      fingerprint: { modelId: SONNET, effort: "", thinkingKey: "", systemKey: "", toolsKey: "", envKey: "", profileName: profile.name },
      expectedHashes: [],
      workspace: { dir: join(workDir, "ws"), promptFile: "p", remove: async () => {} },
      live: {
        isAlive: () => true,
        supportsInterruptCancelQueued: () => false,
        release: async () => {
          releasing.resolve();
          throw new Error("still running");
        },
        whenClosed: () => new Promise(() => {}),
      },
    });
    return { releasing: releasing.promise, exit: () => { child.emit("close"); } };
  }

  test("waits for a CLI process that outlives its release", async () => {
    const profile = await createClaudeCliProfile({}, store);
    const session = keepStubbornSession(profile);
    const removal = removeClaudeCliProfile(profile.name, store);
    await session.releasing;
    await Bun.sleep(5);
    expect(existsSync(profile.configDir!)).toBe(true);
    session.exit();
    await removal;
    expect(existsSync(profile.configDir!)).toBe(false);
  });

  test("is refused while a process will not close, and leaves the profile usable", async () => {
    const profile = await createClaudeCliProfile({}, store);
    const session = keepStubbornSession(profile);
    await expect(removeClaudeCliProfile(profile.name, { ...store, retireTimeoutMs: 20 })).rejects.toBeInstanceOf(ClaudeProfileInUseError);
    expect(listClaudeCliProfiles(store).map(p => p.name)).toEqual(["default", profile.name]);
    {
      using lease = acquireClaudeProfileLease(profile);
      expect(lease).toBeDefined();
    }
    session.exit();
    await removeClaudeCliProfile(profile.name, store);
  });

  test("waits for the killed process of a turn that has already ended", async () => {
    const profile = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(profile.name, store);
    let child: ChildProcess | undefined;
    const { turn } = harness(() => [], {
      strategy: "pinned", reapTimeoutMs: 1, killGraceMs: 1,
      spawn: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 42424, exitCode: null, kill: () => true }) as unknown as ChildProcess;
        stdin.on("finish", () => { for (const frame of textTurn) stdout.write(JSON.stringify(frame) + "\n"); });
        return child;
      },
    });
    await turn(userTurn());
    await expect(removeClaudeCliProfile(profile.name, { ...store, retireTimeoutMs: 20 })).rejects.toBeInstanceOf(ClaudeProfileInUseError);
    expect(existsSync(profile.configDir!)).toBe(true);
    child!.emit("close", null, "SIGKILL");
    await removeClaudeCliProfile(profile.name, store);
    expect(existsSync(profile.configDir!)).toBe(false);
  });

  test("does not hand a pinned pool to the default sign-in", async () => {
    const profile = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(profile.name, store);
    updateClaudeCliSettings({ strategy: "pinned" }, configDir);
    const deps = { storeOptions: store, profileStatePath };
    const refused = await handleClaudeCliAccounts(ctx("DELETE", "/api/claude-cli/accounts?name=" + profile.name), deps);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "profile_pinned" });
    expect(readClaudeCliSettings(configDir).selected).toBe(profile.name);

    selectClaudeCliProfile("default", store);
    expect((await handleClaudeCliAccounts(ctx("DELETE", "/api/claude-cli/accounts?name=" + profile.name), deps)).status).toBe(200);
  });

  test("refuses to pin the pool to a profile whose Keychain item is being deleted", async () => {
    const profile = await createClaudeCliProfile({}, store);
    const deletion = Promise.withResolvers<KeychainDeleteOutcome>();
    const started = Promise.withResolvers<void>();
    const removal = removeClaudeCliProfile(profile.name, {
      ...store,
      platform: "darwin",
      deleteKeychainService: () => { started.resolve(); return deletion.promise; },
    });
    await started.promise;
    const post = (body: Frame) => handleClaudeCliAccounts(ctx("POST", "/api/claude-cli/accounts", body), { storeOptions: store, profileStatePath });

    expect((await post({ action: "select", name: profile.name })).status).toBe(200);
    const pin = await post({ action: "settings", strategy: "pinned" });
    expect([pin.status, (await pin.json() as { error: string }).error]).toEqual([409, "profile_in_use"]);

    selectClaudeCliProfile("default", store);
    updateClaudeCliSettings({ strategy: "pinned" }, configDir);
    const select = await post({ action: "select", name: profile.name });
    expect([select.status, (await select.json() as { error: string }).error]).toEqual([409, "profile_in_use"]);

    deletion.resolve("absent");
    await removal;
    expect(readClaudeCliSettings(configDir)).toMatchObject({ selected: "default", strategy: "pinned" });
  });

  test("keeps a profile that CLAUDE_CONFIG_DIR names, also as a relative path", async () => {
    const profile = await createClaudeCliProfile({}, store);
    const inherited = process.env.CLAUDE_CONFIG_DIR;
    try {
      for (const dir of [profile.configDir!, relative(process.cwd(), profile.configDir!)]) {
        process.env.CLAUDE_CONFIG_DIR = dir;
        await expect(removeClaudeCliProfile(profile.name, { configDir })).rejects.toThrow(/isolated/);
        expect(existsSync(profile.configDir!)).toBe(true);
      }
    } finally {
      if (inherited === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = inherited;
    }
    await removeClaudeCliProfile(profile.name, store);
    expect(existsSync(profile.configDir!)).toBe(false);
  });

  test("clears its settings when the whole profiles folder is gone", async () => {
    const profile = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(profile.name, store);
    rmSync(join(configDir, "claude-cli-profiles"), { recursive: true });
    await removeClaudeCliProfile(profile.name, store);
    expect(readClaudeCliSettings(configDir)).toMatchObject({ selected: "default", profiles: {} });
  });

  test("a turn that already chose the profile keeps its directory until the CLI is done", async () => {
    const profile = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(profile.name, store);
    const admitted = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const { ran, turn } = harness(() => textTurn, {
      strategy: "pinned",
      usageAdmission: async () => {
        admitted.resolve();
        await proceed.promise;
        return { state: "available", checkedAt: Date.now() };
      },
    });
    const running = turn(userTurn());
    await admitted.promise;

    const deps: ClaudeCliAccountRoutesDeps = { storeOptions: { ...store, retireTimeoutMs: 20 }, profileStatePath };
    const refused = await handleClaudeCliAccounts(ctx("DELETE", "/api/claude-cli/accounts?name=" + profile.name), deps);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "profile_in_use" });

    const removal = removeClaudeCliProfile(profile.name, store);
    expect(acquireClaudeProfileLease(profile)).toBeUndefined();
    proceed.resolve();
    expect((await running).some(e => e.type === "done")).toBe(true);
    expect(ran).toEqual([profile.configDir]);
    await removal;
    expect(existsSync(profile.configDir!)).toBe(false);
  });
});

describe("the macOS Keychain item of a named profile", () => {
  function keychain(outcomes: KeychainDeleteOutcome[]) {
    const services: string[] = [];
    const options: ClaudeCliProfileStoreOptions = {
      ...store,
      platform: "darwin",
      deleteKeychainService: async service => {
        services.push(service);
        return outcomes.shift() ?? "absent";
      },
    };
    return { services, options };
  }

  test("is deleted with the profile, by its exact service name", async () => {
    const profile = await createClaudeCliProfile({}, store);
    const { services, options } = keychain(["deleted", "absent"]);
    await removeClaudeCliProfile(profile.name, options);
    const service = claudeConfigDirKeychainService(profile.configDir!);
    expect(service).not.toBe("Claude Code-credentials");
    expect(services).toEqual([service, service]);
    expect(existsSync(profile.configDir!)).toBe(false);
  });

  test("keeps the profile in place when it cannot be deleted", async () => {
    const profile = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(profile.name, store);
    const response = await handleClaudeCliAccounts(ctx("DELETE", "/api/claude-cli/accounts?name=" + profile.name), {
      storeOptions: keychain(["failed"]).options, profileStatePath,
    });
    expect(response.status).toBe(409);
    const body = await response.json() as { error: string; message: string };
    expect(body.error).toBe("keychain_cleanup_failed");
    expect(body.message).toContain("Keychain Access");
    expect(existsSync(profile.configDir!)).toBe(true);
    expect(readClaudeCliSettings(configDir).selected).toBe(profile.name);
  });

  test("left by a hand-deleted directory is cleared before the name is used again", async () => {
    const { services, options } = keychain(["deleted", "absent"]);
    const profile = await createClaudeCliProfile({}, options);
    expect(services).toEqual(Array(2).fill(claudeConfigDirKeychainService(profile.configDir!)));

    const failing = keychain(["failed"]).options;
    await expect(createClaudeCliProfile({ name: "second" }, failing)).rejects.toThrow(/Keychain/);
    expect(listClaudeCliProfiles(store).map(p => p.name)).toEqual(["default", profile.name]);
    expect(readClaudeCliSettings(configDir).profiles).not.toHaveProperty("second");
  });
});

describe("creating a profile", () => {
  test("leaves nothing behind when the settings cannot be saved", async () => {
    // A directory in place of the settings file makes the final rename fail.
    mkdirSync(join(configDir, "claude-cli-settings.json", "x"), { recursive: true });
    await expect(createClaudeCliProfile({ name: "work" }, store)).rejects.toThrow();
    expect(existsSync(join(configDir, "claude-cli-profiles", "work"))).toBe(false);
    rmSync(join(configDir, "claude-cli-settings.json"), { recursive: true });
    expect((await createClaudeCliProfile({ name: "work" }, store)).name).toBe("work");
  });

  test("deletes an old Keychain item before the directory exists", async () => {
    let existed: boolean | undefined;
    const profile = await createClaudeCliProfile({}, {
      ...store, platform: "darwin",
      deleteKeychainService: async () => {
        existed = existsSync(join(configDir, "claude-cli-profiles", "account-2"));
        return "absent";
      },
    });
    expect(profile.name).toBe("account-2");
    expect(existed).toBe(false);
  });

  test("two at once get different names", async () => {
    const names = (await Promise.all([createClaudeCliProfile({}, store), createClaudeCliProfile({}, store)])).map(p => p.name);
    expect(names.sort()).toEqual(["account-2", "account-3"]);
  });
});

test("a Keychain deletion that is still running blocks another attempt", async () => {
  const profile = await createClaudeCliProfile({}, store);
  const slow = Promise.withResolvers<KeychainDeleteOutcome>();
  let calls = 0;
  const options: ClaudeCliProfileStoreOptions = {
    ...store, platform: "darwin", keychainTimeoutMs: 10,
    deleteKeychainService: () => ++calls === 1 ? slow.promise : Promise.resolve("absent"),
  };
  await expect(removeClaudeCliProfile(profile.name, options)).rejects.toThrow(/Keychain/);
  await expect(removeClaudeCliProfile(profile.name, options)).rejects.toThrow(/Keychain/);
  expect(calls).toBe(1);
  slow.resolve("deleted");
  await Bun.sleep(1);
  await removeClaudeCliProfile(profile.name, options);
  expect(existsSync(profile.configDir!)).toBe(false);
});

test.skipIf(process.platform === "win32")("one unreadable profile directory does not hide the other accounts", async () => {
  const broken = await createClaudeCliProfile({}, store);
  const healthy = await createClaudeCliProfile({}, store);
  chmodSync(broken.configDir!, 0o600);
  expect(listClaudeCliProfiles(store).map(p => p.name)).toEqual(["default", healthy.name]);
  chmodSync(broken.configDir!, 0o700);
});

test.each(["account", "model"])("a refusal saved late does not bring back a removed profile (%s limit)", async scope => {
  const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
  const signInRead = Promise.withResolvers<{ key: string; access: string }>();
  const saving = recordClaudeUsageRefusal("limit reached", {
    profile, configDir, profileStatePath, identity: () => signInRead.promise, ...(scope === "model" ? { modelFamily: "opus" } : {}),
  }, Date.now() + HOUR);
  await removeClaudeCliProfile(profile.name, store);
  signInRead.resolve({ key: accountKey("acct-1"), access: "token" });
  await saving;
  expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })).toBeNull();
});

describe("a measured full window", () => {
  test("does not block for longer than a minute when automatic checks are off", async () => {
    const now = Date.now();
    const state = async (row: { quota?: { fiveHourPercent: number; fiveHourResetAt?: number }; refusalUntil?: number }) => {
      resetProcessState();
      const statePath = join(configDir, "claude-usage-admission.json");
      writeFileSync(statePath, JSON.stringify({
        identity: accountKey("acct-1"), checkedAt: now - 61_000, ...row, ...(row.quota ? { quota: { ...row.quota, updatedAt: now - 61_000 } } : {}),
      }));
      return (await checkClaudeUsageAdmission(SONNET, {
        now: () => now, configDir, statePath, profileStatePath, autoQuotaProbe: false, identity: () => ({ key: accountKey("acct-1"), access: "token" }),
      })).state;
    };
    expect(await state({ quota: { fiveHourPercent: 100 } })).toBe("unknown");
    expect(await state({ quota: { fiveHourPercent: 100, fiveHourResetAt: now + HOUR } })).toBe("unknown");
    expect(await state({ quota: { fiveHourPercent: 40 } })).toBe("available");
    expect(await state({ refusalUntil: now + HOUR })).toBe("exhausted");
  });

  const fullWindow = (claudeExtraUsage?: "enabled") => ({
    fiveHourPercent: 100, fiveHourResetAt: Date.now() + 4 * HOUR, updatedAt: Date.now(), ...(claudeExtraUsage ? { claudeExtraUsage } : {}),
  });

  test("does not outlast paid extra usage", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
    const probed = await probeClaudeProfileQuota(profile, { configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => fullWindow() });
    expect(probed.status).toBe("quota_exhausted");
    expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })?.refusalUntil).toBeUndefined();
    await probeClaudeProfileQuota(profile, { configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => fullWindow("enabled") });
    const deps = { profile, configDir, profileStatePath, probe: async () => fullWindow("enabled") };
    expect((await checkClaudeUsageAdmission(SONNET, deps)).state).not.toBe("exhausted");
  });

  test("excludes the profile only until it can be measured again", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-1");
    await probeClaudeProfileQuota(profile, { configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => fullWindow() });
    const cooled = (at: number) => isClaudeProfileCooledDown(profile.name, at, profileStatePath, SONNET, profile.accountKey);
    expect(cooled(Date.now())).toBe(true);
    expect(cooled(Date.now() + 61_000)).toBe(false);
  });

  test("found before launch is not saved as a refusal", async () => {
    const p2 = await createClaudeCliProfile({}, store);
    selectClaudeCliProfile(p2.name, store);
    const { ran, turn } = harness(() => textTurn, {
      strategy: "sticky-cache",
      usageAdmission: async (_model, profile) => profile?.name === p2.name
        ? { state: "exhausted", checkedAt: Date.now(), resetAt: Date.now() + 100 * HOUR }
        : { state: "available", checkedAt: Date.now() },
    });
    await turn(userTurn());
    expect(ran).toEqual([defaultDir()]);
    expect(peekClaudeProfileUsageObservation(p2.name, { statePath: profileStatePath })).toBeNull();
    expect(isClaudeProfileCooledDown(p2.name, Date.now(), profileStatePath, SONNET)).toBe(true);
    expect(isClaudeProfileCooledDown(p2.name, Date.now() + 61_000, profileStatePath, SONNET)).toBe(false);
  });
});

describe("limits with different resets", () => {
  const inHours = (hours: number): number => Math.floor((Date.now() + hours * HOUR) / 1000);

  test("a full account window does not take over a model's longer refusal", () => {
    const observation = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected", rateLimitType: "seven_day_opus", resetsAt: inHours(50),
        five_hour: { utilization: 1, resets_at: inHours(1) },
      },
    })!;
    expect(observation).toMatchObject({ scope: "model", modelFamily: "opus", status: "quota_exhausted" });
    recordClaudeProfileRateLimitObservation("account-2", undefined, observation, { profileStatePath });
    const saved = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath })!;
    expect(saved.refusalUntil).toBeUndefined();
    expect(saved.modelRefusals?.opus).toBe(inHours(50) * 1000);
  });

  test("two rejected buckets in one turn keep their own resets", async () => {
    const p2 = signIn(await createClaudeCliProfile({}, store), "acct-1");
    selectClaudeCliProfile(p2.name, store);
    const event = (rateLimitType: string, hours: number): Frame => (
      { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType, resetsAt: inHours(hours) } }
    );
    const { ran, turn } = harness(dir => dir === p2.configDir
      ? [event("seven_day_opus", 50), event("five_hour", 1), ...limitTurn("You've hit your Opus limit")]
      : textTurn, { strategy: "sticky-cache" });
    await turn(userTurn(OPUS));
    await Bun.sleep(5);
    expect(ran).toEqual([p2.configDir, defaultDir()]);
    const cooled = (model: string, hours: number) => isClaudeProfileCooledDown(p2.name, Date.now() + hours * HOUR, profileStatePath, model, p2.accountKey);
    expect([cooled(SONNET, 0.5), cooled(SONNET, 2)]).toEqual([true, false]);
    expect([cooled(OPUS, 2), cooled(OPUS, 51)]).toEqual([true, false]);
  });
});

test.each([1, 2])("a model's reset in the error text does not block the account after two rejections (%i accounts)", async accounts => {
  if (accounts === 2) await createClaudeCliProfile({}, store);
  setClaudeIdentityForTests(() => ({ key: accountKey("acct-1"), access: "token" }));
  const opusReset = new Date(Date.now() + 50 * HOUR);
  const day = opusReset.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const text = "You've hit your limit · resets " + day + ", 8pm (UTC)";
  const event = (rateLimitType: string, resetsAt?: number): Frame => (
    { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType, ...(resetsAt ? { resetsAt } : {}) } }
  );
  const { turn } = harness((_dir, run) => run === 1
    ? [event("seven_day_opus", Math.floor(opusReset.getTime() / 1000)), event("five_hour"), ...limitTurn(text)]
    : textTurn);
  await turn(userTurn(OPUS));
  await Bun.sleep(5);
  const cooled = (model: string) => isClaudeProfileCooledDown("default", Date.now() + 2 * HOUR, profileStatePath, model);
  expect([cooled(SONNET), cooled(OPUS)]).toEqual([false, true]);
});

test("least-used counts a window that has reset since it was read as empty", async () => {
  const profile = await createClaudeCliProfile({}, store);
  const save = (name: string, fiveHourPercent: number, fiveHourResetAt: number) => saveClaudeProfileUsageSnapshot(
    claudeProfileUsageStatePath(profileStatePath), name,
    { identity: "id-" + name, checkedAt: Date.now() - HOUR, status: "ok", quota: { fiveHourPercent, fiveHourResetAt, updatedAt: Date.now() - HOUR } },
  );
  const first = () => selectClaudeCliCandidateProfiles({ ...store, profileStatePath, modelId: SONNET, strategy: "least-used" }).candidates[0]!.name;
  save("default", 40, Date.now() + HOUR);
  save(profile.name, 90, Date.now() + HOUR);
  expect(first()).toBe("default");
  save(profile.name, 90, Date.now() - 1);
  expect(first()).toBe(profile.name);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a Claude folder that cannot be read does not break listing the accounts", async () => {
  const profile = await createClaudeCliProfile({}, store);
  const closed = join(workDir, "closed");
  mkdirSync(join(closed, "claude"), { recursive: true });
  chmodSync(closed, 0o000);
  try {
    const hostClaudeConfigDir = join(closed, "claude");
    expect(listClaudeCliProfiles({ ...store, hostClaudeConfigDir }).map(p => [p.name, p.hasLocalCredentials]))
      .toEqual([["default", false], [profile.name, false]]);
    expect(readLiveClaudeAccountKey({ isDefault: true, configDir: hostClaudeConfigDir })).toBeUndefined();
    expect(listClaudeCliProfiles({ ...store, profilesRoot: join(closed, "profiles") }).map(p => p.name)).toEqual(["default"]);
  } finally {
    chmodSync(closed, 0o700);
  }
});

test("the account list hides a reading of the account signed in before", async () => {
  const profile = signIn(await createClaudeCliProfile({}, store), "acct-old");
  await probeClaudeProfileQuota(profile, { configDir, profileStatePath, binary: null, probeUsageEndpoint: async () => ({ fiveHourPercent: 77, updatedAt: Date.now() }) });
  const row = async () => {
    const response = await handleClaudeCliAccounts(ctx("GET", "/api/claude-cli/accounts"), { storeOptions: store, profileStatePath });
    return (await response.json() as { accounts: Array<{ name: string; quota?: { fiveHourPercent?: number } }> }).accounts.find(a => a.name === profile.name)!;
  };
  expect((await row()).quota?.fiveHourPercent).toBe(77);
  signIn(profile, "acct-new");
  expect((await row()).quota).toBeUndefined();
});

test("the account list reads a sign-in that the profile's files do not name", async () => {
  let signedIn: string | undefined = "acct-old";
  setClaudeIdentityForTests(() => signedIn ? { key: accountKey(signedIn), access: "token" } : null);
  saveClaudeProfileUsageSnapshot(claudeProfileUsageStatePath(profileStatePath), "default", {
    identity: accountKey("acct-old"), checkedAt: Date.now(), status: "ok", quota: { fiveHourPercent: 77, updatedAt: Date.now() },
  });
  const shown = async () => {
    const response = await handleClaudeCliAccounts(ctx("GET", "/api/claude-cli/accounts"), { storeOptions: store, profileStatePath });
    return (await response.json() as { accounts: Array<{ quota?: { fiveHourPercent?: number } }> }).accounts[0]!.quota?.fiveHourPercent;
  };
  expect(await shown()).toBe(77);
  signedIn = "acct-new";
  expect(await shown()).toBeUndefined();
  signedIn = undefined;
  expect(await shown()).toBeUndefined();
});

test("the account list shows a missing sign-in, and no usage of an unknown account", async () => {
  const profile = await createClaudeCliProfile({}, store);
  const row = async () => {
    const response = await handleClaudeCliAccounts(ctx("GET", "/api/claude-cli/accounts"), { storeOptions: store, profileStatePath });
    return (await response.json() as { accounts: Array<Frame> }).accounts.find(a => a.name === profile.name)!;
  };
  recordClaudeProfileRateLimitObservation(profile.name, undefined, {
    scope: "account", status: "quota_exhausted", rejected: true, resetAt: Date.now() + HOUR, quota: { fiveHourPercent: 100 },
  }, { profileStatePath });
  expect(await row()).toMatchObject({ status: "unknown" });
  expect(await row()).not.toHaveProperty("quota");
  expect(await row()).not.toHaveProperty("refusalUntil");

  await probeClaudeProfileQuota(profile, {
    configDir, profileStatePath, binary: "claude",
    execStatus: async () => ({ stdout: JSON.stringify({ loggedIn: false }), stderr: "", exitCode: 1 }),
  });
  expect(await row()).toMatchObject({ status: "needs_login", detail: "Claude Code is not logged in." });
});

test("a refresh for one account keeps the cooldown of another", () => {
  recordClaudeProfileFailure("account-2", "auth", { identityKey: accountKey("acct-new") });
  clearClaudeProfileHealth("account-2", accountKey("acct-old"));
  expect(getClaudeProfileRuntimeHealth("account-2", Date.now(), profileStatePath).authUnavailableUntil).toBeDefined();
  clearClaudeProfileHealth("account-2", accountKey("acct-new"));
  expect(getClaudeProfileRuntimeHealth("account-2", Date.now(), profileStatePath).authUnavailableUntil).toBeUndefined();
});

test("the check before a tool result looks at the account that issued the call", async () => {
  const home = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = configDir;
  try {
    const issuer = signIn(await createClaudeCliProfile({}, store), "acct-issuer");
    const pinned = signIn(await createClaudeCliProfile({}, store), "acct-pinned");
    const now = Date.now();
    const save = (profile: ClaudeCliAccountProfile, fiveHourPercent: number) => saveClaudeProfileUsageSnapshot(
      claudeProfileUsageStatePath(), profile.name,
      { identity: profile.accountKey!, checkedAt: now, quota: { fiveHourPercent, fiveHourResetAt: now + HOUR, updatedAt: now } },
    );
    save(issuer, 5);
    save(pinned, 100);
    rememberClaudeToolCallOwner("tc_preflight", issuer);
    selectClaudeCliProfile(pinned.name, store);
    updateClaudeCliSettings({ strategy: "pinned" }, configDir);
    expect((await claudeUsagePreflight(SONNET, userTurn())).state).toBe("exhausted");
    expect((await claudeUsagePreflight(SONNET, toolResultTurn("tc_preflight"))).state).toBe("available");
  } finally {
    if (home === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = home;
  }
});

describe("a quota probe that finishes late", () => {
  test("saves nothing for a profile that was replaced meanwhile", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-old");
    const result = await probeClaudeProfileQuota(profile, {
      configDir, profileStatePath, binary: null,
      probeUsageEndpoint: async () => {
        renameSync(profile.configDir!, join(workDir, "replaced"));
        mkdirSync(profile.configDir!, { mode: 0o700 });
        signIn(profile, "acct-old");
        return { fiveHourPercent: 100, fiveHourResetAt: Date.now() + HOUR, updatedAt: Date.now() };
      },
    });
    expect(result.status).toBe("unavailable");
    expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })).toBeNull();
    expect(readClaudeCliSettings(configDir).profiles[profile.name]).not.toHaveProperty("email");
  });

  test("saves nothing after the profile signed in to another account", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-old");
    const result = await probeClaudeProfileQuota(profile, {
      configDir, profileStatePath, binary: null,
      probeUsageEndpoint: async () => {
        signIn(profile, "acct-new");
        return { fiveHourPercent: 100, fiveHourResetAt: Date.now() + HOUR, updatedAt: Date.now() };
      },
    });
    expect(result.status).toBe("unavailable");
    expect(peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath })).toBeNull();
  });

  test("does not clear the cooldown of the replacement", async () => {
    const profile = signIn(await createClaudeCliProfile({}, store), "acct-old");
    const now = Date.now();
    const response = await handleClaudeCliAccounts(ctx("POST", "/api/claude-cli/accounts/refresh-quota", { name: profile.name }), {
      storeOptions: store,
      profileStatePath,
      probeProfile: async () => {
        renameSync(profile.configDir!, join(workDir, "replaced"));
        mkdirSync(profile.configDir!, { mode: 0o700 });
        recordClaudeProfileFailure(profile.name, "auth", { now });
        return { profileName: profile.name, status: "ok", identity: {}, checkedAt: now };
      },
    });
    expect(response.status).toBe(200);
    expect(getClaudeProfileRuntimeHealth(profile.name, now, profileStatePath).authUnavailableUntil).toBeGreaterThan(now);
  });
});

test("a saved reading with malformed model refusals counts as never checked", () => {
  saveClaudeProfileUsageSnapshot(profileStatePath, "account-2", {
    identity: accountKey("a"), checkedAt: 1, modelRefusals: { opus: "soon" } as unknown as Record<string, number>,
  });
  clearClaudeProfileUsageMemoryForTests();
  expect(peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath })).toBeNull();
});

describe("the sign-in command", () => {
  test("quotes the profile directory for the shell it is meant for", () => {
    expect(claudeLoginCommand("/tmp/ocx home/it's", "linux")).toBe("CLAUDE_CONFIG_DIR='/tmp/ocx home/it'\\''s' claude");
    expect(claudeLoginCommand("C:\\Users\\O'Neil\\ocx home", "win32")).toBe("$env:CLAUDE_CONFIG_DIR = 'C:\\Users\\O''Neil\\ocx home'; claude");
    expect(claudeLoginCommand(undefined, "win32")).toBe("claude");
  });

  test.each(["linux", "win32"] as const)("appears in the not-signed-in error on %s", platform => {
    const events: AdapterEvent[] = [];
    const configDirWithSpace = "/tmp/ocx home/account-2";
    withClaudeLoginHint(e => events.push(e), { name: "account-2", isDefault: false, configDir: configDirWithSpace }, platform)(
      { type: "error", status: 401, message: "Not logged in · Please run /login" },
    );
    expect(errorOf(events)?.message).toContain(claudeLoginCommand(configDirWithSpace, platform));
    expect(errorOf(events)?.message.includes("PowerShell")).toBe(platform === "win32");
  });
});

function ctx(method: string, path: string, body?: unknown): ManagementContext {
  const url = new URL("http://127.0.0.1:8317" + path);
  return {
    req: new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }),
    url,
    config: { port: 8317, host: "127.0.0.1", providers: {} } as unknown as OcxConfig,
    deps: {},
    version: "0.0.0-test",
    principal: "admin-token",
    trustedLoopbackIngress: true,
    guiSessionIssuance: null,
  } as unknown as ManagementContext;
}
