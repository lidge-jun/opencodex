/** What happens around a later build's config: list ids, baselines, a second server, routes and client links. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armClaudeCodeBaseline, ConfigNewerVersionError, getConfigPath, getDefaultConfig, loadConfig, readConfigDiagnostics, saveConfig, saveConfigPreservingClaudeCode,
  validateConfigCandidate,
} from "../../src/config";
import { reconcileLiveConfigFromDisk } from "../../src/config/live-reconcile";
import { allowReadOnlyViewOfNewerConfig, readOnlyViewOfNewerConfigAllowed } from "../../src/config/newer-version";
import { readClientConnectionState } from "../../src/client/state";
import { handleConfigCommand } from "../../src/cli/config-command";
import { dispatchCommand } from "../../src/cli/dispatch";
import { codexAccountEgressRoute } from "../../src/codex/account-egress";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../src/lib/provider-egress";
import { startServer } from "../../src/server";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Json = Record<string, any>;
const AT = "2026-01-02T03:04:05.000Z";

let home = "";
let previousHome: string | undefined;
let logged: string[] = [];
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-later-build-"));
  process.env.OPENCODEX_HOME = home;
  logged = [];
  spies = (["log", "warn", "error"] as const).map(method => spyOn(console, method).mockImplementation((...values: unknown[]) => { logged.push(values.map(String).join(" ")); }));
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const write = (document: Json): void => writeFileSync(getConfigPath(), JSON.stringify(document));
const disk = (): Json => JSON.parse(readFileSync(getConfigPath(), "utf8")) as Json;

test.each([false, true])("a list id is compared in the form the schema gives it (live %p)", live => {
  const padded = { id: " a ", credentials: ["p:1"], futureField: 1 };
  const open = (): Json => {
    write({ ...getDefaultConfig(), pool: { credentialGroups: [padded, { id: "c", credentials: ["p:3"] }] } });
    const config = loadConfig();
    if (live) armClaudeCodeBaseline(config);
    expect(config.pool!.credentialGroups!.map(row => row.id)).toEqual(["a", "c"]);
    return config;
  };
  const save = (config: Json): void => live ? saveConfigPreservingClaudeCode(config as never) : saveConfig(config as never);
  const added = open();
  added.pool.credentialGroups = [...added.pool.credentialGroups, { id: "b", credentials: ["p:2"] }];
  save(added);
  expect(disk().pool.credentialGroups).toEqual([padded, { id: "c", credentials: ["p:3"] }, { id: "b", credentials: ["p:2"] }]);
  expect(loadConfig().pool!.credentialGroups).toHaveLength(3);
  const removed = open();
  removed.pool.credentialGroups = removed.pool.credentialGroups.filter((row: Json) => row.id !== "a");
  save(removed);
  expect(disk().pool.credentialGroups).toEqual([{ id: "c", credentials: ["p:3"] }]);
});

test("a value adopted inside a list row is not taken for an edit later", () => {
  const rotation = (id: string, extra: Json = {}): Json => ({ id, key: `ocx_${id}`, createdAt: AT, expiresAt: "2999-01-01T00:00:00.000Z", ...extra });
  const key = (id: string, extra: Json = {}): Json => ({ id, name: id, key: `ocx_${id}`, createdAt: AT, ...extra });
  write({ ...getDefaultConfig(), apiKeys: [key("a"), key("b", { pendingRotation: rotation("one") })] });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const before = structuredClone(live);
  // An edit of one row that is not saved yet, while the file changes another row.
  live.apiKeys![0]!.name = "renamed";
  write({ ...getDefaultConfig(), apiKeys: [key("a"), key("b", { pendingRotation: rotation("two") })] });
  reconcileLiveConfigFromDisk(live, before);
  expect(live.apiKeys![1]!.pendingRotation!.id).toBe("two");
  const later = rotation("two", { futureField: 1 });
  write({ ...getDefaultConfig(), apiKeys: [key("a"), key("b", { pendingRotation: later })] });
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ connectTimeoutMs: 4321, apiKeys: [{ id: "a", name: "renamed" }, { id: "b", pendingRotation: later }] });
});

test("a second server that refuses the file leaves the first one its config", async () => {
  write({ ...getDefaultConfig(), port: 0, codexAutoStart: false, connectTimeoutMs: 4321,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false } });
  const first = startServer(0);
  try {
    write({ ...getDefaultConfig(), openaiProviderTierVersion: 3 });
    expect(() => startServer(0)).toThrow(ConfigNewerVersionError);
    expect(loadConfig().connectTimeoutMs).toBe(4321);
    expect((await fetch(new URL("/healthz", first.url))).status).toBe(200);
  } finally { await first.stop(true); }
});

test("the permission to read a newer file ends with the command", async () => {
  write({ ...getDefaultConfig(), openaiProviderTierVersion: 3 });
  let during = false;
  const run = (args: string[], handleUninstall: () => Promise<void>) => dispatchCommand({ kind: "command", command: "uninstall", args }, { args, command: "uninstall", handleUninstall } as never);
  await run(["uninstall"], async () => { during = readOnlyViewOfNewerConfigAllowed(); });
  expect([during, readOnlyViewOfNewerConfigAllowed()]).toEqual([true, false]);
  expect(await run(["uninstall", "--dry-run"], async () => {})).toBe(2);
  expect(readOnlyViewOfNewerConfigAllowed()).toBe(false);
  await run(["uninstall"], async () => { throw new Error("failed"); }).catch(() => {});
  expect(readOnlyViewOfNewerConfigAllowed()).toBe(false);
  expect(() => loadConfig()).toThrow(ConfigNewerVersionError);
});

test("an account route with an unknown field sends nothing, and the file keeps the route", () => {
  const accounts = [
    { id: "restricted", email: "a@example.test", isMain: false, egress: { proxy: "http://route.example:3128", onlyRegion: "eu" } },
    { id: "plain", email: "b@example.test", isMain: false, egress: { proxy: "direct" } },
    { id: "unset", email: "c@example.test", isMain: false },
  ];
  write({ ...getDefaultConfig(), codexAccounts: accounts });
  const config = loadConfig();
  // The other accounts and the rest of the file load as usual.
  expect(config.codexAccounts!.map(row => row.id)).toEqual(["restricted", "plain", "unset"]);
  const route = (id: string) => resolveProviderEgress({ providerName: "openai", provider: { proxy: "http://provider.example:8080" }, url: "https://chatgpt.com/x", account: codexAccountEgressRoute(config, id) });
  let refused: unknown;
  try { route("restricted"); } catch (error) { refused = error; }
  expect(refused).toBeInstanceOf(InvalidProviderEgressError);
  expect((refused as Error).message).not.toContain("restricted");
  expect(route("plain")).toEqual({ kind: "direct", reason: "configured" });
  expect(route("unset")).toMatchObject({ kind: "proxy" });
  for (const live of [false, true]) {
    const edited = loadConfig();
    if (live) armClaudeCodeBaseline(edited);
    edited.codexAccounts![1]!.email = `changed-${live}@example.test`;
    if (live) saveConfigPreservingClaudeCode(edited);
    else saveConfig(edited);
    expect(disk().codexAccounts[0]).toEqual(accounts[0]);
    // A new route would be saved beside the restriction it ignores.
    edited.codexAccounts![0]!.egress = { proxy: "direct" };
    expect(() => live ? saveConfigPreservingClaudeCode(edited) : saveConfig(edited)).toThrow("codexAccounts.0.egress");
    expect(disk().codexAccounts[0]).toEqual(accounts[0]);
  }
  const typo = validateConfigCandidate({ ...getDefaultConfig(), codexAccounts: accounts });
  expect(typo).toMatchObject({ ok: false, error: expect.stringContaining("codexAccounts.0.egress") });
  expect(JSON.stringify(typo)).not.toContain("restricted");
});

test("an unreadable account route leaves this build whole, by export and by a save without the file", async () => {
  const account = { id: "restricted", email: "a@example.test", isMain: false, egress: { proxy: "http://route.example:3128", onlyRegion: "eu" } };
  write({ ...getDefaultConfig(), codexAccounts: [account] });
  const target = join(home, "export.json");
  expect(await handleConfigCommand(["export", target])).toBe(0);
  expect((JSON.parse(readFileSync(target, "utf8")) as Json).codexAccounts).toEqual([account]);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  unlinkSync(getConfigPath());
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ connectTimeoutMs: 4321, codexAccounts: [account] });
  // The route is refused again when it is read back.
  expect(loadConfig().codexAccounts![0]!.egress!.unreadable).toEqual(account.egress);
  // The export is a usable backup, in this home and in one without the account.
  for (const current of [disk(), getDefaultConfig()]) {
    write(current);
    expect(await handleConfigCommand(["validate", target])).toBe(0);
    expect(await handleConfigCommand(["import", target, "--yes"])).toBe(0);
    expect(disk().codexAccounts).toEqual([account]);
    expect(loadConfig().codexAccounts![0]!.egress!.unreadable).toEqual(account.egress);
  }
});

test("a hand-written marker is no way around the route rules", async () => {
  const input = join(home, "input.json");
  const account = (egress: Json): Json => ({ id: "a", email: "a@example.test", isMain: false, egress });
  const marker = { unreadable: { proxy: "not a url" } };
  expect(validateConfigCandidate({ ...getDefaultConfig(), codexAccounts: [account(marker)] }).ok).toBe(false);
  write({ ...getDefaultConfig(), connectTimeoutMs: 4321 });
  writeFileSync(input, JSON.stringify({ ...getDefaultConfig(), codexAccounts: [account(marker)] }));
  // One that is in the file already is the file's own text, so no save unwraps it.
  for (const block of [marker, { unreadable: { proxy: "direct" } }]) for (const live of [false, true]) {
    write({ ...getDefaultConfig(), codexAccounts: [account(block)] });
    const config = loadConfig();
    if (live) armClaudeCodeBaseline(config);
    config.connectTimeoutMs = 1234;
    if (live) saveConfigPreservingClaudeCode(config);
    else saveConfig(config);
    expect(disk()).toMatchObject({ connectTimeoutMs: 1234, codexAccounts: [{ egress: block }] });
    expect(loadConfig().codexAccounts![0]!.egress!.unreadable).toEqual(block);
  }
  write({ ...getDefaultConfig(), connectTimeoutMs: 4321 });
  await handleConfigCommand(["import", input, "--yes"]);
  // Whatever was imported loads as a whole, and the account sends nothing.
  const { source, config } = readConfigDiagnostics();
  expect([source, config.codexAccounts?.[0]?.egress?.unreadable === undefined]).toEqual(["file", false]);
});

test("config show and get print nothing of a route with an unknown field", async () => {
  const hidden = ["user", "pw"].join(":");
  write({ ...getDefaultConfig(), codexAccounts: [{ id: "a", email: "a@example.test", isMain: false,
    egress: { proxy: `http://${hidden}@one.example:1`, fallbackProxies: [`http://${hidden}@two.example:1`], login: { word: "nested-value" } } }] });
  const path = "codexAccounts.0.egress";
  for (const args of [["show"], ["get", "codexAccounts"], ["get", path], ["get", `${path}.unreadable`], ["get", `${path}.unreadable.login`],
    ["get", `${path}.unreadable.login.word`], ["get", `${path}.unreadable.fallbackProxies`]]) {
    logged = [];
    await handleConfigCommand(args);
    const text = logged.join("\n");
    for (const value of [hidden, "nested-value", "two.example"]) expect([args, text.includes(value)]).toEqual([args, false]);
    expect(text).toContain("does not know every field of this route");
  }
});

test("a client link in a newer file is verified for teardown only", () => {
  const client = {
    serverUrl: "http://127.0.0.1:23458", managementUrl: "http://127.0.0.1:23458", managementTransport: "direct", transport: "link",
    link: { tunnelPort: 23458, linkId: "lnk_0123456789abcdef" }, selectedClients: [], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "k",
    tokenFingerprint: "a".repeat(64), protocolVersion: 1, connectedAt: AT,
  };
  const document = { ...getDefaultConfig(), openaiProviderTierVersion: 3, runtimeRole: "client", client };
  write(document);
  // A sync would replace the catalog and then fail to record it, so it does not get the link.
  expect(readClientConnectionState().kind).toBe("invalid");
  expect(readClientConnectionState({ forTeardown: true })).toEqual({ kind: "connected", value: client as never });
  const end = allowReadOnlyViewOfNewerConfig();
  try {
    write({ ...document, providers: { later: { kind: "v3" } }, defaultProvider: "later" });
    expect(readClientConnectionState().kind).toBe("connected");
    write({ ...document, client: { ...client, link: "v3" } });
    expect(readClientConnectionState().kind).toBe("invalid");
  } finally { end(); }
});

test("config unset removes an unreadable agyDelegation block, and only that", async () => {
  write({ ...getDefaultConfig(), agyDelegation: { enabled: true, allowedWorkspaces: ["/work"], futureField: 1 } });
  expect(await handleConfigCommand(["set", "agyDelegation.enabled", "true"])).not.toBe(0);
  expect(disk().agyDelegation.futureField).toBe(1);
  expect(await handleConfigCommand(["unset", "agyDelegation"])).toBe(0);
  expect(disk()).not.toHaveProperty("agyDelegation");
  // A block this build can read still goes through its own command.
  write({ ...getDefaultConfig(), agyDelegation: { enabled: true, allowedWorkspaces: ["/work"] } });
  expect(await handleConfigCommand(["unset", "agyDelegation"])).not.toBe(0);
  expect(disk().agyDelegation.enabled).toBe(true);
});

test("a provider row whose name looks like a secret does not hide the listener of a newer file", () => {
  const read = (name: string) => {
    write({
      ...getDefaultConfig(), port: 23456, openaiProviderTierVersion: 3,
      providers: { ...getDefaultConfig().providers, [name]: { adapter: "openai-chat", baseUrl: "not a url" } },
    });
    const end = allowReadOnlyViewOfNewerConfig();
    try { return loadConfig(); } finally { end(); }
  };
  for (const name of ["future", "sk-proj-" + "a".repeat(40)]) {
    const config = read(name);
    expect(config.port).toBe(23456);
    expect(Object.keys(config.providers)).toEqual(Object.keys(getDefaultConfig().providers));
  }
});

test("a provider list in a new format does not hide the listener of a newer file", () => {
  write({ ...getDefaultConfig(), port: 23456, openaiProviderTierVersion: 3, providers: [{ name: "openai", baseUrl: "not a url" }] });
  const end = allowReadOnlyViewOfNewerConfig();
  try { expect(loadConfig().port).toBe(23456); } finally { end(); }
});
