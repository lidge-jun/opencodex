import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createKiroAdapter } from "../../../src/adapters/kiro";
import { KIRO_COMPLETION_TOOL_NAME, KIRO_STRUCTURED_OUTPUT_TOOL_NAME } from "../../../src/adapters/kiro-constants";
import { resetKiroThrottleStateForTests } from "../../../src/adapters/kiro-retry";
import { encodeMessage } from "../../../src/lib/eventstream-decoder";
import { clearDebugSetting, getDebugSettings, setDebugSettings } from "../../../src/lib/debug-settings";
import { createTranslatorBudget, releaseTranslatedEvent } from "../../../src/lib/translator-budget";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

const provider: OcxProviderConfig = {
  adapter: "kiro", baseUrl: "https://runtime.us-east-1.kiro.dev", apiKey: "ksk_test",
};
const parsed: OcxParsedRequest = {
  modelId: "claude-opus-5.5", stream: true, options: {},
  context: {
    messages: [{ role: "user", content: "Inspect the workspace." }],
    tools: [{ name: "bash", description: "Run a command", parameters: { type: "object" } }],
  },
};
const frame = (type: string, payload: object) => encodeMessage(
  { ":message-type": "event", ":event-type": type },
  new TextEncoder().encode(JSON.stringify(payload)),
);
const text = (content: string) => frame("assistantResponseEvent", { content });
function tool(name: string, input: object): Uint8Array[] {
  return [
    frame("toolUseEvent", { name, toolUseId: "call-1", input: JSON.stringify(input) }),
    frame("toolUseEvent", { name, toolUseId: "call-1", stop: true }),
  ];
}
const completion = (answer: string) => tool(KIRO_COMPLETION_TOOL_NAME, { answer });
function response(frames: Uint8Array[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const value of frames) controller.enqueue(value);
      controller.close();
    },
  }));
}
afterEach(resetKiroThrottleStateForTests);

async function run(
  first: Uint8Array[],
  retry: Uint8Array[],
  buffered = false,
  input = structuredClone(parsed),
  providerConfig: OcxProviderConfig = provider,
) {
  const adapter = createKiroAdapter(providerConfig);
  const budget = createTranslatorBudget();
  const sends: number[] = [];
  const events: AdapterEvent[] = [];
  let visibleAtRetry: AdapterEvent[] = [];
  let physicalRequests = 0;
  const bodies: string[] = [];
  const requests: Array<{ url: string; headers: Headers; body: string }> = [];
  try {
    const request = await adapter.buildRequest(input);
    const upstream = await adapter.fetchResponse!(request, {
      executor: (async (url, init) => {
        const body = String(init?.body);
        bodies.push(body);
        requests.push({ url: String(url), headers: new Headers(init?.headers), body });
        if (++physicalRequests === 1) return response(first);
        visibleAtRetry = events.filter(event => event.type === "text_delta");
        return response(retry);
      }) as typeof fetch,
      onPhysicalSend: send => { sends.push(send.ordinal); },
    });
    if (buffered) events.push(...await adapter.parseResponse!(upstream, budget));
    else for await (const event of adapter.parseStream(upstream, budget)) events.push(event);
    if (buffered) for (const event of events) releaseTranslatedEvent(event, budget);
    expect(budget.snapshot().currentBytes).toBe(0);
    return { events, sends, physicalRequests, visibleAtRetry, bodies, requests };
  } finally {
    budget.dispose();
  }
}

