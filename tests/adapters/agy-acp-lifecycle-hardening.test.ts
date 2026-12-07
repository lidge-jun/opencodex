import { describe, expect, test } from "bun:test";
import { classifyFrame } from "../../src/adapters/agy-acp/acp";
import { errorCode, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";

describe("headless authentication", () => {
  test("sanitizes error frames and recognizes only the bounded auth prefix", () => {
    const classify = (code: number, message: string) => classifyFrame({ id: 1, error: { code, message, secret: "private" } });
    expect(classify(-32603, "No browser is available here: private")).toEqual({ kind: "response", id: 1, error: { code: -32603, signInRequired: true } });
    expect(classify(-32603, "other No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32603 } });
    expect(classify(-32602, "No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32602 } });
  });
  for (const phase of ["initialize", "session/new", "session/set_config_option", "session/prompt"]) {
    test(`maps headless authentication during ${phase}`, async () => {
      const h = await run(script((frame, api) => {
        if (frame.method !== phase) return;
        api.error(frame.id, -32603, "No browser is available here: private");
        return true;
      }), { ...(phase === "session/set_config_option" ? { parsed: parsed({}, "low") } : {}) });
      expect(errorCode(h)).toBe("agy_login_required");
      expect(JSON.stringify(terminal(h))).not.toContain("private");
    });
  }
  test("plain internal error remains a protocol error", async () => {
    const h = await run(script((frame, api) => { if (frame.method === "initialize") { api.error(frame.id, -32603, "private"); return true; } }));
    expect(errorCode(h)).toBe("agy_acp_protocol");
  });
});

test("harness failure interrupts the turn without exposing stderr", async () => {
  let reaped = 0;
  const h = await run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    api.stderr("E1234 12:34:56.789 42 server.py:12] Agent connection lost for session private\n");
    return true;
  }), { deps: { reap: async () => { reaped++; } } });
  expect(errorCode(h)).toBe("agy_acp_harness_failed");
  expect(JSON.stringify(terminal(h))).not.toContain("private");
  expect(reaped).toBe(1);
});

test("caller abort waits for the cancelled prompt to settle before reaping", async () => {
  const controller = new AbortController();
  let reapedAt = 0;
  let repliedAt = 0;
  let promptId: unknown;
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") { promptId = frame.id; setTimeout(() => controller.abort(), 0); return true; }
    if (frame.method === "session/cancel") { setTimeout(() => { repliedAt = Date.now(); api.reply(promptId, { stopReason: "cancelled" }); }, 30); return true; }
  }), { abort: controller, deps: { reap: async () => { reapedAt = Date.now(); } } });
  expect(h.sent.map(frame => frame.method)).toContain("session/cancel");
  expect(repliedAt).toBeGreaterThan(0);
  expect(reapedAt).toBeGreaterThanOrEqual(repliedAt);
});

test("caller abort bounds the cancellation wait when the child never replies", async () => {
  const controller = new AbortController();
  let abortedAt = 0;
  let reapedAt = 0;
  await run(script((frame) => {
    if (frame.method === "session/prompt") { setTimeout(() => { abortedAt = Date.now(); controller.abort(); }, 0); return true; }
    if (frame.method === "session/cancel") return true;
  }), { abort: controller, deps: { reap: async () => { reapedAt = Date.now(); } } });
  expect(reapedAt - abortedAt).toBeGreaterThanOrEqual(1400);
  expect(reapedAt - abortedAt).toBeLessThan(2200);
});

test("shutdown fallback kills only tracked process groups and forgets reaped children", async () => {
  const { createAgyProcessRegistry } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  const first = registry.track(101);
  registry.track(202);
  first();
  registry.killAll();
  expect(killed).toEqual([202]);
});

for (const trigger of ["internal error", "stderr", "timeout", "abort"] as const) {
  test(`poisoned retained child is not reused after ${trigger}`, async () => {
    const { clearKeptSessionsForTests } = await import("../../src/adapters/agy-acp/adapter");
    const controller = new AbortController();
    let prompts = 0;
    let reaped = 0;
    try {
      const first = await run(script((frame, api) => {
        if (frame.method === "session/cancel") { api.exit(0); return true; }
        if (frame.method !== "session/prompt" || ++prompts === 1) return;
        if (trigger === "internal error") api.error(frame.id, -32603, "private");
        if (trigger === "stderr") api.stderr("E1234 12:34:56.789 1 server.py:1] Agent connection lost for session private\n");
        if (trigger === "abort") setTimeout(() => controller.abort(), 0);
        return true;
      }, { resume: true }));
      expect(errorCode(first)).toBeUndefined();
      const next = parsed();
      next.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" }];
      const failed = await run(script(), { parsed: next, abort: controller, deps: { turnTimeoutMs: 30, reap: async () => { reaped++; } } });
      expect(failed.spawned).toBe(0);
      expect(reaped).toBe(1);
      const after = await run(script(undefined, { resume: true }), { parsed: next });
      expect(after.spawned).toBe(1);
    } finally { clearKeptSessionsForTests(); }
  });
}

