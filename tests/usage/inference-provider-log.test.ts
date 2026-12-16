import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addFinalRequestLog, type RequestLogEntry } from "../../src/server";
import {
  addRequestLog,
  beginRequestAttempt,
  clearRequestLogsForTests,
  getRequestLogEntries,
  recordAdapterTierMetadata,
  requestLogEntryFromPersistedUsage,
  type RequestLogContext,
} from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import { createAdapterTierMetadata } from "../../src/providers/fastwire";
import { readUsageEntries, resetUsageReadCacheForTests } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { log } from "../helpers/request-log-entry";

const OPENROUTER_CONFIG = {
  defaultProvider: "gateway",
  providers: {
    gateway: {
      adapter: "openai-chat",
      authMode: "key",
      apiKey: "test-key",
      baseUrl: "https://openrouter.ai/api/v1",
    },
  },
} as OcxConfig;

function chatStream(provider?: string): Response {
  const chunk = (delta: Record<string, unknown>, finish?: string) => ({
    id: "gen-1",
    model: "deepseek/deepseek-v4.1-flash-1214",
    ...(provider ? { provider } : {}),
    choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
  });
  const frames = [
    chunk({ role: "assistant", content: "ok" }),
    chunk({}, "stop"),
    { id: "gen-1", ...(provider ? { provider } : {}), choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } },
  ];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

/** An isolated OPENCODEX_HOME so the durable usage log can be read back. */
async function withLogHome(run: () => Promise<void> | void): Promise<void> {
  const previousHome = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-inference-provider-"));
  process.env.OPENCODEX_HOME = home;
  clearRequestLogsForTests();
  try {
    await run();
  } finally {
    clearRequestLogsForTests();
    resetUsageReadCacheForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  }
}

async function serveThroughProxy(upstream: Response, stream: boolean): Promise<RequestLogContext> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => upstream) as typeof fetch;
  const logCtx: RequestLogContext = { model: "unknown", provider: "unknown" };
  const releaseSpendHome = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gateway/test-model", input: "hello", stream }),
    }), OPENROUTER_CONFIG, logCtx);
    expect(response.status).toBe(200);
    await response.text();
  } finally {
    releaseSpendHome();
    globalThis.fetch = originalFetch;
  }
  return logCtx;
}

describe("the request log names the inference provider that served a request", () => {
  test("a streamed turn reaches the live context, its attempt, the log row and the durable row", async () => {
    await withLogHome(async () => {
      const logCtx = await serveThroughProxy(chatStream("ModelRun"), true);
      expect(logCtx.inferenceProvider).toBe("ModelRun");
      expect(logCtx.attempts?.at(-1)?.inferenceProvider).toBe("ModelRun");

      const rows: RequestLogEntry[] = [];
      addFinalRequestLog("ocx-inference-provider", Date.now(), logCtx, 200, { closeReason: "terminal" }, row => {
        rows.push(row);
        addRequestLog(row);
      });
      expect(rows[0]).toMatchObject({ provider: "gateway", inferenceProvider: "ModelRun" });
      expect(rows[0]?.attempts?.at(-1)?.inferenceProvider).toBe("ModelRun");
      expect(getRequestLogEntries()[0]?.inferenceProvider).toBe("ModelRun");

      const [durable] = readUsageEntries();
      expect(durable?.inferenceProvider).toBe("ModelRun");
      expect(durable?.attempts?.at(-1)?.inferenceProvider).toBe("ModelRun");
    });
  });

  test("a buffered turn is logged the same way", async () => {
    await withLogHome(async () => {
      const logCtx = await serveThroughProxy(Response.json({
        id: "gen-2",
        provider: "DeepInfra",
        model: "deepseek/deepseek-v4.1-flash-1214",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }), false);
      expect(logCtx.inferenceProvider).toBe("DeepInfra");
      expect(logCtx.attempts?.at(-1)?.inferenceProvider).toBe("DeepInfra");
    });
  });

  test("an upstream that names no provider leaves the field out of every row", async () => {
    await withLogHome(async () => {
      const logCtx = await serveThroughProxy(chatStream(), true);
      expect(logCtx).not.toHaveProperty("inferenceProvider");
      const rows: RequestLogEntry[] = [];
      addFinalRequestLog("ocx-no-provider", Date.now(), logCtx, 200, { closeReason: "terminal" }, row => {
        rows.push(row);
        addRequestLog(row);
      });
      expect(rows[0]).not.toHaveProperty("inferenceProvider");
      expect(rows[0]?.attempts?.at(-1)).not.toHaveProperty("inferenceProvider");
      expect(readUsageEntries()[0]).not.toHaveProperty("inferenceProvider");
    });
  });
});

