import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  buildJevRouteQuestion,
  buildJevState,
  JEV_API_URL,
  JEV_COST_INSTRUCTION,
  JEV_MAX_REQUEST_BYTES,
  resolveJevDecision,
  type JevCandidate,
} from "../../src/combos/jev";
import {
  buildJevModelPrompt,
  JEV_MODEL_INSTRUCTIONS,
  resolveJevModelDecision,
  type JevModelInvoke,
} from "../../src/combos/jev-model-backend";
import { serializeJevModelRequest } from "../../src/combos/jev-model-request";
import { comboConfigIssues, normalizeComboConfig } from "../../src/combos/types";
import { handleComboRoutes } from "../../src/server/management/combo-routes";
import { handleComboCommand } from "../../src/cli/combo";
import { loadConfig, saveConfig } from "../../src/config";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const flashKey = "qwen-cloud/deepseek-v4.1-flash-1214";
const astraKey = "openai/gpt-6-astra";
const solKey = "openai/gpt-5.6-sol";
const flashNote = "Default for light turns: greetings, short factual answers, translations, short summaries.";
const astraNote = "Architecture, design trade-offs, long-form writing.";

const candidates: JevCandidate[] = [
  { key: flashKey, provider: "qwen-cloud", model: "deepseek-v4.1-flash-1214", reasoningEfforts: ["low"], modelProfile: flashNote },
  { key: astraKey, provider: "openai", model: "gpt-6-astra", reasoningEfforts: ["high"], modelProfile: astraNote },
  { key: solKey, provider: "openai", model: "gpt-5.6-sol", reasoningEfforts: ["high"] },
];

const costedCandidates: JevCandidate[] = candidates.map((candidate, index) => ({
  ...candidate,
  ...(index === 0 ? { costTier: "low" as const } : index === 1 ? { costTier: "high" as const } : {}),
}));

const postCapture = (captured: string[]): NonNullable<Parameters<typeof resolveJevDecision>[0]["post"]> =>
  (async (_name, _provider, _url, init) => {
    captured.push(String(init.body));
    return Response.json({ answers: { route: { choice: `${flashKey}:low` } } });
  }) as NonNullable<Parameters<typeof resolveJevDecision>[0]["post"]>;

const jevConfig = (apiKey?: string): OcxConfig => ({
  port: 0,
  defaultProvider: "qwen-cloud",
  providers: {
    "qwen-cloud": { adapter: "openai-chat", baseUrl: "https://qwen.fixture.invalid/v1" },
    ...(apiKey ? { jev: { adapter: "jev-decision", baseUrl: JEV_API_URL, apiKey } } : {}),
  },
});

