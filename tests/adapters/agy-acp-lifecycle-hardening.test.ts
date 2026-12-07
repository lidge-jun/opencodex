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
