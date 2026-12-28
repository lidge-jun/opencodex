import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forwardLinkRequestHeaders, forwardLinkUpgradeHeaders } from "../../src/client/link-relay";
import { classifyUsageClient, normalizeRecordedClient, usageClientLogContext, usageClientName } from "../../src/usage/client";
import { MAX_PARTITION_APP_KEYS, MAX_USAGE_APP_NAMES, usageApp, projectUsageApps, usageAppIdentity } from "../../src/usage/app-breakdown";
import { normalizePersistedUsageRow, readUsageEntries, resetUsageReadCacheForTests, usageLogPath } from "../../src/usage/log";
import { createUsageSummaryAccumulator, projectUsageSummary, summarizeUsage } from "../../src/usage/summary";
import { parseUsageSource } from "../../src/usage/source-filter";
import { createSourceFacetAccumulator } from "../../src/usage/source-facets";
import { addFinalRequestLog, addRequestLog, aggregateAttemptUsage, clearRequestLogsForTests, getRequestLogEntries, requestLogEntryFromPersistedUsage, type RequestLogEntry } from "../../src/server/request-log";
import { log } from "../helpers/request-log-entry";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";

describe("usage client attribution", () => {
  test.each([
    ["T3 Code", "T3 Code/0.178.0 (Mac OS 27.0.0; arm64) dumb (T3 Code; 2.0.0)", "t3code"],
    ["T3 Code", "T3 Code/0.178.0 (Mac OS 27.0.0; arm64) dumb (codex_exec; 0.178.0)", "t3code"],
    ["T3 Code", "T3 Code/0.178.0 (Mac OS 27.0.0; arm64) dumb (GOAT; 0.1.0)", "goat"],
    ["codex_exec", "codex_exec/0.178.0 (Mac OS 27.0.0; arm64) dumb (codex_exec; 0.178.0)", "codex_cli"],
    ["t3 code", "", "unknown"],
    ["codex_cli_rs", "codex_cli_rs/0.178.0 dumb (GOAT; 0.1.0)", "codex_cli"],
    ["T3 Code", "T3 Code/0.178.0 dumb (GOAT; )", "t3code"],
    ["T3 Code", "T3 Code/0.178.0 dumb (GOAT; 0.1.0) trailing", "t3code"],
    ["T3 Code", "claude-code/1.0", "unknown"],
    ["goat2", "goat2/0.179.0 (Mac OS 27.2.0; arm64) dumb (GOAT; 0.1.0)", "goat"],
    ["goat2", "", "goat"],
    ["orca_desktop", "orca_desktop/0.179.0 (Windows 11; x86_64) (orca_desktop; 0.0.0)", "orca"],
    ["orca_desktop", "", "orca"],
    ["", "orca_desktop/0.179.0 (Windows 11; x86_64)", "orca"],
    ["orca_desktop", "codex_cli_rs/0.179.0", "unknown"],
    ["orca_desktop", "claude-code/1.0", "unknown"],
    ["Codex Desktop", "orca_desktop/0.179.0", "unknown"],
    ["orca_desktop_extra", "orca_desktop_extra/0.179.0", "unknown"],
    ["orca", "orca/1.0", "unknown"],
    ["", "orca_desktop/", "unknown"],
    ["", "curl/8 (orca_desktop; 0.0.0)", "unknown"],
    ["", "goat2/0.178.0 (Mac OS 27.0.0; arm64) dumb (GOAT; 0.1.0)", "goat"],
    ["goat2", "claude-code/1.0", "unknown"],
    ["goat2", "codex_cli_rs/0.178.0 dumb (GOAT; 0.1.0)", "unknown"],
    ["goat2", "T3 Code/0.178.0 dumb (T3 Code; 2.0.0)", "unknown"],
    ["T3 Code", "goat2/0.178.0 dumb (GOAT; 0.1.0)", "unknown"],
    ["GOAT2", "", "unknown"],
    ["goat20", "goat20/0.178.0 dumb", "unknown"],
    ["", "", "unknown"],
  ])("classifies captured client headers %s %s", (originator, userAgent, expected) => {
    expect(classifyUsageClient(new Headers({ originator, "user-agent": userAgent }))).toBe(expected);
  });

  test("bounds headers at 1024 characters", () => {
    const prefix = "T3 Code/1 ";
    expect(classifyUsageClient(new Headers({ "user-agent": prefix + "x".repeat(1024 - prefix.length) }))).toBe("t3code");
    expect(classifyUsageClient(new Headers({ "user-agent": prefix + "x".repeat(1025 - prefix.length) }))).toBe("unknown");
  });

  const relayForwarders = [
    ["HTTP", (h: Headers) => forwardLinkRequestHeaders(h, "link-key", "/v1/responses")],
    ["WebSocket upgrade", (h: Headers) => forwardLinkUpgradeHeaders(h, "link-key")!],
  ] as const;
  const goatHeaders = (originator = "T3 Code") => new Headers({ originator, "user-agent": `${originator}/0.178.0 (Mac OS 27.0.0; arm64) dumb (GOAT; 0.1.0)` });

  test.each(relayForwarders)("a Remote Link %s relay keeps the identity the Home classifies as GOAT", (_name, forward) => {
    for (const source of [goatHeaders(), goatHeaders("goat2")]) {
      const result = forward(source);
      expect(result.get("originator")).toBe(source.get("originator"));
      expect(result.get("user-agent")).toBe(source.get("user-agent"));
      expect(classifyUsageClient(result)).toBe("goat");
    }
  });

  test.each(relayForwarders)("a Remote Link %s relay drops identity headers the caller nominated in Connection", (_name, forward) => {
    const nominated = goatHeaders();
    nominated.set("connection", "originator, user-agent");
    const dropped = forward(nominated);
    expect(dropped.get("originator")).toBeNull();
    expect(dropped.get("user-agent")).toBeNull();
    expect(classifyUsageClient(dropped)).toBe("unknown");
  });

  test.each(["goat", "t3code", "orca"])("preserves and filters %s attribution", (client) => {
    expect(normalizeRecordedClient(client)).toBe(client);
    expect(usageApp(client)).toBe(client);
    expect(parseUsageSource(new URLSearchParams({ client, device: "all" }))).toEqual({
      kind: "filtered", filter: { client, device: { kind: "all" } },
    });
    const report = { apps: [{ client, requests: 1, measuredRequests: 1, totalTokens: 1, pricedRequests: 0, unpricedRequests: 1, shareRatio: 1 }] } as Parameters<typeof projectUsageApps>[0];
    expect(projectUsageApps(report, "application/json")).not.toHaveProperty("apps");
  });

  test("Orca stays separate from native Codex and historical unknown requests", () => {
    const context = usageClientLogContext(new Headers({ originator: "orca_desktop" }));
    expect(context).toEqual({ client: "orca" });
    const now = Date.now();
    const base = { timestamp: now, provider: "openai", model: "gpt-test", status: 200, durationMs: 1,
      usageStatus: "reported" as const, usage: { inputTokens: 10, outputTokens: 5 } };
    const filter = { client: "orca", device: { kind: "all" } } as const;
    const facets = createSourceFacetAccumulator(filter, [], { since: now - 1, until: now });
    const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: filter } });
    for (const row of [
      { ...base, requestId: "orca", ...context },
      { ...base, requestId: "native", client: "codex_desktop" },
      { ...base, requestId: "old", client: "unknown", clientName: "orca_desktop" },
    ] as const) {
      const entry = normalizePersistedUsageRow(row)!;
      facets.add(entry);
      accumulator.add(entry);
    }
    expect(facets.snapshot().apps).toMatchObject({ all: 3, orca: 1, codex: 1, unknown: 1 });
    const report = accumulator.summarize("30d", now);
    expect(report.apps).toMatchObject([{ client: "orca", requests: 1, totalTokens: 15 }]);
    expect(projectUsageApps(report, "application/json; ocx-apps=orca")).toHaveProperty("apps", report.apps);
    expect(projectUsageApps(report, "application/json; ocx-apps=goat|t3code")).not.toHaveProperty("apps");
  });

  test("report groups accepted usage by bounded app and preserves legacy absence", () => {
    const now = Date.now();
    const base = { timestamp: now, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 10, usageStatus: "reported" as const, usage: { inputTokens: 10, outputTokens: 5 } };
    const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: { client: "all", device: { kind: "all" } } } });
    accumulator.add({ ...base, requestId: "codex-cli", client: "codex_cli" });
    accumulator.add({ ...base, requestId: "codex-desktop", client: "codex_desktop" });
    accumulator.add({ ...base, requestId: "claude", client: "claude_code" });
    accumulator.add({ ...base, requestId: "legacy", surface: "claude" });
    accumulator.add({ ...base, requestId: "invalid", client: "not-a-client" as never });
    const report = accumulator.summarize("30d", now);
    expect(report.apps.map(row => [row.client, row.requests, row.totalTokens]).sort()).toEqual([
      ["claude_code", 1, 15], ["codex", 2, 30], ["unclassified", 1, 15], ["unknown", 1, 15],
    ]);
    const clone = accumulator.clone();
    clone.add({ ...base, requestId: "grok", client: "grok" });
    expect(clone.summarize("30d", now).apps.find(row => row.client === "grok")?.requests).toBe(1);
    expect(accumulator.summarize("30d", now).apps.some(row => row.client === "grok")).toBe(false);
  });

  test("records OpenViking role markers as separately filterable usage apps", () => {
    const now = Date.now();
    const labels = ["openviking-vlm", "openviking-planner", "vikingbot"] as const;
    const entries = labels.map(originator => ({
      timestamp: now, requestId: originator, provider: "fixture", model: "test",
      status: 200, durationMs: 10, usageStatus: "reported" as const,
      usage: { inputTokens: 10, outputTokens: 5 },
      client: classifyUsageClient(new Headers({ originator, "user-agent": "AsyncOpenAI/Python 2.1.0" })),
    }));
    expect(summarizeUsage(entries, "30d", now).apps.map(row => row.client).sort()).toEqual([...labels].sort());
    for (const client of labels) {
      const source = parseUsageSource(new URLSearchParams({ client, device: "all" }));
      expect(source.kind).toBe("filtered");
      if (source.kind !== "filtered") throw new Error("expected source filter");
      const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: source.filter } });
      for (const entry of entries) accumulator.add(entry);
      expect(accumulator.summarize("30d", now).apps).toMatchObject([{ client, requests: 1, totalTokens: 15 }]);
    }
    expect(classifyUsageClient(new Headers({ originator: "openviking-arbitrary" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "openviking-vlm", "user-agent": "codex_cli_rs/0.154.0" }))).toBe("unknown");
  });

  test("an unrecognized client is named by the first product token of its headers", () => {
    const named = (headers: Record<string, string>) => usageClientName(new Headers(headers));
    expect(named({ "user-agent": "curl/8.7.1" })).toBe("curl");
    expect(named({ "user-agent": "multica-agent-sdk/0.4.2 (node 22)" })).toBe("multica-agent-sdk");
    expect(named({ "user-agent": "claude-cli/2.1.3 (external, sdk-ts, agent-sdk/0.2)" })).toBe("claude-agent-sdk");
    expect(named({ "user-agent": "claude-cli/2.1.3 (external, mystery-entry)" })).toBe("claude-cli-mystery-entry");
    expect(named({ originator: "Some_Tool", "user-agent": "curl/8" })).toBe("some_tool");
    expect(named({ "user-agent": "x".repeat(41) })).toBeUndefined();
    expect(named({ "user-agent": "" })).toBeUndefined();
    expect(named({ "user-agent": `curl/${"9".repeat(1100)}` })).toBeUndefined();
    expect(usageClientLogContext(new Headers({ originator: "codex_cli_rs", "user-agent": "curl/8" }))).toEqual({ client: "codex_cli" });
    expect(usageClientLogContext(new Headers({ "user-agent": "curl/8" }))).toEqual({ client: "unknown", clientName: "curl" });
  });

  test("a credential-shaped header token is never kept as a client name", () => {
    const named = (headers: Record<string, string>) => usageClientName(new Headers(headers));
    const separatorGoogleKey = "AIza" + "SyB-12345_abcd-12345_abcd-12345_abc";
    expect(named({ originator: "sk-proj-example-secret", "user-agent": "mystery/1" })).toBeUndefined();
    expect(named({ originator: "ghp_" + "abcdefghijklmnopqrstuvwxyz012345" })).toBeUndefined();
    expect(named({ originator: separatorGoogleKey, "user-agent": "curl/8" })).toBeUndefined();
    expect(named({ originator: separatorGoogleKey.toLowerCase() })).toBeUndefined();
    expect(named({ "user-agent": "a1b2c3d4e5f6a7b8c9d0/1.0" })).toBeUndefined();
    expect(usageClientLogContext(new Headers({ originator: "sk-proj-example-secret" }))).toEqual({ client: "unknown" });
    expect(usageClientLogContext(new Headers({ originator: separatorGoogleKey }))).toEqual({ client: "unknown" });
    expect(named({ "user-agent": "curl/8.7.1" })).toBe("curl");
    expect(named({ "user-agent": "python-requests/2.32" })).toBe("python-requests");
    expect(named({ "user-agent": "node-fetch-v3/3.3.2" })).toBe("node-fetch-v3");
  });

  test("apps rows name unknown clients and split legacy rows by the wire they used", () => {
    const now = Date.now();
    const base = { timestamp: now, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 10, usageStatus: "reported" as const, usage: { inputTokens: 10, outputTokens: 5 } };
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    accumulator.add({ ...base, requestId: "curl", client: "unknown", clientName: "curl" });
    accumulator.add({ ...base, requestId: "curl-2", client: "unknown", clientName: "curl" });
    accumulator.add({ ...base, requestId: "bare", client: "unknown" });
    accumulator.add({ ...base, requestId: "bad-name", client: "unknown", clientName: "Not A Name" });
    accumulator.add({ ...base, requestId: "codex", client: "codex_cli", clientName: "ignored" });
    accumulator.add({ ...base, requestId: "old-responses", inboundProtocol: "responses" });
    accumulator.add({ ...base, requestId: "old-claude", surface: "claude", inboundProtocol: "messages" });
    accumulator.add({ ...base, requestId: "old-bare" });
    const rows = accumulator.summarize("30d", now).apps.map(row => [row.client, row.name ?? row.legacyWire ?? "", row.requests]);
    expect(rows.sort()).toEqual([
      ["codex", "", 1], ["unclassified", "", 1], ["unclassified", "claude", 1], ["unclassified", "responses", 1],
      ["unknown", "", 2], ["unknown", "curl", 2],
    ]);
  });

  test("named clients past the report budget fold into the plain unknown row", () => {
    const now = Date.now();
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    for (let index = 0; index < MAX_USAGE_APP_NAMES + 5; index++) {
      accumulator.add({ timestamp: now, provider: "openai", model: "gpt-test", status: 200, durationMs: 10,
        usageStatus: "reported", usage: { inputTokens: 100 + index, outputTokens: 1 }, requestId: `r${index}`,
        client: "unknown", clientName: `tool-${index}` });
    }
    const apps = accumulator.summarize("30d", now).apps;
    expect(apps.filter(row => row.name).length).toBe(MAX_USAGE_APP_NAMES);
    expect(apps.find(row => row.client === "unknown" && !row.name)?.requests).toBe(5);
    expect(apps.reduce((sum, row) => sum + row.requests, 0)).toBe(MAX_USAGE_APP_NAMES + 5);
  });

  test("a name the partition already holds keeps its row after the partition fills", () => {
    const now = Date.now();
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    const add = (index: number, requestId: string, inputTokens: number) => accumulator.add({ timestamp: now,
      provider: "openai", model: "gpt-test", status: 200, durationMs: 10, usageStatus: "reported",
      usage: { inputTokens, outputTokens: 1 }, requestId, client: "unknown", clientName: `tool-${index}` });
    for (let index = 0; index < MAX_PARTITION_APP_KEYS; index++) add(index, `fill-${index}`, 1);
    for (let index = 0; index < 50; index++) add(0, `again-${index}`, 1000);
    const row = accumulator.summarize("30d", now).apps.find(app => app.name === "tool-0");
    expect(row).toMatchObject({ requests: 51, totalTokens: 2 + 50 * 1001 });
  });

  test("app totals follow projected combo attempts and inclusive custom bounds", () => {
    const now = Date.now();
    const combo = { timestamp: now, requestId: "combo", provider: "combo", model: "combo", client: "claude_code" as const,
      status: 200, durationMs: 20, usageStatus: "reported" as const, usage: { inputTokens: 150, outputTokens: 15 },
      attempts: [{ ordinal: 1, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 200,
        durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const, usage: { inputTokens: 100, outputTokens: 10 }, totalTokens: 110 },
      { ordinal: 2, provider: "anthropic", model: "claude-sonnet-5", adapter: "anthropic", status: 200,
        durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const, usage: { inputTokens: 50, outputTokens: 5 }, totalTokens: 55 }] };
    const all = summarizeUsage([combo], "30d", now);
    const filtered = projectUsageSummary(all, { model: "gpt-5.5" }, [combo]);
    expect(filtered.apps).toMatchObject([{ client: "claude_code", requests: 1, totalTokens: 110 }]);
    expect(filtered.apps[0]?.estimatedCostUsd).toBe(filtered.summary.estimatedCostUsd);
    const bounded = createUsageSummaryAccumulator({ window: { since: now, until: now } });
    bounded.add(combo);
    bounded.add({ ...combo, requestId: "outside", timestamp: now + 1 });
    expect(bounded.summarize("30d", now).apps[0]?.requests).toBe(1);
  });

  test("filtered combo status reflects retained attempts in summary, app, model and provider", () => {
    const now = Date.now();
    const good = { ordinal: 1, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 200,
      durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const, usage: { inputTokens: 100, outputTokens: 10 }, totalTokens: 110 };
    const missing = { ordinal: 2, provider: "anthropic", model: "claude-test", adapter: "anthropic", status: 200,
      durationMs: 10, sendCount: 1, recoveryKinds: [], usageStatus: "unreported" as const };
    const unsent = { ordinal: 3, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 503,
      durationMs: 1, sendCount: 0, recoveryKinds: [], usageStatus: "unsupported" as const };
    const combo = { timestamp: now, requestId: "mixed-status", provider: "combo", model: "combo", client: "codex_cli" as const,
      status: 200, durationMs: 20, usageStatus: "unreported" as const, attempts: [good, missing, unsent] };
    for (const mode of ["exact", "row-unique"] as const) {
      for (const [filter, measured] of [[{ model: "gpt-5.5" }, 1], [{ provider: "anthropic" }, 0]] as const) {
        const accumulator = createUsageSummaryAccumulator({ mode, filter });
        accumulator.add(combo);
        const result = accumulator.summarize("30d", now);
        expect(result.apps[0]?.measuredRequests).toBe(measured);
        expect(result.summary.measuredRequests).toBe(measured);
        expect(result.models[0]?.measuredRequests).toBe(measured);
        expect(result.providers[0]?.measuredRequests).toBe(measured);
      }
      const all = createUsageSummaryAccumulator({ mode, filter: { sourceFilter: { client: "all", device: { kind: "all" } } } });
      all.add(combo);
      expect(all.summarize("30d", now).apps[0]?.measuredRequests).toBe(0);
      const allRetained = createUsageSummaryAccumulator({ mode, filter: { sourceFilter: { client: "all", device: { kind: "all" } } } });
      allRetained.add({ ...combo, requestId: "reported-and-unsent", usageStatus: "reported", attempts: [good, unsent] });
      const retained = allRetained.summarize("30d", now);
      expect(retained.apps[0]?.measuredRequests).toBe(1);
      expect(retained.models[0]?.measuredRequests).toBe(1);
      expect(retained.providers[0]?.measuredRequests).toBe(1);
    }
  });

  test("filtered status follows the request-log rules for mixed and unsent attempts", () => {
    const now = Date.now();
    const base = { ordinal: 1, provider: "openai", model: "gpt-5.5", adapter: "openai-responses", status: 200,
      durationMs: 1, sendCount: 1, recoveryKinds: [] };
    const reported = { ...base, usageStatus: "reported" as const, usage: { inputTokens: 10, outputTokens: 5 } };
    const estimated = { ...base, usageStatus: "estimated" as const, usage: { inputTokens: 10, outputTokens: 5, estimated: true } };
    const unsupported = { ...base, usageStatus: "unsupported" as const };
    const unreported = { ...base, usageStatus: "unreported" as const };
    const unsent = { ...unsupported, sendCount: 0 };
    for (const attempts of [[reported], [estimated], [unsupported], [unreported], [reported, estimated], [reported, unreported], [unsupported, unsent], [unsent]]) {
      const expected = aggregateAttemptUsage(attempts).status;
      const removed = { ...unreported, provider: "anthropic", model: "other" };
      const accumulator = createUsageSummaryAccumulator({ filter: { provider: "openai" } });
      accumulator.add({ timestamp: now, requestId: "mixed", provider: "combo", model: "combo", client: "codex_cli",
        status: 200, durationMs: 1, usageStatus: "unreported", attempts: [...attempts, removed] });
      const result = accumulator.summarize("30d", now);
      const measured = expected === "reported" || expected === "estimated" ? 1 : 0;
      expect(result.summary[`${expected}Requests`]).toBe(1);
      expect(result.apps[0]?.measuredRequests).toBe(measured);
      // Model and provider rows count attempt coverage (#9907): one measured attempt meters the row.
      const attemptMeasured = attempts.some(attempt => attempt.usageStatus === "reported" || attempt.usageStatus === "estimated") ? 1 : 0;
      expect(result.models[0]?.measuredRequests).toBe(attemptMeasured);
      expect(result.providers[0]?.measuredRequests).toBe(attemptMeasured);
    }
  });

  test("app totals respect source, device and range in both modes and count missing prices", () => {
    const now = Date.now();
    const base = { provider: "fixture", model: "unpriced", status: 200, durationMs: 1,
      usageStatus: "unreported" as const, client: "grok" as const, apiKeyId: "A" };
    for (const mode of ["exact", "row-unique"] as const) {
      const accumulator = createUsageSummaryAccumulator({ mode, filter: { sourceFilter: { client: "all", device: { kind: "key", id: "A" } } } });
      const before = accumulator.estimatedBytes;
      accumulator.add({ ...base, timestamp: now, requestId: "in" });
      accumulator.add({ ...base, timestamp: now - 10 * 86400_000, requestId: "old" });
      accumulator.add({ ...base, timestamp: now, requestId: "wrong-key", apiKeyId: "B" });
      expect(accumulator.estimatedBytes).toBeGreaterThan(before);
      expect(accumulator.summarize("7d", now).apps).toMatchObject([{ client: "grok", requests: 1, unpricedRequests: 1 }]);
      expect(accumulator.summarize("7d", now).apps[0]).not.toHaveProperty("estimatedCostUsd");
      expect(accumulator.summarize("30d", now).apps[0]?.requests).toBe(2);
    }
  });

  test("app totals follow local calendar partitions across a daylight-saving transition", () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const start = new Date(2026, 2, 7, 23, 59).getTime();
      const end = new Date(2026, 2, 9, 0, 0).getTime();
      const accumulator = createUsageSummaryAccumulator({ window: { since: start, until: end } });
      const base = { provider: "fixture", model: "model", status: 200, durationMs: 1, usageStatus: "unreported" as const };
      accumulator.add({ ...base, timestamp: start, requestId: "before", client: "codex_cli" });
      accumulator.add({ ...base, timestamp: end, requestId: "after", client: "grok" });
      expect(accumulator.summarize("30d", end).apps.map(row => [row.client, row.requests])).toEqual([["codex", 1], ["grok", 1]]);
    } finally {
      if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
    }
  });
  test("classifies supported clients from bounded request headers", () => {
    expect(classifyUsageClient(new Headers({ originator: "codex_cli_rs" }))).toBe("codex_cli");
    expect(classifyUsageClient(new Headers({ originator: "codex-tui" }))).toBe("codex_cli");
    expect(classifyUsageClient(new Headers({ originator: "Codex Desktop" }))).toBe("codex_desktop");
    expect(classifyUsageClient(new Headers({ originator: "codex_desktop", "user-agent": "codex_cli_rs/0.154.0" }))).toBe("codex_desktop");
    expect(classifyUsageClient(new Headers({ "user-agent": "codex_cli_rs/0.154.0" }))).toBe("codex_cli");
    expect(classifyUsageClient(new Headers({ originator: "codex_vscode" }))).toBe("codex_ide");
    expect(classifyUsageClient(new Headers({ "user-agent": "claude-code/2.1.207" }))).toBe("claude_code");
    expect(classifyUsageClient(new Headers({ "user-agent": "claude-cli/2.1.282 (external, cli)" }))).toBe("claude_code");
    expect(classifyUsageClient(new Headers({ "user-agent": "claude-cli/2.1.282 (external, claude-desktop)" }))).toBe("claude_desktop");
    expect(classifyUsageClient(new Headers({ originator: "hermes", "user-agent": "OpenAI/Python 2.0" }))).toBe("hermes");
    expect(classifyUsageClient(new Headers({ "user-agent": "HermesAgent/1.2.3" }))).toBe("hermes");
    expect(classifyUsageClient(new Headers({ originator: "opencode" }))).toBe("opencode");
    expect(classifyUsageClient(new Headers({ "user-agent": "opencode/1.2.3 runtime/bun" }))).toBe("opencode");
    expect(classifyUsageClient(new Headers({ "user-agent": "antigravity/hub/2.15.3 (aidev_client; os_type=windows)" }))).toBe("antigravity");
    expect(classifyUsageClient(new Headers({ "user-agent": "google-genai-sdk/1.30.0 gl-node/v22.11.0" }))).toBe("agy");
  });

  test("every request-log context records the unknown client's product name", () => {
    // `client: classifyUsageClient(...)` drops the name an unknown client sent; an inbound route
    // that lands on another branch (Gemini, Ollama, ...) has to spread usageClientLogContext instead.
    const offenders = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: repoRoot() })]
      .filter((file) => /\bclient:\s*classifyUsageClient\(/.test(readFileSync(repoPath(file), "utf8")));
    expect(offenders).toEqual([]);
  });

  test("Antigravity clients are named rows in the apps report, not unknown", () => {
    const now = Date.now();
    const base = { timestamp: now, provider: "google-antigravity", model: "gemini-test", status: 200,
      durationMs: 10, usageStatus: "reported" as const, usage: { inputTokens: 10, outputTokens: 5 } };
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    for (const [ua, client] of [["antigravity/hub/2.15.3 (aidev_client; os_type=windows)", "antigravity"], ["google-genai-sdk/1.30.0 gl-node/v22.11.0", "agy"]] as const) {
      const context = usageClientLogContext(new Headers({ "user-agent": ua }));
      expect(context).toEqual({ client });
      expect(usageAppIdentity(context)).toEqual({ client });
      accumulator.add({ ...base, requestId: client, ...context });
    }
    expect(accumulator.summarize("30d", now).apps.map(row => [row.client, row.name ?? "", row.requests]).sort())
      .toEqual([["agy", "", 1], ["antigravity", "", 1]]);
    const facets = new URLSearchParams({ client: "agy", device: "all" });
    expect(parseUsageSource(facets)).toEqual({ kind: "filtered", filter: { client: "agy", device: { kind: "all" } } });
    // The product-name capture still names a near miss instead of misclassifying it.
    expect(usageClientLogContext(new Headers({ "user-agent": "antigravity-tools/4.1" }))).toEqual({ client: "unknown", clientName: "antigravity-tools" });
    expect(classifyUsageClient(new Headers({ "user-agent": "antigravity/hub/" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "codex_cli_rs", "user-agent": "google-genai-sdk/1.30.0" }))).toBe("unknown");
    // The GenAI SDK prefix alone does not make a self-named caller agy.
    expect(usageClientLogContext(new Headers({ originator: "my-agent", "user-agent": "google-genai-sdk/1.30.0 gl-node/v22.11.0" })))
      .toEqual({ client: "unknown", clientName: "my-agent" });
  });

  test("does not infer an app from unknown, malformed, conflicting or oversized headers", () => {
    expect(classifyUsageClient(new Headers())).toBe("unknown");
    expect(classifyUsageClient(new Headers({ "user-agent": "claude-code/" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ "user-agent": "claude-cli/2.1.282 (external, arbitrary-token)" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "codex_cli_rs", "user-agent": "claude-code/1.0" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "codex_cli_rs", "user-agent": "opencode/1.2.3" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "opencode", "user-agent": "HermesAgent/1.2.3" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ "user-agent": "HermesAgent/" }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ originator: "x".repeat(1025) }))).toBe("unknown");
    expect(classifyUsageClient(new Headers({ "user-agent": "private-header-marker" }))).toBe("unknown");
  });

  test("Hermes attribution survives ledger normalization and is independently filterable", () => {
    const now = Date.now();
    const row = { timestamp: now, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 1, usageStatus: "unreported" as const };
    const client = classifyUsageClient(new Headers({ originator: "hermes", "user-agent": "OpenAI/Python 2.0" }));
    const entry = normalizePersistedUsageRow({ ...row, requestId: "hermes-fixture", client });
    expect(entry?.client).toBe("hermes");
    expect(requestLogEntryFromPersistedUsage(entry!)?.client).toBe("hermes");

    const parsed = parseUsageSource(new URLSearchParams("client=hermes&device=all"));
    if (parsed.kind !== "filtered") throw new Error("Hermes must be an accepted usage source");
    const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: parsed.filter } });
    accumulator.add(entry!);
    accumulator.add({ ...row, requestId: "opencode-fixture", client: "opencode" });
    const report = accumulator.summarize("30d", now);
    expect(report.summary.requests).toBe(1);
    expect(report.apps).toMatchObject([{ client: "hermes", requests: 1 }]);
  });

  test("preserves missing old attribution while bounding present persisted values", () => {
    expect(normalizeRecordedClient(undefined)).toBeUndefined();
    expect(normalizeRecordedClient("codex_cli")).toBe("codex_cli");
    expect(normalizeRecordedClient("unknown")).toBe("unknown");
    expect(normalizeRecordedClient("private-header-marker")).toBe("unknown");
    expect(normalizeRecordedClient(null)).toBe("unknown");
  });

  test("ledger normalization distinguishes legacy rows from new and invalid client values", () => {
    const base = { requestId: "fixture", timestamp: 1, provider: "openai", model: "gpt-test",
      status: 200, durationMs: 1, usageStatus: "unreported" };
    expect(normalizePersistedUsageRow(base)).not.toHaveProperty("client");
    expect(normalizePersistedUsageRow({ ...base, client: "codex_cli" })).toHaveProperty("client", "codex_cli");
    expect(normalizePersistedUsageRow({ ...base, client: "private-header-marker" })).toHaveProperty("client", "unknown");
  });

  test("live, disk and rehydrated logs retain only closed client labels", () => {
    const previous = process.env.OPENCODEX_HOME;
    const testDir = mkdtempSync(join(tmpdir(), "ocx-client-attribution-"));
    process.env.OPENCODEX_HOME = testDir;
    clearRequestLogsForTests();
    try {
      const raw = Object.assign(log({ requestId: "invalid-client" }), { client: "private-header-marker", clientName: "invalid\nname" });
      addRequestLog(raw as unknown as RequestLogEntry);
      const finalized: RequestLogEntry[] = [];
      addFinalRequestLog("valid-client", 1, { model: "gpt-test", provider: "openai", client: "codex_cli" },
        200, { closeReason: "non_stream" }, row => finalized.push(row));
      expect(getRequestLogEntries()[0]?.client).toBe("unknown");
      expect(readUsageEntries()[0]?.client).toBe("unknown");
      expect(requestLogEntryFromPersistedUsage(readUsageEntries()[0]!)?.client).toBe("unknown");
      expect(finalized[0]?.client).toBe("codex_cli");
      expect(readFileSync(usageLogPath(), "utf8")).not.toContain("private-header-marker");
      // The exported ingress drops an invalid name from the retained row as the disk row does.
      expect(getRequestLogEntries().find(row => row.requestId === "invalid-client")).not.toHaveProperty("clientName");
      expect(readUsageEntries().find(row => row.requestId === "invalid-client")).not.toHaveProperty("clientName");
    } finally {
      clearRequestLogsForTests();
      resetUsageReadCacheForTests();
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(testDir);
    }
  });

  test("app and device selections intersect and retain a range-aware legacy count", () => {
    const now = Date.now();
    const base = { timestamp: now, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 10, usageStatus: "unreported" as const };
    const rows = [
      { ...base, requestId: "legacy-now" },
      { ...base, requestId: "legacy-old", timestamp: now - 10 * 86400_000 },
      { ...base, requestId: "codex", client: "codex_cli" as const, apiKeyId: "Key-A" },
      { ...base, requestId: "unclassified", client: "unknown" as const },
      { ...base, requestId: "claude", client: "claude_code" as const },
    ];
    const accumulator = createUsageSummaryAccumulator({ filter: {
      sourceFilter: { client: "codex", device: { kind: "no-key" } },
    } });
    for (const row of rows) accumulator.add(row);
    const week = accumulator.summarize("7d", now);
    expect(week.summary.requests).toBe(1);
    expect(week.legacyUnclassifiedRequests).toBe(1);
    expect(accumulator.summarize("30d", now).legacyUnclassifiedRequests).toBe(2);
    const clone = accumulator.clone();
    clone.add({ ...base, requestId: "legacy-appended" });
    expect(clone.summarize("7d", now).legacyUnclassifiedRequests).toBe(2);
    expect(accumulator.summarize("7d", now).legacyUnclassifiedRequests).toBe(1);

    const keyed = createUsageSummaryAccumulator({ filter: {
      sourceFilter: { client: "codex", device: { kind: "key", id: "Key-A" } },
    } });
    for (const row of rows) keyed.add(row);
    expect(keyed.summarize("7d", now).summary.requests).toBe(1);
    const wrongCase = createUsageSummaryAccumulator({ filter: {
      sourceFilter: { client: "codex", device: { kind: "key", id: "key-a" } },
    } });
    for (const row of rows) wrongCase.add(row);
    expect(wrongCase.summarize("7d", now).summary.requests).toBe(0);
  });

  test("custom windows and caller mutation do not change the captured source filter", () => {
    const now = Date.now();
    const filter = { client: "codex" as const, device: { kind: "no-key" as const } };
    const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: filter }, window: { since: now - 500, until: now } });
    const base = { timestamp: now - 250, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 10, usageStatus: "unreported" as const };
    Object.assign(filter.device, { kind: "all" });
    accumulator.add({ ...base, requestId: "inside" });
    accumulator.add({ ...base, requestId: "outside", timestamp: now - 1000 });
    accumulator.add({ ...base, requestId: "keyed", client: "codex_cli", apiKeyId: "key" });
    const report = accumulator.summarize("30d", now);
    expect(report.summary.requests).toBe(1);
    expect(report.legacyUnclassifiedRequests).toBe(1);
    expect(report.sourceFilter).toEqual({ client: "codex", device: { kind: "no-key" } });
    Object.assign(report.sourceFilter!.device, { kind: "all" });
    accumulator.add({ ...base, requestId: "another-key", client: "codex_cli", apiKeyId: "key" });
    expect(accumulator.summarize("30d", now).summary.requests).toBe(1);
  });

  test("source-filtered snapshot bounds do not reveal unmatched rows", () => {
    const now = Date.now();
    const base = { provider: "openai", model: "gpt-test", status: 200, durationMs: 1, usageStatus: "unreported" as const };
    const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: {
      client: "codex", device: { kind: "key", id: "Key-A" },
    } } });
    accumulator.add({ ...base, requestId: "other-old", timestamp: now - 100_000, client: "codex_cli", apiKeyId: "Key-B" });
    expect(accumulator.snapshotWindow).toEqual({ start: null, end: null });
    accumulator.add({ ...base, requestId: "own", timestamp: now, client: "codex_cli", apiKeyId: "Key-A" });
    accumulator.add({ ...base, requestId: "other-new", timestamp: now + 100_000, client: "codex_cli", apiKeyId: "Key-B" });
    expect(accumulator.snapshotWindow).toEqual({ start: now, end: now });
    expect(accumulator.clone().snapshotWindow).toEqual({ start: now, end: now });
  });

  test("all apps includes unknown rows without classifying old Claude rows as Codex", () => {
    const now = Date.now();
    const base = { timestamp: now, provider: "mock", model: "gpt-test", status: 200,
      durationMs: 10, usageStatus: "unreported" as const };
    const rows = [{ ...base, requestId: "old-codex" },
      { ...base, requestId: "old-claude", surface: "claude" as const },
      { ...base, requestId: "new-unknown", client: "unknown" as const }];
    for (const [client, expected] of [["all", 3], ["codex", 1], ["unknown", 2]] as const) {
      const accumulator = createUsageSummaryAccumulator({ filter: { sourceFilter: { client, device: { kind: "all" } } } });
      for (const row of rows) accumulator.add(row);
      expect(accumulator.summarize("7d", now).summary.requests).toBe(expected);
    }
  });

  test("source query parser rejects conflicting, duplicate and incomplete dimensions", () => {
    expect(parseUsageSource(new URLSearchParams("apiKeyId=legacy-key"))).toEqual({ kind: "legacy" });
    expect(parseUsageSource(new URLSearchParams("client=codex&device=key&apiKeyId=Key-A"))).toEqual({
      kind: "filtered", filter: { client: "codex", device: { kind: "key", id: "Key-A" } },
    });
    for (const query of ["client=codex", "device=all", "client=bad&device=all", "client=codex&device=key",
      "client=codex&device=key&apiKeyId=%20key", "client=codex&device=all&apiKeyId=key",
      "client=codex&device=all&surface=claude", "client=codex&device=all&surface=all&surface=all",
      "client=codex&device=all&failures=1", "client=codex&device=all&jev=1"]) {
      expect(parseUsageSource(new URLSearchParams(query))).toEqual({ kind: "invalid" });
    }
  });

  test("unconfigured keys use an immutable full configured-key snapshot", () => {
    const now = Date.now();
    const configuredApiKeyIds = ["active", "ordinary"];
    const accumulator = createUsageSummaryAccumulator({ filter: {
      sourceFilter: { client: "all", device: { kind: "unconfigured" } }, configuredApiKeyIds,
    } });
    configuredApiKeyIds.push("former");
    const base = { timestamp: now, provider: "openai", model: "gpt-test", status: 200,
      durationMs: 1, usageStatus: "unreported" as const };
    accumulator.add({ ...base, requestId: "former", admissionKind: "configured", apiKeyId: "former" });
    accumulator.add({ ...base, requestId: "active", admissionKind: "configured", apiKeyId: "active" });
    accumulator.add({ ...base, requestId: "ordinary", admissionKind: "configured", apiKeyId: "ordinary" });
    accumulator.add({ ...base, requestId: "legacy", apiKeyId: "legacy" });
    accumulator.add({ ...base, requestId: "local", admissionKind: "loopback" });
    expect(accumulator.summarize("30d", now).summary.requests).toBe(1);
    expect(accumulator.clone().summarize("30d", now).summary.requests).toBe(1);
    expect(parseUsageSource(new URLSearchParams("client=all&device=unconfigured"))).toEqual({
      kind: "filtered", filter: { client: "all", device: { kind: "unconfigured" } },
    });
  });

  test("unconfigured key snapshots reject excessive identities without truncating them", () => {
    const sourceFilter = { client: "all" as const, device: { kind: "unconfigured" as const } };
    expect(() => createUsageSummaryAccumulator({ filter: { sourceFilter, configuredApiKeyIds: ["x".repeat(257)] } })).toThrow();
    expect(() => createUsageSummaryAccumulator({ filter: { sourceFilter, configuredApiKeyIds: Array.from({ length: 1025 }, (_, i) => `id-${i}`) } })).toThrow();
    const ids = Array.from({ length: 257 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(253)}`);
    const allowed = createUsageSummaryAccumulator({ filter: { sourceFilter, configuredApiKeyIds: ids.slice(0, 256) } });
    expect(allowed.estimatedBytes).toBeGreaterThan(256 * 256 * 2);
    expect(() => createUsageSummaryAccumulator({ filter: { sourceFilter, configuredApiKeyIds: ids } })).toThrow();
  });

  test("source facets count matching rows in both dimensions without retaining arbitrary key IDs", () => {
    const now = Date.now();
    const filter = { client: "codex" as const, device: { kind: "all" as const } };
    const facets = createSourceFacetAccumulator(filter, ["active"], { since: now - 1000, until: now });
    const base = { timestamp: now - 1, provider: "openai", model: "test", status: 200,
      durationMs: 1, usageStatus: "unreported" as const };
    facets.add({ ...base, requestId: "legacy" });
    facets.add({ ...base, requestId: "active", client: "codex_cli", admissionKind: "configured", apiKeyId: "active" });
    facets.add({ ...base, requestId: "former", client: "codex_desktop", admissionKind: "configured", apiKeyId: "former" });
    facets.add({ ...base, requestId: "claude", client: "claude_code", admissionKind: "configured", apiKeyId: "active" });
    facets.add({ ...base, requestId: "future", timestamp: now + 1, client: "codex_cli" });
    const result = facets.snapshot();
    expect(result.apps.all).toBe(4);
    expect(result.apps.codex).toBe(3);
    expect(result.apps.claude_code).toBe(1);
    expect(result.devices).toEqual([
      { device: { kind: "all" }, requests: 3 }, { device: { kind: "no-key" }, requests: 1 },
      { device: { kind: "key", id: "active" }, requests: 1 }, { device: { kind: "unconfigured" }, requests: 1 },
    ]);
    expect(result.legacyUnclassifiedRequests).toBe(1);
    expect(JSON.stringify(result)).not.toContain("former");
    const claudeSelected = createSourceFacetAccumulator({ client: "claude_code", device: { kind: "all" } }, ["active"], { since: now - 1000, until: now });
    claudeSelected.add({ ...base, requestId: "legacy" });
    expect(claudeSelected.snapshot().legacyUnclassifiedRequests).toBe(1);
  });

  test("an unselectable configured key does not hide other devices or become unconfigured", () => {
    const now = Date.now();
    const facets = createSourceFacetAccumulator({ client: "all", device: { kind: "all" } }, ["valid", "odd "], { since: now - 1, until: now });
    const base = { timestamp: now, provider: "openai", model: "test", status: 200, durationMs: 1,
      usageStatus: "unreported" as const, admissionKind: "configured" as const };
    facets.add({ ...base, requestId: "good", apiKeyId: "valid" });
    facets.add({ ...base, requestId: "odd", apiKeyId: "odd " });
    const result = facets.snapshot();
    expect(result.unavailableConfiguredKeys).toBe(1);
    expect(result.devices).toContainEqual({ device: { kind: "key", id: "valid" }, requests: 1 });
    expect(result.devices).toContainEqual({ device: { kind: "unconfigured" }, requests: 0 });
    expect(result.devices.some(row => row.device.kind === "key" && row.device.id === "odd ")).toBe(false);
    expect(result.apps.all).toBe(2);
  });
});
