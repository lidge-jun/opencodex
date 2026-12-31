import { describe, expect, test } from "bun:test";
import { evaluateAssertion } from "../../src/lab/conformance/assertion";
import { fixtureDigest, scenarioManifestDigest } from "../../src/lab/conformance/digest";
import { jcsEqual, jcsStringify } from "../../src/lab/conformance/jcs";
import { resolveJsonPointer } from "../../src/lab/conformance/json-pointer";
import { runScenario } from "../../src/lab/conformance/executor";
import {
  discoverScenarios,
  expandScenario,
  loadCaseAuthority,
  validateExpandedFixtureRef,
  validateFixtureDigests,
} from "../../src/lab/conformance/manifest";
import { emptyObservation } from "../../src/lab/conformance/observation";
import { CL01_SUITES, SYNTHETIC_MARKER, type CaseRecord } from "../../src/lab/conformance/types";
import { normalizeSseBytes } from "../../src/lab/conformance/sse-normalize";

describe("CL-01 conformance harness infrastructure", () => {
  test("loads the frozen 35-case authority and validates fixture digests", () => {
    const authority = loadCaseAuthority();
    expect(authority.cases.length).toBe(35);
    for (const caseRecord of authority.cases) {
      expect(validateFixtureDigests(caseRecord)).toEqual([]);
    }
  });

  test("discovers all eight CL-01 protocol suites with stable IDs", () => {
    const authority = loadCaseAuthority();
    const scenarios = discoverScenarios(authority, CL01_SUITES);
    expect(scenarios.length).toBe(35);
    const ids = scenarios.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("responses-core.protocol.request-shape");
    expect(ids).toContain("vision-core.protocol.input-image");
    expect(ids).toContain("reasoning-core.protocol.effort-mapping");
    expect(ids).toContain("mcp-core.protocol.namespace-mapping");
  });

  test("json pointer and JCS equality are deterministic and fail closed", () => {
    const observation = emptyObservation();
    observation.client.response.status = 200;
    const resolved = resolveJsonPointer(observation, "/client/response/status");
    expect(resolved.ok).toBe(true);
    expect(resolved.ok && jcsEqual(resolved.value, 200)).toBe(true);
    expect(jcsEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(resolveJsonPointer({}, "/constructor").ok).toBe(false);
    expect(() => jcsStringify(undefined)).toThrow();
    expect(() => jcsStringify(Number.NaN)).toThrow();
  });

  test("identifier operators reject vacuous and null correlations", () => {
    const observation = emptyObservation();
    const vacuous = evaluateAssertion({
      id: "stable",
      operator: "id_stable_across_events",
      selector: "/client",
      expected: ["/client/response/status"],
      required: true,
    }, observation);
    expect(vacuous.passed).toBe(false);
    expect(vacuous.reason).toBe("invalid_expected");

    observation.client.response.json = { left: null, right: null };
    const nullCorrelation = evaluateAssertion({
      id: "correlation",
      operator: "id_correlates",
      selector: "/client/response/json",
      expected: ["/client/response/json/left", "/client/response/json/right"],
      required: true,
    }, observation);
    expect(nullCorrelation.passed).toBe(false);
  });

  test("fixture digest matches contract domain separation", () => {
    const bytes = new TextEncoder().encode("PING");
    expect(fixtureDigest(bytes)).toHaveLength(64);
    expect(fixtureDigest(bytes)).not.toEqual(fixtureDigest(new TextEncoder().encode("PING2")));
  });

  test("assertion evaluator reports selector_missing", () => {
    const observation = emptyObservation();
    const result = evaluateAssertion({
      id: "missing",
      operator: "json_path_equals",
      selector: "/upstream/requests/0/json/model",
      expected: "fixture-model",
      required: true,
    }, observation);
    expect(result.passed).toBe(false);
    expect(result.reason).toBe("selector_missing");
  });

  test("expanded scenario manifests include normative synthetic provenance", () => {
    const authority = loadCaseAuthority();
    const scenario = discoverScenarios(authority)[0];
    const expanded = expandScenario(scenario, authority);
    const fixtures = expanded.fixtures as Array<Record<string, unknown>>;
    expect(fixtures[0].syntheticMarker).toBe(SYNTHETIC_MARKER);
    expect((fixtures[0].provenance as { kind: string }).kind).toBe("lab_authored");
    expect((fixtures[0].provenance as { authority: string }).authority).toBe("022_protocol_v1_cases.json");
    expect((fixtures[0].provenance as { sourceCommit: string }).sourceCommit).toBe(authority.sourceCommit);
    expect(scenarioManifestDigest(expanded)).toHaveLength(64);
  });

  test("rejects forged synthetic provenance metadata", () => {
    const authority = loadCaseAuthority();
    const scenario = discoverScenarios(authority)[0];
    const expanded = expandScenario(scenario, authority);
    const fixtures = expanded.fixtures as Array<Record<string, unknown>>;
    const forged = { ...fixtures[0], syntheticMarker: "forged" };
    expect(validateExpandedFixtureRef(forged, authority, scenario.fixture.bytesUtf8)
      .some((e) => e.includes("syntheticMarker"))).toBe(true);
    const badCommit = {
      ...fixtures[0],
      provenance: { ...(fixtures[0].provenance as object), sourceCommit: "deadbeef" },
    };
    expect(validateExpandedFixtureRef(badCommit, authority, scenario.fixture.bytesUtf8).length).toBeGreaterThan(0);
  });
});

describe("CL-01 SSE normalization", () => {
  test("openai-chat recognizes [DONE] sentinel only for chat protocol", () => {
    const bytes = new TextEncoder().encode("data: {\"choices\":[]}\n\ndata: [DONE]\n\n");
    const chatEvents = normalizeSseBytes(bytes, "openai-chat");
    expect(chatEvents.some((e) => e.event === "[DONE]")).toBe(true);
    const responsesEvents = normalizeSseBytes(bytes, "openai-responses");
    expect(responsesEvents.some((e) => e.event === "[DONE]")).toBe(false);
    const anthropicEvents = normalizeSseBytes(bytes, "anthropic-messages");
    expect(anthropicEvents.some((e) => e.event === "[DONE]")).toBe(false);
  });

  test("normalizes BOM/CRLF, comments, multiline data, and malformed JSON", () => {
    const bytes = new TextEncoder().encode(
      "\uFEFF: keep-alive\r\nevent: response.completed\r\ndata: {\"type\":\"response.completed\",\r\ndata: \"response\":{\"status\":\"completed\"}}\r\n\r\n"
      + "data: {not-json}\r\n\r\n",
    );
    const events = normalizeSseBytes(bytes, "openai-responses");
    expect(events).toHaveLength(2);
    expect(events[0].event).toBe("response.completed");
    expect(events[0].ordinal).toBe(0);
    expect(events[1].event).toBe("malformed");
    expect(events[1].ordinal).toBe(1);
  });

  test("drops scalar/null/array data frames as Protocol V1 padding", () => {
    const bytes = new TextEncoder().encode("data: null\n\ndata: 1\n\ndata: []\n\n");
    expect(normalizeSseBytes(bytes, "openai-responses")).toEqual([]);
  });
});

describe("CL-01 MCP deterministic actions", () => {
  test("all four MCP scenarios pass through the full runner path", async () => {
    const authority = loadCaseAuthority();
    const mcpScenarios = authority.cases.filter((c) => c.suite === "mcp-core");
    expect(mcpScenarios.length).toBe(4);
    for (const scenario of mcpScenarios) {
      const result = await runScenario(scenario);
      if (!result.passed) {
        throw new Error(`${scenario.id}: ${result.diagnostics.join(";")} ${result.assertionResults.filter((a) => !a.passed).map((a) => `${a.id}:${a.reason ?? ""}`).join(",")}`);
      }
    }
  });
});

describe("CL-01 expanded scenario manifests are stable", () => {
  test("expanded scenario manifests are stable", () => {
    const authority = loadCaseAuthority();
    const scenario = discoverScenarios(authority)[0];
    const a = expandScenario(scenario, authority);
    const b = expandScenario(scenario, authority);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(scenarioManifestDigest(a)).toBe(scenarioManifestDigest(b));
  });
});

describe("CL-01 canonical protocol scenarios", () => {
  test("all 35 CL-01 protocol scenarios pass", async () => {
    const authority = loadCaseAuthority();
    const scenarios = discoverScenarios(authority, CL01_SUITES);
    const results = [];
    for (const scenario of scenarios) results.push(await runScenario(scenario));
    const failures = results.filter((r) => !r.passed);
    if (failures.length > 0) {
      const detail = failures.map((f) => `${f.scenarioId}: ${f.classification} ${f.secondaryCode ?? ""} ${f.diagnostics.join(";")} ${f.assertionResults.filter((a) => !a.passed).map((a) => `${a.id}:${a.reason ?? ""}`).join(",")}`).join("\n");
      throw new Error(`scenario failures:\n${detail}`);
    }
    expect(results.length).toBe(35);
    expect(results.filter((r) => r.passed).length).toBe(35);
  }, 120000);
});

/** Deliberately broken variants proving the live conformance executor rejects known defects. */
const NEGATIVE_CONTROL_FIXTURES: Array<{
  id: string;
  baseCaseId: string;
  mutate: (caseRecord: CaseRecord) => CaseRecord;
}> = [
  {
    id: "negative.malformed-sse",
    baseCaseId: "responses-core.protocol.sse-framing",
    mutate: (c) => ({
      ...c,
      id: "negative.malformed-sse",
      assertions: [
        { id: "events", operator: "sse_event_sequence", selector: "/client/response/events", expected: ["response.completed"], required: true },
        { id: "terminal", operator: "terminal_signal_equals", selector: "/client/response/terminal", expected: "completed", required: true },
      ],
      fixture: {
        ...c.fixture,
        bytesUtf8: "data: {not-json}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
      },
    }),
  },
  {
    id: "negative.missing-terminal",
    baseCaseId: "responses-core.protocol.sse-framing",
    mutate: (c) => ({
      ...c,
      id: "negative.missing-terminal",
      assertions: [{ id: "terminal", operator: "terminal_signal_equals", selector: "/client/response/terminal", expected: "completed", required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: "data: {\"type\":\"response.output_text.delta\",\"delta\":\"A\"}\n\n",
      },
    }),
  },
  {
    id: "negative.corrupted-tool-id",
    baseCaseId: "chat-core.protocol.stream-assembly",
    mutate: (c) => ({
      ...c,
      id: "negative.corrupted-tool-id",
      assertions: [{ id: "alpha", operator: "tool_call_equals", selector: "/client/response/toolCalls/0", expected: { id: "call_a", name: "alpha", arguments: { x: 1 }, kind: "function", ordinal: 0 }, required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: "data:{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"WRONG\",\"function\":{\"name\":\"alpha\",\"arguments\":\"{\\\"x\\\":1}\"}}]}}]}\n\ndata:{\"choices\":[{\"finish_reason\":\"tool_calls\"}]}\n\ndata:[DONE]\n\n",
      },
    }),
  },
  {
    id: "negative.tool-result-order",
    baseCaseId: "tools-core.protocol.function-round-trip",
    mutate: (c) => ({
      ...c,
      id: "negative.tool-result-order",
      assertions: [{ id: "result", operator: "tool_result_correlates", selector: "/upstream/requests", expected: { call: "/client/response/toolCalls/0/id", result: "/upstream/requests/1/json/messages/3/tool_call_id" }, required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: JSON.stringify({
          tools: [{ name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
          upstreamToolCall: { id: "call_fixture", name: "lookup", arguments: "{\"q\":\"x\"}" },
          toolResult: { toolCallId: "wrong_id", content: "RESULT" },
        }),
      },
    }),
  },
  {
    id: "negative.truncated-tool-args",
    baseCaseId: "chat-core.protocol.stream-assembly",
    mutate: (c) => ({
      ...c,
      id: "negative.truncated-tool-args",
      assertions: [{ id: "alpha", operator: "tool_call_equals", selector: "/client/response/toolCalls/0", expected: { id: "call_a", name: "alpha", arguments: { x: 1 }, kind: "function", ordinal: 0 }, required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "alpha", arguments: "{\"x\":" } }] } }] })}\n\ndata: ${JSON.stringify({ choices: [{ finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
      },
    }),
  },
  {
    id: "negative.parallel-tool-fragments",
    baseCaseId: "tools-core.protocol.parallel-correlation",
    mutate: (c) => ({
      ...c,
      id: "negative.parallel-tool-fragments",
      assertions: [{ id: "order", operator: "json_path_equals", selector: "/verifiers/nonoverlap_order", expected: ["call_a", "call_b"], required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: "data:{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\",\"function\":{\"name\":\"a\",\"arguments\":\"{}\"}},{\"index\":0,\"id\":\"call_a\",\"function\":{\"name\":\"a\",\"arguments\":\"{}\"}}]}}]}\n\ndata:{\"choices\":[{\"finish_reason\":\"tool_calls\"}]}\n\ndata:[DONE]\n\n",
      },
    }),
  },
  {
    id: "negative.custom-tool-failure",
    baseCaseId: "tools-core.protocol.custom-freeform-round-trip",
    mutate: (c) => ({
      ...c,
      id: "negative.custom-tool-failure",
      assertions: [{ id: "call", operator: "tool_call_equals", selector: "/client/response/toolCalls/0", expected: { id: "call_patch", name: "apply_patch", arguments: "*** Begin Patch\n*** End Patch\n", kind: "custom", ordinal: 0 }, required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: JSON.stringify({
          tool: { type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition: "start: /[\\s\\S]+/" } },
          call: { id: "call_patch", name: "apply_patch", input: "WRONG PATCH" },
          output: { call_id: "call_patch", output: "Done" },
        }),
      },
    }),
  },
  {
    id: "negative.continuation-semantics",
    baseCaseId: "codex-core.protocol.tool-continuation",
    mutate: (c) => ({
      ...c,
      id: "negative.continuation-semantics",
      assertions: [{ id: "order", operator: "json_path_equals", selector: "/verifiers/call_result_order", expected: "pass", required: true }],
      fixture: {
        ...c.fixture,
        bytesUtf8: JSON.stringify({
          turn1: { output: [{ type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "lookup", arguments: "{}" }] },
          turn2: { input: [{ type: "function_call_output", call_id: "wrong_call", output: "RESULT" }] },
        }),
      },
    }),
  },
];

describe("CL-01 negative controls", () => {
  test("negative controls are rejected by the harness", async () => {
    expect(NEGATIVE_CONTROL_FIXTURES.length).toBeGreaterThanOrEqual(8);
    const authority = loadCaseAuthority();
    const cases = discoverScenarios(authority, CL01_SUITES);
    const controls = NEGATIVE_CONTROL_FIXTURES.map((control) => {
      const base = cases.find((c) => c.id === control.baseCaseId);
      if (!base) throw new Error(`missing base case ${control.baseCaseId} for ${control.id}`);
      const cloned = structuredClone(base);
      delete cloned.expectedFailure;
      const mutated = control.mutate(cloned);
      return { id: control.id, executionScenario: { ...mutated, id: base.id } };
    });
    expect(controls.length).toBe(NEGATIVE_CONTROL_FIXTURES.length);
    for (const { id, executionScenario } of controls) {
      const result = await runScenario(executionScenario);
      expect(result.passed, id).toBe(false);
      expect(result.classification, id).toBe("protocol_failure");
      expect(result.secondaryCode, id).toBe("deterministic_assertion");
    }
  }, 120000);
});
