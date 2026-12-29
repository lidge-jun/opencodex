/**
 * npm installs `codex`, `grok` and the other local agents as `.cmd` shims on Windows. Bun starts such a file only through
 * cmd.exe, so the real CLI is a child of the process that the adapters hold.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { defaultAcpSpawn, reapAcpProcessTree, runBoundedCliCommand } from "../../src/adapters/acp-core/process";
import { clearKeptSessionsForTests, createAgyAcpAdapter } from "../../src/adapters/agy-acp/adapter";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { discoverAgyModels } from "../../src/adapters/agy-acp/live-models";
import { defaultAgyAcpSpawn, reapProcessTree } from "../../src/adapters/agy-acp/process";
import type { IncomingMeta, ProviderAdapter } from "../../src/adapters/base";
import { CodexAppServerClient } from "../../src/adapters/codex-app-server/client";
import { buildCodexAppServerEnv, ensureCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";
import { createCursorAcpAdapter } from "../../src/adapters/cursor-acp/adapter";
import { clearCursorVersionCacheForTests } from "../../src/adapters/cursor-acp/binary";
import { defaultCursorAcpSpawn, reapCursorProcessTree } from "../../src/adapters/cursor-acp/process";
import { clearKeptCursorSessionsForTests } from "../../src/adapters/cursor-acp/session-cache";
import { clearGrokVersionCacheForTests, createGrokAcpAdapter, grokAcpProbeEnv } from "../../src/adapters/grok-acp";
import { vibeAcpEnv } from "../../src/adapters/vibe-acp/env";
import { reapVibeProcessTree } from "../../src/adapters/vibe-acp/process";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import * as processHolder from "../../src/lib/process-holder.mjs";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { spawnOwnedAcp } from "../../src/runtime/owned-processes";
import { acquireSpendLedgerServerLifecycle } from "../../src/server/index/spend-ledger-lifecycle";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { useAgyDefaultHome } from "../helpers/agy-default-home";
import { writeCmdShim, type CmdShimOptions } from "../helpers/fake-cli";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const HOSTILE = ["-c", 'model_provider="openai"', "", "two words", 'x" & echo injected & "', "%PATH:C=D%", "a|b>c<d^e", "C:\\dir (x)\\"];

describe.skipIf(process.platform !== "win32")("a local agent behind an npm .cmd shim", () => {
  // Antigravity keeps a session only for a login it can recognize again.
  useAgyDefaultHome();
  let root: string;
  let log: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx shim (x) "));
    log = join(root, "starts.jsonl");
    previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = join(root, "home");
    mkdirSync(process.env.OPENCODEX_HOME);
    for (const clear of [clearAgyVersionCacheForTests, clearCursorVersionCacheForTests, clearGrokVersionCacheForTests]) clear();
  });
  afterEach(async () => {
    clearKeptSessionsForTests();
    await clearKeptCursorSessionsForTests();
    resetOptionalShutdownHooksForTests();
    for (const pid of starts().flatMap(start => start.pids)) if (alive(pid)) process.kill(pid, "SIGKILL");
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    await removeTreeAfterBackgroundWork(root);
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

  interface Start { args: string[]; cwd: string; env: Record<string, string>; pids: [number, number] }
  const starts = (): Start[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const until = async (done: () => boolean): Promise<void> => {
    for (const end = Date.now() + 10_000; !done(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("the agent did not get there");
  };
  const shim = (name: string, version = "1.0.0", model = "m", { env, ...options }: CmdShimOptions = {}): string =>
    writeCmdShim(join(root, name + ".cmd"), fixturePath("acp-shim-agent.ts"), {
      env: { SHIM_AGENT_LOG: log, SHIM_AGENT_VERSION: version, SHIM_AGENT_MODEL: model, ...env }, ...options,
    });
  /** One that only a kill ends. */
  const stubborn = (): string => shim("agent", undefined, undefined, { env: { SHIM_AGENT_STAYS: "1" } });
  /** The leader is cmd.exe, and both processes below it run. */
  const running = async (leader?: number): Promise<number[]> => {
    await until(() => starts().length > 0);
    const { pids } = starts().at(-1)!;
    expect(pids).not.toContain(leader);
    expect(pids.map(alive)).toEqual([true, true]);
    return pids;
  };
  const expectGone = async (pids: number[]): Promise<void> => {
    // A confirmed reap has ended them. Windows can take a moment to drop the last handle of an ended process.
    for (const end = Date.now() + 1_000; pids.some(alive) && Date.now() < end;) await Bun.sleep(10);
    expect(pids.filter(alive)).toEqual([]);
  };

  const REAPERS = [
    ["codex and agy", defaultAgyAcpSpawn, reapProcessTree],
    ["grok", defaultAcpSpawn, (child, options) => reapAcpProcessTree(child, { label: "test", ...options })],
    ["vibe", defaultAcpSpawn, (child, { graceMs, reapTimeoutMs }) => reapVibeProcessTree(child, graceMs, reapTimeoutMs)],
    ["cursor", defaultCursorAcpSpawn, reapCursorProcessTree],
  ] as const satisfies readonly [string, typeof spawnOwnedAcp, (child: ReturnType<typeof spawnOwnedAcp>, options: { graceMs: number; reapTimeoutMs: number }) => Promise<void>][];

  test.each(REAPERS)("%s: the CLI gets its arguments unchanged, and a reap ends it and its helper", async (_, launch, reap) => {
    const child = (launch as typeof spawnOwnedAcp)(stubborn(), HOSTILE, { cwd: root, env: { ...process.env } as Record<string, string> });
    const pids = await running(child.pid);
    expect(starts()[0]!.args).toEqual(HOSTILE);
    await (reap as (c: typeof child, o: { graceMs: number; reapTimeoutMs: number }) => Promise<void>)(child, { graceMs: 0, reapTimeoutMs: 5_000 });
    await expectGone(pids);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }, 20_000);

  test("the scoped environments keep what cmd.exe and a shim with a bare program name need", async () => {
    const secrets = ["OPENAI_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY"];
    const saved = ["PATH", ...secrets].map(name => [name, process.env[name]] as const);
    // The adapters read process.env itself, whose names have no case on Windows.
    process.env.PATH = dirname(process.execPath) + delimiter + process.env.PATH;
    for (const name of secrets) process.env[name] = "host";
    try {
      const workspace = { tmp: root };
      const agent = shim("agent", undefined, undefined, { program: "bun" });
      for (const env of [
        buildCodexAppServerEnv({ codexHome: root }, workspace), vibeAcpEnv(workspace), grokAcpProbeEnv(workspace, { profileDir: root }),
      ]) {
        const child = spawnOwnedAcp(agent, ["acp"], { cwd: root, env });
        const before = starts().length;
        await until(() => starts().length > before);
        const seen = new Map(Object.entries(starts().at(-1)!.env).map(([key, value]) => [key.toUpperCase(), value]));
        expect(seen.get("COMSPEC")).toBe(process.env.ComSpec!);
        expect(seen.get("SYSTEMROOT")?.toLowerCase()).toBe(process.env.SystemRoot!.toLowerCase());
        expect(seen.get("PATH")).toBe(process.env.PATH!);
        expect(secrets.filter(name => seen.has(name))).toEqual([]);
        const { pids } = starts().at(-1)!;
        await reapProcessTree(child, { graceMs: 0, reapTimeoutMs: 5_000 });
        await expectGone(pids);
      }
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30_000);

  test("without ComSpec the cmd.exe of Windows runs, and not one beside the shim", async () => {
    writeFileSync(join(root, "cmd.exe"), "not a program");
    const child = spawnOwnedAcp(shim("agent"), [], { cwd: root, env: { PATH: root } });
    const pids = await running(child.pid);
    await reapProcessTree(child, { graceMs: 0, reapTimeoutMs: 5_000 });
    await expectGone(pids);
  }, 20_000);

  test("an argument that cmd.exe would cut at a line break is refused", () => {
    expect(() => spawnOwnedAcp(shim("agent"), ["one\ntwo", "--sandbox"], { cwd: root, env: {} })).toThrow("line break");
    expect(starts()).toEqual([]);
  });

  test("an aborted usage command leaves nothing behind", async () => {
    const controller = new AbortController();
    const result = runBoundedCliCommand(stubborn(), ["usage"], {
      label: "test", cwd: root, env: { ...process.env } as Record<string, string>, timeoutMs: 60_000, signal: controller.signal,
    });
    const pids = await running();
    controller.abort();
    expect(await result).toMatchObject({ ok: false, aborted: true });
    await expectGone(pids);
  }, 20_000);

  test("a child that cannot be registered is ended with the CLI below it", async () => {
    const lifecycle = acquireSpendLedgerServerLifecycle(process.env.OPENCODEX_HOME!);
    const identity = processHolder.startIdentityOf;
    const unreadable = spyOn(processHolder, "startIdentityOf").mockImplementation(pid => {
      if (pid === process.pid) return identity(pid);
      for (const end = Date.now() + 10_000; !starts().length && Date.now() < end;) Bun.sleepSync(20);
      return undefined;
    });
    try {
      expect(() => spawnOwnedAcp(stubborn(), [], { cwd: root, env: { ...process.env } as Record<string, string> })).toThrow("register managed child");
    } finally { unreadable.mockRestore(); lifecycle.release(); }
    expect(starts()).toHaveLength(1);
    await expectGone(starts()[0]!.pids);
  }, 30_000);

  test("closing Codex confirms the cleanup although Codex exits at the end of its input", async () => {
    const configDir = process.env.OPENCODEX_HOME!;
    const profile = await ensureCodexAppServerProfile("work", { configDir, defaultCodexHome: join(root, "default") });
    for (let round = 0; round < 3; round += 1) {
      const client = await CodexAppServerClient.spawn({ binary: shim("codex"), profile, configDir });
      await until(() => starts().length > round);
      const pids = await running(client.pid);
      await client.close();
      await expectGone(pids);
      expect(existsSync(client.cwd)).toBe(false);
    }
  }, 30_000);

  const request = (modelId: string, text: string): OcxParsedRequest => ({
    modelId, stream: true, options: {}, _acpResumeOwner: { key: "conversation", signal: new AbortController().signal },
    context: { systemPrompt: [], messages: [{ role: "user", content: text, timestamp: 1 }], tools: [] },
  } as unknown as OcxParsedRequest);
  const turn = async (adapter: ProviderAdapter, parsed: OcxParsedRequest, abortSignal?: AbortSignal, onText = () => {}): Promise<AdapterEvent[]> => {
    const events: AdapterEvent[] = [];
    await runWithRequestPeer({ local: true }, () => adapter.runTurn!(parsed, {
      headers: new Headers(), translatorBudget: createTestTranslatorBudget(), abortSignal,
    } as IncomingMeta, event => {
      if (event.type !== "heartbeat") events.push(event);
      if (event.type === "text_delta") onText();
    }));
    return events;
  };
  const row = (adapter: string): OcxProviderConfig => ({ adapter, baseUrl: adapter + "://local" } as OcxProviderConfig);
  const grok = () => createGrokAcpAdapter(row("grok-acp"), {
    resolveBinary: () => shim("grok", "grok 1.0.116 (d45bc0d81417) [stable]", "grok-build"),
    configDir: process.env.OPENCODEX_HOME!, profileRoot: join(root, "profiles"), requireSignedInProfile: false,
  });

  test("a Grok turn reads the version, answers, and an abort in the next turn leaves no process", async () => {
    expect(await turn(grok(), request("grok-build", "hi"))).toMatchObject([{ type: "text_delta", text: "visible" }, { type: "done" }]);
    const controller = new AbortController();
    let pids: number[] = [];
    await turn(grok(), { ...request("grok-build", "wait for the cancel"), _acpResumeOwner: undefined }, controller.signal, () => {
      pids = starts().at(-1)!.pids;
      expect(pids.map(alive)).toEqual([true, true]);
      controller.abort();
    });
    expect(pids).toHaveLength(2);
    await expectGone(pids);
    expect(await runOptionalShutdownHooks()).toBe(true);
    await expectGone(starts().flatMap(start => start.pids));
  }, 40_000);

  test("Antigravity model discovery reads the version and the catalog through the shim", async () => {
    const found = await discoverAgyModels(process.env.OPENCODEX_HOME!, { name: "default", authority: "test" }, undefined, {
      resolveBinary: () => shim("agy", "1.5.3", "gemini-3.8-flash"),
    });
    expect(found).toMatchObject({ ok: true, models: [{ id: "gemini-3.8-flash" }] });
    await expectGone(starts().flatMap(start => start.pids));
  }, 30_000);

  // A kept CLI exits at the end of its input. The tree kill has to come first, or nothing confirms the cleanup.
  test.each([
    ["Antigravity", () => createAgyAcpAdapter(row("agy-acp"), { resolveBinary: () => shim("agy", "1.5.3", "gemini-3.8-flash") }), "gemini-3.8-flash"],
    ["Cursor", () => createCursorAcpAdapter(row("cursor-acp"), { resolveBinary: () => shim("cursor-agent", "cursor-agent 2026.12.01", "auto") }), "auto"],
  ] as const)("a kept %s session is reaped with a confirmed cleanup", async (_, adapter, model) => {
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await turn(adapter(), request(model, "hi"))).toMatchObject([{ type: "text_delta", text: "visible" }, { type: "done" }]);
      const pids = await running();
      // The version command had ended by itself before its own reap. Only the kept session counts.
      warnings.mockClear();
      expect(await runOptionalShutdownHooks()).toBe(true);
      await expectGone(pids);
      expect(warnings.mock.calls.flat().filter(text => String(text).includes("cleanup"))).toEqual([]);
    } finally { warnings.mockRestore(); }
  }, 40_000);
});