describe("JEV operator profiles and cost tiers", () => {
  test("defaults keep the question and model prompt bytes unchanged", () => {
    const question = buildJevRouteQuestion(candidates);
    const route = question.route as {
      instructions: Record<string, unknown>;
      criteria: Record<string, Record<string, unknown>>;
    };
    expect(route.instructions).not.toHaveProperty("cost");
    expect(route.instructions.model_profiles).toEqual({
      [flashKey]: "Configured target with capability unspecified by JEV; judge it only from the supplied request evidence.",
      [astraKey]: "Most capable model, intended for the hardest end-to-end reasoning work.",
      [solKey]: "Higher-capacity GPT-5.6 model for complex professional work.",
    });
    expect(route.criteria[`${flashKey}:low`]).toEqual({
      target: flashKey,
      provider: "qwen-cloud",
      model: "deepseek-v4.1-flash-1214",
      reasoning_effort: "low",
    });
    expect(buildJevRouteQuestion(candidates, { decisionTrustModelProfiles: false })).toEqual(question);

    const state = buildJevState({ input: "hello" }, candidates);
    expect(state.operator_notes).toEqual({ [flashKey]: flashNote, [astraKey]: astraNote });
    const prompt = buildJevModelPrompt(state, candidates);
    expect(prompt).toBe(buildJevModelPrompt(state, candidates, { decisionTrustModelProfiles: false }));
    const options = JSON.parse(prompt).options as Record<string, string>;
    expect(options[`${flashKey}:low`]).not.toContain(flashNote);
    expect(options[`${astraKey}:high`]).not.toContain("Most capable model");
    expect(options[`${flashKey}:low`]).not.toContain("Relative cost tier");
  });

  test("opt-in trusts notes only where no built-in profile exists and exposes cost tiers", () => {
    const question = buildJevRouteQuestion(costedCandidates, { decisionTrustModelProfiles: true });
    const route = question.route as {
      instructions: Record<string, unknown>;
      criteria: Record<string, Record<string, unknown> | string>;
    };
    expect(route.instructions.model_profiles).toEqual({
      [flashKey]: flashNote,
      [astraKey]: "Most capable model, intended for the hardest end-to-end reasoning work.",
      [solKey]: "Higher-capacity GPT-5.6 model for complex professional work.",
    });
    expect(route.instructions.cost).toBe(JEV_COST_INSTRUCTION);
    expect(route.criteria[`${flashKey}:low`]).toMatchObject({ cost_tier: "low" });
    expect(route.criteria[`${astraKey}:high`]).toMatchObject({ cost_tier: "high" });
    expect(route.criteria[`${solKey}:high`]).not.toHaveProperty("cost_tier");

    const descriptive = buildJevRouteQuestion(costedCandidates, {
      decisionTrustModelProfiles: true,
      descriptiveCriteria: true,
    });
    const descriptions = (descriptive.route as {
      criteria: Record<string, string>;
    }).criteria;
    expect(descriptions[`${flashKey}:low`]).toContain("Relative cost tier: low");
    expect(descriptions[`${astraKey}:high`]).toContain("Relative cost tier: high");
    expect(descriptions[`${solKey}:high`]).not.toContain("Relative cost tier");
    expect(
      (descriptive.route as { instructions: Record<string, unknown> }).instructions.model_profiles,
    ).toEqual(route.instructions.model_profiles);
  });

  test("TypeSafe carries opt-in profiles and cost tiers, and explicit false matches omission", async () => {
    const bodies: string[] = [];
    const post = postCapture(bodies);
    const body = { input: "Translate this greeting." };
    const base = { body, config: jevConfig("fixture-key"), now: () => 100, post };
    await resolveJevDecision({ ...base, candidates });
    await resolveJevDecision({ ...base, candidates: costedCandidates, decisionTrustModelProfiles: true });
    await resolveJevDecision({ ...base, candidates });
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toBe(bodies[0]);
    const first = JSON.parse(bodies[0]!);
    expect(first.questions.route.instructions.model_profiles[flashKey]).toContain("capability unspecified");
    expect(first.questions.route.instructions).not.toHaveProperty("cost");
    const trusted = JSON.parse(bodies[1]!);
    expect(trusted.state.operator_notes).toEqual({ [flashKey]: flashNote, [astraKey]: astraNote });
    expect(trusted.questions.route.instructions.model_profiles[flashKey]).toBe(flashNote);
    expect(trusted.questions.route.instructions.model_profiles[astraKey]).toBe(
      "Most capable model, intended for the hardest end-to-end reasoning work.",
    );
    expect(trusted.questions.route.instructions.cost).toBe(JEV_COST_INSTRUCTION);
    expect(trusted.questions.route.criteria[`${flashKey}:low`].cost_tier).toBe("low");
    expect(trusted.questions.route.criteria[`${solKey}:high`]).not.toHaveProperty("cost_tier");
  });

  test("Decisions payloads add cost guidance and tiers only when configured", async () => {
    const bodies: string[] = [];
    const post = (async (_name: string, _provider: unknown, _url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return Response.json({ answers: { route: { choice: `${flashKey}:low` } } });
    }) as NonNullable<Parameters<typeof resolveJevDecision>[0]["post"]>;
    const config: OcxConfig = {
      providers: {
        "vercel-decider": {
          adapter: "jev-decision",
          baseUrl: "https://ai-gateway.vercel.sh/v1/systemone",
          defaultModel: "tev1:4b",
          apiKey: "fixture-key",
        },
      },
    };
    const options = {
      body: { input: "Say hello." },
      fallback: { targetKey: flashKey, effort: "low" as const },
      config,
      decisionProvider: "vercel-decider",
      post,
    };
    await resolveJevDecision({ ...options, candidates });
    await resolveJevDecision({ ...options, candidates: costedCandidates, decisionTrustModelProfiles: true });
    const plain = JSON.parse(bodies[0]!);
    expect(plain.questions[0].instructions).not.toContain(JEV_COST_INSTRUCTION);
    expect(plain.questions[0].choices[0].description).not.toContain("Relative cost tier");
    const plainAstra = plain.questions[0].choices.find((choice: { value: string }) => choice.value === `${astraKey}:high`);
    expect(plainAstra.description).toContain(astraNote);
    const costed = JSON.parse(bodies[1]!);
    expect(costed.questions[0].instructions).toContain(JEV_COST_INSTRUCTION);
    const flashChoice = costed.questions[0].choices.find((choice: { value: string }) => choice.value === `${flashKey}:low`);
    expect(flashChoice.description).toContain("Relative cost tier: low");
    expect(flashChoice.description).toContain(flashNote);
    const astraChoice = costed.questions[0].choices.find((choice: { value: string }) => choice.value === `${astraKey}:high`);
    expect(astraChoice.description).toContain("Most capable model");
    expect(astraChoice.description).not.toContain(astraNote);
    const solChoice = costed.questions[0].choices.find((choice: { value: string }) => choice.value === `${solKey}:high`);
    expect(solChoice.description).toContain("Higher-capacity GPT-5.6");
  });

  test("model backend keeps defaults unchanged and opt-in carries profiles and cost tiers", async () => {
    const requests: Array<{ instructions: string; input: string }> = [];
    const invokeModel: JevModelInvoke = async (request) => {
      requests.push({ instructions: request.instructions, input: request.input });
      return { text: JSON.stringify({ choice: `${flashKey}:low` }) };
    };
    const base = { body: { input: "Say hello." }, fallback: { targetKey: flashKey, effort: "low" as const }, config: jevConfig("fixture-key"), decisionModel: "qwen-cloud/router", invokeModel };
    await resolveJevModelDecision({ ...base, candidates });
    await resolveJevModelDecision({ ...base, candidates });
    expect(requests[0]).toEqual({
      instructions: JEV_MODEL_INSTRUCTIONS,
      input: buildJevModelPrompt(buildJevState(base.body, candidates), candidates),
    });
    expect(requests[1]).toEqual(requests[0]);

    requests.length = 0;
    await resolveJevModelDecision({ ...base, candidates: costedCandidates, decisionTrustModelProfiles: true });
    expect(requests[0]!.instructions).toBe(`${JEV_MODEL_INSTRUCTIONS} ${JEV_COST_INSTRUCTION}`);
    const prompt = JSON.parse(requests[0]!.input) as {
      state: Record<string, unknown>;
      options: Record<string, string>;
    };
    expect(prompt.options[`${flashKey}:low`]).toContain(flashNote);
    expect(prompt.options[`${flashKey}:low`]).toContain("Relative cost tier: low");
    expect(prompt.options[`${astraKey}:high`]).toContain("Most capable model");
    expect(prompt.options[`${astraKey}:high`]).not.toContain(astraNote);
    expect(prompt.options[`${solKey}:high`]).not.toContain("Relative cost tier");
    expect(prompt.state.operator_notes).toEqual({ [flashKey]: flashNote, [astraKey]: astraNote });

    requests.length = 0;
    await resolveJevModelDecision({ ...base, candidates: costedCandidates, decisionTrustModelProfiles: false });
    const untrusted = JSON.parse(requests[0]!.input) as { options: Record<string, string> };
    expect(untrusted.options[`${flashKey}:low`]).not.toContain(flashNote);
    expect(untrusted.options[`${flashKey}:low`]).toContain("Relative cost tier: low");
  });

  test("model backend drops trusted profile expansion when it alone exceeds the request cap", async () => {
    const fixture = (() => {
      const body = { input: "Pick a target." };
      for (let size = 100; size <= 500; size++) {
        const rows: JevCandidate[] = Array.from({ length: 21 }, (_, index) => ({
          key: `p/m-${index}`,
          provider: "p",
          model: `${"x".repeat(size)}${index}`,
          reasoningEfforts: ["low", "medium", "high"],
          modelProfile: "n".repeat(500),
        }));
        const state = buildJevState(body, rows);
        const baseBytes = new TextEncoder().encode(JEV_MODEL_INSTRUCTIONS + buildJevModelPrompt(state, rows)).byteLength;
        const trustBytes = new TextEncoder().encode(
          JEV_MODEL_INSTRUCTIONS + buildJevModelPrompt(state, rows, { decisionTrustModelProfiles: true }),
        ).byteLength;
        if (baseBytes <= JEV_MAX_REQUEST_BYTES && trustBytes > JEV_MAX_REQUEST_BYTES) return { body, rows };
      }
      throw new Error("fixture must straddle trusted profile expansion");
    })();
    const seen: Array<{ instructions: string; input: string }> = [];
    const decision = await resolveJevModelDecision({
      body: fixture.body,
      candidates: fixture.rows,
      fallback: { targetKey: fixture.rows[0]!.key, effort: "low" },
      config: jevConfig("fixture-key"),
      decisionModel: "qwen-cloud/router",
      decisionTrustModelProfiles: true,
      invokeModel: async (request) => {
        seen.push({ instructions: request.instructions, input: request.input });
        return { text: JSON.stringify({ choice: `${fixture.rows[0]!.key}:low` }) };
      },
    });
    expect(decision.gate).toBe("apply");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.instructions).toBe(JEV_MODEL_INSTRUCTIONS);
    expect(seen[0]!.input).toBe(buildJevModelPrompt(buildJevState(fixture.body, fixture.rows), fixture.rows));
    expect(seen[0]!.input).not.toContain("Trusted model profile:");
  });

  test("model backend uses serialized envelope size to trigger profile-free retry", async () => {
    const body = { input: "Pick a target." };
    const fixture = (() => {
      for (let size = 100; size <= 500; size++) {
        const rows: JevCandidate[] = Array.from({ length: 21 }, (_, index) => ({
          key: `p/m-${index}`,
          provider: "p",
          model: `${"x".repeat(size)}${index}`,
          reasoningEfforts: ["low", "medium", "high"],
          modelProfile: "n".repeat(500),
        }));
        const state = buildJevState(body, rows);
        const baseInput = buildJevModelPrompt(state, rows);
        const trustInput = buildJevModelPrompt(state, rows, { decisionTrustModelProfiles: true });
        const encoder = new TextEncoder();
        const concatenatedFits = encoder.encode(JEV_MODEL_INSTRUCTIONS + trustInput).byteLength <= JEV_MAX_REQUEST_BYTES;
        const serializedTrustOversized = encoder.encode(serializeJevModelRequest({
          model: "qwen-cloud/router",
          instructions: JEV_MODEL_INSTRUCTIONS,
          input: trustInput,
        })).byteLength > JEV_MAX_REQUEST_BYTES;
        const serializedBaseFits = encoder.encode(serializeJevModelRequest({
          model: "qwen-cloud/router",
          instructions: JEV_MODEL_INSTRUCTIONS,
          input: baseInput,
        })).byteLength <= JEV_MAX_REQUEST_BYTES;
        if (concatenatedFits && serializedTrustOversized && serializedBaseFits) return { rows, baseInput };
      }
      throw new Error("fixture must straddle serialized trusted-profile envelope");
    })();
    const seen: Array<{ instructions: string; input: string }> = [];
    const decision = await resolveJevModelDecision({
      body,
      candidates: fixture.rows,
      fallback: { targetKey: fixture.rows[0]!.key, effort: "low" },
      config: jevConfig("fixture-key"),
      decisionModel: "qwen-cloud/router",
      decisionTrustModelProfiles: true,
      invokeModel: async (request) => {
        seen.push({ instructions: request.instructions, input: request.input });
        return { text: JSON.stringify({ choice: `${fixture.rows[0]!.key}:low` }) };
      },
    });
    expect(decision.gate).toBe("apply");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.instructions).toBe(JEV_MODEL_INSTRUCTIONS);
    expect(seen[0]!.input).toBe(fixture.baseInput);
    expect(seen[0]!.input).not.toContain("Trusted model profile:");
  });

  test("invoker sizing policy avoids unnecessary profile-free retry", async () => {
    const encoder = new TextEncoder();
    const request = (input: string) => ({ model: "qwen-cloud/router", instructions: JEV_MODEL_INSTRUCTIONS, input });
    const rowsFor = (size: number): JevCandidate[] => Array.from({ length: 21 }, (_, index) => ({
      key: `p/m-${index}`,
      provider: "p",
      model: `${"x".repeat(size)}${index}`,
      reasoningEfforts: ["low", "medium", "high"],
      modelProfile: "n".repeat(500),
    }));
    const trustedInput = (candidateBody: unknown, rows: JevCandidate[]) =>
      buildJevModelPrompt(buildJevState(candidateBody, rows), rows, { decisionTrustModelProfiles: true });
    let nearCapRows: JevCandidate[] | undefined;
    for (let size = 100; size <= 500; size++) {
      const rows = rowsFor(size);
      const fits = encoder.encode(serializeJevModelRequest(request(trustedInput({ input: "Pick a target." }, rows)))).byteLength
        <= JEV_MAX_REQUEST_BYTES;
      if (!fits) break;
      nearCapRows = rows;
    }
    if (!nearCapRows) throw new Error("fixture must have a trusted request near the cap");
    const fixture = (() => {
      for (let pad = 0; pad < 200; pad++) {
        const candidateBody = { input: "Pick a target." + "x".repeat(pad) };
        const trustInput = trustedInput(candidateBody, nearCapRows!);
        const serialized = request(trustInput);
        const syntheticMediumOversized = encoder.encode(serializeJevModelRequest(serialized, "medium")).byteLength > JEV_MAX_REQUEST_BYTES;
        const actualEnvelopeFits = encoder.encode(serializeJevModelRequest(serialized)).byteLength <= JEV_MAX_REQUEST_BYTES;
        if (syntheticMediumOversized && actualEnvelopeFits) return { body: candidateBody, trustInput };
      }
      throw new Error("fixture must straddle synthetic medium and actual envelope");
    })();
    const seen: string[] = [];
    const invokeModel: JevModelInvoke = Object.assign(
      async (request: Parameters<JevModelInvoke>[0]) => {
        seen.push(request.input);
        return { text: JSON.stringify({ choice: `${nearCapRows![0]!.key}:low` }) };
      },
      { serializedBytes: (serialized: { model: string; instructions: string; input: string }) =>
        encoder.encode(serializeJevModelRequest(serialized)).byteLength },
    );
    const decision = await resolveJevModelDecision({
      body: fixture.body,
      candidates: nearCapRows,
      fallback: { targetKey: nearCapRows[0]!.key, effort: "low" },
      config: jevConfig("fixture-key"),
      decisionModel: "qwen-cloud/router",
      decisionTrustModelProfiles: true,
      invokeModel,
    });
    expect(decision.gate).toBe("apply");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(fixture.trustInput);
    expect(seen[0]).toContain("Trusted model profile:");
  });

  test("built-in profile lookup ignores inherited object properties", () => {
    for (const model of ["constructor", "__proto__"]) {
      const candidate: JevCandidate = {
        key: `p/${model}`,
        provider: "p",
        model,
        reasoningEfforts: ["low"],
        modelProfile: `Operator note for ${model}.`,
      };
      const trusted = buildJevRouteQuestion([candidate], { decisionTrustModelProfiles: true }) as {
        route: { instructions: { model_profiles: Record<string, string> } };
      };
      expect(trusted.route.instructions.model_profiles[candidate.key]).toBe(`Operator note for ${model}.`);
      const untrusted = buildJevRouteQuestion([candidate]) as {
        route: { instructions: { model_profiles: Record<string, string> } };
      };
      expect(untrusted.route.instructions.model_profiles[candidate.key]).toContain("capability unspecified");
    }
  });

  test("invalid cost tiers fail before any outbound decision", async () => {
    let calls = 0;
    const post = (async () => { calls++; return Response.json({}); }) as NonNullable<Parameters<typeof resolveJevDecision>[0]["post"]>;
    const decision = await resolveJevDecision({
      body: { input: "Say hello." },
      candidates: [{ ...candidates[0]!, costTier: "urgent" as never }],
      fallback: { targetKey: flashKey, effort: "low" },
      config: jevConfig("fixture-key"),
      post,
    });
    expect(decision.gate).toBe("invalid");
    let invoked = 0;
    const model = await resolveJevModelDecision({
      body: { input: "Say hello." },
      candidates: [{ ...candidates[0]!, costTier: "urgent" as never }],
      fallback: { targetKey: flashKey, effort: "low" },
      config: jevConfig("fixture-key"),
      decisionModel: "qwen-cloud/router",
      invokeModel: async () => { invoked++; return { text: "{}" }; },
    });
    expect(model.gate).toBe("invalid");
    expect(calls).toBe(0);
    expect(invoked).toBe(0);
  });
});

