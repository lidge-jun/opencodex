/** Account choice and same-turn failover on the Antigravity ACP adapter. No real agy runs. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parity from "../fixtures/acp-parity/agy-usage-cases.json";
import { clearKeptSessionsForTests } from "../../src/adapters/agy-acp/adapter";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { agyPoolStatus, chooseAgyAccount, clearAgyPoolStateForTests, noteAgyQuotaRefusal, noteAgySignedOut, poolProvider, type AgyPoolContext } from "../../src/adapters/agy-acp/pool";
import type { AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { loginMarkerFile, loginRevision, selectProfile } from "../../src/adapters/agy-acp/profiles";
import { runWithFeatureSnapshot } from "../../src/features/kill-switches";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import { clearAgyUsageCacheForTests, readAgyAccountQuota, type AgyUsageDeps } from "../../src/adapters/agy-acp/usage";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import type { AccountPoolStrategy } from "../../src/providers/account-pool/selector";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { FakeChild, parsed, run, script } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

const BANNER = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits.\n";
let dir = "", profiles = "", config = "";
let usageCalls: string[][] = [];
/** `agy usage` answer per account label. */
let usage: Record<string, { code: number; stdout: string; stderr: string }> = {};

const reading = (gemini: number, thirdParty = 1) => ({ code: 0, stderr: "", stdout: JSON.stringify({
  ...(parity.cases[0]!.stdout as Record<string, unknown>),
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: gemini, reset_time: "2099-01-01T00:00:00Z" }] },
    { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: thirdParty, reset_time: "2099-01-01T00:00:00Z" }] },
  ] } },
}) });

function account(name: string): void {
  mkdirSync(join(profiles, name, "antigravity-cli"), { recursive: true });
  for (const path of [profiles, join(profiles, name)]) chmodSync(path, 0o700);
  writeFileSync(join(profiles, name, "antigravity-cli", "antigravity-oauth-token"), "fixture", { mode: 0o600 });
}
const labelOf = (args: readonly string[]): string => {
  const at = args.findIndex(arg => arg === "--gemini-dir" || arg === "--gemini_dir");
  return at < 0 ? "default" : args[at + 1]!.split("/").at(-1)!;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocx-agy-pool-"));
  profiles = join(dir, "profiles"); config = join(dir, "home");
  usageCalls = []; usage = {};
  account("one"); account("two");
  for (const clear of [clearAgyPoolStateForTests, clearAgyUsageCacheForTests, clearAgyVersionCacheForTests, clearKeptSessionsForTests]) clear();
});
afterEach(() => {
  for (const clear of [clearAgyPoolStateForTests, clearAgyUsageCacheForTests, clearAgyVersionCacheForTests, clearKeptSessionsForTests]) clear();
  rmSync(dir, { recursive: true, force: true });
});

const usageDeps = (): AgyUsageDeps => ({
  binary: process.execPath, profiles,
  run: async (_binary, args) => {
    if (args[0] === "--version") return { code: 0, stdout: "1.6.4", stderr: "" };
    if (args[0] === "help") return { code: 0, stdout: "", stderr: "  usage  Show account quota usage" };
    usageCalls.push(args);
    return usage[labelOf(args)] ?? { code: 2, stdout: "", stderr: "offline" };
  },
});
const context = (provider: Partial<OcxProviderConfig> = {}): AgyPoolContext =>
  ({ provider: { quotaPolling: false, ...provider } as AgyPoolContext["provider"], configDir: config, profiles, usage: usageDeps() });
const readAll = async () => {
  for (const name of ["default", "one", "two"]) {
    await readAgyAccountQuota({ providerName: "antigravity-acp", account: name, provider: {}, configDir: config, deps: usageDeps() }, true);
  }
};
const choose = (strategy: AccountPoolStrategy | undefined, model = "gemini-4-argon", extra: { tried?: string[]; conversation?: string; now?: number } = {}) => {
  const decision = chooseAgyAccount(context({ accountPoolStrategy: strategy }), { model, tried: extra.tried, now: extra.now, conversation: () => extra.conversation });
  return decision.ok ? decision.id : decision.reason;
};

