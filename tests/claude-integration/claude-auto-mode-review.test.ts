/**
 * Auto mode server review on routes that cannot perform it (#9527).
 *
 * Claude Code sends `dangerous-tool-use-2026-09-03` with a top-level `safeguards` field and expects
 * `safeguard_results` from a provider that performs the review. Only first-party Anthropic receives
 * that pair. Every other route must say so, with the `auto-mode-review-unavailable` trace reason, the
 * `x-opencodex-auto-mode-review: unavailable` header and one proxy log line per lane, and must never
 * invent a verdict. A route that does forward the pair reports nothing.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { AUTO_MODE_REVIEW_HEADER, requestsAutoModeReview, resetAutoModeReviewWarningsForTest } from "../../src/claude/auto-mode-review";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { getRequestLogEntries } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const REVIEW = "dangerous-tool-use-2026-09-03";
const SAFEGUARDS = [{ type: "dangerous_tool_use", classifier_context: { v: 1, permission_mode: "auto" } }];
const CLAUDE_CODE = {
  "User-Agent": "claude-cli/2.1.322 (external, cli)", "X-App": "cli",
  "X-Claude-Code-Session-Id": "44444444-4444-4444-8444-444444444444",
  "X-Stainless-Lang": "js", "X-Stainless-Runtime": "node",
};
const MESSAGE = {
  id: "msg_fixture", type: "message", role: "assistant", model: "claude-x",
  content: [{ type: "text", text: "fixture reply" }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 2 },
};

let seen: Record<string, unknown>[] = [];
let upstream: ReturnType<typeof Bun.serve> | undefined;
let testDir = "";
let previousHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

function chatReply(stream: boolean): Response {
  const done = { index: 0, finish_reason: "stop" };
  if (!stream) {
    return Response.json({ id: "chatcmpl_fixture", object: "chat.completion", created: 1, model: "g",
      choices: [{ ...done, message: { role: "assistant", content: "fixture reply" } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  }
  const chunks = [
    { id: "chatcmpl_fixture", object: "chat.completion.chunk", created: 1, model: "g",
      choices: [{ index: 0, delta: { role: "assistant", content: "fixture reply" }, finish_reason: null }] },
    { id: "chatcmpl_fixture", object: "chat.completion.chunk", created: 1, model: "g",
      choices: [{ ...done, delta: {} }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
  ];
  return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-auto-mode-review-"));
  process.env.OPENCODEX_HOME = testDir;
  seen = [];
  releaseSpendHome = acquireOwnedSpendHome();
  resetAutoModeReviewWarningsForTest();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as Record<string, unknown>;
    seen.push(body);
    return new URL(req.url).pathname.endsWith("/chat/completions") ? chatReply(body.stream === true) : Response.json(MESSAGE);
  } });
});

afterEach(async () => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  await upstream?.stop(true);
  upstream = undefined;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

function localConfig(): OcxConfig {
  const base = `http://127.0.0.1:${upstream!.port}`;
  const config = {
    port: 0,
    defaultProvider: "gpt",
    providers: {
      gpt: { adapter: "openai-chat", baseUrl: `${base}/v1`, authMode: "key", apiKey: "fixture-key", allowPrivateNetwork: true, models: ["g"] },
      anth: { adapter: "anthropic", baseUrl: base, authMode: "key", apiKey: "fixture-key", allowPrivateNetwork: true, models: ["claude-x"] },
    },
    protocols: { rollout: { managedMessagesNative: true } },
  } as OcxConfig;
  saveConfig(config);
  return config;
}

/** A key-auth route to api.anthropic.com, served by an in-process transport. */
function firstPartyConfig(): OcxConfig {
  const transport = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json(MESSAGE);
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "key", apiKey: "fixture-key",
    models: ["claude-x"], fetch: transport,
  };
  const config = {
    port: 0, defaultProvider: "first", providers: { first: provider },
    protocols: { rollout: { managedMessagesNative: true } },
  } as OcxConfig;
  saveConfig(config);
  return config;
}

function combo(...providers: string[]): OcxConfig {
  const config = localConfig();
  if (providers.includes("first")) config.providers.first = firstPartyConfig().providers.first!;
  config.combos = { review: { strategy: "failover", targets: providers.map(provider => ({
    provider, model: provider === "gpt" ? "g" : "claude-x",
  })) } };
  saveConfig(config);
  return config;
}

function failoverTo(provider: "gpt" | "first") {
  const config = combo("anth", provider);
  let count = 0;
  Object.assign(config.providers.anth!, { fetch: async () => {
    count++;
    return Response.json({ type: "error", error: { type: "overloaded_error", message: "busy" } }, { status: 529 });
  } });
  return { config, attempts: () => count };
}

async function send(config: OcxConfig, model: string, extra: Record<string, unknown>, headers: Record<string, string>) {
  const requestId = `auto-mode-review-${crypto.randomUUID()}`;
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, max_tokens: 64, stream: false, messages: [{ role: "user", content: "fixture question" }], ...extra }),
  }), config, { model: "", provider: "" }, { requestId, start: Date.now() });
  const reviewHeader = response.headers.get(AUTO_MODE_REVIEW_HEADER);
  const text = await response.text();
  const row = getRequestLogEntries().find(entry => entry.requestId === requestId);
  expect(row).toBeDefined();
  return { response, text, reviewHeader, reasons: row?.protocolTrace?.reasonCodes ?? [] };
}

