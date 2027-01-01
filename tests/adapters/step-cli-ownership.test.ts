import { classifyStepChildError, mapSessionFailure } from "../../src/adapters/step-cli/errors";
import type { StepHeldTool } from "../../src/adapters/step-cli/session-pool";
import { describe, expect, spyOn, test } from "bun:test";
import { createStepCliAdapter } from "../../src/adapters/step-cli/adapter";
import { handleReverseRequest, handleRuntimeEvent } from "../../src/adapters/step-cli/events";
import { beginTurn, endTurn, rememberQuery } from "../../src/adapters/step-cli/registry";
import { buildStepCliEnv } from "../../src/adapters/step-cli/env";
import { buildStepCliArgs } from "../../src/adapters/step-cli/profiles";
import { tmpdir } from "node:os";
import { poolFor, clearStepCliSessions } from "../../src/adapters/step-cli/registry";
import { sessionHandlers } from "../../src/adapters/step-cli/events";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import type { AdapterEvent } from "../../src/types";
import { attachTurn, event, host, incoming, parsed, provider, request, Session } from "../helpers/step-cli-ownership";

describe("StepCode caller ownership", () => {
  test("failed handshakes release the session they opened", async () => {
    const pool = host();
    const session = new Session();
    session.handshake = async () => { throw new Error("missing capability"); };
    pool.open = async () => session;
    const emitted: AdapterEvent[] = [];
    await createStepCliAdapter(provider, { openSession: pool }).runTurn!(parsed("caller-A"), incoming, e => emitted.push(e));
    expect(session.closed).toBe(true);
    expect(emitted.some(e => e.type === "error")).toBe(true);
  });

  test("shutdown cannot be bypassed by creating a new pool", async () => {
    resetOptionalShutdownHooksForTests();
    try {
      runOptionalShutdownHooks();
      expect(() => poolFor(tmpdir(), {}, sessionHandlers)).toThrow(/shutting down/);
    } finally { await clearStepCliSessions(); resetOptionalShutdownHooksForTests(); }
  });
  test("one principal cannot share sessions across provider rows", async () => {
    const pool = host();
    const adapter = createStepCliAdapter(provider, { openSession: pool });
    try {
      for (const providerName of ["step-A", "step-B"]) {
        await adapter.runTurn!(parsed("principal-A"), { ...incoming, providerName }, () => {});
      }
      expect(pool.entries.size).toBe(2);
    } finally { await pool.closeAll(); }
  });

  test("a threadless turn charges the admitted principal across provider rows", async () => {
    const pool = host();
    const open = spyOn(pool, "open");
    const adapter = createStepCliAdapter(provider, { openSession: pool });
    const input = parsed("");
    delete input._reasoningReplayScope;
    input._admissionPrincipalId = "admitted";
    const headers = new Headers({ "x-client-principal-id": "header-value" });
    try {
      for (const providerName of ["step-A", "step-B"]) {
        await adapter.runTurn!(input, { ...incoming, headers, providerName }, () => {});
      }
      delete input._admissionPrincipalId;
      await adapter.runTurn!(input, { ...incoming, headers }, () => {});
      expect(open.mock.calls.map(([, options]) => options?.principalId)).toEqual(["admitted", "admitted", undefined]);
      expect(pool.entries.size).toBe(3);
      expect([...pool.entries.values()].every(session => session.closed)).toBe(true);
    } finally { await pool.closeAll(); }
  });

  test("requests without an admitted principal cannot reuse a header-selected session", async () => {
    const pool = host();
    const adapter = createStepCliAdapter(provider, { openSession: pool });
    try {
      for (let i = 0; i < 2; i++) {
        const input = parsed("");
        delete input._reasoningReplayScope;
        await adapter.runTurn!(input, incoming, () => {});
      }
      expect(pool.entries.size).toBe(2);
      expect([...pool.entries.values()].every(session => session.closed)).toBe(true);
    } finally { await pool.closeAll(); }
  });

  test("a different admitted principal cannot answer caller A's held tool", async () => {
    const pool = host();
    const adapter = createStepCliAdapter(provider, { openSession: pool });
    try {
      await adapter.runTurn!(parsed("principal-A"), incoming, () => {});
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(parsed("principal-B", [{ role: "toolResult", toolCallId: "call-1", content: "forged result", timestamp: 1 }]), incoming, e => events.push(e));
      expect([...pool.entries.values()].flatMap(session => session.delivered)).toHaveLength(0);
      expect(events.some(e => e.type === "error")).toBe(true);
    } finally { await pool.closeAll(); }
  });

  test("a held result cannot change the owning query's tool catalog", async () => {
    const pool = host();
    const adapter = createStepCliAdapter(provider, { openSession: pool });
    try {
      await adapter.runTurn!(parsed("principal-A"), incoming, () => {});
      const next = parsed("principal-A", [{ role: "toolResult", toolCallId: "call-1", content: "result", timestamp: 1 }]);
      next.context.tools = [{ name: "shell", description: "different contract", parameters: { type: "object", properties: { path: { type: "string" } } } }];
      const events: AdapterEvent[] = [];
      await adapter.runTurn!(next, incoming, e => events.push(e));
      expect([...pool.entries.values()].flatMap(session => session.delivered)).toHaveLength(0);
      expect(events).toMatchObject([{ type: "error", code: "step_cli_tool_owner_mismatch" }]);
      expect([...pool.entries.values()][0]!.closed).toBe(true);
    } finally { await pool.closeAll(); }
  });
});