describe.skipIf(process.platform === "win32")("account choice", () => {
  test("sticky starts on the selected account and starts over when an account is selected again", () => {
    expect(choose(undefined)).toBe("default");
    selectProfile("one", config, profiles);
    expect(choose(undefined)).toBe("one");
    noteAgyQuotaRefusal(context(), "one", "gemini-4-argon");
    expect(choose(undefined)).toBe("two");
    expect(agyPoolStatus(context())).toMatchObject({ strategy: "sticky-cache", current: ["two", "one"], cooldowns: { one: expect.any(Number) } });
    // The cooldown is over, but the conversation cache now lives on the new account.
    expect(choose(undefined, "gemini-4-argon", { now: Date.now() + 10 * 60_000 })).toBe("two");
    selectProfile("one", config, profiles);
    expect(choose(undefined, "gemini-4-argon", { now: Date.now() + 10 * 60_000 })).toBe("one");
  });

  test("Gemini and third-party models have separate quotas", async () => {
    usage = { default: reading(0), one: reading(1, 0), two: reading(1) };
    await readAll();
    expect(choose(undefined, "gemini-4-argon")).toBe("one");
    expect(choose(undefined, "claude-opus-5-5")).toBe("default");
    expect(choose("least-used", "claude-opus-5-5")).toBe("default");
    noteAgyQuotaRefusal(context(), "default", "claude-opus-5-5");
    expect(choose(undefined, "claude-opus-5-5")).toBe("two");
  });

  test("least-used takes the most quota left, round-robin rotates, pinned stays", async () => {
    usage = { default: reading(0.2), one: reading(0.3), two: reading(0.9) };
    await readAll();
    expect(choose("least-used")).toBe("two");
    expect([choose("round-robin"), choose("round-robin"), choose("round-robin"), choose("round-robin")]).toEqual(["default", "one", "two", "default"]);
    expect(choose("round-robin", undefined, { conversation: "two" })).toBe("two");
    selectProfile("one", config, profiles);
    noteAgyQuotaRefusal(context(), "one", "gemini-4-argon");
    expect(choose("pinned")).toBe("one");
  });

  test("a signed-out account is skipped, and none left asks for a sign-in", async () => {
    const signedOut = { code: 1, stdout: "", stderr: "Error: Please sign in to view account usage." };
    usage = { default: signedOut, one: reading(1), two: reading(1) };
    await readAll();
    expect(choose(undefined)).toBe("one");
    usage = { default: signedOut, one: signedOut, two: signedOut };
    await readAll();
    clearAgyPoolStateForTests();
    expect(choose(undefined)).toBe("needs_login");
  });

  test("selecting an account ends its cooldown, and a newer reading with quota left only shortens it", async () => {
    const WEEK = 6 * 24 * 60 * 60_000, start = Date.now();
    choose(undefined);
    noteAgyQuotaRefusal(context(), "default", "gemini-4-argon", start + WEEK, start);
    usage = { default: reading(0), one: reading(1), two: reading(1) };
    await Bun.sleep(5);
    await readAll();
    expect(agyPoolStatus(context()).cooldowns.default).toBe(start + WEEK);
    usage.default = reading(1);
    await readAll();
    // The CLI just refused this model, so the account still waits the default five minutes.
    expect(agyPoolStatus(context()).cooldowns.default).toBe(start + 5 * 60_000);
    expect(choose(undefined)).toBe("one");
    noteAgyQuotaRefusal(context(), "default", "gemini-4-argon", Date.now() + WEEK);
    selectProfile("default", config, profiles);
    expect(choose(undefined)).toBe("default");
    expect(agyPoolStatus(context()).cooldowns).toEqual({});
  });

  test("a shortened cooldown stays short when the reading that shortened it is old", async () => {
    const start = Date.now();
    const noReset = (left: number) => ({ code: 0, stderr: "", stdout: reading(left).stdout.replaceAll(',"reset_time":"2099-01-01T00:00:00Z"', "") });
    choose(undefined);
    for (const name of ["default", "one", "two"]) noteAgyQuotaRefusal(context(), name, "gemini-4-argon", start + 6 * 24 * 60 * 60_000, start);
    await Bun.sleep(5);
    usage = { default: noReset(1), one: noReset(1), two: noReset(1) };
    await readAll();
    expect(agyPoolStatus(context(), start + 2 * 60_000).cooldowns.default).toBe(start + 5 * 60_000);
    expect(choose(undefined, "gemini-4-argon", { now: start + 6 * 60_000 })).toBe("default");
  });

  test("an account a turn found signed out is skipped until a newer reading, a new selection or five minutes", async () => {
    const start = Date.now();
    choose(undefined);
    noteAgySignedOut(context(), "default", "gemini-4-argon", start);
    expect(choose(undefined, "gemini-4-argon", { now: start + 1 })).toBe("one");
    expect(choose("round-robin", "gemini-4-argon", { now: start + 1 })).toBe("one");
    expect(choose("least-used", "gemini-4-argon", { now: start + 1 })).toBe("one");
    expect(choose("least-used", "gemini-4-argon", { now: start + 5 * 60_000 })).toBe("default");
    noteAgySignedOut(context(), "default", "gemini-4-argon");
    await Bun.sleep(5);
    usage = { default: reading(1), one: reading(0.5), two: reading(0.5) };
    await readAll();
    expect(choose("least-used")).toBe("default");
    noteAgySignedOut(context(), "default", "gemini-4-argon");
    selectProfile("default", config, profiles);
    expect(choose(undefined)).toBe("default");
  });

  test("a missing reading is fetched in the background only while polling is on", async () => {
    usage = { default: reading(1), one: reading(1), two: reading(1) };
    choose(undefined);
    await Bun.sleep(20);
    expect(usageCalls).toHaveLength(0);
    expect(chooseAgyAccount(context({ quotaPolling: true }), { model: "gemini-4-argon" })).toEqual({ ok: true, id: "default" });
    const deadline = Date.now() + 5_000;
    while (usageCalls.length < 3 && Date.now() < deadline) await Bun.sleep(10);
    expect(usageCalls.map(labelOf).sort()).toEqual(["default", "one", "two"]);
  });
});