test("idle harness failure reaps a retained child and forces a cold resume", async () => {
  const { clearKeptSessionsForTests } = await import("../../src/adapters/agy-acp/adapter");
  let child: import("../fixtures/agy-acp/harness").FakeChild | undefined;
  let reaped = 0;
  try {
    await run(script(undefined, { resume: true }), { beforeRun: value => { child = value; }, deps: { reap: async () => { reaped++; } } });
    child!.stderr.write("W1234 12:34:56.789 1 server.py:1] Failed to rebuild agent for session private\n");
    expect(reaped).toBe(1);
    const next = parsed();
    next.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" }];
    const after = await run(script(undefined, { resume: true }), { parsed: next });
    expect(after.spawned).toBe(1);
    expect(after.sent.map(frame => frame.method)).toContain("session/resume");
  } finally { clearKeptSessionsForTests(); }
});

test("harness failure during tool cancellation stops settlement and fails the turn", async () => {
  const { createTurnWorkspace } = await import("../../src/adapters/agy-acp/process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { removeTreeWithRetry } = await import("../helpers/remove-tree");
  const home = mkdtempSync(join(tmpdir(), "agy-settle-"));
  const request = parsed();
  request.context.tools = [{ name: "read_fixture", description: "Read a fixture", parameters: { type: "object", properties: {} } }];
  const start = Date.now();
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") {
      api.notify({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "mcp_opencodex_read_fixture", rawInput: {} });
      return true;
    }
    if (frame.method === "session/cancel") {
      setTimeout(() => api.stderr("E1234 12:34:56.789 1 server.py:1] Agent connection lost for session private\n"), 10);
      return true;
    }
  }, { resume: true }), { parsed: request, deps: { createWorkspace: () => createTurnWorkspace(home) } });
  await removeTreeWithRetry(home);
  expect(errorCode(h)).toBe("agy_acp_harness_failed");
  expect(Date.now() - start).toBeLessThan(1000);
});
test("caller abort during tool cancellation settlement tears down at once", async () => {
  const { createTurnWorkspace } = await import("../../src/adapters/agy-acp/process");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { removeTreeWithRetry } = await import("../helpers/remove-tree");
  const home = mkdtempSync(join(tmpdir(), "agy-settle-abort-"));
  const request = parsed();
  request.context.tools = [{ name: "read_fixture", description: "Read a fixture", parameters: { type: "object", properties: {} } }];
  const controller = new AbortController();
  let abortedAt = 0;
  let reapedAt = 0;
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") {
      api.notify({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "mcp_opencodex_read_fixture", rawInput: {} });
      return true;
    }
    if (frame.method === "session/cancel") {
      setTimeout(() => { abortedAt = Date.now(); controller.abort(); }, 10);
      return true;
    }
  }, { resume: true }), { parsed: request, abort: controller, deps: { createWorkspace: () => createTurnWorkspace(home), reap: async () => { reapedAt = Date.now(); } } });
  await removeTreeWithRetry(home);
  expect(abortedAt).toBeGreaterThan(0);
  expect(reapedAt - abortedAt).toBeLessThan(500);
  expect(h.events.some(event => event.type === "tool_call_start")).toBe(false);
});

test("a Windows PID leaves the shutdown fallback once its leader exits", async () => {
  const { EventEmitter } = await import("node:events");
  const { createAgyProcessRegistry, trackAgyChild } = await import("../../src/adapters/agy-acp/shutdown");
  for (const platform of ["win32", "linux"] as const) {
    const killed: number[] = [];
    const registry = createAgyProcessRegistry(pid => killed.push(pid));
    const child = Object.assign(new EventEmitter(), { pid: 303 });
    trackAgyChild(child, { platform, registry });
    child.emit("exit", 0);
    registry.killAll();
    expect(killed).toEqual(platform === "win32" ? [] : [303]);
  }
});
test("an unconfirmed POSIX group id is retired once the group is gone", async () => {
  const { EventEmitter } = await import("node:events");
  const { createAgyProcessRegistry, trackAgyChild } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  let alive = true;
  const tracking = trackAgyChild(Object.assign(new EventEmitter(), { pid: 404 }), {
    platform: "linux", registry, watchMs: 5,
    probeGroup: () => { if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" }); },
  });
  tracking.unconfirmed();
  registry.killAll();
  expect(killed).toEqual([404]);
  alive = false;
  await new Promise(resolve => setTimeout(resolve, 30));
  killed.length = 0;
  registry.killAll();
  expect(killed).toEqual([]);
});

test("a confirmed reap stops tracking at once", async () => {
  const { EventEmitter } = await import("node:events");
  const { createAgyProcessRegistry, trackAgyChild } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  trackAgyChild(Object.assign(new EventEmitter(), { pid: 505 }), { platform: "linux", registry }).confirmed();
  registry.killAll();
  expect(killed).toEqual([]);
});