describe("one send never inherits another send's inference provider", () => {
  function observed() {
    const metadata = createAdapterTierMetadata(
      { capability: undefined, eligibility: "unclassified", fastWire: null, demandDecision: "inherit" },
      { kind: "drop" },
      null,
      null,
    );
    if (!metadata) throw new Error("tier metadata missing");
    return metadata;
  }

  test("a retry that reports nothing clears the context while the earlier attempt keeps its provider", () => {
    const first = beginRequestAttempt(1, "gateway", "m", "openai-chat");
    const logCtx: RequestLogContext = { model: "m", provider: "gateway", activeAttempt: first, attempts: [first] };
    const firstSend = observed();
    recordAdapterTierMetadata(logCtx, firstSend);
    firstSend.observeInferenceProvider?.("ModelRun");
    expect(logCtx.inferenceProvider).toBe("ModelRun");
    expect(first.inferenceProvider).toBe("ModelRun");

    const second = beginRequestAttempt(2, "gateway", "m", "openai-chat");
    logCtx.activeAttempt = second;
    logCtx.attempts = [first, second];
    recordAdapterTierMetadata(logCtx, observed());
    expect(logCtx).not.toHaveProperty("inferenceProvider");
    expect(second).not.toHaveProperty("inferenceProvider");
    expect(first.inferenceProvider).toBe("ModelRun");
  });

  test("a late chunk from the replaced send cannot overwrite the current one", () => {
    const first = beginRequestAttempt(1, "gateway", "m", "openai-chat");
    const logCtx: RequestLogContext = { model: "m", provider: "gateway", activeAttempt: first, attempts: [first] };
    const firstSend = observed();
    recordAdapterTierMetadata(logCtx, firstSend);

    const second = beginRequestAttempt(2, "gateway", "m", "openai-chat");
    logCtx.activeAttempt = second;
    logCtx.attempts = [first, second];
    const secondSend = observed();
    recordAdapterTierMetadata(logCtx, secondSend);
    secondSend.observeInferenceProvider?.("StepFun");
    firstSend.observeInferenceProvider?.("Stale");

    expect(logCtx.inferenceProvider).toBe("StepFun");
    expect(second.inferenceProvider).toBe("StepFun");
    expect(first).not.toHaveProperty("inferenceProvider");
  });
});

describe("persisted rows carry the provider through disk and back", () => {
  test("the durable row is control-free and bounded, whatever the caller supplied", async () => {
    await withLogHome(() => {
      addRequestLog(log({ requestId: "ocx-dirty-provider", inferenceProvider: `Model\nRun ${"x".repeat(200)}` }));
      const [row] = readUsageEntries();
      expect(row?.inferenceProvider).not.toMatch(/[\u0000-\u001f]/);
      expect(row?.inferenceProvider?.length).toBe(64);
    });
  });

  test("hydration restores the row and attempt value from usage.jsonl", () => {
    const projected = requestLogEntryFromPersistedUsage({
      requestId: "ocx-hydrate",
      timestamp: 1,
      provider: "openrouter",
      model: "deepseek/deepseek-v4.1-flash-1214",
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      inferenceProvider: "ModelRun",
      attempts: [{
        ordinal: 1,
        provider: "openrouter",
        model: "deepseek/deepseek-v4.1-flash-1214",
        adapter: "openai-chat",
        status: 200,
        durationMs: 1,
        sendCount: 1,
        usageStatus: "reported",
        recoveryKinds: [],
        inferenceProvider: "ModelRun",
      }],
    });
    expect(projected.inferenceProvider).toBe("ModelRun");
    expect(projected.attempts?.[0]?.inferenceProvider).toBe("ModelRun");
  });
});