/** Run one turn against accounts that either answer or report exhausted quota. */
async function turn(answers: Record<string, "ok" | "banner" | "rpc" | "late" | "login" | "signed-out">, options: {
  provider?: Partial<OcxProviderConfig>; parsed?: OcxParsedRequest; sendAccounting?: unknown; resume?: boolean; afterPrompt?: (account: string) => void;
} = {}) {
  const launched: string[] = [];
  const harness = await run(script(), {
    provider: { quotaPolling: false, ...options.provider }, parsed: options.parsed, sendAccounting: options.sendAccounting as never,
    deps: {
      pool: { configDir: config, profiles, usage: usageDeps() },
      probeVersion: async () => ({ ok: true, version: "1.6.4" }),
      spawn: (_binary, args) => {
        const label = labelOf(args);
        launched.push(label);
        const child = new FakeChild();
        const answer = answers[label] ?? "ok";
        script((frame, api) => {
          if (answer === "login" && frame.method === "session/new") {
            api.error(frame.id, -32000, "Authentication required");
            return true;
          }
          if (frame.method !== "session/prompt") return;
          options.afterPrompt?.(label);
          if (answer === "ok" || answer === "login") return;
          if (answer === "signed-out") {
            api.error(frame.id, -32000, "Authentication required");
            return true;
          }
          if (answer === "late") api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer " } });
          if (answer === "banner") {
            api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: BANNER } });
            api.reply(frame.id, { stopReason: "end_turn" });
          } else api.error(frame.id, -32603, "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model.");
          return true;
        }, { resume: options.resume })(child, []);
        return child as unknown as AgyAcpChild;
      },
    },
  });
  return { events: harness.events, launched };
}
const terminalOf = (events: Awaited<ReturnType<typeof turn>>["events"]) => events.filter(event => event.type === "done" || event.type === "error");