describe("StepCode callback ownership", () => {
  test("permission callbacks without an owning turn are denied", () => {
    const session = new Session();
    handleReverseRequest(session, request("permission", { queryId: "q_old" }, "permission.request"));
    expect(session.allowed).toEqual([]);
    expect(session.denied).toEqual(["permission"]);
  });

  test("an event from old query q_old cannot finish current query q_new", () => {
    const session = new Session();
    const events: AdapterEvent[] = [];
    let settled = false;
    beginTurn(session, { ...attachTurn(session, e => events.push(e)), settle: () => { settled = true; } });
    rememberQuery(session, "q_new");
    try {
      handleRuntimeEvent(session, event("q_old", { type: "status", status: "turn_complete" }));
      expect(settled).toBe(false);
      expect(events).toEqual([]);
    } finally { endTurn(session); }
  });

  test("a stale SDK tool callback cannot be forwarded under the current turn", () => {
    const session = new Session();
    const events: AdapterEvent[] = [];
    beginTurn(session, attachTurn(session, e => events.push(e)));
    rememberQuery(session, "q_new");
    try {
      handleReverseRequest(session, request("old-tool", { queryId: "q_old", serverName: "ocx", toolName: "shell", toolUseId: "old-call", input: {} }));
      expect(events.some(e => e.type === "tool_call_start")).toBe(false);
      expect(session.refused).toEqual(["old-tool"]);
    } finally { endTurn(session); }
  });

  test("only current callbacks from the owning session can acquire a declared tool", () => {
    const session = new Session();
    const events: AdapterEvent[] = [];
    beginTurn(session, attachTurn(session, e => events.push(e)));
    rememberQuery(session, "q_10");
    try {
      handleRuntimeEvent(session, event(undefined, { type: "status", status: "turn_complete" }));
      handleReverseRequest(session, request("missing", { serverName: "ocx", toolName: "shell" }));
      handleReverseRequest(session, request("req_9", { serverName: "ocx", toolName: "shell" }));
      handleReverseRequest(session, request("req_8", { toolName: "ocx__shell" }, "permission.request"));
      handleReverseRequest(session, request("req_11", { queryId: "q_1", toolName: "ocx__shell" }, "permission.request"));
      handleReverseRequest(session, request("req_12", { toolName: "Bash" }, "permission.request"));
      handleReverseRequest(session, {
        ...request("req_13", { toolName: "ocx__shell" }, "permission.request"), sessionId: "foreign",
      });
      handleReverseRequest(session, request("req_14", { toolName: "ocx__shell" }, "permission.request"));
      expect(events).toEqual([]);
      expect(session.refused).toEqual(["missing", "req_9"]);
      expect(session.denied).toEqual(["req_8", "req_11", "req_12", "req_13"]);
      expect(session.allowed).toEqual(["req_14"]);
    } finally { endTurn(session); }
  });

  test("env omits OCX secrets and model/prompt do not enter process argv", () => {
    const env = buildStepCliEnv(tmpdir(), { USER: "synthetic", OPENCODEX_API_AUTH_TOKEN: "synthetic-secret", OCX_ADMIN_TOKEN: "synthetic-secret", STEP_API_KEY: "synthetic-secret" });
    expect(Object.keys(env).filter(key => /^(OPENCODEX_|OCX_|STEPCODE_)/.test(key))).toEqual([]);
    expect(env.STEP_CODING_AGENT_SESSION_DIR).toBeDefined();
    expect(buildStepCliArgs(undefined, undefined)).not.toContain("--model");
  });
});

