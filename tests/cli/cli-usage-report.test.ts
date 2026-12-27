/**
 * `ocx usage` human rendering and query construction.
 *
 * The command used to print its payload through the shared depth-1 flattener,
 * which renders arrays as "N item(s)" — so every per-model and per-provider
 * cost the server computes was discarded before reaching the terminal. These
 * tests pin the cost down where a user can see it.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";

import { handleObserveCommand } from "../../src/cli/observe";
import { formatUsageReport } from "../../src/cli/usage-report";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    range: "today",
    surface: "all",
    since: Date.now(),
    summary: {
      requests: 1_447,
      totalTokens: 178_521_375,
      inputTokens: 4_489_102,
      outputTokens: 1_283_441,
      cachedInputTokens: 172_748_832,
      estimatedCostUsd: 12.3456,
      unpricedRequests: 0,
      unmeteredRequests: 0,
    },
    providers: [{ provider: "xai", requests: 1_447, totalTokens: 178_521_375, estimatedCostUsd: 12.3456 }],
    models: [{ provider: "xai", model: "grok-4.6", requests: 1_447, totalTokens: 178_521_375, estimatedCostUsd: 12.3456 }],
    days: [{ date: "2026-08-22", requests: 1_447, totalTokens: 178_521_375, estimatedCostUsd: 12.3456 }],
    accounts: [],
    ...overrides,
  };
}

async function run(argv: string[], body: unknown): Promise<{ code: number; out: string; urls: string[] }> {
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async input => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const code = await handleObserveCommand(argv, { baseUrl: "http://cli.test", fetchImpl });
    return { code, out: lines.join("\n"), urls };
  } finally {
    console.log = originalLog;
  }
}

test("connected usage refuses classifier stage before token read or transport", async () => {
  const previous = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-stage-client-"));
  process.env.OPENCODEX_HOME = home;
  writeFileSync(join(home, "config.json"), JSON.stringify({ providers: {}, defaultProvider: "openai", runtimeRole: "client", client: {
    serverUrl: "https://hub.example.test", managementUrl: "https://manage.example.test", managementTransport: "direct",
    selectedClients: ["claude"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "own", tokenFingerprint: "a".repeat(64),
    protocolVersion: 1, connectedAt: "2026-09-01T00:00:00.000Z",
  } }));
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  try {
    for (const stage of ["all", "stage1", "stage2"]) {
      expect(await handleObserveCommand(["usage", "--classifier-stage", stage], { fetchImpl: (async () => { calls++; return Response.json({}); }) as typeof fetch })).toBe(2);
    }
    expect(calls).toBe(0);
    expect(errors.mock.calls.flat().join(" ")).toContain("run on the hub");
  } finally {
    errors.mockRestore();
    if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
    removeTreeWithRetry(home);
  }
});

test("usage forwards and confirms the classifier stage", async () => {
  const body = payload({ filter: { classifierStage: "stage1", provider: null, model: null, matched: true, comboOverlap: false } });
  const result = await run(["usage", "--classifier-stage", "stage1", "--range", "7d"], body);
  expect(result.code).toBe(0);
  expect(new URL(result.urls[0]!).searchParams.get("classifierStage")).toBe("stage1");
  expect(result.out).toContain("classifier-stage=stage1");
  expect((await run(["usage", "--classifier-stage", "all"], payload())).code).not.toBe(0);
});

test("usage rejects malformed or repeated classifier selectors before requesting", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const flags of [["--classifier-stage=bad"], ["--classifier-stage=stage1", "--classifier-stage=stage2"], ["--classifier-stage"]]) {
      const result = await run(["usage", ...flags], payload());
      expect(result.code).toBe(2);
      expect(result.urls).toEqual([]);
    }
    for (const stage of ["all", "stage1", "stage2"]) {
      const body = payload({ filter: { classifierStage: stage, provider: null, model: null, matched: true, comboOverlap: false } });
      const result = await run(["usage", `--classifier-stage=${stage}`, "--json"], body);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toEqual(body);
      expect(new URL(result.urls[0]!).searchParams.get("classifierStage")).toBe(stage);
    }
  } finally { errors.mockRestore(); }
});

test("stage report shows measured coverage without inventing latency", () => {
  const body = payload({ filter: { classifierStage: "all", provider: null, model: null, matched: true, comboOverlap: false }, summary: {
    requests: 2, inputTokens: 1000, cachedInputTokens: 800, outputTokens: 20,
    nonReadInputTokens: 200, nonReadInputRequests: 1, durationMs: 0, durationSamples: 0,
  } });
  const text = formatUsageReport(body as never).join("\n");
  expect(text).toMatch(/Non-read input\s+200 \(partial, 1\/2/);
  expect(text).toContain("1/2");
  expect(text).toContain("0/2");
  expect(text).not.toContain("0.00 ms");
});

test("classifier report distinguishes unknown measurements and shows resolved models", () => {
  const body = payload({ filter: { classifierStage: "stage2", provider: null, model: null, matched: true, comboOverlap: false },
    summary: { requests: 2, measuredRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheObservedRequests: 0, nonReadInputTokens: 0, nonReadInputRequests: 0, durationMs: 0, durationSamples: 0 },
    models: [{ provider: "xai", model: "alias", resolvedModel: "real-model", requests: 2, totalTokens: 0 }] });
  const text = formatUsageReport(body as never).join("\n");
  expect(text).toContain("real-model");
  expect(text).toMatch(/Non-read input\s+—/);
  expect(text).toMatch(/Cache reads\s+—/);
  expect(text).toMatch(/Input\s+—/);
  expect(text).toMatch(/Output\s+—/);
});

test("stage non-read tokens show observed partial totals without inventing unknowns", () => {
  const render = (samples: number) => formatUsageReport(payload({
    filter: { classifierStage: "all", provider: null, model: null, matched: true, comboOverlap: false },
    summary: { requests: 3, nonReadInputRequests: samples, nonReadInputTokens: samples ? 250 : 0,
      cacheObservedRequests: samples, cacheReadInputTokens: 600 },
  }) as never).join("\n");
  expect(render(2)).toMatch(/Non-read input\s+250 \(partial, 2\/3/);
  expect(render(2)).toMatch(/Cache reads\s+— \(2\/3/);
  expect(render(0)).toMatch(/Non-read input\s+— \(0\/3/);
});

test("stage token breakdown requires full coverage while total retains measured coverage", () => {
  const render = (summary: Record<string, number>) => formatUsageReport(payload({
    filter: { classifierStage: "stage1", provider: null, model: null, matched: true, comboOverlap: false }, summary,
  }) as never).join("\n");
  const totalOnly = render({ requests: 1, measuredRequests: 1, breakdownRequests: 0, totalTokens: 10, inputTokens: 0, outputTokens: 0 });
  expect(totalOnly).toMatch(/Total\s+10 \(1\/1/);
  expect(totalOnly).toMatch(/Input\s+— \(0\/1/);
  expect(totalOnly).toMatch(/Output\s+— \(0\/1/);
  const mixed = render({ requests: 2, measuredRequests: 2, breakdownRequests: 1, totalTokens: 30, inputTokens: 10, outputTokens: 5 });
  expect(mixed).toMatch(/Total\s+30 \(2\/2/);
  expect(mixed).toMatch(/Input\s+— \(1\/2/);
  expect(mixed).toMatch(/Output\s+— \(1\/2/);
  const zero = render({ requests: 1, measuredRequests: 1, breakdownRequests: 1, totalTokens: 0, inputTokens: 0, outputTokens: 0 });
  expect(zero).toMatch(/Input\s+0 \(1\/1/);
  expect(zero).toMatch(/Output\s+0 \(1\/1/);
  const normal = render({ requests: 1, measuredRequests: 1, breakdownRequests: 1, totalTokens: 15, inputTokens: 10, outputTokens: 5 });
  expect(normal).toMatch(/Input\s+10 \(1\/1/);
  expect(normal).toMatch(/Output\s+5 \(1\/1/);
});

test("stage model and provider totals distinguish missing from measured zero", () => {
  const body = payload({ filter: { classifierStage: "stage1", provider: null, model: null, matched: true, comboOverlap: false },
    summary: { requests: 2, cacheObservedRequests: 2, nonReadInputRequests: 1, cacheReadInputTokens: 10 },
    providers: [{ provider: "missing-p", requests: 1, measuredRequests: 0, totalTokens: 0 }, { provider: "zero-p", requests: 1, measuredRequests: 1, totalTokens: 0 }],
    models: [{ provider: "p", model: "missing-m", requests: 1, measuredRequests: 0, totalTokens: 0 }, { provider: "p", model: "zero-m", requests: 1, measuredRequests: 1, totalTokens: 0 }] });
  const text = formatUsageReport(body as never).join("\n");
  expect(text).toMatch(/missing-p\s+1\s+—/);
  expect(text).toMatch(/zero-p\s+1\s+0/);
  expect(text).toMatch(/missing-m\s+p\s+1\s+—/);
  expect(text).toMatch(/zero-m\s+p\s+1\s+0/);
  expect(text).toMatch(/Cache reads\s+—/);
});

test("stage account totals distinguish absent coverage from measured zero", () => {
  const accounts = [
    { accountLogLabel: "unknown", requests: 1, totalTokens: 0 },
    { accountLogLabel: "unreported", requests: 1, measuredAttempts: 0, totalTokens: 0 },
    { accountLogLabel: "measured", requests: 1, measuredAttempts: 1, totalTokens: 0 },
  ];
  const stage = formatUsageReport(payload({ filter: { classifierStage: "all", provider: null, model: null, matched: true, comboOverlap: false }, accounts }) as never).join("\n");
  expect(stage).toMatch(/unknown\s+1\s+—/);
  expect(stage).toMatch(/unreported\s+1\s+—/);
  expect(stage).toMatch(/measured\s+1\s+0/);
  const legacy = formatUsageReport(payload({ accounts }) as never).join("\n");
  expect(legacy).toMatch(/unknown\s+1\s+0/);
});

describe("formatUsageReport", () => {
  test("keeps malformed token counts and every human line inert", () => {
    const control = "before\x1b[2J\x07\u2028after\u2029";
    const body = payload({
      range: control,
      summary: { requests: 1, totalTokens: control, inputTokens: Infinity, outputTokens: control },
      providers: [{ provider: null, requests: 1, totalTokens: control }],
      accounts: [{ accountLogLabel: control, requests: 1, totalTokens: control }],
    });
    const lines = formatUsageReport(body as never);
    expect(lines.every(line => !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line))).toBe(true);
    expect(lines.join("\n")).toContain("before\\x1b[2J\\x07\\u2028after\\u2029");
    expect(lines.find(line => line.startsWith("Tokens"))).toBe("Tokens     —  (in — / out —)");
    expect(body.summary).toEqual({ requests: 1, totalTokens: control, inputTokens: Infinity, outputTokens: control });
  });

  test("escapes Unicode line separators on the no-match return too", () => {
    const lines = formatUsageReport(payload({
      filter: { provider: "before\u2028after", model: null, matched: false, comboOverlap: false },
    }) as never);
    expect(lines.every(line => !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(line))).toBe(true);
    expect(lines.join("\n")).toContain("before\\u2028after");
  });

  test("preserves ordinary per-account totals and keeps JSON unchanged", async () => {
    const body = payload({ accounts: [{ accountLogLabel: "account-1", requests: 12, totalTokens: 345, estimatedCostUsd: 0.125 }] });
    expect(formatUsageReport(body as never).join("\n")).toMatch(/account-1\s+12\s+345\s+~\$0\.1250/);
    const malformed = payload({ summary: { requests: 1, outputTokens: "\x1b[2J" } });
    const { code, out } = await run(["usage", "--json"], malformed);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(malformed);
  });

  test("incomplete usage retains readable totals and warns even with no data or no match", () => {
    const partial = { usageIncomplete: true, usageIncompleteReason: "oversized_rows" };
    const out = formatUsageReport(payload(partial) as never).join("\n");
    expect(out).toContain("WARNING: Usage is incomplete");
    expect(out).toContain("Requests   1,447");
    expect(out).toContain("grok-4.6");
    expect(out.indexOf("WARNING:")).toBeLessThan(out.indexOf("Requests"));
    const empty = payload({ ...partial, summary: { requests: 0, totalTokens: 0 }, providers: [], models: [], days: [] });
    expect(formatUsageReport(empty as never).join("\n")).toContain("WARNING: Usage is incomplete");
    const noMatch = formatUsageReport({ ...empty,
      filter: { provider: "nope", model: null, matched: false, comboOverlap: false },
    } as never).join("\n");
    expect(noMatch).toContain("WARNING: Usage is incomplete");
    expect(noMatch).toContain("skipped records may contain matches");
    expect(noMatch).not.toContain("No usage recorded");
    expect(formatUsageReport(payload() as never).join("\n")).not.toContain("WARNING: Usage is incomplete");
  });

  test("prints per-provider and per-model cost, not an item count", () => {
    const out = formatUsageReport(payload() as never).join("\n");
    expect(out).toContain("~$12.3456");
    expect(out).toMatch(/PROVIDER\s+REQUESTS\s+TOKENS\s+EST\. COST/);
    expect(out).toMatch(/MODEL\s+PROVIDER\s+REQUESTS\s+TOKENS\s+EST\. COST/);
    expect(out).toContain("grok-4.6");
    // The old rendering produced exactly this shape and nothing else.
    expect(out).not.toContain("item(s)");
  });

  test("renders terminal control characters as inert text", () => {
    const control = "demo-\x1b]52;c;SGVsbG8=\x07-after\nnext\x7f-\x80";
    const out = formatUsageReport(payload({
      providers: [{ provider: control, requests: 1, totalTokens: 2 }],
      models: [{ provider: control, model: control, requests: 1, totalTokens: 2 }],
      filter: { provider: control, model: control, matched: true, comboOverlap: false },
    }) as never).join("\n");
    const noMatch = formatUsageReport(payload({
      summary: { requests: 0, totalTokens: 0, estimatedCostUsd: 0 },
      providers: [], models: [], days: [],
      filter: { provider: control, model: null, matched: false, comboOverlap: false },
    }) as never).join("\n");

    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).not.toContain("\x7f");
    expect(out).not.toContain("\x80");
    expect(out).toContain("demo-\\x1b]52;c;SGVsbG8=\\x07-after\\x0anext\\x7f-\\u0080");
    expect(noMatch).not.toContain("\x1b");
    expect(noMatch).not.toContain("\x07");
    expect(noMatch).not.toContain("\x7f");
    expect(noMatch).not.toContain("\x80");
    expect(noMatch).toContain('provider "demo-\\x1b]52;c;SGVsbG8=\\x07-after\\x0anext\\x7f-\\u0080"');
  });

  test("a zero total is distinguishable from an unpriced one", () => {
    const priced = formatUsageReport(payload({
      summary: { requests: 5, totalTokens: 100, estimatedCostUsd: 0, unpricedRequests: 0, unmeteredRequests: 0 },
    }) as never).join("\n");
    expect(priced).toContain("~$0.0000");
    expect(priced).not.toContain("excluded from ~$");

    const unpriced = formatUsageReport(payload({
      summary: { requests: 5, totalTokens: 100, estimatedCostUsd: 0, unpricedRequests: 3, unmeteredRequests: 2 },
    }) as never).join("\n");
    expect(unpriced).toContain("3 unpriced, 2 unmetered excluded from ~$");
  });

  test("always carries the not-a-bill disclaimer", () => {
    // Most traffic through this proxy is subscription or OAuth-plan based,
    // where no per-request charge exists at all.
    expect(formatUsageReport(payload() as never).join("\n"))
      .toContain("Not a billing receipt.");
  });

  test("an empty filter match explains itself instead of printing zeros", () => {
    const out = formatUsageReport(payload({
      summary: { requests: 0, totalTokens: 0, estimatedCostUsd: 0 },
      providers: [], models: [], days: [],
      filter: { provider: "nope", model: null, matched: false, comboOverlap: false },
    }) as never).join("\n");
    expect(out).toContain('No usage recorded for provider "nope"');
    expect(out).not.toContain("EST. COST");
  });

  test("combo overlap is disclosed rather than left silent", () => {
    const out = formatUsageReport(payload({
      filter: { provider: "xai", model: null, matched: true, comboOverlap: true },
    }) as never).join("\n");
    expect(out).toContain("per-model request counts can overlap");
  });

  test("the model table truncates and says how much it hid", () => {
    const models = Array.from({ length: 14 }, (_, i) => ({
      provider: "openai", model: `m-${i}`, requests: 100 - i, totalTokens: 1_000, estimatedCostUsd: 0.5,
    }));
    const out = formatUsageReport(payload({ models }) as never).join("\n");
    expect(out).toContain("... 4 more (use --json)");
    expect(out).toContain("m-9");
    expect(out).not.toContain("m-10");
  });
});

describe("ocx usage command", () => {
  test("incomplete usage succeeds with human warning and unchanged JSON metadata", async () => {
    const body = payload({ usageIncomplete: true, usageIncompleteReason: "oversized_rows" });
    const human = await run(["usage"], body);
    expect(human.code).toBe(0);
    expect(human.out).toContain("WARNING: Usage is incomplete");
    expect(human.out).toContain("grok-4.6");
    const json = await run(["usage", "--json"], body);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual(body);
  });

  test("duplicate, inline and stray custom-bound arguments do not echo credential-shaped values", async () => {
    const secret = "sk-" + "a".repeat(40);
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    try {
      for (const extra of [["--since", secret], [`--since=${secret}`], [secret]]) {
        const result = await run(["usage", "--since", "0", "--until", "1", ...extra], payload());
        expect(result.code).toBe(2);
        expect(result.urls).toEqual([]);
      }
      expect(errors.join("\n")).not.toContain(secret);
      expect(errors.join("\n")).toContain("Unexpected argument(s)");
    } finally { errorSpy.mockRestore(); }
  });

  test("normalizes custom ISO bounds and preserves the selected preset and filters", async () => {
    const body = payload({ customWindow: true, since: 1709164800123, until: 1709164800123 });
    const { code, urls, out } = await run([
      "usage", "--range", "7d", "--surface", "codex", "--provider", "openai", "--model", "gpt-5.5",
      "--since", "2024-02-29T09:00:00.123+09:00", "--until", "1709164800123",
    ], body);
    expect(code).toBe(0);
    expect(urls).toHaveLength(1);
    const query = new URL(urls[0]!).searchParams;
    expect(Object.fromEntries(query)).toEqual({
      range: "7d", surface: "codex", provider: "openai", model: "gpt-5.5",
      since: "1709164800123", until: "1709164800123",
    });
    expect(out.split("\n")[0]).toContain("custom 2024-02-29T00:00:00.123Z to 2024-02-29T00:00:00.123Z (inclusive)");
    const epochBody = payload({ customWindow: true, since: 0, until: 0 });
    const epochResult = await run(["usage", "--since", "0", "--until", "0", "--json"], epochBody);
    expect(epochResult.code).toBe(0);
    expect(epochResult.out).toBe(JSON.stringify(epochBody, null, 2));
  });

  test.each([
    ["older daemon", {}],
    ["missing mode", { since: 100, until: 200 }],
    ["preset mode", { customWindow: false, since: 100, until: 200 }],
    ["nonboolean mode", { customWindow: "true", since: 100, until: 200 }],
    ["missing since", { customWindow: true, since: undefined, until: 200 }],
    ["missing until", { customWindow: true, since: 100 }],
    ["wrong since", { customWindow: true, since: 101, until: 200 }],
    ["wrong until", { customWindow: true, since: 100, until: 201 }],
    ["string bounds", { customWindow: true, since: "100", until: "200" }],
  ])("rejects custom %s receipts before human or JSON output", async (_name, receipt) => {
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      for (const format of [[], ["--json"]]) {
        errors.length = 0;
        const result = await run(["usage", "--since", "100", "--until", "200", ...format], payload(receipt));
        expect(result.urls).toHaveLength(1);
        expect(result.code).toBe(1);
        expect(result.out).toBe("");
        expect(errors.join("\n")).toContain("custom usage window");
        expect(errors.join("\n")).toMatch(/upgrade.*restart/i);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("rejects malformed or unpaired windows as usage errors without an API request", async () => {
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      for (const args of [
        ["--since", "0"], ["--until", "0"], ["--since", "2", "--until", "1"],
        ["--since", "-1", "--until", "0"], ["--since", "1.5", "--until", "2"],
        ["--since", "0", "--until", "8640000000000001"],
        ["--since", "0", "--until", "2026-02-30T00:00:00Z"],
        ["--since", "0", "--until", "2026-09-01T00:00:00"],
        ["--since", "0", "--until", "2026-09-01T00:00:00.0001Z"],
      ]) {
        const result = await run(["usage", ...args], payload());
        expect(result.code).toBe(2);
        expect(result.urls).toEqual([]);
      }
      expect(errors.join("\n")).toContain("since and until must be supplied together");
      expect(errors.join("\n")).toContain("timezone");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("forwards range and provider to the API", async () => {
    const { code, urls } = await run(["usage", "--range", "today", "--provider", "xai"], payload());
    expect(code).toBe(0);
    expect(urls).toHaveLength(1);
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe("/api/usage");
    expect(url.searchParams.get("range")).toBe("today");
    expect(url.searchParams.get("provider")).toBe("xai");
  });

  test("omits filters that were not supplied", async () => {
    const { urls } = await run(["usage", "--range", "7d"], payload());
    const url = new URL(urls[0]!);
    expect(url.searchParams.get("provider")).toBeNull();
    expect(url.searchParams.get("model")).toBeNull();
  });

  test("accepts the 1d alias", async () => {
    const { code, urls } = await run(["usage", "--range", "1d"], payload());
    expect(code).toBe(0);
    expect(new URL(urls[0]!).searchParams.get("range")).toBe("1d");
  });

  test("rejects an unknown range and names today as valid", async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const code = await handleObserveCommand(
        ["usage", "--range", "bogus"],
        { baseUrl: "http://cli.test", fetchImpl: async () => new Response("{}", { status: 200 }) },
      );
      expect(code).toBe(2);
      expect(errors.join("\n")).toContain("today");
    } finally {
      console.error = originalError;
    }
  });

  test("--json returns the server payload untouched", async () => {
    const body = payload();
    const { out } = await run(["usage", "--json"], body);
    expect(JSON.parse(out)).toEqual(body);
  });

  test("the default view renders cost for a real-shaped payload", async () => {
    const { out } = await run(["usage", "--range", "today", "--provider", "xai"], payload());
    expect(out).toContain("~$12.3456");
    expect(out).toContain("grok-4.6");
  });
});

/**
 * #2704: `ocx logs` could not filter by conversation at all, even though the server route
 * had accepted `conversationId` for a long time. The URL is asserted rather than the output,
 * because a command that prints plausible rows while sending no filter is the failure mode.
 */