describe.skipIf(process.platform === "win32")("same-turn failover", () => {
  test.each(["banner", "rpc"] as const)("a quota refusal (%s) moves the turn to the next account unseen", async kind => {
    const result = await turn({ default: kind });
    expect(result.launched).toEqual(["default", "one"]);
    expect(result.events.some(event => event.type === "error")).toBe(false);
    expect(terminalOf(result.events)).toEqual([{ type: "done" }]);
    // The next turn goes straight to the account that served.
    expect((await turn({ default: kind })).launched).toEqual(["one"]);
  });

  test.each(["quota", "success", "sign-out"] as const)("credential refresh preserves %s bookkeeping", async outcome => {
    const provider = { accountPoolStrategy: "round-robin" as const };
    const pool = context(provider);
    const model = parsed().modelId;
    // Start the round on one. Two is the next account after a refusal.
    expect(choose("round-robin", model)).toBe("default");
    const result = await turn(outcome === "quota" ? { one: "rpc" } : outcome === "sign-out" ? { one: "signed-out" } : {}, {
      provider,
      afterPrompt: account => {
        if (account !== "one") return;
        if (outcome === "success") noteAgyQuotaRefusal(pool, account, model);
        const fresh = join(dir, "refresh");
        writeFileSync(fresh, "updated", { mode: 0o600 });
        renameSync(fresh, join(profiles, account, "antigravity-cli", "antigravity-oauth-token"));
      },
    });
    expect(result.launched).toEqual(outcome === "success" ? ["one"] : ["one", "two"]);
    const status = agyPoolStatus(pool);
    if (outcome === "quota") expect(status.cooldowns.one).toBeNumber();
    else expect(status.cooldowns.one).toBeUndefined();
    if (outcome === "success") expect(choose("round-robin", model)).toBe("two");
    expect(choose("round-robin", model)).toBe("default");
    expect(choose("round-robin", model)).toBe(outcome === "success" ? "one" : "two");
  });

  test("every account is tried once and the client gets one 429", async () => {
    const result = await turn({ default: "banner", one: "rpc", two: "banner" });
    expect(result.launched).toEqual(["default", "one", "two"]);
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ type: "error", status: 429, code: "agy_acp_quota_exhausted" })]);
    const next = await turn({});
    expect(next.launched).toEqual([]);
    expect(terminalOf(next.events)).toEqual([expect.objectContaining({ status: 429, message: expect.stringContaining("Every signed-in Antigravity account is out of quota") })]);
  });

  test("a signed-out account passes the turn on, unseen and without counting as a send", async () => {
    const sends: unknown[] = [];
    const result = await turn({ default: "login" }, { sendAccounting: { onPhysicalSend: (send: unknown) => { sends.push(send); } } });
    expect(result.launched).toEqual(["default", "one"]);
    expect(terminalOf(result.events)).toEqual([{ type: "done" }]);
    expect(sends).toEqual([{ ordinal: 1 }]);
    const provider = { accountPoolStrategy: "round-robin" as const };
    expect((await turn({ default: "login" }, { provider })).launched).toEqual(["one"]);
    expect((await turn({ default: "login" }, { provider })).launched).toEqual(["two"]);
    expect((await turn({ default: "login" }, { provider })).launched).toEqual(["one"]);
  });

  test("an exhausted account keeps its 429 when only signed-out accounts are left, and serves again after the wait", async () => {
    selectProfile("one", config, profiles);
    const result = await turn({ one: "banner", two: "login", default: "login" });
    expect(result.launched).toEqual(["one", "two", "default"]);
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ status: 429, code: "agy_acp_quota_exhausted" })]);
    expect(agyPoolStatus(context()).current).toEqual(["one"]);
    expect(choose(undefined, "gemini-4-argon", { now: Date.now() + 5 * 60_000 - 1_000 })).toBe("exhausted");
    expect(choose(undefined, "gemini-4-argon", { now: Date.now() + 5 * 60_000 + 1_000 })).toBe("one");
  });

  test("when every account is signed out the client is asked to sign in", async () => {
    const result = await turn({ default: "login", one: "login", two: "login" });
    expect(result.launched).toEqual(["default", "one", "two"]);
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ status: 401, code: "agy_login_required" })]);
  });

  test("a refusal after visible output is not retried, but the account cools down", async () => {
    const result = await turn({ default: "late" });
    expect(result.launched).toEqual(["default"]);
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ status: 429 })]);
    expect((await turn({})).launched).toEqual(["one"]);
  });

  test("pinned and a single account never move", async () => {
    expect((await turn({ default: "banner" }, { provider: { accountPoolStrategy: "pinned" } })).launched).toEqual(["default"]);
    rmSync(profiles, { recursive: true, force: true });
    clearAgyPoolStateForTests();
    expect((await turn({ default: "banner" })).launched).toEqual(["default"]);
    // The CLI is asked again: with one account there is nothing to protect it from.
    expect((await turn({})).launched).toEqual(["default"]);
    expect(agyPoolStatus(context()).cooldowns).toEqual({});
  });

  test("each move spends the send budget and is reported as a rate-limit recovery", async () => {
    const sends: unknown[] = [];
    const budget = createRequestExecutionBudget();
    await turn({ default: "banner" }, { sendAccounting: { sendBudget: budget, onPhysicalSend: (send: unknown) => { sends.push(send); } } as never });
    expect(sends).toEqual([{ ordinal: 1 }, { ordinal: 2, recovery: "rate-limit-429" }]);
    expect(budget.used).toBe(2);
  });

  test("a spent send budget ends with the account's own refusal", async () => {
    const budget = createRequestExecutionBudget({ maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 } as never);
    const result = await turn({ default: "banner" }, { sendAccounting: { sendBudget: budget } as never });
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ status: 429, code: "agy_acp_quota_exhausted" })]);
  });

  test("round-robin keeps a follow-up on the account that holds its session", async () => {
    const provider = { accountPoolStrategy: "round-robin" as const };
    expect((await turn({}, { provider, resume: true })).launched).toEqual(["default"]);
    const followUp = parsed();
    followUp.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "and then?" }] as never;
    expect((await turn({}, { provider, parsed: followUp, resume: true })).launched).toEqual([]); // the live process answers
    expect((await turn({}, { provider, resume: true })).launched).toEqual(["one"]);
  });
});