test("StepCode reuses trusted HTTP affinity, supports headerless parallel tool batches with inline images, and enforces required calls", async () => {
  const affinityPool = host();
  const affinityAdapter = createStepCliAdapter(provider, { openSession: affinityPool });
  try {
    for (const principal of [undefined, "A", "B"]) {
      for (const id of ["one", "one", "two"]) {
        const input = parsed("");
        input._reasoningReplayScope = { clientThreadId: "", keylessLoopback: !principal };
        input._admissionPrincipalId = principal;
        await affinityAdapter.runTurn!(input, { ...incoming, headers: new Headers({ "x-session-id": id }) }, () => {});
      }
    }
    expect(affinityPool.entries.size).toBe(6);
    expect([...affinityPool.entries.values()].every(session => !session.closed)).toBe(true);
  } finally { await affinityPool.closeAll(); }

  const batchPool = host();
  const holds = new Map<string, StepHeldTool[]>();
  batchPool.rememberHeldTool = (ref, held) => {
    const queue = holds.get(ref.handle) ?? [];
    queue.push(held);
    holds.set(ref.handle, queue);
  };
  batchPool.takeHeldTool = ref => holds.get(ref.handle)?.shift();
  const open = batchPool.open;
  let openedSessions = 0;
  batchPool.open = async ref => {
    const session = await open(ref) as Session;
    const base = openedSessions++ * 100;
    session.sendInput = async () => {
      for (const id of [base + 10, base + 11]) handleReverseRequest(session, request("req_" + id, {
        serverName: "ocx", toolName: "shell", toolUseId: "call-" + id,
      }));
    };
    return session;
  };
  const input = parsed("A", [{ role: "user", content: "run", timestamp: 0 }]);
  delete input._reasoningReplayScope;
  input._admissionPrincipalId = "A";
  const batchAdapter = createStepCliAdapter(provider, { openSession: batchPool });
  const meta = { ...incoming, headers: new Headers() };
  const events: AdapterEvent[] = [];
  try {
    await batchAdapter.runTurn!(input, meta, e => events.push(e));
    expect(events.filter(e => e.type === "tool_call_start").map(e => e.id)).toEqual(["call-10", "call-11"]);
    expect(events.filter(e => e.type === "done")).toHaveLength(1);
    const secondOpening = parsed("A", [{ role: "user", content: "run", timestamp: 0 }]);
    delete secondOpening._reasoningReplayScope;
    secondOpening._admissionPrincipalId = "A";
    await batchAdapter.runTurn!(secondOpening, meta, () => {});
    expect(batchPool.entries.size).toBe(2);
    const firstSession = [...batchPool.entries.values()][0]!;
    handleReverseRequest(firstSession, request("req_12", { serverName: "ocx", toolName: "shell", toolUseId: "call-12" }));
    expect(firstSession.refused).toEqual([]);
    input.context.messages.push({ role: "toolResult", toolCallId: "call-11", content: "second", timestamp: 1 });
    await batchAdapter.runTurn!(input, meta, e => events.push(e));
    expect(firstSession.delivered).toHaveLength(0);
    input.context.messages.push({ role: "toolResult", toolCallId: "call-10", content: [{ type: "image", imageUrl: "data:image/png;base64,AAAA" }], timestamp: 2 });
    const lateEvents: AdapterEvent[] = [];
    await batchAdapter.runTurn!(input, meta, e => lateEvents.push(e));
    expect(firstSession.delivered).toMatchObject([
      { frame: { id: "req_10" }, result: { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } },
      { frame: { id: "req_11" }, result: { content: [{ type: "text", text: "second" }] } },
    ]);
    expect(lateEvents.filter(e => e.type === "tool_call_start").map(e => e.id)).toEqual(["call-12"]);
    expect(lateEvents.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use" });
    input.context.messages.push({ role: "toolResult", toolCallId: "call-12", content: "third", timestamp: 3 });
    await batchAdapter.runTurn!(input, meta, e => events.push(e));
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  } finally { await batchPool.closeAll(); }

  const reqPool = host();
  const reqSession = new Session();
  reqSession.capture = false;
  reqPool.open = async () => reqSession;
  const reqInput = parsed("A");
  reqInput.options.toolChoice = "required";
  const reqEvents: AdapterEvent[] = [];
  await createStepCliAdapter(provider, { openSession: reqPool }).runTurn!(reqInput, incoming, e => reqEvents.push(e));
  expect(reqEvents).toMatchObject([{ type: "error", code: "required_tool_contract_unsatisfied" }]);

  const stalePool = host();
  const origOpen = stalePool.open;
  stalePool.open = async ref => {
    if (stalePool.entries.has(ref.handle)) return await origOpen(ref);
    if (stalePool.entries.size >= 1) throw new Error("pool full");
    const session = await origOpen(ref) as Session;
    session.capture = false;
    session.sendInput = async queryId => {
      handleRuntimeEvent(session, event(queryId, { type: "stream_event", event: { delta: { type: "text_delta", text: "ok" } } }));
      handleRuntimeEvent(session, event(queryId, { type: "status", status: "turn_complete" }));
    };
    return session;
  };
  const staleAdapter = createStepCliAdapter(provider, { openSession: stalePool });
  const headerless = (messages: ReturnType<typeof parsed>["context"]["messages"]) => {
    const req = parsed("A", messages);
    delete req._reasoningReplayScope;
    req._admissionPrincipalId = "A";
    return req;
  };
  try {
    await staleAdapter.runTurn!(headerless([{ role: "user", content: "open", timestamp: 0 }]), meta, () => {});
    const followMsgs = [
      { role: "user" as const, content: "open", timestamp: 0 },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 1 },
      { role: "user" as const, content: "next", timestamp: 2 },
    ];
    const activeEvents: AdapterEvent[] = [];
    const staleEvents: AdapterEvent[] = [];
    await Promise.all([
      staleAdapter.runTurn!(headerless(followMsgs), meta, e => activeEvents.push(e)),
      staleAdapter.runTurn!(headerless(followMsgs), meta, e => staleEvents.push(e)),
    ]);
    expect(activeEvents.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    expect([...stalePool.entries.values()][0]!.closed).toBe(false);
    expect(staleEvents.at(-1)).toMatchObject({ type: "error" });
  } finally { await stalePool.closeAll(); }
});

test("StepCode fails fast on quiet child exit without hanging and classifies structured child failures safely", async () => {
  const pool = host();
  let exit: (() => void) | undefined;
  const session = Object.assign(new Session(), { onExit(fn: () => void) { exit = fn; return () => { exit = undefined; }; } });
  session.sendInput = async () => {};
  pool.open = async () => session;
  const events: AdapterEvent[] = [];
  const driver = createStepCliAdapter(provider, { openSession: pool });
  const signal = AbortSignal.timeout(6500);
  await driver.runTurn!(parsed("A"), { ...incoming, abortSignal: signal }, e => {
    events.push(e);
    if (e.type === "heartbeat") exit?.();
  });
  expect(events).toMatchObject([{ type: "heartbeat" }, { type: "error", code: "step_cli_session_failed" }]);
  expect(signal.aborted).toBe(false);
  expect(exit).toBeUndefined();

  for (const [code, status] of [["UNAUTHENTICATED", 401], ["RESOURCE_EXHAUSTED", 429], ["DEADLINE_EXCEEDED", 504], ["INVALID_ARGUMENT", 400]] as const) {
    const failure = mapSessionFailure(classifyStepChildError({ code, message: "private diagnostic" }));
    expect(failure).toMatchObject({ type: "error", status });
    expect(JSON.stringify(failure)).not.toContain("private diagnostic");
  }
}, 8000);