describe("ocx logs --conversation", () => {
  const rows = [{ timestamp: "t0", status: 200, provider: "xai", model: "grok-4.6", durationMs: 12, conversationId: "conv-7" }];

  test("both spellings build the same conversationId query", async () => {
    const long = await run(["logs", "--conversationId", "conv-7"], rows);
    expect(new URL(long.urls[0]!).searchParams.get("conversationId")).toBe("conv-7");

    // The server accepts `conversation` too (`request-log.ts:1032`), so the CLI should not
    // make an operator remember which spelling this surface wanted.
    const short = await run(["logs", "--conversation", "conv-7"], rows);
    expect(new URL(short.urls[0]!).searchParams.get("conversationId")).toBe("conv-7");
  });

  test("no filter sends no conversationId", async () => {
    const { urls } = await run(["logs"], rows);
    expect(new URL(urls[0]!).searchParams.get("conversationId")).toBeNull();
  });

  test("the human line names the conversation it claims to have filtered", async () => {
    const { out } = await run(["logs", "--conversation", "conv-7"], rows);
    // Without this, an empty result and a wrong-id result are indistinguishable.
    expect(out).toContain("conv=conv-7");
  });

  test("a row with no conversation id does not print an empty conv= marker", async () => {
    const { out } = await run(["logs"], [{ timestamp: "t0", status: 200, provider: "xai", model: "grok-4.6" }]);
    expect(out).not.toContain("conv=");
  });
});

