import { afterEach, describe, expect, test } from "bun:test";
import { classifyFrame } from "../../src/adapters/agy-acp/acp";
import { clearKeptSessionsForTests, keepSessionForTests, takeKeptSession } from "../../src/adapters/agy-acp/adapter";
import {
  classifyAgyPromptError,
  classifyAgyStderrLine,
  isAgySessionRetired,
  isValidRfc3339Timestamp,
  RetiredSessions,
} from "../../src/adapters/agy-acp/recovery";
import { errorCode, fixtureResumeOwner, methods, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

afterEach(() => clearKeptSessionsForTests());

describe("Antigravity ACP recovery classifier (GOAT2 parity)", () => {
  test("classifies transient transport drops and requests restart without retiring session", () => {
    const plan = classifyAgyPromptError({
      code: -32603,
      message: "stream closed: HTTP2 error RST_STREAM before response completed",
    });
    expect(plan).toEqual({
      kind: "transient_transport_drop",
      restartProcess: true,
      retireSession: false,
    });
    expect(classifyAgyPromptError({ code: -32603, message: "HTTP/2 GOAWAY received" })?.kind).toBe("transient_transport_drop");
  });

  test("classifies quota exhaustion with nested and inline timestamps and strictly validates RFC 3339", () => {
    const nested = classifyAgyPromptError({
      code: -32603,
      message: "RESOURCE_EXHAUSTED: model quota reached",
      data: { details: [{ quotaResetTimeStamp: "2026-12-13T04:30:00Z" }] },
    });
    expect(nested).toEqual({
      kind: "quota_exhausted",
      restartProcess: false,
      retireSession: false,
      resetAt: "2026-12-13T04:30:00Z",
    });

    const inline = classifyAgyPromptError({
      code: -32603,
      message: '429 Too Many Requests: {"quotaResetTimeStamp":"2026-12-13T05:00:00+09:00"}',
    });
    expect(inline?.resetAt).toBe("2026-12-13T05:00:00+09:00");

    const badTs = classifyAgyPromptError({
      code: -32603,
      message: "429 Too Many Requests: quotaResetTimeStamp=not-a-valid-date",
    });
    expect(badTs).toEqual({
      kind: "quota_exhausted",
      restartProcess: false,
      retireSession: false,
    });

    const nonShadowed = classifyAgyPromptError({
      code: -32603,
      message: "429 RESOURCE_EXHAUSTED",
      data: { details: [{ resetAt: "soon" }, { quotaResetTimeStamp: "2026-12-15T20:30:00Z" }] },
    });
    expect(nonShadowed?.resetAt).toBe("2026-12-15T20:30:00Z");

    expect(isValidRfc3339Timestamp("2024-02-29T00:00:00Z")).toBe(true);
    expect(isValidRfc3339Timestamp("2025-02-29T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-02-31T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-04-31T00:00:00Z")).toBe(false);
    expect(isValidRfc3339Timestamp("2026-12-15T12:00:00.123456+09:00")).toBe(true);
  });

  test("classifies corrupted thinking signatures without false positives on benign JSON keys", () => {
    const plan = classifyAgyPromptError({
      code: -32603,
      message: "Invalid thought signature in conversation history (thinking signature mismatch)",
    });
    expect(plan).toEqual({
      kind: "corrupted_thinking_signature",
      restartProcess: true,
      retireSession: true,
    });

    expect(classifyAgyPromptError({
      code: -32602,
      message: "invalid parameter",
      data: { thoughtSignature: "" },
    })).toBeUndefined();
  });

  test("gives auth-required errors precedence over recovery classification", () => {
    expect(classifyAgyPromptError({ code: -32000, message: "Authentication required" })).toBeUndefined();
    expect(classifyAgyPromptError({ code: -32603, message: "No browser is available here. Run agy login." })).toBeUndefined();
    expect(classifyAgyPromptError({ code: -32602, message: "invalid parameter: prompt text was empty" })).toBeUndefined();
  });

  test("classifyFrame attaches structured recovery plan without leaking raw child error text", () => {
    const classified = classifyFrame({
      jsonrpc: "2.0",
      id: 4,
      error: {
        code: -32603,
        message: "SECRET_TOKEN_LEAK RESOURCE_EXHAUSTED quotaResetTimeStamp=2026-12-15T18:00:00Z",
      },
    });
    expect(classified).toEqual({
      kind: "response",
      id: 4,
      error: {
        code: -32603,
        recovery: {
          kind: "quota_exhausted",
          restartProcess: false,
          retireSession: false,
          resetAt: "2026-12-15T18:00:00Z",
        },
      },
    });
    expect(JSON.stringify(classified)).not.toContain("SECRET_TOKEN_LEAK");
  });

  test("classifies stderr lines by error severity and ignores INFO/WARN/DEBUG, benign signature mentions, and quota lines", () => {
    expect(classifyAgyStderrLine("ERROR: grpc unavailable: transport closing")).toBe("fail");
    expect(classifyAgyStderrLine("ERROR: stream closed: connection reset")).toBe("fail");
    expect(classifyAgyStderrLine("E1215 10:00:00.000000 123 rpc.cc:42] Invalid thought_signature in history")).toBe("fail_and_retire");
    expect(classifyAgyStderrLine("ERROR: attached thought_signature to turn request")).toBe("ignore");
    expect(classifyAgyStderrLine("ERROR: RESOURCE_EXHAUSTED: 429 Too Many Requests")).toBe("ignore");
    expect(classifyAgyStderrLine("ERROR: RESOURCE_EXHAUSTED: stream closed")).toBe("ignore");
    expect(classifyAgyStderrLine("I1215 10:00:00.000000 429 foo.rs:429] sent 429 bytes")).toBe("ignore");
    expect(classifyAgyStderrLine("WARN: HTTP/2 GOAWAY received, reconnecting")).toBe("ignore");
    expect(classifyAgyStderrLine("DEBUG: attached thought_signature to turn request")).toBe("ignore");
    expect(classifyAgyStderrLine("INFO ready")).toBe("ignore");
  });

  test("RetiredSessions bounds capacity in FIFO order", () => {
    const registry = new RetiredSessions();
    for (let i = 0; i < 260; i++) registry.retire(`sess-${i}`);
    expect(registry.size).toBe(256);
    expect(registry.isRetired("sess-0")).toBe(false);
    expect(registry.isRetired("sess-3")).toBe(false);
    expect(registry.isRetired("sess-4")).toBe(true);
    expect(registry.isRetired("sess-259")).toBe(true);
  });
});

describe("Antigravity ACP recovery end-to-end turn handling", () => {
  test("surfaces RPC quota exhaustion as fixed HTTP 429 with validated RFC 3339 reset timestamp", async () => {
    clearKeptSessionsForTests();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Applied the first change" } });
      api.batch([{
        jsonrpc: "2.0",
        id: frame.id,
        error: {
          code: -32603,
          message: "SECRET_INTERNAL_DETAIL RESOURCE_EXHAUSTED",
          data: { details: [{ quotaResetTimeStamp: "2026-12-15T20:30:00Z" }] },
        },
      }]);
      return true;
    }));
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "agy_acp_quota_exhausted",
      message: expect.stringContaining("2026-12-15T20:30:00Z"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_INTERNAL_DETAIL");
    expect(result.events.filter(event => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "⚠ Applied the first change" },
    ]);
    expect(isAgySessionRetired("s1")).toBe(false);
  });

  test("transient transport drop on session/prompt fails retryably without leaking raw text or retiring session", async () => {
    clearKeptSessionsForTests();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, "SECRET_HOST stream closed: HTTP2 error RST_STREAM");
      return true;
    }, { resume: true }));
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 502,
      code: "agy_acp_protocol",
      retryable: true,
      message: expect.stringContaining("transient transport drop"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_HOST");
    expect(isAgySessionRetired("s1")).toBe(false);
  });

  test("corrupted thinking signature on session/prompt retires the session so takeKeptSession refuses resuming it", async () => {
    clearKeptSessionsForTests();
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, "SECRET_RAW Invalid thought_signature mismatch in history");
      return true;
    }, { resume: true }));
    expect(terminal(result)).toMatchObject([{
      type: "error",
      status: 502,
      code: "agy_acp_protocol",
      retryable: true,
      message: expect.stringContaining("corrupted thinking signature"),
    }]);
    expect(JSON.stringify(result.events)).not.toContain("SECRET_RAW");
    expect(isAgySessionRetired("s1")).toBe(true);

    // Even if a kept entry existed for the retired sessionId, takeKeptSession refuses to resume it.
    let removed = false;
    keepSessionForTests(
      fixtureResumeOwner,
      "call_poisoned",
      "s1",
      { dir: "/tmp/ocx-poisoned", tmp: "/tmp/ocx-poisoned/.tmp", remove: async () => { removed = true; } },
      "gemini-3.8-flash",
      [{ role: "user", content: "hi" }],
    );
    const followUp = parsed({
      context: {
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "toolCall", id: "call_poisoned", name: "exec", arguments: {} }] },
          { role: "toolResult", toolCallId: "call_poisoned", toolName: "exec", content: "ok", isError: false },
        ],
      },
    });
    expect(takeKeptSession(followUp, "gemini-3.8-flash")).toBeUndefined();
    await Bun.sleep(10);
    expect(removed).toBe(true);
  });

  test("corrupted thinking signature on session/resume retires the poisoned session and falls back to session/new", async () => {
    clearKeptSessionsForTests();
    const owner = { key: "corrupt-resume-owner", signal: new AbortController().signal };
    const first = await run(script((frame, api) => {
      if (frame.method === "session/new") {
        api.reply(frame.id, {
          sessionId: "s-poisoned",
          configOptions: [
            { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash", options: [{ value: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
          ],
        });
        return true;
      }
      if (frame.method === "session/prompt") {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer" } }, "s-poisoned");
        api.reply(frame.id, { stopReason: "end_turn" });
        // Exit immediately after answering so turn 2 performs a cold session/resume on a fresh child.
        api.exit(0);
        return true;
      }
    }, { resume: true }), {
      parsed: parsed({
        _acpResumeOwner: owner,
        context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "hi" }] },
      }),
    });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    const followUp = parsed({
      _acpResumeOwner: owner,
      context: {
        systemPrompt: ["be brief"],
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "text", text: "first answer" }] },
          { role: "user", content: "continue" },
        ],
      },
    });
    const second = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        api.error(frame.id, -32603, "Invalid thinking_signature when loading conversation");
        return true;
      }
    }, { resume: true }), { parsed: followUp });
    expect(isAgySessionRetired("s-poisoned")).toBe(true);
    expect(methods(second)).toEqual(["initialize", "session/resume", "session/new", "session/prompt"]);
    expect(terminal(second)).toMatchObject([{ type: "done" }]);
  });

  test("stderr corrupted thinking signature fails the turn and retires the session while WARN GOAWAY is ignored", async () => {
    clearKeptSessionsForTests();
    const healthy = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr("WARN: HTTP/2 GOAWAY received, reconnecting\n");
      api.stderr("INFO: attached thought_signature\n");
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still healthy" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(terminal(healthy)).toMatchObject([{ type: "done" }]);

    const poisoned = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr("ERROR: Invalid thought_signature in conversation history\n");
      return true;
    }));
    expect(errorCode(poisoned)).toBe("agy_acp_harness_failed");
    expect(isAgySessionRetired("s1")).toBe(true);
  });
});
