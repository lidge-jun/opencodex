/**
 * Managed native Messages lane (PF-08) against fake upstreams. With
 * `protocols.rollout.managedMessagesNative` on, a direct route to a key-auth `anthropic`
 * provider receives the caller's Messages body itself (allowlisted, wire model, the provider's
 * key) instead of the Responses replay. Everything here is a local fixture: no real credential
 * or service is reached.
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../src/providers/key-failover";
import { estimateClaudeRequestTokens, handleClaudeCountTokens, handleClaudeMessages } from "../../src/server/claude-messages";
import { getRequestLogEntries } from "../../src/server/request-log";
import { echoRequestedModel } from "../../src/server/messages-native";
import { MessagesSseFrameContext } from "../../src/lib/messages-sse-error-presentation";
import type { OcxConfig } from "../../src/types";
import type { AdmissionLease } from "../../src/lib/admission";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { startTruncatedSseUpstream } from "../helpers/truncated-sse-upstream";
import { configureSharedSpendLedger, spendPolicyFromConfig } from "../../src/lib/spend-reservation-ledger";

interface Seen {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

type Reply = (seen: Seen, index: number) => Response;

let upstream: ReturnType<typeof Bun.serve> | undefined;
let callerForward: ReturnType<typeof Bun.serve> | undefined;
let seen: Seen[] = [];
let callerForwardSeen: Seen[] = [];
let releaseSpendHome: (() => void) | undefined;
let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-messages-native-"));
  process.env.OPENCODEX_HOME = testDir;
  clearKeyCooldowns();
  seen = [];
  callerForwardSeen = [];
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  await upstream?.stop(true);
  upstream = undefined;
  await callerForward?.stop(true);
  callerForward = undefined;
  clearKeyCooldowns();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

const MESSAGE_JSON = {
  id: "msg_fixture",
  type: "message",
  role: "assistant",
  model: "claude-x",
  content: [{ type: "text", text: "fixture reply" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 11, output_tokens: 3 },
};

const SSE_FRAMES = [
  { event: "message_start", data: { type: "message_start", message: { ...MESSAGE_JSON, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 2 } } } },
  { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
  { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "streamed" } } },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } } },
  { event: "message_stop", data: { type: "message_stop" } },
];
const sseText = (frames: readonly { event: string; data: unknown }[]) => frames.map(frame => `event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`).join("");
const SSE_TEXT = sseText(SSE_FRAMES);
async function echoChunks(chunks: string[]): Promise<string> {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(echoRequestedModel(body, "anth/claude-x", new MessagesSseFrameContext())).text();
}

/** What the client receives: the upstream stream with its selector echoed in message_start. */
const ECHOED_SSE_TEXT = sseText(SSE_FRAMES.map((frame, index) => index === 0
  ? { ...frame, data: { ...frame.data, message: { ...(frame.data as { message: Record<string, unknown> }).message, model: "anth/claude-x" } } }
  : frame));

function ok(seenRequest: Seen): Response {
  if (seenRequest.body.stream === true) {
    return new Response(SSE_TEXT, { headers: { "content-type": "text/event-stream" } });
  }
  return Response.json(MESSAGE_JSON);
}

function startUpstream(reply: Reply = ok): number {
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const entry = { path: new URL(req.url).pathname, headers: req.headers, body: await req.json() as Record<string, unknown> };
    seen.push(entry);
    return reply(entry, seen.length - 1);
  } });
  return upstream.port!;
}

function fixtureConfig(port: number, options: { on?: boolean; pool?: boolean; claudeCode?: OcxConfig["claudeCode"] } = {}): OcxConfig {
  const { on = true, pool = false } = options;
  releaseSpendHome ??= acquireOwnedSpendHome();
  const config = {
    port: 0,
    defaultProvider: "anth",
    providers: { anth: {
      adapter: "anthropic",
      baseUrl: `http://127.0.0.1:${port}`,
      authMode: "key",
      apiKey: "fixture-key-alpha",
      allowPrivateNetwork: true,
      models: ["claude-x"],
      ...(pool ? { apiKeyPool: [
        { id: "k1", key: "fixture-key-alpha", addedAt: 1 },
        { id: "k2", key: "fixture-key-beta", addedAt: 2 },
      ] } : {}),
    } },
    ...(on ? { protocols: { rollout: { managedMessagesNative: true } } } : {}),
    ...(options.claudeCode ? { claudeCode: options.claudeCode } : {}),
  } as OcxConfig;
  saveConfig(config);
  return config;
}

const SOURCE_BODY = {
  model: "anth/claude-x",
  max_tokens: 64,
  top_k: 5,
  temperature: 0.3,
  thinking: { type: "enabled", budget_tokens: 1024 },
  metadata: { user_id: "fixture-user" },
  system: [{ type: "text", text: "fixture system", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "fixture question", cache_control: { type: "ephemeral" } }] }],
  tools: [{ name: "lookup", description: "fixture tool", input_schema: { type: "object", properties: {} } }],
  // Not on the allowlist: must not reach the provider.
  context_management: { edits: [] },
};

function messagesRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function rowFor(requestId: string) {
  const rows = getRequestLogEntries().filter(entry => entry.requestId === requestId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function send(config: OcxConfig, body: Record<string, unknown>, headers?: Record<string, string>) {
  const requestId = `pf08-${crypto.randomUUID()}`;
  const response = await handleClaudeMessages(messagesRequest(body, headers), config, { model: "", provider: "" },
    { requestId, start: Date.now() });
  const text = await response.text();
  return { requestId, response, text };
}

async function waitForUpstreamPull(pull: Promise<void>, pending: ReturnType<typeof send>): Promise<void> {
  await Promise.race([pull, pending.then(({ response }) => {
    throw new Error(`Messages request settled with HTTP ${response.status} before the expected upstream pull`);
  })]);
}

/** Streams the first frames of a turn, then stays open until the request is aborted. */
function hangingAfterPartialTurn(): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseText(SSE_FRAMES.slice(0, 3))));
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return text;
  }
}

