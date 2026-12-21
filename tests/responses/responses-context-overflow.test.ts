import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { handleResponses } from "../../src/server/responses/core";
import type { RequestLogContext } from "../../src/server/request-log";
import { PROVIDER_INPUT_TOO_LARGE_MESSAGE } from "../../src/server/responses/context-overflow";
import { OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE } from "../../src/adapters/ollama-native";
import { isLateAttributionRefusal } from "../../src/server/responses/core-combo-failure";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";

let testDir = "";
let previousOcxHome: string | undefined;
const upstreams: Array<ReturnType<typeof Bun.serve>> = [];

beforeEach(() => {
  previousOcxHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-context-overflow-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  for (const upstream of upstreams.splice(0)) upstream.stop(true);
  if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOcxHome;
  if (testDir) removeTreeWithRetry(testDir);
});

function upstreamStatus(status: number, onHit?: () => void): ReturnType<typeof Bun.serve> {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      onHit?.();
      return Response.json({
        detail: "request body too large; echoed private request marker should-not-reach-client",
      }, { status });
    },
  });
  upstreams.push(upstream);
  return upstream;
}

function upstream413(onHit?: () => void): ReturnType<typeof Bun.serve> {
  return upstreamStatus(413, onHit);
}

/**
 * A 413 whose body carries a per-request free-tier cap. `comboFailureDecision` reads that
 * as target-local and hops, so a combo tries every target and then exhausts, which is the
 * mapping site this fixture exercises.
 */
function freePromptCap413(onHit?: () => void): ReturnType<typeof Bun.serve> {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      onHit?.();
      return Response.json({
        detail: "err_free_prompt_cap: prompt exceeds this tier; echoed private request marker should-not-reach-client",
      }, { status: 413 });
    },
  });
  upstreams.push(upstream);
  return upstream;
}

function upstreamEnvelope(error: Record<string, unknown>, onHit?: () => void): ReturnType<typeof Bun.serve> {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      onHit?.();
      return Response.json({ error, detail: "sibling private marker should-not-reach-client" }, { status: 413 });
    },
  });
  upstreams.push(upstream);
  return upstream;
}

function provider(
  adapter: "openai-responses" | "openai-chat" | "anthropic",
  upstream: ReturnType<typeof Bun.serve>,
): OcxProviderConfig {
  return {
    adapter,
    baseUrl: `${String(upstream.url).replace(/\/$/, "")}/v1`,
    authMode: "key",
    apiKey: "test-context-overflow-key",
    allowPrivateNetwork: true,
    defaultModel: "kimi-k3",
  };
}

function config(providers: Record<string, OcxProviderConfig>): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: Object.keys(providers)[0]!,
    providers,
  } as OcxConfig;
}

function request(serverUrl: string, model: string, stream: boolean, input?: unknown): Promise<Response> {
  return fetch(new URL("/v1/responses", serverUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      stream,
      input: input ?? [{
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "oversized turn" }],
      }],
    }),
  });
}

/** Anthropic's own wording for an input larger than the model window (HTTP 400, not 413). */
const ANTHROPIC_PROMPT_TOO_LONG = "prompt is too long: 1103502 tokens > 1000000 maximum";

function upstreamError(status: number, body: Record<string, unknown>, onHit?: () => void): ReturnType<typeof Bun.serve> {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      onHit?.();
      return Response.json(body, { status });
    },
  });
  upstreams.push(upstream);
  return upstream;
}

function anthropicError(error: Record<string, unknown>, onHit?: () => void): ReturnType<typeof Bun.serve> {
  return upstreamError(400, { type: "error", error, request_id: "req_fixture" }, onHit);
}

function anthropicPromptTooLong(onHit?: () => void, message = ANTHROPIC_PROMPT_TOO_LONG): ReturnType<typeof Bun.serve> {
  return anthropicError({ type: "invalid_request_error", message }, onHit);
}

/** A plain HTTP error body whose classification must not become context_length_exceeded. */
async function ordinaryFailure(response: Response): Promise<{ message: string; type: string; code?: string }> {
  expect(response.status).toBe(400);
  expect(response.headers.get("content-type")).toContain("application/json");
  const body = await response.json() as { error: { message: string; type: string; code?: string } };
  expect(body.error.code).not.toBe("context_length_exceeded");
  return body.error;
}