describe.skipIf(process.platform === "win32")("the acp-pool kill switch", () => {
  beforeEach(() => { openFeatureSafetyHome(); });
  afterEach(() => { closeFeatureSafetyHome(); });

  test.each([undefined, "least-used", "round-robin"] as const)("%s: a turn stays on the selected account and ends with its refusal", async accountPoolStrategy => {
    selectProfile("one", config, profiles);
    disableInFile("acp-pool");
    const result = await turn({ one: "banner" }, { provider: { accountPoolStrategy } });
    expect(result.launched).toEqual(["one"]);
    expect(terminalOf(result.events)).toEqual([expect.objectContaining({ status: 429, code: "agy_acp_quota_exhausted" })]);
    // The next turn asks the same account again, whatever the last one learned.
    expect((await turn({}, { provider: { accountPoolStrategy } })).launched).toEqual(["one"]);
  });

  test("a turn that started with the pool may still switch, and the next one may not", async () => {
    await runWithFeatureSnapshot(async () => {
      disableInFile("acp-pool");
      expect((await turn({ default: "banner" })).launched).toEqual(["default", "one"]);
    });
    expect((await turn({ default: "banner" })).launched).toEqual(["default"]);
  });

  test("the account list shows the pinned account", () => {
    expect(agyPoolStatus({ ...context(), provider: poolProvider(context().provider) }).strategy).toBe("sticky-cache");
    disableInFile("acp-pool");
    expect(agyPoolStatus({ ...context(), provider: poolProvider(context().provider) })).toMatchObject({ strategy: "pinned", current: ["default"] });
  });
});