async function settledRowFor(requestId: string) {
  for (let i = 0; i < 100 && !getRequestLogEntries().some(entry => entry.requestId === requestId); i++) {
    await Bun.sleep(10);
  }
  return rowFor(requestId);
}

describe("managed native Messages", () => {
  test.each([
    ["CRLF", "\r\n", ["\r\n\r\n"]],
    ["first CRLF split", "\r\n", ["\r", "\n\r\n"]],
    ["second CRLF split", "\r\n", ["\r\n\r"], "\n"],
    ["mixed LF and CRLF", "\r\n", ["\n", "\r\n"]],
    ["mixed CRLF and LF", "\n", ["\r\n", "\n"]],
    ["LF and bare CR", "\n", ["\n\r"]],
    ["two bare CRs", "\r", ["\r\r"]],
    ["late LF after CR", "\r", ["\r\r"], "\n"],
  ] as const)("rewrites a live %s message_start and preserves neighboring bytes", async (_label, newline, ending, lateLf = "") => {
    const prefix = ": keep this comment\n\n";
    const suffix = "event: ping\r\ndata: {}\r\n\r\n";
    const start = sseText(SSE_FRAMES.slice(0, 1)).trimEnd().replaceAll("\n", newline);
    const chunks = [prefix, start + ending[0], ...ending.slice(1)];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const pulledPastFrame = Promise.withResolvers<"pending">();
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { upstream = controller; },
      pull(controller) {
        const chunk = chunks.shift();
        if (chunk === undefined) pulledPastFrame.resolve("pending");
        else controller.enqueue(encoder.encode(chunk));
      },
    }, { highWaterMark: 0 });
    const reader = echoRequestedModel(body, "anth/claude-x", new MessagesSseFrameContext()).getReader();
    try {
      expect(decoder.decode((await reader.read()).value)).toBe(prefix);
      const first = await Promise.race([reader.read(), pulledPastFrame.promise]);
      expect(first).not.toBe("pending");
      if (first === "pending") return;
      const echoedStart = ECHOED_SSE_TEXT.split("\n\n")[0]!.replaceAll("\n", newline);
      expect(decoder.decode(first.value)).toBe(echoedStart + ending.join(""));
      if (lateLf) {
        upstream.enqueue(encoder.encode(lateLf));
        expect(decoder.decode((await reader.read()).value)).toBe(lateLf);
      }
      upstream.enqueue(encoder.encode(suffix));
      expect(decoder.decode((await reader.read()).value)).toBe(suffix);
    } finally {
      await reader.cancel();
    }
  });

  test.each([65_535, 65_536, 65_537])("uses the same raw-byte cutoff for split and coalesced input ending at %i", async end => {
    const start = sseText(SSE_FRAMES.slice(0, 1));
    const prefix = ":" + "a".repeat(end - start.length - 3) + "\n\n";
    const expected = prefix + (end <= 65_536 ? ECHOED_SSE_TEXT.split("\n\n")[0] + "\n\n" : start);
    for (const chunks of [[prefix + start], [prefix, start], [prefix, start.slice(0, -1), start.slice(-1)]]) {
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      } });
      expect(await new Response(echoRequestedModel(body, "anth/claude-x", new MessagesSseFrameContext())).text()).toBe(expected);
    }
  });

  test.each([
    ["LF", "\n", "\n", "\n"],
    ["CRLF", "\r\n", "\r\n", "\r\n"],
    ["CR", "\r", "\r", "\r"],
    ["mixed", "\r\n", "\r", "\n"],
  ])("preserves multiline start and following ping with %s endings", async (_name, newline, commentEnd, dataEnd) => {
    const prefix = ["id: stream-42", "event: message_start",
      'data: {"type":"message_start",', "retry: 1500", ""].join(newline);
    const comment = ": keep this comment" + commentEnd;
    const ping = 'event: ping\ndata: {"type":"ping"}\n\n';
    const source = prefix + comment + 'data: "message":{"model":"provider"}}' + dataEnd + dataEnd + ping;
    const expected = prefix.replace('data: {"type":"message_start",',
      'data: {"type":"message_start","message":{"model":"anth/claude-x"}}') +
      comment + "data:" + dataEnd + dataEnd + ping;
    for (const chunks of [[source], [...source]]) {
      const actual = await echoChunks(chunks);
      expect(actual.replace(/\r\n|\r/g, "\n").split("\n\n").map(frame =>
        frame.split("\n").filter(line => line.startsWith("event: ")))).toEqual([
        ["event: message_start"], ["event: ping"], [],
      ]);
      expect(actual).toBe(expected);
    }
  });

  test.each([["error", "message_start"], ["message_start", "error"]])(
    "uses the final event field for echo framing (%s then %s)", async (first, last) => {
      const controls = 'id: stream-42\n: keep this comment\n';
      const events = 'event: ' + first + '\nevent: ' + last + '\n';
      const source = controls + events + 'data: {"type":"message_start","message":{"model":"provider"}}\n\n';
      const data = 'data: {"type":"message_start","message":{"model":"anth/claude-x"}}\n\n';
      const expected = last === "error" ? "event: message_start\n" + data : controls + events + data;
      expect(await echoChunks([source])).toBe(expected);
    },
  );

  test("relays a post-cutoff frame and split LF continuation unchanged", async () => {
    const prefix = ":" + "a".repeat(65_536 - 3) + "\n\r";
    const start = sseText(SSE_FRAMES.slice(0, 1));
    const expected = prefix + "\n" + start;
    for (const chunks of [[expected], [prefix, "\n" + start], [prefix, "\n", start]]) {
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      } });
      expect(await new Response(echoRequestedModel(body, "anth/claude-x", new MessagesSseFrameContext())).text()).toBe(expected);
    }
  });

  test("joins bare-CR SSE data lines before parsing message_start", async () => {
    const malformed = 'event: message_start\rdata: {"type":"message_start","message":{"id":"a\rdata: b","model":"provider"}}\r\r';
    const valid = 'event: message_start\rdata: {"type":"message_start",\rdata: "message":{"id":"good","model":"provider"}}\r\r';
    const rewritten = 'event: message_start\rdata: {"type":"message_start","message":{"id":"good","model":"anth/claude-x"}}\rdata:\r\r';
    const body = new Response(malformed + valid).body!;
    const echoed = echoRequestedModel(body, "anth/claude-x", new MessagesSseFrameContext());
    expect(new Uint8Array(await new Response(echoed).arrayBuffer())).toEqual(new TextEncoder().encode(malformed + rewritten));
  });

  for (const stream of [false, true]) {
    const cases: { name: string; controls: Record<string, unknown>; expected?: string }[] = [
      ...["minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map(effort => ({
        name: `explicit ${effort}`, controls: { output_config: { effort }, thinking: { type: "adaptive" } }, expected: effort,
      })),
      { name: "explicit effort wins over budget", controls: { output_config: { effort: "xhigh" }, thinking: { type: "enabled", budget_tokens: 1024 } }, expected: "xhigh" },
      { name: "explicit effort wins over disabled thinking", controls: { output_config: { effort: "low" }, thinking: { type: "disabled" } }, expected: "low" },
      { name: "disabled thinking", controls: { thinking: { type: "disabled" } }, expected: "none" },
      { name: "enabled budget", controls: { thinking: { type: "enabled", budget_tokens: 1024 } }, expected: "budget:1024" },
      { name: "large enabled budget", controls: { thinking: { type: "enabled", budget_tokens: 32768 } }, expected: "budget:32768" },
      { name: "invalid effort falls back to budget", controls: { output_config: { effort: "future-tier" }, thinking: { type: "enabled", budget_tokens: 2048 } }, expected: "budget:2048" },
      { name: "invalid effort falls back to disabled", controls: { output_config: { effort: "future-tier" }, thinking: { type: "disabled" } }, expected: "none" },
      { name: "adaptive without effort", controls: { thinking: { type: "adaptive" } } },
      { name: "missing controls", controls: {} },
      ...[null, [], "high", { effort: "" }, { effort: "future-tier" }, { effort: "HIGH" }, { effort: " high " }, { effort: 3 }, { effort: "none" }].map((output_config, index) => ({
        name: `invalid output_config ${index}`, controls: { output_config },
      })),
      ...[null, [], "enabled", { type: "unknown", budget_tokens: 1024 }].map((thinking, index) => ({
        name: `invalid thinking ${index}`, controls: { thinking },
      })),
      ...[undefined, null, "1024", 0, -1, 1024.5, Number.MAX_SAFE_INTEGER + 1].map((budget_tokens, index) => ({
        name: `invalid budget ${index}`, controls: { thinking: { type: "enabled", budget_tokens } },
      })),
    ];
    for (const { name, controls, expected } of cases) test(`logs requested effort: ${name}, stream=${stream}`, async () => {
      const config = fixtureConfig(startUpstream());
      const body = { model: "anth/claude-x", max_tokens: 64, messages: [{ role: "user", content: "fixture" }], ...controls, stream };
      const wireBody = { ...JSON.parse(JSON.stringify(body)), model: "claude-x" };
      const { requestId, response } = await send(config, body);
      expect(response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.body).toEqual(wireBody);
      const row = rowFor(requestId);
      expect(row.protocolTrace?.mode).toBe("native");
      expect(row.requestedEffort).toBe(expected);
      expect(row.attempts).toHaveLength(1);
      expect(row.attempts![0]!.requestedEffort).toBe(expected);
      expect(row.effectiveEffort).toBeUndefined();
      expect(row.reasoningWireField).toBeUndefined();
      const persisted = readFileSync(join(testDir, "usage.jsonl"), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(entry => entry.requestId === requestId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].requestedEffort).toBe(expected);
      expect(persisted[0].attempts[0].requestedEffort).toBe(expected);
    });
  }

  for (const annotation of ["high->low", ""]) test(`preserves existing requested effort ${JSON.stringify(annotation)}`, async () => {
    const config = fixtureConfig(startUpstream());
    const body = { model: "anth/claude-x", max_tokens: 64, messages: [{ role: "user", content: "fixture" }], output_config: { effort: "xhigh" }, stream: false };
    const logCtx = { model: "", provider: "", requestedEffort: annotation };
    const requestId = `pf08-${crypto.randomUUID()}`;
    const response = await handleClaudeMessages(messagesRequest(body), config, logCtx, { requestId, start: Date.now() });
    await response.text();
    expect(response.status).toBe(200);
    expect(logCtx.requestedEffort).toBe(annotation);
    expect(seen[0]!.body.output_config).toEqual(body.output_config);
    const row = rowFor(requestId);
    expect(row.protocolTrace?.mode).toBe("native");
    expect(row.requestedEffort).toBe(annotation || undefined);
    expect(row.attempts![0]!.requestedEffort).toBe(annotation || undefined);
  });

  test("key failover keeps requested effort on both physical attempts", async () => {
    const config = fixtureConfig(startUpstream((entry, index) => index === 0
      ? Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 })
      : ok(entry)), { pool: true });
    const { response, requestId } = await send(config, { ...SOURCE_BODY, output_config: { effort: "xhigh" }, stream: false });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.body).toEqual(seen[0]!.body);
    const row = rowFor(requestId);
    expect(row.protocolTrace?.mode).toBe("native");
    expect(row.requestedEffort).toBe("xhigh");
    expect(row.attempts).toHaveLength(2);
    expect(row.attempts!.map(attempt => attempt.requestedEffort)).toEqual(["xhigh", "xhigh"]);
  });

  for (const initiallyEnforced of [false, true]) test(`freezes ${initiallyEnforced ? "enforced" : "observe-only"} policy across retries`, async () => {
    const config = fixtureConfig(startUpstream((_entry, index) => {
      if (index === 0) configureSharedSpendLedger(spendPolicyFromConfig(
        initiallyEnforced ? {} : { pool: { maxTokens: 1 } }, undefined, ["anth"]));
      return Response.json({ type: "error", error: { type: "rate_limit_error", message: "temporary" } }, { status: 429 });
    }));
    config.providers.anth!.retryOn429 = { attempts: 5, intervalMs: 1, maxIntervalMs: 1, respectRetryAfter: false };
    configureSharedSpendLedger(spendPolicyFromConfig(initiallyEnforced ? { pool: { maxTokens: 100_000 } } : {}, undefined, ["anth"]));
    const body = { model: "anth/claude-x", messages: [{ role: "user", content: "hello" }], max_tokens: 1 };
    const { response, requestId } = await send(config, body);
    expect(rowFor(requestId).protocolTrace?.mode).toBe("native");
    expect(seen).toHaveLength(initiallyEnforced ? 4 : 6);
    expect(response.status).toBe(429);
    const records = readFileSync(join(testDir, "spend-ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(records.filter(record => record.kind === "reserve")).toHaveLength(seen.length);
    if (!initiallyEnforced) {
      const next = await send(config, body);
      expect(next.response.status).toBe(429);
      expect(next.response.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
      expect(seen).toHaveLength(6);
    }
  }, 20_000);

  for (const change of ["disable", "raise"] as const) test(`retains its initial ceiling when ${change} occurs before key failover`, async () => {
    const body = { model: "anth/claude-x", messages: [{ role: "user", content: "hello" }], max_tokens: 1 };
    const config = fixtureConfig(startUpstream((entry, index) => {
      if (index === 0) {
        configureSharedSpendLedger(spendPolicyFromConfig(change === "disable" ? {} : { pool: { maxTokens: 100_000 } }, undefined, ["anth"]));
        return Response.json({ type: "error", error: { type: "rate_limit_error", message: "key rate limited" } },
          { status: 429, headers: { "retry-after": "30" } });
      }
      return ok(entry);
    }), { pool: true });
    configureSharedSpendLedger(spendPolicyFromConfig({ pool: { maxTokens: estimateClaudeRequestTokens(body, body.model) + 1 } }, undefined, ["anth"]));
    const { response, requestId } = await send(config, body);
    expect(rowFor(requestId).protocolTrace?.mode).toBe("native");
    expect(response.status).toBe(429);
    expect(response.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
    expect(seen).toHaveLength(1);
    const next = await send(config, body);
    expect(next.response.status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  for (const enabled of [false, true]) test(`direct native Messages treats Auto as a local choice only when enabled (${enabled})`, async () => {
    const config = fixtureConfig(startUpstream());
    config.autoSpeed = { enabled };
    const { requestId, response } = await send(config, { ...SOURCE_BODY, stream: false, service_tier: "auto", speed: "fast" });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    const row = rowFor(requestId);
    expect(row.requestedServiceTier).toBe("auto");
    expect(seen[0]!.body.service_tier).toBe(enabled ? undefined : "auto");
    if (enabled) expect(seen[0]!.body.speed).toBeUndefined();
    const report = row.attempts?.[0]?.tierOutcome?.jevQuotaPacing;
    expect(report).toEqual(enabled ? { requestedTier: "auto", sentTier: "standard", reason: "native_wire_standard" } : undefined);
    expect(row.tierOutcome?.jevQuotaPacing).toEqual(report);
  });

  test("sends exactly the allowlisted source body with the provider key and no caller credential", async () => {
    const config = fixtureConfig(startUpstream());
    const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: false }, {
      authorization: "Bearer fixture-admission-token",
      "x-api-key": "fixture-caller-key",
      "anthropic-beta": "fixture-beta",
    });
    expect(response.status).toBe(200);
    // The client's selector is echoed, as on the translated lane.
    expect(JSON.parse(text)).toEqual({ ...MESSAGE_JSON, model: "anth/claude-x" });
    expect(seen).toHaveLength(1);
    const sent = seen[0]!;
    expect(sent.path).toBe("/v1/messages");
    const { context_management: _dropped, ...allowlisted } = SOURCE_BODY;
    expect(sent.body).toEqual({ ...allowlisted, stream: false, model: "claude-x" });
    expect(sent.headers.get("x-api-key")).toBe("fixture-key-alpha");
    expect(sent.headers.get("authorization")).toBeNull();
    expect(sent.headers.get("anthropic-beta")).toBeNull();
    expect(sent.headers.get("anthropic-version")).toBe("2023-06-01");

    const row = rowFor(requestId);
    expect(row.status).toBe(200);
    expect(row.usage).toMatchObject({ inputTokens: 11, outputTokens: 3 });
    expect(row.protocolTrace).toMatchObject({ inbound: "messages", mode: "native", requestPath: ["messages", "messages"] });
    expect(JSON.stringify(row)).not.toContain("fixture-key-alpha");
  });

  test("relays the upstream stream (selector echoed in message_start) and records its usage", async () => {
    const config = fixtureConfig(startUpstream());
    const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(text).toBe(ECHOED_SSE_TEXT);
    expect(seen[0]!.body.stream).toBe(true);
    const row = rowFor(requestId);
    expect(row.status).toBe(200);
    expect(row.usage).toMatchObject({ inputTokens: 7, outputTokens: 7, cacheReadInputTokens: 2 });
  });

  test("a 401 on the first pooled key fails over to the next key", async () => {
    const config = fixtureConfig(startUpstream((entry, index) => index === 0
      ? Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 })
      : ok(entry)), { pool: true });
    const { response } = await send(config, { ...SOURCE_BODY, stream: false });
    expect(response.status).toBe(200);
    expect(seen.map(entry => entry.headers.get("x-api-key"))).toEqual(["fixture-key-alpha", "fixture-key-beta"]);
    expect(seen[1]!.body).toEqual(seen[0]!.body);
  });

  test("round-robin native sends preserve per-request keys and the saved active key", async () => {
    const config = fixtureConfig(startUpstream(), { pool: true });
    config.providers.anth!.requestPacing = { enabled: true, keySelection: "round-robin", keys: { maxConcurrentRequests: 1 } };
    forgetApiKeyRotationCursor("anth"); saveConfig(config);
    const results = await Promise.all(Array.from({ length: 4 }, () => send(config, { ...SOURCE_BODY, stream: false })));
    expect(results.map(result => result.response.status)).toEqual([200, 200, 200, 200]);
    expect(seen.map(entry => entry.headers.get("x-api-key")).sort()).toEqual([
      "fixture-key-alpha", "fixture-key-alpha", "fixture-key-beta", "fixture-key-beta",
    ]);
    expect(config.providers.anth!.apiKey).toBe("fixture-key-alpha");
  });

  for (const auto of [false, true]) test(`an exhausted distributed pool refuses the next native request without an upstream send (Auto ${auto})`, async () => {
    const config = fixtureConfig(startUpstream(() => Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture cooldown" } },
      { status: 429, headers: { "retry-after": "30" } })), { pool: true });
    config.providers.anth!.requestPacing = { enabled: true, keySelection: "round-robin" };
    if (auto) config.autoSpeed = { enabled: true };
    forgetApiKeyRotationCursor("anth"); saveConfig(config);
    const body = { ...SOURCE_BODY, stream: false, ...(auto ? { service_tier: "auto" } : {}) };
    const sent = await send(config, body);
    expect(sent.response.status).toBe(429);
    expect(seen).toHaveLength(2);
    expect(rowFor(sent.requestId).tierOutcome?.jevQuotaPacing?.sentTier).toBe(auto ? "standard" : undefined);
    const next = await send(config, body);
    expect(next.response.status).toBe(429); expect(seen).toHaveLength(2);
    expect(rowFor(next.requestId).tierOutcome?.jevQuotaPacing).toBeUndefined();
    expect(rowFor(next.requestId).attempts?.some(item => item.tierOutcome?.jevQuotaPacing)).toBeFalsy();
    expect(Number(next.response.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  test("a 429 on the first pooled key fails over to the next key", async () => {
    const config = fixtureConfig(startUpstream((entry, index) => index === 0
      ? Response.json({ type: "error", error: { type: "rate_limit_error", message: "slow down" } },
        { status: 429, headers: { "retry-after": "30" } })
      : ok(entry)), { pool: true });
    const { response } = await send(config, { ...SOURCE_BODY, stream: false });
    expect(response.status).toBe(200);
    expect(seen.map(entry => entry.headers.get("x-api-key"))).toEqual(["fixture-key-alpha", "fixture-key-beta"]);
  });

  for (const { providerName, upstreamRetryAfter, expectedRetryAfter, upstreamMessage = "Rate limit exceeded", upstreamCode, expectedGuidance = providerName === "opencode-zen" } of [
    { providerName: "opencode-zen", upstreamRetryAfter: undefined, expectedRetryAfter: "15" },
    { providerName: "opencode-zen", upstreamRetryAfter: "37", expectedRetryAfter: "37" },
    { providerName: "anth", upstreamRetryAfter: undefined, expectedRetryAfter: "2" },
    { providerName: "opencode-zen", upstreamRetryAfter: undefined, expectedRetryAfter: "15", upstreamMessage: "Too Many Requests" },
    { providerName: "opencode-zen", upstreamRetryAfter: undefined, expectedRetryAfter: "2", upstreamMessage: "The usage limit has been reached", expectedGuidance: false },
    { providerName: "opencode-zen", upstreamRetryAfter: undefined, expectedRetryAfter: "2", upstreamCode: "insufficient_quota", expectedGuidance: false },
  ]) test(`native ${providerName} 429 preserves pacing policy with Retry-After ${upstreamRetryAfter ?? "absent"} and ${upstreamMessage}`, async () => {
    const config = fixtureConfig(1);
    if (providerName !== "anth") {
      config.providers[providerName] = config.providers.anth!;
      delete config.providers.anth;
      config.defaultProvider = providerName;
      config.providers[providerName]!.baseUrl = "https://opencode.ai/zen/v1";
    }
    saveConfig(config);
    // The Zen preset pins its public URL; intercept fetch so no external service is contacted.
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      seen.push({ path: new URL(request.url).pathname, headers: request.headers, body: await request.json() as Record<string, unknown> });
      return Response.json({ type: "error", error: { type: "rate_limit_error", code: upstreamCode, message: upstreamMessage } },
        { status: 429, headers: upstreamRetryAfter ? { "retry-after": upstreamRetryAfter } : {} });
    });
    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(config, { ...SOURCE_BODY, model: `${providerName}/claude-x`, stream: false });
    } finally {
      fetchMock.mockRestore();
    }
    const { requestId, response, text } = result;
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(expectedRetryAfter);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe(providerName === "opencode-zen" ? "/zen/v1/messages" : "/v1/messages");
    const row = rowFor(requestId);
    expect(row.protocolTrace?.mode).toBe("native");
    const envelope = JSON.parse(text);
    expect(envelope).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
    const message = envelope.error.message;
    if (expectedGuidance) {
      expect(message).toContain("15-20 requests per minute");
      expect(message).toContain("Slow the request pace");
      expect(message).toContain("providers.opencode-zen.retryOn429");
      if (upstreamRetryAfter) expect(message).not.toContain("Try again in 15s");
      else expect(message).toContain("Try again in 15s");
    } else {
      expect(message).toBe(upstreamCode === "insufficient_quota" ? "The provider account has no remaining quota or credits." : "The provider rate limit was reached; retry later.");
    }
    // The row carries the classified condition, never the provider's message.
    expect(row.upstreamError).toBeUndefined();
    expect(row.upstreamCondition).toBe("rate_limited");
    expect(text).not.toContain("fixture-key-alpha");
  });
  test("an upstream error answers in Anthropic shape without the key", async () => {
    const config = fixtureConfig(startUpstream(() => Response.json(
      { type: "error", error: { type: "invalid_request_error", message: "bad fixture" } }, { status: 400 })));
    const { response, text } = await send(config, { ...SOURCE_BODY, stream: false });
    expect(response.status).toBe(400);
    expect(JSON.parse(text)).toMatchObject({ type: "error", error: { type: "invalid_request_error", message: "The provider rejected the request." } });
    expect(text).not.toContain("fixture-key-alpha");
  });

  test("switch off: the same request still takes the Responses bridge", async () => {
    const config = fixtureConfig(startUpstream(), { on: false });
    const { requestId, response } = await send(config, { ...SOURCE_BODY, stream: false });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    // The bridge rebuilds the body through the adapter, which has no top_k.
    expect(seen[0]!.body).not.toHaveProperty("top_k");
    expect(seen[0]!.body.stream).toBe(true);
    expect(rowFor(requestId).protocolTrace).toMatchObject({ inbound: "messages", mode: "legacy-bridge" });
  });

  for (const mode of ["omitted", "disabled", "enabled"]) test(`caller-forward passthrough keeps the caller credential with Auto ${mode}`, async () => {
    callerForward = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      callerForwardSeen.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.json() as Record<string, unknown> });
      return Response.json(MESSAGE_JSON);
    } });
    const config = fixtureConfig(startUpstream(), {
      claudeCode: { anthropicBaseUrl: `http://127.0.0.1:${callerForward.port}` } as OcxConfig["claudeCode"],
    });
    if (mode !== "omitted") config.autoSpeed = { enabled: mode === "enabled" };
    const { response, requestId } = await send(config, { model: "claude-haiku-4-5", max_tokens: 16, stream: false,
      ...(mode !== "omitted" ? { service_tier: "auto", speed: "fast" } : {}),
      messages: [{ role: "user", content: "fixture" }] }, { "x-api-key": "sk-ant-fixture-caller" });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(0);
    expect(callerForwardSeen).toHaveLength(1);
    expect(callerForwardSeen[0]!.headers.get("x-api-key")).toBe("sk-ant-fixture-caller");
    expect(callerForwardSeen[0]!.body.service_tier).toBe(mode === "disabled" ? "auto" : undefined);
    expect(callerForwardSeen[0]!.body.speed).toBe(mode === "disabled" ? "fast" : undefined);
    expect(rowFor(requestId).tierOutcome?.jevQuotaPacing?.sentTier).toBe(mode === "enabled" ? "standard" : undefined);
  });

  test("a mid-stream upstream reset ends the relayed stream with an Anthropic error event and a failed row", async () => {
    const truncated = startTruncatedSseUpstream(sseText(SSE_FRAMES.slice(0, 3)));
    try {
      const config = fixtureConfig(truncated.port);
      const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: true });
      expect(response.status).toBe(200);
      expect(text).toContain("streamed");
      expect(text).toContain("\n\nevent: error\ndata: ");
      expect(text).toContain('"type":"api_error"');
      expect(text).toContain('"message":"anthropic passthrough upstream stream failed"');
      expect(truncated.requests()).toBe(1);
      const row = rowFor(requestId);
      expect(row.status).toBe(502);
      expect(row.terminalStatus).toBe("failed");
      expect(row.closeReason).toBe("terminal");
      expect(row.transportPhase).toBe("mid_stream");
      expect(row.terminalSource).toBe("synthetic");
      expect(row.failureCause).toBe("transport-ambiguous");
      expect(row.attempts?.at(-1)?.streamAborted).toBe(true);
      expect(row.failureDetail).toEqual({ code: "stream_failed" });
      expect(row.upstreamError).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain("fixture-key-alpha");
    } finally {
      truncated.stop();
    }
  });

  test("a non-streaming caller whose upstream stream resets still gets an Anthropic 502", async () => {
    const truncated = startTruncatedSseUpstream(sseText(SSE_FRAMES.slice(0, 3)));
    try {
      const config = fixtureConfig(truncated.port);
      const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: false });
      expect(response.status).toBe(502);
      expect(JSON.parse(text)).toMatchObject({ type: "error", error: { type: "api_error" } });
      expect(text).toContain("The proxy could not reach or read the provider.");
      const row = rowFor(requestId);
      // Same row as the streaming lane for the same reset.
      expect(row.status).toBe(502);
      expect(row.terminalStatus).toBe("failed");
      expect(row.closeReason).toBe("terminal");
      expect(row.transportPhase).toBe("mid_stream");
      expect(row.failureCause).toBe("transport-ambiguous");
    } finally {
      truncated.stop();
    }
  });

  test("a non-streaming fold that hits the body byte cap keeps the tap's close reason", async () => {
    const config = fixtureConfig(startUpstream(() => new Response(SSE_TEXT, { headers: { "content-type": "text/event-stream" } })),
      { claudeCode: { bodyMaxBytes: 64 } as OcxConfig["claudeCode"] });
    const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: false });
    expect(response.status).toBe(502);
    expect(text).toContain("anthropic passthrough body exceeded the safe limit");
    expect(text.length).toBeGreaterThan(0); expect(text).not.toContain("64 bytes");
    const row = rowFor(requestId);
    expect(row.status).toBe(502);
    expect(row.closeReason).toBe("body_overflow");
    expect(row.terminalStatus).toBe("incomplete");
  });

  test("a relayed stream over the byte cap is a 502 incomplete row, like the passthrough", async () => {
    const config = fixtureConfig(startUpstream(ok), { claudeCode: { bodyMaxBytes: 64 } as OcxConfig["claudeCode"] });
    const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: true });
    expect(response.status).toBe(200);
    expect(text).toContain("anthropic passthrough body exceeded the safe limit");
    const row = rowFor(requestId);
    expect(row.status).toBe(502);
    expect(row.terminalStatus).toBe("incomplete");
    expect(row.closeReason).toBe("body_overflow");
  });

  test("a relayed stream that stalls is a 502 incomplete row with the tap's reason", async () => {
    const config = fixtureConfig(startUpstream(hangingAfterPartialTurn), { claudeCode: { bodyStallSec: 1 } as OcxConfig["claudeCode"] });
    const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream: true });
    expect(response.status).toBe(200);
    expect(text).toContain('"type":"timeout_error"');
    const row = rowFor(requestId);
    expect(row.status).toBe(502);
    expect(row.terminalStatus).toBe("incomplete");
    expect(row.closeReason).toBe("body_stall");
    expect(row.failureDetail).toMatchObject({ code: "body_stall" });
  });

  test("reports early request settlement while waiting for an upstream pull", async () => {
    const config = fixtureConfig(1);
    Object.assign(config.providers.anth!, {
      fetch: async () => Response.json({ type: "error", error: { type: "invalid_request_error" } }, { status: 400 }),
    });
    const pending = send(config, { ...SOURCE_BODY, stream: true });
    const missingPull = Promise.withResolvers<void>();
    try {
      await pending;
      const outcome = await Promise.race([
        waitForUpstreamPull(missingPull.promise, pending).catch(error => error.message),
        Bun.sleep(0).then(() => "still waiting"),
      ]);
      expect(outcome).toBe("Messages request settled with HTTP 400 before the expected upstream pull");
    } finally {
      missingPull.resolve();
    }
  });

  for (const keepSending of [true, false]) {
    test(keepSending ? "raw fragments keep an incomplete Messages frame alive" : "a partial Messages frame stalls without more raw bytes", async () => {
      const config = fixtureConfig(1, { claudeCode: { bodyStallSec: 1 } as OcxConfig["claudeCode"] });
      const reads = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
      let read = 0;
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled: unknown;
      let finished = false;
      const upstreamBody = new ReadableStream<Uint8Array>({
        start(value) { controller = value; },
        pull() { reads[read++]?.resolve(); },
        cancel(reason) { cancelled = reason; },
      }, { highWaterMark: 0 });
      Object.assign(config.providers.anth!, {
        fetch: async () => new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } }),
      });
      const bytes = new TextEncoder().encode(SSE_TEXT);
      const watchdog = Promise.withResolvers<"watchdog">();
      // Schedule the watchdog on the real clock before installing fake timers.
      const deadline = setTimeout(() => watchdog.resolve("watchdog"), 1_500);
      jest.useFakeTimers();
      const pending = send(config, { ...SOURCE_BODY, stream: true });
      try {
        await waitForUpstreamPull(reads[0]!.promise, pending);
        controller.enqueue(bytes.subarray(0, 16));
        await waitForUpstreamPull(reads[1]!.promise, pending);
        if (keepSending) {
          jest.advanceTimersByTime(600);
          controller.enqueue(bytes.subarray(16, 32));
          await waitForUpstreamPull(reads[2]!.promise, pending);
          jest.advanceTimersByTime(600);
          if (!cancelled) {
            controller.enqueue(bytes.subarray(32));
            controller.close();
            finished = true;
          }
        } else {
          jest.advanceTimersByTime(1_000);
        }
        const result = await Promise.race([pending, watchdog.promise]);
        if (result === "watchdog") {
          throw new Error(keepSending ? "Messages stream did not finish after the final fragment" : "Expected body_stall after the idle deadline");
        }
        const { requestId, response, text } = result;
        expect(response.status).toBe(200);
        if (keepSending) {
          expect(text).toBe(ECHOED_SSE_TEXT);
          expect(rowFor(requestId)).toMatchObject({ status: 200, closeReason: "terminal" });
          expect(cancelled).toBeUndefined();
        } else {
          expect(text).toContain('"type":"timeout_error"');
          expect(rowFor(requestId)).toMatchObject({ status: 502, closeReason: "body_stall", failureDetail: { code: "body_stall" } });
          expect(cancelled).toMatchObject({ name: "TimeoutError" });
        }
      } finally {
        jest.useRealTimers();
        clearTimeout(deadline);
        if (!finished && !cancelled) controller.close();
        await pending.catch(() => {});
      }
    });
  }

  test("a client that disconnects mid-stream is logged as a cancel, not an upstream failure", async () => {
    const config = fixtureConfig(startUpstream(hangingAfterPartialTurn));
    const client = new AbortController();
    const requestId = `pf08-${crypto.randomUUID()}`;
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...SOURCE_BODY, stream: true }),
      signal: client.signal,
    }), config, { model: "", provider: "" }, { requestId, start: Date.now() });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    client.abort(new DOMException("client went away", "AbortError"));
    await drain(reader);
    const row = await settledRowFor(requestId);
    expect(row.status).toBe(499);
    expect(row.closeReason).toBe("client_cancel");
    expect(row.transportPhase).toBeUndefined();
  });

  test("the lane aborting its own upstream (shutdown, turn release) is logged as a cancel", async () => {
    const config = fixtureConfig(startUpstream(hangingAfterPartialTurn));
    let turn: AbortController | undefined;
    const lease = { bindAbortController(controller: AbortController) { turn = controller; }, release() {} };
    const requestId = `pf08-${crypto.randomUUID()}`;
    const response = await handleClaudeMessages(messagesRequest({ ...SOURCE_BODY, stream: true }), config,
      { model: "", provider: "" }, { requestId, start: Date.now(), turnAdmissionLease: lease as unknown as AdmissionLease });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect(turn).toBeDefined();
    turn!.abort(new Error("server shutdown"));
    const text = await drain(reader);
    expect(text).not.toContain("event: error");
    const row = await settledRowFor(requestId);
    expect(row.status).toBe(499);
    expect(row.closeReason).toBe("client_cancel");
    expect(row.upstreamError).toBeUndefined();
  });

  test("count_tokens counts the body the native lane sends", async () => {
    const config = fixtureConfig(startUpstream());
    await send(config, { ...SOURCE_BODY, stream: false });
    const sentBody = seen[0]!.body;
    const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(SOURCE_BODY),
    }), config);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ input_tokens: estimateClaudeRequestTokens(sentBody, "anth/claude-x") });
    // Counting sends nothing.
    expect(seen).toHaveLength(1);
  });

  test("count_tokens leaves out the message output_config the native lane removes", async () => {
    const config = fixtureConfig(startUpstream());
    const source = { ...SOURCE_BODY, messages: [
      ...SOURCE_BODY.messages, { role: "system", content: [], output_config: { effort: "high" } }, { role: "user", content: "next" },
    ] };
    await send(config, { ...source, stream: false });
    const sentBody = seen[0]!.body;
    expect(sentBody.messages).toHaveLength(2);
    const response = await handleClaudeCountTokens(new Request("http://localhost/v1/messages/count_tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(source),
    }), config);
    expect(await response.json()).toEqual({ input_tokens: estimateClaudeRequestTokens(sentBody, "anth/claude-x") });
    expect(seen).toHaveLength(1);
  });
});