describe("Auto mode server review on routes that cannot perform it", () => {
  test("a translated route reports it unavailable, sends no safeguards and invents no verdict", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = localConfig();
      const first = await send(config, "gpt/g", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
      expect(first.response.status).toBe(200);
      expect(first.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBe("unavailable");
      expect(first.reasons).toContain("auto-mode-review-unavailable");
      expect(seen).toHaveLength(1);
      expect(JSON.stringify(seen[0])).not.toContain("safeguard");
      expect(first.text).toContain("fixture reply");
      expect(first.text).not.toContain("safeguard_results");
      // The beta alone also asks for review; the log line is written once per lane.
      const second = await send(config, "gpt/g", {}, { ...CLAUDE_CODE, "anthropic-beta": `Interleaved-Thinking-2025-05-14, ${REVIEW.toUpperCase()}` });
      expect(second.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBe("unavailable");
      const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes("auto-mode-review=unavailable"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("lane=translated");
      expect(lines[0]).toContain("inferenceGatewayAutoModeServerChecks");
      expect(lines[0]).not.toContain("gpt/g");
    } finally { warn.mockRestore(); }
  });

  test("a request that does not ask for review is unchanged", async () => {
    const result = await send(localConfig(), "gpt/g", {}, { ...CLAUDE_CODE, "anthropic-beta": "interleaved-thinking-2025-05-14" });
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBeNull();
    expect(result.reasons).not.toContain("auto-mode-review-unavailable");
  });

  test("a managed native route to a compatible host reports it unavailable", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await send(localConfig(), "anth/claude-x", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
      expect(result.response.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toHaveProperty("safeguards");
      expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBe("unavailable");
      expect(result.reasons).toContain("auto-mode-review-unavailable");
      expect(warn.mock.calls.map(call => String(call[0])).some(line => line.includes("lane=native"))).toBe(true);
    } finally { warn.mockRestore(); }
  });

  test("first-party Anthropic forwards the review for Claude Code and reports nothing", async () => {
    const result = await send(firstPartyConfig(), "first/claude-x", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
    expect(result.response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.safeguards).toEqual(SAFEGUARDS);
    expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBeNull();
    expect(result.reasons).not.toContain("auto-mode-review-unavailable");
  });

  for (const [provider, lane] of [["anth", "native"], ["gpt", "translated"]] as const) {
    test(`a ${lane} combo winner reports the missing review on the parent`, async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const result = await send(combo(provider), "combo/review", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
        expect(result.response.status).toBe(200);
        expect(seen).toHaveLength(1);
        expect(seen[0]).not.toHaveProperty("safeguards");
        expect(result.text).not.toContain("safeguard_results");
        expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBe("unavailable");
        expect(result.reasons).toContain("auto-mode-review-unavailable");
        expect(warn.mock.calls.filter(call => String(call[0]).includes(`auto-mode-review=unavailable lane=${lane}`))).toHaveLength(1);
      } finally { warn.mockRestore(); }
    });
  }

  test("a translated combo without a review request stays quiet", async () => {
    const result = await send(combo("gpt"), "combo/review", {}, CLAUDE_CODE);
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBeNull();
    expect(result.reasons).not.toContain("auto-mode-review-unavailable");
  });

  test("a streaming bridge winner reports the requested beta before the first body read", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { config, attempts } = failoverTo("gpt");
      const result = await send(config, "combo/review", { stream: true }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
      expect(attempts()).toBeGreaterThan(0);
      expect(result.response.status).toBe(200);
      expect(result.reviewHeader).toBe("unavailable");
      expect(result.text).toContain("message_stop");
      expect(result.reasons).toContain("auto-mode-review-unavailable");
      const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes("auto-mode-review=unavailable"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("lane=translated");
    } finally { warn.mockRestore(); }
  });

  test("a discarded compatible attempt cannot taint a first-party winner", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { config, attempts } = failoverTo("first");
      const result = await send(config, "combo/review", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
      expect(result.response.status).toBe(200);
      expect(attempts()).toBeGreaterThan(0);
      expect(seen.at(-1)?.safeguards).toEqual(SAFEGUARDS);
      expect(result.response.headers.get(AUTO_MODE_REVIEW_HEADER)).toBeNull();
      expect(result.reasons).not.toContain("auto-mode-review-unavailable");
      expect(warn.mock.calls.some(call => String(call[0]).includes("auto-mode-review=unavailable"))).toBe(false);
    } finally { warn.mockRestore(); }
  });

  test("a committed failed native child reports review unavailable", async () => {
    const config = combo("anth", "first");
    Object.assign(config.providers.anth!, { fetch: async (_input: unknown, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const start = { type: "message_start", message: { ...MESSAGE, content: [], stop_reason: null } };
      const block = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } };
      const error = { type: "error", error: { type: "api_error", message: "upstream error" } };
      return new Response([start, block, delta, error].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    } });
    const result = await send(config, "combo/review", { safeguards: SAFEGUARDS }, { ...CLAUDE_CODE, "anthropic-beta": REVIEW });
    expect(result.response.status).toBe(529);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("safeguards");
    expect(result.reviewHeader).toBe("unavailable");
    expect(result.reasons).toContain("auto-mode-review-unavailable");
  });

  test("only the review beta or the safeguards field asks for review", () => {
    expect(requestsAutoModeReview(` other-beta , ${REVIEW}`, {})).toBe(true);
    expect(requestsAutoModeReview(undefined, { safeguards: [] })).toBe(true);
    expect(requestsAutoModeReview("dangerous-tool-use-2026-09-03x", {})).toBe(false);
    expect(requestsAutoModeReview(null, { messages: [] })).toBe(false);
    expect(requestsAutoModeReview(null, ["safeguards"])).toBe(false);
  });
});