describe.skipIf(process.platform === "win32")("AGY tool continuation ownership", () => {
  const deps = () => ({
    pool: { configDir: config, profiles, usage: usageDeps() },
    probeVersion: async () => ({ ok: true as const, version: "1.6.4" }),
    createWorkspace: async () => {
      const workspace = mkdtempSync(join(dir, "turn-"));
      return { dir: workspace, tmp: workspace, remove: async () => {} };
    },
  });

  async function holdTool(duringPrep?: () => void, account = "one") {
    const provider = { quotaPolling: false, accountPoolStrategy: account === "default" ? "round-robin" as const : undefined };
    selectProfile(account, config, profiles);
    const request = parsed();
    request.context.tools = [{ name: "read_fixture", description: "Read", parameters: { type: "object", properties: {} } }];
    let prompt: unknown;
    const first = await run(script((frame, api) => {
      if (frame.method === "session/prompt" && prompt === undefined) {
        prompt = frame.id;
        api.notify({ sessionUpdate: "tool_call", toolCallId: "local", name: "mcp_opencodex_read_fixture", rawInput: {} });
        return true;
      }
      if (frame.method === "session/cancel") {
        api.reply(prompt, { stopReason: "cancelled" });
        return true;
      }
    }, { resume: true }), {
      parsed: request, provider,
      deps: { ...deps(), fitImages: async input => { duringPrep?.(); return input; } },
    });
    expect(labelOf(first.args)).toBe(account);
    const call = first.events.find(event => event.type === "tool_call_start");
    if (!call) throw new Error("missing tool call");
    const follow = parsed();
    follow.context.tools = request.context.tools;
    follow.context.messages.push(
      { role: "assistant", timestamp: 0, content: [{ type: "toolCall", id: call.id, name: call.name, arguments: {} }] },
      { role: "toolResult", toolCallId: call.id, toolName: call.name, content: "tool-result-453", isError: false, timestamp: 0 },
    );
    return async () => {
      const next = await run(script(), { parsed: follow, provider, deps: deps() });
      if (account === "default") {
        expect(next.sent.map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
        expect(JSON.stringify(next.sent.at(-1))).toContain("tool-result-453");
      }
      expect(terminalOf(next.events)).toEqual([{ type: "done" }]);
      const dispatches = [first, next].flatMap(h => h.sent.filter(f => f.method === "session/prompt").map(() => labelOf(h.args)));
      return dispatches;
    };
  }

  test.each([false, true])("an unverifiable default tool follow-up respects cooldown (%s)", async cooling => {
    delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
    try {
      const follow = await holdTool(undefined, "default");
      if (cooling) noteAgyQuotaRefusal(context(), "default", "gemini-3.8-flash");
      expect(await follow()).toEqual(["default", cooling ? "one" : "default"]);
    } finally { process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1"; }
  });

  test.each(["signed out", "ineligible", "empty window"] as const)("a held login marked %s cannot receive the next prompt", async verdict => {
    const resume = await holdTool();
    if (verdict === "signed out") noteAgySignedOut(context(), "one", "gemini-3.8-flash");
    else {
      usage = { one: verdict === "ineligible" ? { code: 1, stdout: "", stderr: "Eligibility check failed" } : reading(0) };
      await readAll();
    }
    expect(await resume()).toEqual(["one", "two"]);
  });

  test("a selection made during tool preparation governs the continuation", async () => {
    const resume = await holdTool(() => selectProfile("two", config, profiles));
    expect(await resume()).toEqual(["one", "two"]);
  });

  test("an unchanged selection permits a held login to waive only the cooldown", async () => {
    const resume = await holdTool();
    noteAgyQuotaRefusal(context(), "one", "gemini-3.8-flash");
    expect(choose(undefined, "gemini-3.8-flash")).toBe("two");
    expect(await resume()).toEqual(["one", "one"]);
    expect(choose(undefined, "gemini-3.8-flash")).toBe("two");
  });

  test("a login replaced while reaping a transient failure refuses caller and adapter retries", async () => {
    selectProfile("one", config, profiles);
    const budget = createRequestExecutionBudget();
    const sends: number[] = [];
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
      return true;
    }), {
      provider: { quotaPolling: false },
      deps: { ...deps(), reap: async () => {
        writeFileSync(loginMarkerFile("one", profiles), "new-login");
      } },
      sendAccounting: { sendBudget: budget, onPhysicalSend: send => sends.push(send.ordinal) },
    });
    expect(result.spawned).toBe(1);
    expect(result.sent.filter(frame => frame.method === "session/prompt")).toHaveLength(1);
    expect(sends).toEqual([1]);
    expect(budget.used).toBe(1);
    expect(terminalOf(result.events)).toMatchObject([{ type: "error", code: "agy_acp_unavailable", retryable: false }]);
  });

  test.each(["initial prep", "retry prep", "initial dispatch", "retry dispatch"] as const)(
    "a fresh sign-in during %s stops the turn before it writes to the new login", async phase => {
      selectProfile("one", config, profiles);
      const retry = phase.startsWith("retry");
      const target = retry ? 2 : 1;
      let preparations = 0, dispatches = 0;
      const replaceLogin = () => writeFileSync(loginMarkerFile("one", profiles), "new-login");
      const budget = createRequestExecutionBudget();
      const sends: number[] = [];
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt" || !retry || preparations !== 1) return;
        api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
        return true;
      }), {
        provider: { quotaPolling: false },
        deps: { ...deps(), fitImages: async input => {
          if (++preparations === target && phase.endsWith("prep")) replaceLogin();
          return input;
        } },
        sendAccounting: {
          sendBudget: budget,
          beforePhysicalSend: () => { if (++dispatches === target && phase.endsWith("dispatch")) replaceLogin(); },
          onPhysicalSend: send => sends.push(send.ordinal),
        },
      });
      expect(preparations).toBe(target);
      expect(result.spawned).toBe(phase.endsWith("prep") ? target - 1 : target);
      expect(result.sent.filter(frame => frame.method === "session/prompt")).toHaveLength(target - 1);
      expect(sends).toEqual(retry ? [1] : []);
      expect(budget.used).toBe(target - 1);
      expect(terminalOf(result.events)).toMatchObject([{ type: "error", retryable: false }]);
    },
  );

  test.each(["eligible", "cooldown", "signed out", "new login", "other owner", "new lifetime", "unrelated"] as const)(
    "round-robin routes an unverifiable default follow-up without session reuse (%s)", async phase => {
      const options = { deps: deps(), provider: { quotaPolling: false, accountPoolStrategy: "round-robin" as const } };
      delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
      try {
        const first = await run(script(undefined, { resume: true }), options);
        expect(labelOf(first.args)).toBe("default");
        const follow = parsed();
        follow.context.messages.push(
          { role: "assistant", timestamp: 0, content: [{ type: "text", text: phase === "unrelated" ? "different" : "hello" }] },
          { role: "user", content: "continue", timestamp: 1 },
        );
        if (phase === "cooldown") noteAgyQuotaRefusal(context(), "default", follow.modelId);
        if (phase === "signed out") noteAgySignedOut(context(), "default", follow.modelId);
        if (phase === "new login") writeFileSync(loginMarkerFile("default", profiles), "");
        if (phase === "other owner") follow._acpResumeOwner = { ...follow._acpResumeOwner!, key: "another" };
        if (phase === "new lifetime") follow._acpResumeOwner = { ...follow._acpResumeOwner!, signal: new AbortController().signal };
        const next = await run(script(undefined, { resume: true }), { ...options, parsed: follow });
        expect(labelOf(next.args)).toBe(phase === "eligible" ? "default" : "one");
        expect(next.sent.map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
        expect(JSON.stringify(next.sent.at(-1))).toContain("hi there");
        expect(terminalOf(next.events)).toEqual([{ type: "done" }]);
      } finally { process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1"; }
    },
  );

  test.each(["missing", "replaced", "unselected"] as const)("default sessions require the original file generation (%s)", async phase => {
    const previous = process.env.HOME;
    const home = join(dir, "default-login");
    const data = join(home, ".gemini", "antigravity-cli");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const live = join(data, "antigravity-oauth-token");
    if (phase !== "missing") writeFileSync(live, "first", { mode: 0o600 });
    try {
      process.env.HOME = home;
      if (phase === "unselected") delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
      const options = { deps: deps(), provider: { quotaPolling: false } };
      const first = await run(script(undefined, { resume: true }), options);
      expect(terminalOf(first.events)).toEqual([{ type: "done" }]);
      if (phase === "replaced") {
        const fresh = join(dir, "fresh");
        writeFileSync(fresh, "other", { mode: 0o600 });
        renameSync(fresh, live);
      }
      const follow = parsed();
      follow.context.messages.push(
        { role: "assistant", timestamp: 0, content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "continue", timestamp: 1 },
      );
      const next = await run(script(undefined, { resume: true }), { ...options, parsed: follow });
      expect(next.sent.map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
      expect(terminalOf(next.events)).toEqual([{ type: "done" }]);
    } finally {
      process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1";
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  });

  test.each(["swap", "unreadable", "missing", "unselected", "unchanged"] as const)(
    "default retry requires a verified live file generation (%s)", async phase => {
      const previous = process.env.HOME;
      const home = join(dir, "user");
      const data = join(home, ".gemini", "antigravity-cli");
      mkdirSync(data, { recursive: true, mode: 0o700 });
      const live = join(data, "antigravity-oauth-token");
      const staged = join(dir, "staged");
      const canary = crypto.randomUUID();
      if (phase !== "missing") writeFileSync(live, crypto.randomUUID(), { mode: 0o600 });
      writeFileSync(staged, canary, { mode: 0o600 });
      if (phase === "swap") for (const path of [live, staged]) utimesSync(path, 1700000000, 1700000000);
      writeFileSync(loginMarkerFile("default", profiles), "original");
      const marker = loginRevision("default", profiles);
      const budget = createRequestExecutionBudget();
      let prompts = 0;
      try {
        process.env.HOME = home;
        if (phase === "unselected") delete process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE;
        const result = await run(script((frame, api) => {
          if (frame.method !== "session/prompt" || ++prompts !== 1) return;
          if (phase === "swap") renameSync(staged, live);
          if (phase === "unreadable") chmodSync(live, 0o000);
          api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
          return true;
        }), { deps: deps(), provider: { quotaPolling: false }, sendAccounting: { sendBudget: budget } });
        if (phase === "unselected") expect(result.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
        else expect(result.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
        expect(loginRevision("default", profiles)).toBe(marker);
        expect(JSON.stringify(result.events).includes(canary)).toBe(false);
        expect(prompts).toBe(phase === "unchanged" ? 2 : 1);
        expect(budget.used).toBe(prompts);
        expect(result.spawned).toBe(prompts);
        expect(terminalOf(result.events)).toMatchObject(phase === "unchanged" ? [{ type: "done" }]
          : [{ type: "error", code: "agy_acp_unavailable", retryable: false }]);
      } finally {
        process.env.OPENCODEX_AGY_DEFAULT_FILE_STORAGE = "1";
        if (previous === undefined) delete process.env.HOME;
        else process.env.HOME = previous;
      }
    },
  );

  test.each(["admission", "launch", "dispatch", "unreadable", "unchanged"] as const)(
    "a named retry checks the actual credential generation with a stale marker at %s", async phase => {
      selectProfile("one", config, profiles);
      const home = join(profiles, "one");
      const live = join(home, "antigravity-cli", "antigravity-oauth-token");
      const staged = join(dir, "staged");
      const canary = crypto.randomUUID();
      writeFileSync(live, crypto.randomUUID());
      writeFileSync(staged, canary, { mode: 0o600 });
      // Even file length and mtime agree. Only the credential moves, as in commitRelogin.
      for (const file of [live, staged]) utimesSync(file, 1700000000, 1700000000);
      writeFileSync(loginMarkerFile("one", profiles), "original");
      const marker = loginRevision("one", profiles);
      expect(marker).toBeDefined();
      let prompts = 0, prepared = 0, fences = 0, reaps = 0;
      const sends: number[] = [];
      const budget = createRequestExecutionBudget();
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt" || ++prompts !== 1) return;
        api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
        return true;
      }), {
        provider: { quotaPolling: false },
        deps: {
          ...deps(),
          reap: async () => {
            if (++reaps !== 1) return;
            if (phase === "admission") renameSync(staged, live);
            if (phase === "unreadable") chmodSync(live, 0o000);
          },
          fitImages: async input => {
            if (++prepared === 2 && phase === "launch") renameSync(staged, live);
            return input;
          },
        },
        sendAccounting: {
          sendBudget: budget, onPhysicalSend: send => sends.push(send.ordinal),
          beforePhysicalSend: () => { if (++fences === 2 && phase === "dispatch") renameSync(staged, live); },
        },
      });
      expect(loginRevision("one", profiles)).toBe(marker);
      expect(labelOf(result.args)).toBe("one");
      expect(result.env.GEMINI_HOME).toBe(home);
      expect(result.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
      expect(JSON.stringify(result.events).includes(canary)).toBe(false);
      const success = phase === "unchanged";
      expect(prompts).toBe(success ? 2 : 1);
      expect(result.spawned).toBe(success || phase === "dispatch" ? 2 : 1);
      expect(prepared).toBe(phase === "admission" || phase === "unreadable" ? 1 : 2);
      expect(sends).toEqual(success ? [1, 2] : [1]);
      expect(budget.used).toBe(prompts);
      expect(terminalOf(result.events)).toMatchObject(success ? [{ type: "done" }]
        : [{ type: "error", code: "agy_acp_unavailable", retryable: false }]);
    },
  );

  test("a kept child and its session cannot cross a named credential replacement with no marker update", async () => {
    selectProfile("one", config, profiles);
    const options = { deps: deps(), provider: { quotaPolling: false } };
    const first = await run(script(undefined, { resume: true }), options);
    expect(terminalOf(first.events)).toEqual([{ type: "done" }]);
    const staged = join(dir, "staged");
    writeFileSync(staged, "changed", { mode: 0o600 });
    renameSync(staged, join(profiles, "one", "antigravity-cli", "antigravity-oauth-token"));
    const follow = parsed();
    follow.context.messages.push(
      { role: "assistant", timestamp: 0, content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "continue", timestamp: 1 },
    );
    const next = await run(script(undefined, { resume: true }), { ...options, parsed: follow });
    expect(terminalOf(next.events)).toEqual([{ type: "done" }]);
    expect(first.sent.filter(frame => frame.method === "session/prompt")).toHaveLength(1);
    expect(next.sent.map(frame => frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
  });
});
