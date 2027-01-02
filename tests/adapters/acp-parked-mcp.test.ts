/** The nine rules for parked tool calls and account switching, driven against real agent processes. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AcpAccountSwitchError, acpAgentSupportsHttpMcp, acpMaxParkMs, createAcpAccountSwitchGuard, createAcpSessionPool, openAcpToolBridge,
  type AcpLiveChildHandle,
} from "../../src/adapters/acp-core";
import { runWithFeatureSnapshot } from "../../src/features/kill-switches";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import {
  QUOTA_ERROR, callsOf, createDriver, followUp, isAlive, newOwner, requestOf, textOf, until, user,
  type AgentStep, type DriverOptions,
} from "../fixtures/acp-parked-mcp/driver";

const drivers: ReturnType<typeof createDriver>[] = [];
function driver(options: DriverOptions): ReturnType<typeof createDriver> {
  const created = createDriver(options);
  drivers.push(created);
  return created;
}

afterEach(async () => {
  for (const created of drivers.splice(0)) {
    await created.close();
    // Every scenario ends without a surviving agent.
    for (const pid of created.pids) await until(() => !isAlive(pid), "agent exit");
  }
});

const ask = () => requestOf([user("go")]);
const readA: AgentStep = { calls: [{ tool: "read", args: { path: "a" } }] };
const methods = (d: ReturnType<typeof createDriver>, name: string): number => d.entries().filter(entry => entry.method === name).length;
const terminals = (events: readonly { type: string }[]) => events.filter(event => event.type === "done" || event.type === "error");

describe("account switching", () => {
  test("1. a 429 before any output moves the turn to the next account", async () => {
    const d = driver({
      accounts: {
        a: { prompts: [[{ refuse: true, lateText: "late output of a" }]] },
        b: { prompts: [[{ text: "answer of b" }]] },
      },
    });
    const result = await d.request(newOwner().owner, ask());
    expect(result.accounts).toEqual(["a", "b"]);
    expect(result.decisions).toEqual([{ allowed: true }]);
    expect(result.events).toEqual([{ type: "text_delta", text: "answer of b" }, { type: "done" }]);
  });

  test.each([
    ["text", { text: "partial" }, { type: "text_delta", text: "partial" }],
    ["reasoning", { think: "partial" }, { type: "thinking_delta", thinking: "partial" }],
  ] as const)("2. a 429 after %s keeps the account", async (_name, step, event) => {
    const d = driver({ accounts: { a: { prompts: [[step, { refuse: true }]] }, b: { prompts: [[{ text: "b" }]] } } });
    const result = await d.request(newOwner().owner, ask());
    expect(result.decisions).toEqual([{ allowed: false, reason: "output_emitted" }]);
    expect(result.accounts).toEqual(["a"]);
    expect(d.pids).toHaveLength(1);
    expect(result.events).toEqual([event, QUOTA_ERROR]);
  });

  test("3. a 429 after a tool call keeps the account", async () => {
    // The agent refuses after its call was emitted and before the turn is parked.
    const d = driver({
      accounts: {
        a: { prompts: [[{ startCall: { tool: "read" } }, { waitMs: 200 }, { refuse: true }]] },
        b: { prompts: [[{ text: "b" }]] },
      },
    });
    const result = await d.request(newOwner().owner, ask(), { beforePark: () => new Promise(resolve => setTimeout(resolve, 600)) });
    expect(callsOf(result.events)).toHaveLength(1);
    expect(result.decisions).toEqual([{ allowed: false, reason: "output_emitted" }]);
    expect(result.accounts).toEqual(["a"]);
    expect(d.pids).toHaveLength(1);
    expect(result.events.at(-1)).toEqual(QUOTA_ERROR);
  });

  test("a refusal right after the results were delivered may switch and replays the history", async () => {
    const d = driver({
      accounts: {
        a: { prompts: [[{ startCall: { tool: "read" } }, { waitMs: 600 }, { refuse: true }]] },
        b: { prompts: [[{ text: "b continues" }]] },
      },
      // The fixture agent reports a delivered result as text. An error result stays silent.
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const next = followUp(ask(), first.events, () => "result-1");
    const last = next.context.messages.at(-1)!;
    const second = await d.request(owner, requestOf([...next.context.messages.slice(0, -1), { ...last, isError: true } as typeof last]));
    expect(second.resumption).toBe("in_place");
    expect(second.accounts).toEqual(["a", "b"]);
    expect(textOf(second.events)).toBe("b continues");
    expect(d.entries().findLast(entry => entry.prompt)?.prompt).toContain("result-1");
  });
});

describe("parked tool calls", () => {
  test("4. a tool wait locks the account and the same prompt continues with the result", async () => {
    const d = driver({ accounts: { b: { prompts: [] }, a: { prompts: [[{ text: "reading " }, readA, { text: " done" }]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask(), { account: "a" });
    expect(textOf(first.events)).toBe("reading ");
    expect(callsOf(first.events)).toMatchObject([{ name: "read", args: { path: "a" } }]);
    expect(first.events.at(-1)).toEqual({ type: "done", stopReason: "tool_use" });
    // While the call waits, a switch is refused although this also covers a 429.
    expect(first.decisions).toEqual([{ allowed: false, reason: "awaiting_tool_result" }]);
    expect(d.pool().parkedCount()).toBe(1);
    if (process.platform !== "win32") {
      expect(Bun.spawnSync(["pgrep", "-P", String(first.pid)]).stdout.toString()).toBe("");
    }

    const next = followUp(ask(), first.events, () => "file-a");
    expect(d.pool().pinnedAccount({ owner, parsed: next })).toBe("a");
    // Another account cannot take the results, and trying leaves the turn waiting.
    await expect(d.request(owner, next, { account: "b" })).rejects.toBeInstanceOf(AcpAccountSwitchError);
    expect(d.pool().parkedCount()).toBe(1);

    const second = await d.request(owner, next);
    expect(second.resumption).toBe("in_place");
    expect(second.accounts).toEqual(["a"]);
    expect(second.pid).toBe(first.pid!);
    expect(textOf(second.events)).toBe("<read:file-a> done");
    expect(d.pids).toHaveLength(1);
    expect(methods(d, "session/prompt")).toBe(1);
    expect(methods(d, "session/cancel")).toBe(0);
    expect(d.entries().filter(entry => entry.result)).toMatchObject([{ result: { tool: "read", text: "file-a", isError: false } }]);
  });

  test("5. parallel calls and concurrent turns stay separate", async () => {
    const both: AgentStep = { calls: [{ tool: "read", args: { n: 1 } }, { tool: "shell", args: { n: 2 } }] };
    const d = driver({ accounts: { a: { prompts: [[both]] } } });
    const owners = [newOwner().owner, newOwner().owner];
    const first = await Promise.all(owners.map(owner => d.request(owner, ask())));
    expect(d.pool().parkedCount()).toBe(2);
    for (const result of first) expect(callsOf(result.events).map(call => call.name).sort()).toEqual(["read", "shell"]);

    const [one, two] = first.map(result => result.bridge!);
    expect(one!.mcpServer.url).not.toBe(two!.mcpServer.url);
    const crossed = await fetch(one!.mcpServer.url, {
      method: "POST",
      headers: { authorization: two!.mcpServer.headers[0]!.value, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(crossed.status).toBe(401);
    const foreignId = callsOf(first[1]!.events)[0]!.id;
    expect(one!.answer(new Map([[foreignId, { content: [] }]]))).toEqual({ ok: false, callId: foreignId, reason: "unknown" });
    // The results of one conversation do not find the turn of the other.
    expect(d.pool().pinnedAccount({ owner: owners[0]!, parsed: followUp(ask(), first[1]!.events, () => "x") })).toBeUndefined();

    const second = await Promise.all(owners.map((owner, index) => {
      const follow = followUp(ask(), first[index]!.events, name => "owner" + index + "-" + name);
      if (index === 1) follow.context.messages.splice(-1, 0, { role: "developer", content: "<recalled_memories>note</recalled_memories>", timestamp: 1 });
      return d.request(owner, follow);
    }));
    second.forEach((result, index) => {
      expect(result.resumption).toBe("in_place");
      expect(result.pid).toBe(first[index]!.pid!);
      const seen = d.entries().filter(entry => entry.pid === result.pid && entry.result).map(entry => entry.result!.text).sort();
      if (index === 1) expect(seen.join("")).toContain("<recalled_memories>note</recalled_memories>");
      expect(seen.map(value => value.split("\n")[0])).toEqual(["owner" + index + "-read", "owner" + index + "-shell"]);
    });
  });

  test("6. an abort before, during or after parking leaves no process, socket or call behind", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA]] } } });

    // The client disconnects while the call is open and the turn is not parked yet.
    const active = new AbortController();
    const aborted = await d.request(newOwner().owner, ask(), {
      signal: active.signal,
      beforePark: () => active.abort(),
    });
    expect(aborted.parked).toBeUndefined();

    // The conversation ends while the turn waits.
    const waiting = newOwner();
    const parked = await d.request(waiting.owner, ask());
    expect(parked.bridge!.oldestPendingAt()).toBeNumber();
    waiting.abort();
    expect(parked.parked!.state()).toBe("disposed");
    expect(await parked.parked!.settled).toBe("disposed");

    // The next request disconnects after it claimed the turn and before it took the child over.
    const claimed = newOwner();
    const third = await d.request(claimed.owner, ask());
    const disconnect = new AbortController();
    await d.request(claimed.owner, followUp(ask(), third.events, () => "x"), {
      signal: disconnect.signal,
      beforeHandoff: () => disconnect.abort(),
    });
    expect(third.parked!.state()).toBe("disposed");
    expect(d.parkedReleases).toEqual(["owner_aborted", "request_aborted"]);

    for (const result of [aborted, parked, third]) {
      await until(() => !isAlive(result.pid!), "agent exit");
      await until(() => result.bridge!.oldestPendingAt() === undefined, "open calls");
    }
    expect(d.pool().parkedCount()).toBe(0);
    await until(() => third.bridge!.oldestPendingAt() === undefined, "closed bridge");
    await expect((async () => {
      for (let tries = 0; tries < 300; tries++) {
        await fetch(third.bridge!.mcpServer.url);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    })()).rejects.toThrow();
  });

  test("7. a lost agent or a restarted proxy replays the full history without waiting", async () => {
    const script = { prompts: [[readA]] };
    const d = driver({ accounts: { a: script, b: { prompts: [[{ text: "from b" }]] } } });
    const crash = newOwner();
    const first = await d.request(crash.owner, ask());
    process.kill(first.pid!, "SIGKILL");
    // At once, well before the cancel sequence of a lost call could end.
    await until(() => d.pool().parkedCount() === 0, "lost turn", 1_500);
    expect(first.parked!.state()).toBe("lost");
    expect(d.parkedReleases).toEqual(["lost"]);

    const replay = followUp(ask(), first.events, () => "result-after-crash");
    expect(d.pool().pinnedAccount({ owner: crash.owner, parsed: replay })).toBeUndefined();
    // No turn waits any more, so this request may use any account.
    const second = await d.request(crash.owner, replay, { account: "b" });
    expect(second.resumption).toBeUndefined();
    expect(textOf(second.events)).toBe("from b");
    const prompt = d.entries().findLast(entry => entry.prompt)!.prompt!;
    expect(prompt).toContain("go");
    expect(prompt).toContain("result-after-crash");

    const restarted = newOwner();
    const third = await d.request(restarted.owner, ask());
    await d.restart();
    expect(isAlive(third.pid!)).toBe(false);
    const fourth = await d.request(restarted.owner, followUp(ask(), third.events, () => "result-after-restart"), { account: "b" });
    expect(fourth.resumption).toBeUndefined();
    expect(textOf(fourth.events)).toBe("from b");
    expect(d.entries().findLast(entry => entry.prompt)!.prompt).toContain("result-after-restart");
  });

  test("8. a repeated result is refused and reaches the agent once", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA, { waitMs: 200 }]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const next = followUp(ask(), first.events, () => "once");
    const callId = callsOf(first.events)[0]!.id;

    const running = d.request(owner, next);
    await until(() => d.entries().some(entry => entry.result), "delivered result");
    expect(first.bridge!.answer(new Map([[callId, { content: [{ type: "text", text: "twice" }] }]])))
      .toEqual({ ok: false, callId, reason: "already_answered" });
    expect(first.parked!.state()).toBe("resumed");
    expect(d.pool().pinnedAccount({ owner, parsed: next })).toBeUndefined();
    const repeated = await d.request(owner, next, { signal: AbortSignal.abort() });
    expect(repeated.resumption).toBeUndefined();

    const second = await running;
    expect(textOf(second.events)).toBe("<read:once>");
    expect(terminals(second.events)).toEqual([{ type: "done" }]);
    expect(d.entries().filter(entry => entry.result)).toHaveLength(1);
  });

  test("8b. of two simultaneous identical requests only one continues the parked prompt", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const next = followUp(ask(), first.events, () => "once");
    const both = await Promise.all([d.request(owner, next), d.request(owner, next)]);
    expect(both.map(result => result.resumption).sort()).toEqual(["in_place", undefined] as never);
    expect(d.entries().filter(entry => entry.pid === first.pid && entry.result)).toHaveLength(1);
  });

  test("9. the wait ends before the agent's MCP timeout and the same agent takes the late result", async () => {
    expect(acpMaxParkMs()).toBe(150_000);
    const d = driver({
      accounts: { a: { prompts: [[readA], [{ text: "continued" }]] } },
      park: { clientTimeoutMs: 5_000, maxParkMs: 250, settleGraceMs: 1_000 },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(await first.parked!.settled).toBe("clean");
    expect(methods(d, "session/cancel")).toBe(1);
    expect(first.bridge!.oldestPendingAt()).toBeUndefined();
    expect(isAlive(first.pid!)).toBe(true);

    const second = await d.request(owner, followUp(ask(), first.events, () => "late-result"));
    expect(second.resumption).toBe("rehydrate");
    expect(second.pid).toBe(first.pid!);
    expect(textOf(second.events)).toBe("continued");
    const prompt = d.entries().findLast(entry => entry.prompt)!.prompt!;
    expect(prompt).toContain("[call read");
    expect(prompt).toContain("late-result");
    // The agent already has the question in its session.
    expect(prompt).not.toContain("go");
  });

  test("9b. an agent that never confirms the cancellation is released", async () => {
    const d = driver({
      accounts: { a: { prompts: [[readA, { waitMs: 60_000 }]], onCancel: "ignore" } },
      park: { clientTimeoutMs: 5_000, maxParkMs: 100, settleGraceMs: 100 },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(await first.parked!.settled).toBe("lost");
    await until(() => !isAlive(first.pid!), "agent exit");
    expect(d.pool().parkedCount()).toBe(0);
  });

  test("9c. an agent that answers the cancellation only after its calls returned stays usable", async () => {
    const d = driver({
      accounts: { a: { prompts: [[readA], [{ text: "continued" }]], onCancel: "after_calls" } },
      park: { clientTimeoutMs: 5_000, maxParkMs: 100, settleGraceMs: 300 },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(await first.parked!.settled).toBe("clean");
    expect(d.entries().filter(entry => entry.result)).toMatchObject([{ result: { isError: true } }]);
    const second = await d.request(owner, followUp(ask(), first.events, () => "late"));
    expect(second.resumption).toBe("rehydrate");
    expect(textOf(second.events)).toBe("continued");
  });
});

describe("the parked-mcp and acp-pool kill switches", () => {
  beforeEach(() => { openFeatureSafetyHome(); });
  afterEach(() => { closeFeatureSafetyHome(); });
  const httpAgent = { mcpCapabilities: { http: true } };

  test("a new turn keeps the capture path, and no parked endpoint can be opened", () => {
    expect(acpAgentSupportsHttpMcp(httpAgent)).toBe(true);
    disableInFile("parked-mcp");
    expect(acpAgentSupportsHttpMcp(httpAgent)).toBe(false);
    expect(() => openAcpToolBridge({ serverName: "opencodex", tools: [] })).toThrow("parked-mcp");
  });

  test("a turn that waits for a tool result finishes on the child it started with", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA, { text: "finished" }]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(first.parked?.state()).toBe("parked");
    disableInFile("parked-mcp");
    const second = await d.request(owner, followUp(ask(), first.events, () => "contents of a"));
    expect(second.resumption).toBe("in_place");
    expect(second.pid).toBe(first.pid!);
    expect(textOf(second.events)).toBe("<read:contents of a>finished");
    expect(d.pids).toHaveLength(1);
  });

  test("a request that began before the switch may still open its endpoint", async () => {
    await runWithFeatureSnapshot(async () => {
      disableInFile("parked-mcp");
      const bridge = openAcpToolBridge({ serverName: "opencodex", tools: [] });
      bridge.close();
    });
  });

  test("an idle session whose child uses the parked endpoint is not reused", () => {
    const { owner } = newOwner();
    const keep = (withBridge: boolean) => {
      const released: string[] = [];
      const retired: string[] = [];
      const pool = createAcpSessionPool({ onRetire: (_entry, reason) => retired.push(reason) });
      const live = {
        child: { exitCode: null, signalCode: null }, ...(withBridge ? { toolBridge: { setBatchHandler() {}, close: () => released.push("bridge") } } : {}),
        claim: () => "", release: async () => { released.push("child"); },
      } as unknown as AcpLiveChildHandle;
      const identity = { model: "m", systemKey: "s", toolsKey: "t", profileKey: "p", executableIdentity: "e" };
      pool.keep({ owner, sessionId: "one", workspace: { dir: "", tmp: "", remove: async () => {} } as never, ...identity,
        prefixMessages: ask().context.messages, supportsResume: true, supportsLoad: true, live });
      const next = requestOf([...ask().context.messages, user("more")]);
      return { taken: pool.take({ owner, parsed: next, ...identity }), released, retired };
    };
    expect(keep(true).taken?.live).toBeDefined();
    disableInFile("parked-mcp");
    const refused = keep(true);
    expect(refused.taken).toBeUndefined();
    expect(refused.retired).toEqual(["parked_mcp_disabled"]);
    expect(refused.released).toContain("child");
    expect(keep(false).taken?.live).toBeDefined();
  });

  test("the shared guard allows no switch, and a request keeps the answer it started with", () => {
    const before = createAcpAccountSwitchGuard({ emit() {} });
    disableInFile("acp-pool");
    const after = createAcpAccountSwitchGuard({ emit() {} });
    before.begin("a");
    after.begin("a");
    expect(before.authorizeSwitch("rate_limited")).toEqual({ allowed: true });
    expect(after.authorizeSwitch("rate_limited")).toEqual({ allowed: false, reason: "pool_disabled" });
  });
});