describe("JEV profile and cost configuration", () => {
  const providers = {
    fixture: { adapter: "openai-chat" as const, baseUrl: "https://fixture.invalid/v1", models: ["m"] },
  };
  const targets = [{ provider: "fixture", model: "m" }];

  test("validation accepts only JEV booleans and the three target tiers; normalization stays sparse", () => {
    expect(comboConfigIssues("saved", {
      strategy: "jev",
      targets: [{ ...targets[0], modelProfile: "Light work", costTier: "low" }],
      decisionTrustModelProfiles: true,
    }, providers)).toEqual([]);
    expect(comboConfigIssues("saved", {
      strategy: "jev", targets, decisionTrustModelProfiles: null,
    }, providers)).toEqual([]);
    expect(comboConfigIssues("saved", {
      strategy: "jev", targets: [{ ...targets[0], costTier: null }],
    }, providers)).toEqual([]);
    for (const combo of [
      { strategy: "failover", targets, decisionTrustModelProfiles: true },
      { strategy: "jev", targets, decisionTrustModelProfiles: "on" },
      { strategy: "jev", targets: [{ ...targets[0], costTier: "premium" }] },
      { strategy: "jev", targets: [{ ...targets[0], costTier: 1 }] },
      { strategy: "jev", targets: [{ ...targets[0], costTier: "LOW" }] },
    ]) {
      expect(comboConfigIssues("saved", combo, providers).length).toBeGreaterThan(0);
    }
    const normalized = normalizeComboConfig({
      strategy: "jev",
      targets: [{ ...targets[0], modelProfile: "  Light work  ", costTier: "medium" }],
      decisionTrustModelProfiles: true,
    } as never);
    expect(normalized.decisionTrustModelProfiles).toBe(true);
    expect(normalized.targets[0]).toMatchObject({ modelProfile: "Light work", costTier: "medium" });
    const sparse = normalizeComboConfig({ strategy: "jev", targets } as never);
    expect(sparse).not.toHaveProperty("decisionTrustModelProfiles");
    expect(sparse.targets[0]).not.toHaveProperty("costTier");
    const cleared = normalizeComboConfig({
      strategy: "jev", targets: [{ ...targets[0], costTier: null }], decisionTrustModelProfiles: false,
    } as never);
    expect(cleared).not.toHaveProperty("decisionTrustModelProfiles");
    expect(cleared.targets[0]).not.toHaveProperty("costTier");
  });
});

