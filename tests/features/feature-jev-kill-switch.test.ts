/** A disabled provider inside a JEV combo: as the decision model, and as the target a session is pinned to. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses/core";
import { disabledProviderPreflightResponse } from "../../src/server/responses/vibe-acp-preflight";
import type { FeatureId } from "../../src/features/kill-switches";
import type { OcxConfig } from "../../src/types";
import { closeFeatureSafetyHome, disableInFile, openFeatureSafetyHome } from "../helpers/feature-safety-home";
import { makeConfig, resetState, served, SOL, turn, type Child } from "../helpers/jev-session-pin";

const PROVIDERS: { feature: FeatureId; adapter: string; model: string }[] = [
  { feature: "codex-app-server", adapter: "codex-app-server", model: "gpt-5.4" },
  { feature: "claude-cli-sdk", adapter: "claude-cli", model: "claude-opus-5-5" },
  { feature: "grok-acp", adapter: "grok-acp", model: "grok-4.7" },
];
const realFetch = globalThis.fetch;
const log = (): RequestLogContext => ({ model: "", provider: "" });
let sent: string[] = [];
let lease: SpendLedgerOwnerLease;

beforeEach(() => {
  openFeatureSafetyHome();
  lease = acquireSpendLedgerOwner();
  resetState();
  sent = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    sent.push(input instanceof Request ? input.url : String(input));
    return Response.json({ id: "resp_paid", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "paid" }] }] });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; resetState(); lease.release(); closeFeatureSafetyHome(); });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(403);
  expect((await response.json() as { error: unknown }).error).toMatchObject({ code: "feature_disabled", message: expect.stringContaining("No other provider was used") });
}

describe("as the decision model", () => {
  const jev = (adapter: string, model: string) => ({
    port: 0, defaultProvider: "paid",
    providers: {
      judge: { adapter, baseUrl: "https://judge.invalid", authMode: "key", keyOptional: true, models: [model] },
      paid: { adapter: "openai-responses", baseUrl: "https://paid.invalid/v1", authMode: "key", apiKey: "k", models: ["one", "two"] },
    },
    combos: { auto: { strategy: "jev", decisionModel: "judge/" + model, targets: [{ provider: "paid", model: "one" }, { provider: "paid", model: "two" }] } },
  }) as unknown as OcxConfig;
  const request = () => new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "combo/auto", input: "hello", stream: false }),
  });

  test.each(PROVIDERS)("$feature off: the turn is refused and no target is paid for", async ({ feature, adapter, model }) => {
    disableInFile(feature);
    await expectRefused(await handleResponses(request(), jev(adapter, model), log(), {}));
    expect(sent).toEqual([]);
  });

  test("control: a decision model that fails for another reason still falls back to the first target", async () => {
    const previous = process.env.OPENCODEX_GROK_ACP_BIN;
    process.env.OPENCODEX_GROK_ACP_BIN = "/nonexistent/grok";
    try {
      expect((await handleResponses(request(), jev("grok-acp", "grok-4.7"), log(), {})).status).toBe(200);
      expect(sent).toEqual(["https://paid.invalid/v1/responses"]);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_GROK_ACP_BIN; else process.env.OPENCODEX_GROK_ACP_BIN = previous;
    }
  });
});

describe("with a session pin", () => {
  const refusal = () => disabledProviderPreflightResponse({ adapterName: "grok-acp", logCtx: log() });

  test("a refusal keeps the pin, so later turns neither ask again nor move to another target", async () => {
    const decisions: string[] = [];
    const models: string[] = [];
    const config = makeConfig("sol/gpt-5.6-sol:high", decisions, true);
    const child: Child = (body, complete, options, childConfig) => (body.model === "sol/gpt-5.6-sol" ? refusal() : undefined) ?? served(body, complete, options, childConfig);
    expect((await turn(config, { child, models })).status).toBe(200);
    disableInFile("grok-acp");
    await expectRefused(await turn(config, { child, models }));
    await expectRefused(await turn(config, { child, models }));
    disableInFile();
    expect((await turn(config, { child, models })).status).toBe(200);
    expect(models).toEqual(Array(4).fill("sol/gpt-5.6-sol"));
    expect(decisions).toHaveLength(1);
  });

  test("the same code from an upstream is a real failure and ends the pin", async () => {
    const decisions: string[] = [];
    const config = makeConfig("sol/gpt-5.6-sol:high", decisions, true);
    await turn(config);
    await turn(config, { child: (body, complete, options, childConfig) => body.model === "sol/gpt-5.6-sol"
      ? Response.json({ error: { type: "permission_error", code: "feature_disabled", message: "upstream" } }, { status: 403 })
      : served(body, complete, options, childConfig) });
    // The failed target also cools down, which would release the pin by itself.
    clearComboTargetCooldowns();
    await turn(config);
    expect(decisions).toHaveLength(2);
  });

  test("per-turn effort: a disabled decision model keeps the pinned target and effort, and a new session is refused", async () => {
    const models: string[] = [];
    const efforts: unknown[] = [];
    const config = makeConfig("unused", [], true);
    const combo = config.combos!.auto!;
    combo.sessionPin = { ttlMs: 20 * 60_000, effort: "per-turn" };
    combo.decisionModel = "judge/judge-small";
    config.providers.judge = { ...config.providers.sol!, models: ["judge-small"] };
    const child: Child = (body, complete, options, childConfig) => {
      if (!options?.internalDecisionCall) { efforts.push((body.reasoning as { effort?: string } | undefined)?.effort); return served(body, complete, options, childConfig); }
      return refusal() ?? Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: '{"choice":"sol/gpt-5.6-sol:high"}' }] }] });
    };
    expect((await turn(config, { child, models })).status).toBe(200);
    disableInFile("grok-acp");
    expect((await turn(config, { child, models })).status).toBe(200);
    expect(models.filter(model => !model.startsWith("judge/"))).toEqual(Array(2).fill(SOL.provider + "/" + SOL.model));
    expect(efforts).toEqual(["high", "high"]);
    models.length = 0;
    await expectRefused(await turn(config, { child, models, session: "session-new" }));
    expect(models).toEqual(["judge/judge-small"]);
  });
});

describe("while every target of the combo cools down", () => {
  const local = { provider: "local", model: "grok-4.7" };
  const paid = { provider: "paid", model: "one" };
  const cooling = (combo: Record<string, unknown>, targets: { provider: string; model: string }[]) => {
    for (const target of targets) coolComboTarget("auto", target, { retryAfter: "120", status: 429 });
    return {
      port: 0, defaultProvider: "paid",
      providers: {
        local: { adapter: "grok-acp", baseUrl: "https://local.invalid", authMode: "key", keyOptional: true, models: ["grok-4.7"] },
        paid: { adapter: "openai-responses", baseUrl: "https://paid.invalid/v1", authMode: "key", apiKey: "k", models: ["one"] },
      },
      combos: { auto: { waitForCooldownMs: 0, cooldownReprobe: { enabled: true, intervalMs: 60_000 }, targets, ...combo } },
    } as unknown as OcxConfig;
  };
  const ask = (config: OcxConfig) => handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "combo/auto", input: "hello", stream: false }),
  }), config, log(), {});

  // Neither first target counts as a send. Only the one that refused by its own policy was never tried.
  test.each([
    ["refused locally: the pass is given back", { provider: "agy", model: "gemini-3.5-pro" }, "grok-acp", 200],
    ["failed to run: the pass is used up", local, "claude-cli-sdk", 503],
  ] as const)("a disabled target after one that %s", async (_name, first, feature, next) => {
    const previous = process.env.OPENCODEX_GROK_ACP_BIN;
    process.env.OPENCODEX_GROK_ACP_BIN = "/nonexistent/grok";
    try {
      const disabled = feature === "grok-acp" ? local : { provider: "claude", model: "claude-opus-5-5" };
      const config = cooling({ strategy: "failover" }, [first, disabled, paid]);
      Object.assign(config.providers, {
        agy: { adapter: "agy-acp", baseUrl: "https://agy.invalid", authMode: "key", keyOptional: true, restrictToLocalInteractive: true, models: ["gemini-3.5-pro"] },
        claude: { adapter: "claude-cli", baseUrl: "https://claude.invalid", authMode: "key", keyOptional: true, models: ["claude-opus-5-5"] },
      });
      disableInFile(feature);
      await expectRefused(await ask(config));
      disableInFile();
      // Back on, the second target would start the real Claude Code. Only the paid one is left to answer.
      config.combos!.auto!.targets = [paid];
      expect((await ask(config)).status).toBe(next);
      expect(sent).toEqual(next === 200 ? ["https://paid.invalid/v1/responses"] : []);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_GROK_ACP_BIN; else process.env.OPENCODEX_GROK_ACP_BIN = previous;
    }
  });

  test.each([
    ["a disabled decision model", { strategy: "jev", decisionModel: "local/grok-4.7" }, [paid]],
    ["a disabled first target", { strategy: "failover" }, [local, paid]],
  ])("%s does not use up the recovery pass", async (_name, combo, targets) => {
    const previous = process.env.OPENCODEX_GROK_ACP_BIN;
    process.env.OPENCODEX_GROK_ACP_BIN = "/nonexistent/grok";
    try {
      const config = cooling(combo, targets);
      disableInFile("grok-acp");
      await expectRefused(await ask(config));
      await expectRefused(await ask(config));
      expect(sent).toEqual([]);
      disableInFile();
      expect((await ask(config)).status).toBe(200);
      expect(sent).toEqual(["https://paid.invalid/v1/responses"]);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_GROK_ACP_BIN; else process.env.OPENCODEX_GROK_ACP_BIN = previous;
    }
  });
});