async function responseFailed(response: Response): Promise<Record<string, unknown>> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const text = await response.text();
  expect(text).not.toContain("should-not-reach-client");
  const frame = text.split("\n\n").find(block => block.startsWith("event: response.failed\n"));
  expect(frame).toBeDefined();
  const data = frame!.split("\n").find(line => line.startsWith("data: "))?.slice(6);
  expect(data).toBeDefined();
  return (JSON.parse(data!) as { response: Record<string, unknown> }).response;
}

describe("Responses provider input overflow", () => {
  test("streaming passthrough and translated adapters emit a terminal context failure", async () => {
    for (const adapter of ["openai-responses", "openai-chat"] as const) {
      const upstream = upstream413();
      saveConfig(config({ target: provider(adapter, upstream) }));
      const server = startServer(0);
      try {
        const failed = await responseFailed(await request(String(server.url), "target/kimi-k3", true));
        expect(failed.status).toBe("failed");
        expect(failed.retryable).toBe(false);
        expect(failed.error).toEqual({
          message: PROVIDER_INPUT_TOO_LARGE_MESSAGE,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        });
        expect(failed.last_error).toEqual(failed.error);
      } finally {
        await server.stop(true);
      }
    }
  });

  test.each(["openai-responses", "openai-chat", "anthropic"] as const)("non-streaming %s preserves HTTP 413 with a safe context classification", async adapter => {
    const upstream = upstream413();
    saveConfig(config({ target: provider(adapter, upstream) }));
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "target/kimi-k3", false);
      expect(response.status).toBe(413);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({
        error: {
          message: PROVIDER_INPUT_TOO_LARGE_MESSAGE,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      });
    } finally {
      await server.stop(true);
    }
  });

  test.each(["openai-responses", "openai-chat"] as const)("routed %s compaction preserves the classified 413 without replay", async adapter => {
    let hits = 0;
    const upstream = upstream413(() => { hits += 1; });
    saveConfig(config({ target: provider(adapter, upstream) }));
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses/compact", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "target/kimi-k3", input: [{ role: "user", content: "summarize this history" }] }),
      });
      expect(response.status).toBe(413);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual({ error: {
        message: PROVIDER_INPUT_TOO_LARGE_MESSAGE,
        type: "invalid_request_error",
        code: "context_length_exceeded",
      } });
      expect(hits).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test("local input admission uses the same terminal streaming contract without upstream I/O", async () => {
    let hits = 0;
    const upstream = upstream413(() => { hits += 1; });
    const target = provider("openai-chat", upstream);
    target.modelContextWindows = { "kimi-k3": 1 };
    saveConfig(config({ target }));
    const server = startServer(0);
    try {
      const failed = await responseFailed(await request(
        String(server.url),
        "target/kimi-k3",
        true,
        [{ type: "message", role: "user", content: [{ type: "input_text", text: "x ".repeat(100) }] }],
      ));
      expect((failed.error as { code?: string }).code).toBe("context_length_exceeded");
      expect(hits).toBe(0);
    } finally {
      await server.stop(true);
    }
  });

  test("the bounded Anthropic image retry runs once before the terminal failure", async () => {
    let hits = 0;
    const upstream = upstream413(() => { hits += 1; });
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const failed = await responseFailed(await request(
        String(server.url),
        "target/kimi-k3",
        true,
        [{
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "inspect" },
            {
              type: "input_image",
              image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
            },
          ],
        }],
      ));
      expect((failed.error as { code?: string }).code).toBe("context_length_exceeded");
      expect(hits).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  test("unrelated passthrough HTTP failures keep their status and body", async () => {
    for (const status of [400, 503]) {
      const upstream = upstreamStatus(status);
      saveConfig(config({ target: provider("openai-responses", upstream) }));
      const server = startServer(0);
      try {
        const response = await request(String(server.url), "target/kimi-k3", true);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          detail: "request body too large; echoed private request marker should-not-reach-client",
        });
      } finally {
        await server.stop(true);
      }
    }
  });

  // A direct Anthropic route answers an oversized history with HTTP 400 and its own wording.
  // Codex only marks the context full (and compacts next turn) on context_length_exceeded.
  test("a streaming Anthropic 400 prompt-too-long ends as a terminal context failure with the provider wording", async () => {
    let hits = 0;
    const upstream = anthropicPromptTooLong(() => { hits += 1; });
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const failed = await responseFailed(await request(String(server.url), "target/kimi-k3", true));
      expect(failed.status).toBe("failed");
      expect(failed.retryable).toBe(false);
      expect(failed.error).toEqual({
        message: ANTHROPIC_PROMPT_TOO_LONG,
        type: "invalid_request_error",
        code: "context_length_exceeded",
      });
      expect(hits).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test("a non-streaming Anthropic 400 prompt-too-long keeps HTTP 400 with the context code", async () => {
    const upstream = anthropicPromptTooLong();
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "target/kimi-k3", false);
      expect(response.status).toBe(400);
      const body = await response.json() as { error: { message: string; type: string; code: string } };
      expect(body.error.code).toBe("context_length_exceeded");
      expect(body.error.type).toBe("invalid_request_error");
      expect(body.error.message).toContain(ANTHROPIC_PROMPT_TOO_LONG);
    } finally {
      await server.stop(true);
    }
  });

  test("an Anthropic 400 that only quotes the overflow wording keeps its ordinary classification", async () => {
    const upstream = anthropicPromptTooLong(undefined, "Invalid 'tools[0].function.name': 'prompt is too long: 1 tokens > 0 maximum'");
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "target/kimi-k3", true);
      expect(response.status).toBe(400);
      const body = await response.json() as { error: { code: string } };
      expect(body.error.code).not.toBe("context_length_exceeded");
    } finally {
      await server.stop(true);
    }
  });

  // The leaf message is itself a definite verdict, so only the parameter validation record
  // (param + invalid_value) keeps it from reading as an overflow.
  test("a 400 parameter validation record whose message is an overflow verdict stays ordinary", async () => {
    const upstream = anthropicError({
      type: "invalid_request_error",
      message: "prompt is too long: 1 tokens > 0 maximum",
      param: "tools[0].function.name",
      code: "invalid_value",
    });
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      await ordinaryFailure(await request(String(server.url), "target/kimi-k3", true));
    } finally {
      await server.stop(true);
    }
  });

  // "too many tokens" is a definite overflow phrase; the per-minute window makes it a throughput
  // limit, which compacting cannot fix, so a streaming client keeps the ordinary JSON relay instead
  // of the terminal context failure.
  test("a 400 per-minute token limit keeps the ordinary relay", async () => {
    const wording = "too many tokens per minute: limit 40000, requested 52000";
    const upstream = anthropicPromptTooLong(undefined, wording);
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "target/kimi-k3", true);
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect((await response.json() as { error: { message: string } }).error.message).toContain(wording);
    } finally {
      await server.stop(true);
    }
  });

  test.each([true, false])("an unrelated Anthropic 400 keeps its status and wording (stream=%s)", async stream => {
    const wording = "max_tokens: 999999 > 64000, which is the maximum allowed number of output tokens for kimi-k3";
    const upstream = anthropicPromptTooLong(undefined, wording);
    saveConfig(config({ target: provider("anthropic", upstream) }));
    const server = startServer(0);
    try {
      const error = await ordinaryFailure(await request(String(server.url), "target/kimi-k3", stream));
      expect(error.type).toBe("invalid_request_error");
      expect(error.message).toContain(wording);
    } finally {
      await server.stop(true);
    }
  });

  test("a translated route's 422 worded overflow is reported as a context failure on HTTP 400", async () => {
    const wording = "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens. Please reduce the length of the messages.";
    const upstream = upstreamError(422, { error: { message: wording, type: "invalid_request_error", code: null } });
    saveConfig(config({ target: provider("openai-chat", upstream) }));
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "target/kimi-k3", false);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: { message: wording, type: "invalid_request_error", code: "context_length_exceeded" },
      });
    } finally {
      await server.stop(true);
    }
  });

  test("compaction recovery observes the worded overflow with the upstream status", async () => {
    const upstream = anthropicPromptTooLong();
    const next = config({ target: provider("anthropic", upstream) });
    saveConfig(next);
    const events: Array<Record<string, unknown>> = [];
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "target/kimi-k3", stream: false, input: "oversized turn" }),
      }), next, { model: "", provider: "" } as RequestLogContext, {
        onCompactionRecoveryAdapterEvent: event => { events.push({ ...event }); },
      });
      expect(response.status).toBe(400);
      expect(events).toContainEqual(expect.objectContaining({
        type: "error", status: 400, code: "context_length_exceeded", message: ANTHROPIC_PROMPT_TOO_LONG,
      }));
    } finally {
      release();
    }
  });

  // #9017: a provider 413 is that target's intake limit, so the combo tries the next untried
  // target; when the last one refuses too, the client gets the classified 413.
  test.each([true, false])("a provider 413 advances the combo and the last target's 413 reaches the client (stream=%s)", async stream => {
    let firstHits = 0;
    let secondHits = 0;
    const first = upstream413(() => { firstHits += 1; });
    const second = upstream413(() => { secondHits += 1; });
    const next = config({
      first: provider("openai-chat", first),
      second: provider("openai-chat", second),
    });
    next.combos = {
      fallback: {
        strategy: "failover",
        targets: [
          { provider: "first", model: "kimi-k3" },
          { provider: "second", model: "kimi-k3" },
        ],
      },
    };
    saveConfig(next);
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "combo/fallback", stream);
      if (stream) {
        const failed = await responseFailed(response);
        expect((failed.error as { code?: string }).code).toBe("context_length_exceeded");
      } else {
        expect(response.status).toBe(413);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(await response.json()).toEqual({ error: {
          message: PROVIDER_INPUT_TOO_LARGE_MESSAGE,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        } });
      }
      expect(firstHits).toBe(1);
      expect(secondHits).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  // The proxy's own 413 says nothing about the next target, so it still ends the chain.
  test.each([
    [true, "request translation buffer exceeded the safe limit"],
    [false, "request translation buffer exceeded the safe limit"],
    // Context-overflow wording does not turn a proxy-owned 413 into a size hop on either transport.
    [true, "Your input exceeds the context window of this model. Please adjust your input and try again."],
    [false, "Your input exceeds the context window of this model. Please adjust your input and try again."],
  ] as const)("a proxy-owned 413 stops the combo without dispatching a second target (stream=%s, %s)", async (stream, message) => {
    let firstHits = 0;
    let secondHits = 0;
    const buffer = { message, type: "request_too_large", code: "translation_buffer_limit" };
    const next = config({
      first: provider("openai-chat", upstreamEnvelope(buffer, () => { firstHits += 1; })),
      second: provider("openai-chat", upstream413(() => { secondHits += 1; })),
    });
    next.combos = { fallback: { strategy: "failover", targets: [
      { provider: "first", model: "kimi-k3" }, { provider: "second", model: "kimi-k3" },
    ] } };
    saveConfig(next);
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "combo/fallback", stream);
      await response.text();
      expect(firstHits).toBe(1);
      expect(secondHits).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
  // A 413 carrying `err_free_prompt_cap` is a per-request free-tier cap, so
  // `comboFailureDecision` hops instead of stopping. Every target then refuses and the
  // combo falls out of its loop, which is a different mapping site from the "stop" case
  // above and was still gated on `stream === true` after #4127 (#4149).
  test.each([true, false])("an exhausted combo classifies a hopping 413 (stream=%s)", async stream => {
    let firstHits = 0;
    let secondHits = 0;
    const first = freePromptCap413(() => { firstHits += 1; });
    const second = freePromptCap413(() => { secondHits += 1; });
    const next = config({
      first: provider("openai-chat", first),
      second: provider("openai-chat", second),
    });
    next.combos = {
      fallback: {
        strategy: "failover",
        targets: [
          { provider: "first", model: "kimi-k3" },
          { provider: "second", model: "kimi-k3" },
        ],
      },
    };
    saveConfig(next);
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "combo/fallback", stream);
      if (stream) {
        const failed = await responseFailed(response);
        expect((failed.error as { code?: string }).code).toBe("context_length_exceeded");
      } else {
        expect(response.status).toBe(413);
        expect(response.headers.get("content-type")).toContain("application/json");
        expect(await response.json()).toEqual({ error: {
          message: PROVIDER_INPUT_TOO_LARGE_MESSAGE,
          type: "invalid_request_error",
          code: "context_length_exceeded",
        } });
      }
      // Both targets were tried: this is the exhausted path, not the stop path.
      expect(firstHits).toBe(1);
      expect(secondHits).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  // #9017: Groq answers a turn above its tokens-per-minute tier with HTTP 413 and a structured
  // `rate_limit_exceeded` code. That is this target's cap, so the combo must reach the next one.
  test.each([true, false])("a 413 with a structured per-minute token cap advances the combo (stream=%s)", async stream => {
    let firstHits = 0;
    let secondHits = 0;
    const tpmCap = { message: "Request too large for model `kimi-k3` on tokens per minute (TPM): Limit 8000, Requested 9611",
      type: "tokens", code: "rate_limit_exceeded" };
    const next = config({
      first: provider("openai-chat", upstreamEnvelope(tpmCap, () => { firstHits += 1; })),
      second: provider("openai-chat", upstream413(() => { secondHits += 1; })),
    });
    next.combos = { fallback: { strategy: "failover", targets: [
      { provider: "first", model: "kimi-k3" }, { provider: "second", model: "kimi-k3" },
    ] } };
    saveConfig(next);
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "combo/fallback", stream);
      const text = await response.text();
      expect(text).not.toContain("should-not-reach-client");
      expect(text).toContain("context_length_exceeded");
      expect(firstHits).toBe(1);
      expect(secondHits).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});

describe("combo handling of the Ollama late-attribution refusal", () => {
  const localShape = { message: OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE, type: "request_too_large", code: "request_too_large" };

  async function runCombo(firstError: Record<string, unknown>, stream: boolean) {
    let firstHits = 0;
    let secondHits = 0;
    const first = upstreamEnvelope({ ...firstError, nested: { note: "nested private marker should-not-reach-client" } },
      () => { firstHits += 1; });
    const second = upstream413(() => { secondHits += 1; });
    const next = config({ first: provider("openai-chat", first), second: provider("openai-chat", second) });
    next.combos = { fallback: { strategy: "failover", targets: [
      { provider: "first", model: "kimi-k3" }, { provider: "second", model: "kimi-k3" },
    ] } };
    saveConfig(next);
    const server = startServer(0);
    try {
      const response = await request(String(server.url), "combo/fallback", stream);
      const text = await response.text();
      return { status: response.status, text, firstHits, secondHits };
    } finally {
      await server.stop(true);
    }
  }

  // comboFailureDecision stops on this proxy-owned 413 (a provider 413 hops, #9017), so the
  // late-attribution refusal reaches the stop site; the exhaustion and child-stop sites are
  // unreachable for it and keep their existing overflow mapping.
  test.each([false, true])("the refusal reaches the client only as the literal constant envelope (stream=%s)", async stream => {
    const result = await runCombo(localShape, stream);
    expect(result.status).toBe(413);
    expect(JSON.parse(result.text)).toEqual({ error: localShape });
    expect(result.text).not.toContain("should-not-reach-client");
    expect(result.firstHits).toBe(1);
    expect(result.secondHits).toBe(0);
  });

  test.each([false, true])("a suffixed message is not the constant: it hops like a provider 413 and keeps the generic overflow mapping (stream=%s)", async stream => {
    const result = await runCombo({ ...localShape, message: `${OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE} private suffix should-not-reach-client` }, stream);
    expect(result.text).not.toContain("should-not-reach-client");
    expect(result.text).not.toContain(OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE);
    expect(result.text).toContain("context_length_exceeded");
    expect(result.secondHits).toBe(1);
  });

  test("a conflicting envelope with the constant but another code is not replaced and keeps dev's handling", async () => {
    // Same outcome as origin/dev for this envelope (verified with an identical probe on both):
    // model_unavailable hops to the next target and the combo maps the 413 as a generic overflow.
    const result = await runCombo({ ...localShape, code: "model_unavailable" }, false);
    expect(result.text).not.toContain("should-not-reach-client");
    expect(result.text).not.toContain(OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE);
    expect(result.text).toContain(PROVIDER_INPUT_TOO_LARGE_MESSAGE);
    expect(result.firstHits).toBe(1);
    expect(result.secondHits).toBe(1);
  });

  test("the selector requires the exact constant, the local wire code, status 413 and a replayable attempt", () => {
    const failure = (overrides: Record<string, unknown>) => ({
      response: new Response(null, { status: 413 }), classificationText: "x",
      upstreamCode: "request_too_large", upstreamMessage: OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE, ...overrides,
    }) as Parameters<typeof isLateAttributionRefusal>[0];
    expect(isLateAttributionRefusal(failure({}))).toBe(true);
    expect(isLateAttributionRefusal(failure({ nonReplayable: true }))).toBe(false);
    expect(isLateAttributionRefusal(failure({ upstreamCode: "model_unavailable" }))).toBe(false);
    expect(isLateAttributionRefusal(failure({ upstreamMessage: OLLAMA_LATE_ATTRIBUTION_LIMIT_MESSAGE + " " }))).toBe(false);
    expect(isLateAttributionRefusal(failure({ response: new Response(null, { status: 400 }) }))).toBe(false);
    expect(isLateAttributionRefusal(failure({ upstreamMessage: undefined }))).toBe(false);
  });
});

// Every target refused by the local admission gate means no provider saw the turn. The client
// must hear that from the proxy, with the estimate and each window, instead of the provider
// wording an operator reads as an upstream rejection.
describe("combo whose targets all fail local input admission", () => {
  async function runCombo(stream: boolean, second: "local" | "upstream" | "cooled") {
    let hits = 0;
    const local = upstream413(() => { hits += 1; });
    const first = { ...provider("openai-chat", local), modelContextWindows: { "kimi-k3": 1_000 } };
    const next = config({
      first,
      second: second === "upstream"
        ? provider("openai-chat", freePromptCap413(() => { hits += 1; }))
        : { ...provider("openai-chat", local), modelContextWindows: { "kimi-k3": 2_000 } },
    });
    next.combos = { fallback: { strategy: "failover", targets: [
      { provider: "first", model: "kimi-k3" }, { provider: "second", model: "kimi-k3" },
    ] } };
    clearComboTargetCooldowns();
    if (second === "cooled") coolComboTarget("fallback", { provider: "second", model: "kimi-k3" }, { retryAfter: "120" });
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/fallback", stream, max_output_tokens: 500, input: "x".repeat(20_000) }),
      }), next, logCtx);
      const error = stream
        ? (await responseFailed(response)).error as Record<string, unknown>
        : (expect(response.status).toBe(413), (await response.json() as { error: Record<string, unknown> }).error);
      return { error, hits, attempts: logCtx.attempts ?? [], logCtx };
    } finally {
      release();
      clearComboTargetCooldowns();
    }
  }

  test.each([true, false])("says the proxy refused it, with estimate and windows (stream=%s)", async stream => {
    const { error, hits, attempts, logCtx } = await runCombo(stream, "local");
    expect(hits).toBe(0);
    expect(error.code).toBe("context_length_exceeded");
    expect(error.type).toBe("invalid_request_error");
    const message = String(error.message);
    expect(message).not.toBe(PROVIDER_INPUT_TOO_LARGE_MESSAGE);
    expect(message).toContain("refused this turn locally");
    expect(message).toContain("No target of this combo that was tried");
    expect(message).toMatch(/~\d+ tokens/);
    expect(message).toContain("(1000 tokens)");
    expect(message).toContain("(2000 tokens)");
    expect(attempts.map(attempt => [attempt.status, attempt.sendCount, attempt.errorCode])).toEqual([
      [413, 0, "input_admission_refused"],
      [413, 0, "input_admission_refused"],
    ]);
    expect(logCtx.errorCode).toBe("input_admission_refused");
  });

  test("a target skipped for cooldown is not claimed to be too small", async () => {
    const { error, hits, attempts } = await runCombo(false, "cooled");
    expect(hits).toBe(0);
    const message = String(error.message);
    expect(message).toContain("No target of this combo that was tried can fit its input");
    expect(message).toContain("(1000 tokens)");
    expect(message).not.toContain("(2000 tokens)");
    expect(attempts.map(attempt => attempt.errorCode)).toEqual(["input_admission_refused"]);
  });

  test("a target that reached the provider keeps the provider wording", async () => {
    const { error, hits, attempts, logCtx } = await runCombo(false, "upstream");
    expect(hits).toBe(1);
    expect(logCtx.errorCode).toBeUndefined();
    expect(error.message).toBe(PROVIDER_INPUT_TOO_LARGE_MESSAGE);
    expect(attempts.map(attempt => attempt.errorCode)).toEqual(["input_admission_refused", "http_413"]);
  });
});