describe("JEV profile and cost management and CLI", () => {
  let home: TempHome;
  let config: OcxConfig;
  let log: ReturnType<typeof spyOn>;
  let error: ReturnType<typeof spyOn>;

  beforeEach(() => {
    home = createTempHome("ocx-jev-hints-");
    log = spyOn(console, "log").mockImplementation(() => {});
    error = spyOn(console, "error").mockImplementation(() => {});
    config = {
      port: 10100,
      defaultProvider: "fixture",
      providers: { fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", models: ["m"] } },
      combos: {
        saved: {
          strategy: "jev",
          targets: [{ provider: "fixture", model: "m", modelProfile: "Light work", costTier: "low" }],
          decisionTrustModelProfiles: true,
        },
      },
    };
    saveConfig(config);
  });
  afterEach(() => {
    log.mockRestore();
    error.mockRestore();
    home.remove();
  });

  async function api(method: string, body?: unknown): Promise<Response> {
    const req = new Request("http://127.0.0.1/api/combos", {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const response = await handleComboRoutes({
      req,
      url: new URL(req.url),
      config,
      deps: {},
      version: "fixture",
      trustedLoopbackIngress: true,
      guiSessionIssuance: null,
      convergeCodexCatalog: async () => ({ status: "committed", changed: false, degraded: false, notices: [] }),
      syncClaudeAgentDefsBestEffort: async () => {},
    });
    if (!response) throw new Error("missing combo response");
    return response;
  }
  const put = (combo: unknown, id = "saved", renameFrom?: string) =>
    api("PUT", { id, combo, ...(renameFrom ? { renameFrom } : {}) });
  const deps: RuntimeApiDeps = {
    findLiveProxy: async () => ({ pid: null, port: 14000, source: "runtime" }),
    fetchImpl: (async (_input, init) => api(
      init?.method ?? "GET",
      init?.body ? JSON.parse(String(init.body)) : undefined,
    )) as typeof fetch,
  };

  test("API round-trips fields, preserves omitted metadata, and clears explicitly", async () => {
    const listed = await (await api("GET")).json();
    expect(listed.combos[0]).toMatchObject({
      decisionTrustModelProfiles: true,
      targets: [{ provider: "fixture", model: "m", modelProfile: "Light work", costTier: "low" }],
    });
    // A dashboard or older client omits both fields on a JEV save.
    expect((await put({
      strategy: "jev",
      targets: [{ provider: "fixture", model: "m", modelProfile: "Light work" }],
    })).status).toBe(200);
    expect(loadConfig().combos?.saved?.decisionTrustModelProfiles).toBe(true);
    expect(loadConfig().combos?.saved?.targets[0]?.costTier).toBe("low");
    // Explicit null clears the target tier while omitted decision trust survives.
    expect((await put({
      strategy: "jev",
      targets: [{ provider: "fixture", model: "m", modelProfile: "Light work", costTier: null }],
    })).status).toBe(200);
    expect(loadConfig().combos?.saved?.decisionTrustModelProfiles).toBe(true);
    expect(loadConfig().combos?.saved?.targets[0]).not.toHaveProperty("costTier");
    expect((await put({
      strategy: "jev",
      targets: [{ provider: "fixture", model: "m", modelProfile: "Light work" }],
      decisionTrustModelProfiles: false,
    })).status).toBe(200);
    expect(loadConfig().combos?.saved).not.toHaveProperty("decisionTrustModelProfiles");
    // Invalid values reject without mutating the persisted combo.
    const before = JSON.stringify(loadConfig().combos?.saved);
    expect((await put({ strategy: "jev", targets: [{ provider: "fixture", model: "m", costTier: "premium" }] })).status).toBe(400);
    expect((await put({ strategy: "jev", targets: [{ provider: "fixture", model: "m" }], decisionTrustModelProfiles: "on" })).status).toBe(400);
    expect(JSON.stringify(loadConfig().combos?.saved)).toBe(before);
    // Switching away from JEV drops the JEV-only switch but retains target metadata.
    expect((await put({
      strategy: "failover",
      targets: [{ provider: "fixture", model: "m", modelProfile: "Light work", costTier: "high" }],
    })).status).toBe(200);
    expect(loadConfig().combos?.saved).not.toHaveProperty("decisionTrustModelProfiles");
    expect(loadConfig().combos?.saved?.targets[0]).toMatchObject({ modelProfile: "Light work", costTier: "high" });
  });

  test("carries costTier when the stored target identity is padded", async () => {
    config.combos!.saved!.targets = [{ provider: " fixture ", model: " m ", costTier: "low" }];
    expect((await put({
      strategy: "jev",
      targets: [{ provider: "fixture", model: "m" }],
    })).status).toBe(200);
    expect(config.combos?.saved?.targets[0]).toMatchObject({ provider: "fixture", model: "m", costTier: "low" });
  });

  test("CLI flag and targets file round-trip both opt-ins and reject malformed input", async () => {
    expect(await handleComboCommand(["set", "saved", "--decision-trust-model-profiles", "off", "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.saved).not.toHaveProperty("decisionTrustModelProfiles");
    expect(await handleComboCommand(["set", "saved", "--decision-trust-model-profiles", "on", "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.saved?.decisionTrustModelProfiles).toBe(true);
    expect(await handleComboCommand(["set", "renamed", "--rename-from", "saved", "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.renamed?.decisionTrustModelProfiles).toBe(true);
    const path = home.path("targets.json");
    writeFileSync(path, JSON.stringify([{ provider: "fixture", model: "m", modelProfile: "Light work", costTier: "medium" }]));
    expect(await handleComboCommand(["set", "renamed", "--targets-file", path, "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.renamed?.decisionTrustModelProfiles).toBe(true);
    expect(loadConfig().combos?.renamed?.targets[0]).toMatchObject({ costTier: "medium", modelProfile: "Light work" });
    writeFileSync(path, JSON.stringify([{ provider: "fixture", model: "m", costTier: null }]));
    expect(await handleComboCommand(["set", "renamed", "--targets-file", path, "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.renamed?.targets[0]).not.toHaveProperty("costTier");
    writeFileSync(path, JSON.stringify([{ provider: "fixture", model: "m", costTier: "premium" }]));
    expect(await handleComboCommand(["set", "renamed", "--targets-file", path, "--json"], deps)).toBe(2);
    expect(await handleComboCommand(["set", "renamed", "--decision-trust-model-profiles", "yes", "--json"], deps)).toBe(2);
    expect(await handleComboCommand(["set", "renamed", "--decision-trust-model-profiles", "-", "--json"], deps)).toBe(0);
    expect(loadConfig().combos?.renamed).not.toHaveProperty("decisionTrustModelProfiles");
    expect(await handleComboCommand(["set", "renamed", "--strategy", "failover", "--decision-trust-model-profiles", "on", "--json"], deps)).toBe(2);
  });
});