describe("ocx logs --follow output contract", () => {
  test("--follow --json names the conflict without implying that follow enables JSONL", async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const code = await handleObserveCommand(
        ["logs", "--follow", "--json"],
        { baseUrl: "http://cli.test", fetchImpl: async () => new Response("[]") },
      );
      expect(code).toBe(2);
      expect(errors.join("\n"))
        .toContain("--follow cannot be combined with --json; use --jsonl for streaming JSONL");
    } finally {
      console.error = originalError;
    }
  });

  test("--follow alone keeps human-readable rows", async () => {
    const rows = [{
      id: "row-1",
      timestamp: "t0",
      status: 200,
      provider: "xai",
      model: "grok-4.6",
      durationMs: 12,
      conversationId: "conv-7",
    }];
    const lines: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    const controller = new AbortController();
    let fetches = 0;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); controller.abort(); };
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      const code = await handleObserveCommand(
        ["logs", "--follow"],
        {
          baseUrl: "http://cli.test",
          signal: controller.signal,
          fetchImpl: async () => { fetches++; return new Response(JSON.stringify(rows), {
            status: 200,
            headers: { "content-type": "application/json" },
          }); },
        },
      );
      expect(code).toBe(130);
      expect(lines).toEqual(["t0  200  xai/grok-4.6  12ms  conv=conv-7"]);
      expect(lines[0]?.startsWith("{")).toBe(false);
      expect(errors).toEqual([]);
      expect(fetches).toBe(1);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });
});