describe("Kiro single final answer (#6270)", () => {
  test("attempt diagnostics classify upstream stop reasons without logging arbitrary content", async () => {
    const original = getDebugSettings().runtimeOverride.debug;
    setDebugSettings({ debug: true });
    const output: string[] = [];
    const log = spyOn(console, "error").mockImplementation((...args) => { output.push(args.join(" ")); });
    try {
      for (const reason of ["END_TURN", "private arbitrary upstream text"]) {
        const input = structuredClone(parsed);
        input.context.tools = [];
        const adapter = createKiroAdapter(provider);
        const budget = createTranslatorBudget();
        try {
          await adapter.buildRequest(input);
          for await (const event of adapter.parseStream(response([text("hello"), frame("metadataEvent", { stopReason: reason })]), budget)) {
            releaseTranslatedEvent(event, budget);
          }
        } finally { budget.dispose(); }
      }
    } finally {
      log.mockRestore();
      if (original === undefined) clearDebugSetting("debug");
      else setDebugSettings({ debug: original });
    }
    const attempts = output.filter(line => line.includes("attempt_complete"));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toContain('"stopReason":"END_TURN"');
    expect(attempts[1]).toContain('"stopReason":"other"');
    expect(attempts.join("\n")).not.toContain("private arbitrary upstream text");
  });
  test("advisor guard survives request building and completion retry", async () => {
    const guard: NonNullable<OcxParsedRequest["_advisorGuard"]> = async function* () {};
    const input = { ...structuredClone(parsed), _advisorGuard: guard };
    const answer = "The workspace is ready.";
    const { events, physicalRequests, bodies } = await run([text(answer)], [text(answer)], false, input);
    expect(input._advisorGuard).toBe(guard);
    expect(physicalRequests).toBe(2);
    expect(bodies[1]).toContain("Inspect the workspace.");
    expect(bodies[1]).toContain("claude-opus-5.5");
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
  });

  test("live ACP resume owner and compaction retention handles survive request building and completion retry (#9857)", async () => {
    const owner: NonNullable<OcxParsedRequest["_acpResumeOwner"]> = {
      key: "owner-principal:http",
      signal: new AbortController().signal,
    };
    const retention: NonNullable<OcxParsedRequest["_compactionRetention"]> = {
      encode: summary => summary,
      commit: () => {},
    };
    const guard: NonNullable<OcxParsedRequest["_advisorGuard"]> = async function* () {};

    // Tool-less turn (completionMode === "disabled") skips the retry snapshot cleanly.
    const toolless: OcxParsedRequest = {
      ...structuredClone(parsed),
      context: { messages: [{ role: "user", content: "ping", timestamp: 1 }] },
      _acpResumeOwner: owner,
      _compactionRetention: retention,
      _advisorGuard: guard,
    };
    const toollessReq = await createKiroAdapter(provider).buildRequest(toolless);
    expect(String(toollessReq.body)).toContain("ping");
    expect(toolless._acpResumeOwner).toBe(owner);
    expect(toolless._compactionRetention).toBe(retention);
    expect(toolless._advisorGuard).toBe(guard);

    // Tool-enabled turn (completionMode === "required") snapshots only allowlisted fields and completes its retry.
    const toolEnabled: OcxParsedRequest = {
      ...structuredClone(parsed),
      _acpResumeOwner: owner,
      _compactionRetention: retention,
      _advisorGuard: guard,
    };
    const answer = "The workspace is ready.";
    const { events, physicalRequests, bodies } = await run([text(answer)], [text(answer)], false, toolEnabled);
    expect(toolEnabled._acpResumeOwner).toBe(owner);
    expect(toolEnabled._compactionRetention).toBe(retention);
    expect(toolEnabled._advisorGuard).toBe(guard);
    expect(toolEnabled.context.messages).toHaveLength(1);
    expect(physicalRequests).toBe(2);
    expect(bodies[1]).toContain("Inspect the workspace.");
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
  });

  test("retry snapshot preserves Kiro-consumed routing, continuation, inbound, and structured-output fields", async () => {
    const owner: NonNullable<OcxParsedRequest["_acpResumeOwner"]> = {
      key: "owner-principal:http",
      signal: new AbortController().signal,
    };
    const profileArn = "arn:aws:codewhisperer:eu-central-1:123456789012:profile/TESTPROFILE";
    const conversationId = "11111111-1111-4111-8111-111111111111";
    const oauthProvider: OcxProviderConfig = {
      adapter: "kiro",
      baseUrl: "https://runtime.us-east-1.kiro.dev",
      apiKey: "oauth_test_token",
    };

    // Positive control: without `_anthropicInbound`, both the first request and retry carry the tool-catalog nudge.
    const codexControl = await run(
      [text("Checking the workspace.")],
      [...completion("Workspace verified.")],
      false,
      { ...structuredClone(parsed), _acpResumeOwner: owner },
      oauthProvider,
    );
    expect(codexControl.physicalRequests).toBe(2);
    expect(codexControl.bodies[0]).toContain("Tool contract: use the current tool catalog as ground truth.");
    expect(codexControl.bodies[1]).toContain("Tool contract: use the current tool catalog as ground truth.");

    const routedInput: OcxParsedRequest = {
      ...structuredClone(parsed),
      previousResponseId: "resp_prev_1",
      _acpResumeOwner: owner,
      _kiroAuthContext: { apiRegion: "eu-central-1", profileArn, authType: "idc" },
      _providerContinuation: { kiro: { conversationId } },
      _anthropicInbound: true,
    };
    const { physicalRequests, requests, events } = await run(
      [text("Checking the workspace.")],
      [...completion("Workspace verified.")],
      false,
      routedInput,
      oauthProvider,
    );
    expect(physicalRequests).toBe(2);
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
    for (const req of requests) {
      expect(req.url).toBe("https://runtime.eu-central-1.kiro.dev/");
      expect(req.headers.get("x-amzn-kiro-profile-arn")).toBe(profileArn);
      const wire = JSON.parse(req.body) as {
        profileArn?: string;
        conversationState: { conversationId?: string };
      };
      expect(wire.profileArn).toBe(profileArn);
      expect(wire.conversationState.conversationId).toBe(conversationId);
      // `_anthropicInbound` suppresses the Codex-oriented tool-catalog nudge on both sends.
      expect(req.body).not.toContain("Tool contract: use the current tool catalog as ground truth.");
    }

    // `_structuredOutput` alone (without `options.textFormat`) must stay active on retry.
    const flagOnlyStructured: OcxParsedRequest = {
      modelId: "claude-opus-5.5",
      stream: true,
      options: {},
      context: {
        messages: [{ role: "user", content: "Return a JSON object.", timestamp: 1 }],
      },
      _acpResumeOwner: owner,
      _structuredOutput: true,
    };
    const flagOnlyResult = await run(
      [text("Let me format that as JSON.")],
      tool(KIRO_STRUCTURED_OUTPUT_TOOL_NAME, { ok: true }),
      false,
      flagOnlyStructured,
    );
    expect(flagOnlyResult.physicalRequests).toBe(2);
    expect(flagOnlyResult.bodies[1]).toContain(KIRO_STRUCTURED_OUTPUT_TOOL_NAME);
    expect(flagOnlyResult.bodies[1]).not.toContain(KIRO_COMPLETION_TOOL_NAME);
    expect(flagOnlyResult.events.filter(event => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: '{"ok":true}', phase: "final_answer" },
    ]);

    // Structured output with `_structuredOutputConformance` (despite `strict: false`) rejects extra keys on retry.
    const strictStructuredInput: OcxParsedRequest = {
      modelId: "claude-opus-5.5",
      stream: true,
      options: {
        textFormat: {
          type: "json_schema",
          name: "reply",
          strict: false,
          schema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      },
      context: {
        messages: [{ role: "user", content: "Return ok as JSON.", timestamp: 1 }],
      },
      _acpResumeOwner: owner,
      _structuredOutput: true,
      _structuredOutputConformance: true,
    };
    const strictResult = await run(
      [text("Let me format that as JSON.")],
      tool(KIRO_STRUCTURED_OUTPUT_TOOL_NAME, { ok: true, extra: 1 }),
      false,
      strictStructuredInput,
    );
    expect(strictResult.physicalRequests).toBe(2);
    expect(strictResult.bodies[1]).toContain(KIRO_STRUCTURED_OUTPUT_TOOL_NAME);
    expect(strictResult.events.at(-1)).toMatchObject({
      type: "error",
      code: "invalid_kiro_structured_output",
      retryable: false,
    });
  });

  test("post-buildRequest mutations on caller input do not leak into the retry snapshot", async () => {
    const adapter = createKiroAdapter(provider);
    const budget = createTranslatorBudget();
    const input: OcxParsedRequest = {
      ...structuredClone(parsed),
      _acpResumeOwner: { key: "owner-principal:http", signal: new AbortController().signal },
    };
    const bodies: string[] = [];
    let physicalRequests = 0;
    try {
      const req = await adapter.buildRequest(input);
      // Mutate caller-owned objects after buildRequest returns.
      input.context.messages.push({ role: "user", content: "LATE_MUTATION_MARKER", timestamp: 2 });
      const upstream = await adapter.fetchResponse!(req, {
        executor: (async (_url, init) => {
          bodies.push(String(init?.body));
          return ++physicalRequests === 1 ? response([text("Checking.")]) : response(completion("Done."));
        }) as typeof fetch,
      });
      for await (const event of adapter.parseStream(upstream, budget)) {
        releaseTranslatedEvent(event, budget);
      }
      expect(physicalRequests).toBe(2);
      expect(bodies[1]).not.toContain("LATE_MUTATION_MARKER");
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally {
      budget.dispose();
    }
  });

  for (const buffered of [false, true]) {
    test.each(["END_TURN", "STOP_SEQUENCE", undefined])(
      `plain text ending is held through validation (stop=%s, buffered=${buffered})`,
      async stopReason => {
        const answer = "The workspace is ready.";
        const { events, sends, physicalRequests, visibleAtRetry } = await run(
          [text("The workspace "), text("is ready."),
            ...(stopReason ? [frame("metadataEvent", { stopReason })] : [])],
          [text(answer), ...completion(answer)],
          buffered,
        );
        expect(events.filter(event => event.type === "text_delta")).toEqual([
          { type: "text_delta", text: answer, phase: "final_answer" },
        ]);
        expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
        expect(physicalRequests).toBe(2);
        expect(sends).toEqual([1, 2]);
        expect(visibleAtRetry).toEqual([]);
      },
    );
  }

  test("a real tool ending releases genuine progress without a completion retry", async () => {
    const { events, sends, physicalRequests } = await run(
      [text("Checking the workspace."), ...tool("bash", { command: "pwd" })], [],
    );
    expect(events.filter(event => event.type !== "heartbeat").map(event => event.type))
      .toEqual(["text_delta", "tool_call_start", "tool_call_delta", "tool_call_end", "done"]);
    expect(events.find(event => event.type === "text_delta")).toEqual({
      type: "text_delta", text: "Checking the workspace.", phase: "commentary",
    });
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: false });
    expect(physicalRequests).toBe(1);
    expect(sends).toEqual([1]);
  });

  test("normal private final_answer supersedes prose without a completion retry", async () => {
    const answer = "The workspace is ready.";
    const { events, sends, physicalRequests } = await run([text(answer), ...completion(answer)], []);
    expect(events.filter(event => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: answer, phase: "final_answer" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
    expect(physicalRequests).toBe(1);
    expect(sends).toEqual([1]);
  });

  test("a retry tool call releases first-attempt progress before the tool", async () => {
    const { events } = await run([text("Checking the workspace.")], tool("bash", { command: "pwd" }));
    expect(events.filter(event => event.type !== "heartbeat").map(event => event.type))
      .toEqual(["text_delta", "tool_call_start", "tool_call_delta", "tool_call_end", "done"]);
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: false });
  });

  test("a complete retry tool releases held progress while its stream is still open", async () => {
    let releaseEOF!: () => void;
    const eof = new Promise<void>(resolve => { releaseEOF = resolve; });
    let reachedOpenStream!: () => void;
    const openStream = new Promise<void>(resolve => { reachedOpenStream = resolve; });
    const frames = tool("bash", { command: "pwd" });
    const retry = new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = frames.shift();
        if (next) { controller.enqueue(next); return; }
        reachedOpenStream();
        await eof;
        controller.close();
      },
    }, { highWaterMark: 0 }));
    const adapter = createKiroAdapter(provider);
    const budget = createTranslatorBudget();
    const events: AdapterEvent[] = [];
    let physicalRequests = 0;
    try {
      const request = await adapter.buildRequest(structuredClone(parsed));
      const first = await adapter.fetchResponse!(request, {
        executor: (async () => ++physicalRequests === 1
          ? response([text("Checking the workspace.")]) : retry) as typeof fetch,
      });
      const draining = (async () => {
        for await (const event of adapter.parseStream(first, budget)) {
          events.push(event);
        }
      })();
      try {
        await openStream;
        expect(events.filter(event => event.type === "text_delta")).toEqual([
          { type: "text_delta", text: "Checking the workspace.", phase: "commentary" },
        ]);
      } finally { releaseEOF(); await draining; }
      expect(events.at(-1)).toMatchObject({ type: "done", endTurn: false });
      expect(physicalRequests).toBe(2);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally { budget.dispose(); }
  });

  test("an accepted plain-text retry also replaces first-attempt text", async () => {
    const { events } = await run([text("The workspace is ready.")], [text("The workspace is ready.")]);
    expect(events.filter(event => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "The workspace is ready.", phase: "final_answer" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", endTurn: true });
  });

  test("an empty retry preserves held progress and stays non-retryable", async () => {
    const { events, physicalRequests } = await run([text("Checking the workspace.")], []);
    expect(events.filter(event => event.type === "text_delta")).toEqual([
      { type: "text_delta", text: "Checking the workspace.", phase: "commentary" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "incomplete", retryable: false, endTurn: false });
    expect(physicalRequests).toBe(2);
  });
});
