/** A provider whose kill switch is on refuses, and nothing else answers in its place. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { IncomingMeta, ProviderAdapter } from "../../src/adapters/base";
import { probeCodexAppServerUsage } from "../../src/adapters/codex-app-server/usage";
import { probeGrokAcpQuota } from "../../src/adapters/grok-acp";
import { createRegisteredAdapter } from "../../src/adapters/registry";
import { runWithFeatureSnapshot, type FeatureId } from "../../src/features/kill-switches";
import { withProviderKillSwitch } from "../../src/features/provider-kill-switch";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import type { RouteDecisionTraceV1 } from "../../src/routing/trace";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { handleResponses } from "../../src/server/responses/core";
import { handleResponsesWithPolicyFallback } from "../../src/server/responses/policy-fallback";
import { disabledProviderPreflightResponse } from "../../src/server/responses/vibe-acp-preflight";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";

const PROVIDERS: { feature: FeatureId; adapter: string; model: string }[] = [
  { feature: "codex-app-server", adapter: "codex-app-server", model: "gpt-5.4" },
  { feature: "claude-cli-sdk", adapter: "claude-cli", model: "claude-opus-5-5" },
  { feature: "grok-acp", adapter: "grok-acp", model: "grok-4.7" },
];

const realFetch = globalThis.fetch;
/** Every request that left for a provider. The paid route is the only one these configs can reach. */
let sent: string[] = [];
let lease: SpendLedgerOwnerLease;

beforeEach(() => {
  openFeatureSafetyHome();
  lease = acquireSpendLedgerOwner();
  sent = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    sent.push(input instanceof Request ? input.url : String(input));
    return Response.json({ id: "resp_paid", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "paid" }] }] });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; lease.release(); closeFeatureSafetyHome(); });

function config(adapter: string, model: string): OcxConfig {
  return {
    port: 0, defaultProvider: "local",
    providers: {
      local: { adapter, baseUrl: "https://local.invalid", authMode: "key", keyOptional: true, models: [model] },
      paid: { adapter: "openai-responses", baseUrl: "https://paid.invalid/v1", authMode: "key", apiKey: "fixture-key", models: ["paid-model"] },
    },
    combos: {
      chain: { strategy: "failover", waitForCooldownMs: 0, targets: [{ provider: "local", model }, { provider: "paid", model: "paid-model" }] },
    },
  } as unknown as OcxConfig;
}

const request = (model: string, path = "/v1/responses") => new Request("http://localhost" + path, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }], stream: false }),
});
const log = (): RequestLogContext => ({ model: "", provider: "" });

async function expectRefused(response: Response): Promise<void> {
  const body = await response.json() as { error: { code: string; type: string; message: string } };
  expect(body.error).toMatchObject({ code: "feature_disabled", type: "permission_error" });
  expect(body.error.message).toContain("No other provider was used");
  expect(response.status).toBe(403);
  expect(sent).toEqual([]);
}

describe.each(PROVIDERS)("$feature off", ({ feature, adapter, model }) => {
  test("a direct request is refused", async () => {
    disableInFile(feature);
    await expectRefused(await handleResponses(request("local/" + model), config(adapter, model), log(), {}));
  });

  test("a failover combo does not move on to its paid target", async () => {
    disableInFile(feature);
    await expectRefused(await handleResponses(request("combo/chain"), config(adapter, model), log(), {}));
  });

  test("compaction is refused as well", async () => {
    disableInFile(feature);
    await expectRefused(await handleResponsesCompact(request("local/" + model, "/v1/responses/compact"), config(adapter, model), log(), { release() {} }));
  });

  test("a routing profile does not try its next candidate", async () => {
    disableInFile(feature);
    let calls = 0;
    const candidate = (provider: string, name: string, total: number) => ({ provider, model: name, eligible: true, exclusions: [], score: { total, components: {} } });
    const decision: RouteDecisionTraceV1 = {
      version: 1, decisionId: "decision-1", createdAt: 1, requestedModel: "policy/daily", routeKind: "policy",
      profile: { id: "daily", revision: "rev-1" }, requirements: [],
      candidates: [candidate("local", model, 0.9), candidate("paid", "paid-model", 0.8)],
      selected: { candidateIndex: 0, provider: "local", model, reason: "highest-score" },
    };
    const response = await handleResponsesWithPolicyFallback(request("policy/daily"), config(adapter, model), log(), {}, {
      runCore: async (req, _config, context, options) => {
        calls += 1;
        options!.onRequestBodyParsed?.(await req.json());
        context.routeDecision = decision;
        return calls === 1 ? disabledProviderPreflightResponse({ adapterName: adapter, logCtx: context })! : Response.json({ status: "completed" });
      },
    });
    await expectRefused(response);
    expect(calls).toBe(1);
  });

  test("a caller that skips the pipeline is refused by the adapter itself", async () => {
    disableInFile(feature);
    const events: AdapterEvent[] = [];
    const created = createRegisteredAdapter({ adapter, baseUrl: "https://local.invalid" } as OcxProviderConfig);
    await created.runTurn!({ modelId: model, context: { messages: [] }, options: {} } as unknown as OcxParsedRequest, {} as IncomingMeta, event => events.push(event));
    expect(events).toEqual([expect.objectContaining({ type: "error", status: 403, code: "feature_disabled", retryable: false })]);
  });

  test("a turn that already runs finishes, also when it runs the adapter again", async () => {
    const guarded = withProviderKillSwitch({
      name: adapter,
      async runTurn(_parsed: unknown, _incoming: unknown, emit: (event: AdapterEvent) => void) {
        disableInFile(feature);
        await Bun.sleep(1);
        emit({ type: "text_delta", text: "still here" });
        emit({ type: "done" });
      },
    } as unknown as ProviderAdapter, adapter);
    const run = async () => {
      const events: string[] = [];
      await guarded.runTurn!({} as OcxParsedRequest, {} as IncomingMeta, event => events.push(event.type));
      return events;
    };
    await runWithFeatureSnapshot(async () => {
      expect(await run()).toEqual(["text_delta", "done"]);
      expect(await run()).toEqual(["text_delta", "done"]);
    });
    expect(await runWithFeatureSnapshot(run)).toEqual(["error"]);
  });

  test("the other providers keep working", async () => {
    disableInFile(feature);
    const response = await handleResponses(request("paid/paid-model"), config(adapter, model), log(), {});
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
  });
});

test("control: with the switch off, the same combo moves on to the paid target when the provider fails", async () => {
  const previous = process.env.OPENCODEX_GROK_ACP_BIN;
  process.env.OPENCODEX_GROK_ACP_BIN = "/nonexistent/grok";
  try {
    const response = await handleResponses(request("combo/chain"), config("grok-acp", "grok-4.7"), log(), {});
    expect(response.status).toBe(200);
    expect(sent).toEqual(["https://paid.invalid/v1/responses"]);
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_GROK_ACP_BIN; else process.env.OPENCODEX_GROK_ACP_BIN = previous;
  }
});

test("a disabled provider starts no process for a quota reading", async () => {
  disableInFile("grok-acp", "codex-app-server");
  const fail = () => { throw new Error("a process was started"); };
  expect(await probeGrokAcpQuota({ profileName: "default", binary: process.execPath, runCli: fail as never }))
    .toMatchObject({ status: "unavailable", detail: expect.stringContaining("kill switch") });
  expect(await probeCodexAppServerUsage({ profile: { name: "one" }, provider: {}, binary: process.execPath, spawn: fail } as never))
    .toMatchObject({ status: "unavailable", failureCode: "feature_disabled" });
});