describe("managed native Messages records the upstream's own model", () => {
  const replyModeled = (model: unknown): Reply => seenRequest => {
    if (seenRequest.body.stream === true) {
      return new Response(sseText(SSE_FRAMES.map((frame, index) => index === 0
        ? { ...frame, data: { ...frame.data, message: { ...(frame.data as { message: Record<string, unknown> }).message, model } } }
        : frame)), { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ ...MESSAGE_JSON, model });
  };
  // A known model that is neither the route's wire model nor the client selector: the pinned Codex catalog.
  const OTHER_KNOWN_MODEL = "gpt-5.5";

  for (const stream of [false, true]) {
    test(`records the wire model before the selector overwrites it, stream=${stream}`, async () => {
      const config = fixtureConfig(startUpstream(replyModeled("claude-x")));
      const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream });
      expect(response.status).toBe(200);
      // The client still sees its own selector.
      expect(text).toContain('"model":"anth/claude-x"');
      expect(text).not.toContain('"model":"claude-x"');
      expect(rowFor(requestId).servedModel).toBe("claude-x");
    });

    test(`does not record an echoed client selector, stream=${stream}`, async () => {
      const config = fixtureConfig(startUpstream(replyModeled("anth/claude-x")));
      const { requestId, response } = await send(config, { ...SOURCE_BODY, stream });
      expect(response.status).toBe(200);
      expect(rowFor(requestId).servedModel).toBeUndefined();
    });

    test(`records a known model that differs from the route as a mismatch, stream=${stream}`, async () => {
      const config = fixtureConfig(startUpstream(replyModeled(OTHER_KNOWN_MODEL)));
      const { requestId, response, text } = await send(config, { ...SOURCE_BODY, stream });
      expect(response.status).toBe(200);
      expect(text).not.toContain(OTHER_KNOWN_MODEL);
      const row = rowFor(requestId);
      expect(row.servedModel).toBe(OTHER_KNOWN_MODEL);
      expect(row.wireModel ?? row.model).not.toBe(OTHER_KNOWN_MODEL);
    });

    test(`drops an unknown reported model, stream=${stream}`, async () => {
      const config = fixtureConfig(startUpstream(replyModeled("unlisted-model-9")));
      const { requestId, response } = await send(config, { ...SOURCE_BODY, stream });
      expect(response.status).toBe(200);
      expect(rowFor(requestId).servedModel).toBeUndefined();
    });
  }
});
