import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCESS_REMOTE_CAPABILITIES } from "../../src/cli/capabilities-access-remote";
import { OBSERVE_SYSTEM_CAPABILITIES } from "../../src/cli/capabilities-observe-system";
import { CAPABILITIES as BASE } from "../../src/cli/capabilities-base";
import { handleAccessCommand } from "../../src/cli/access";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { repoPath } from "../helpers/repo-root";

const envKeys = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CODEX_HOME", "OPENCODEX_ADMIN_AUTH_TOKEN"] as const;
let savedEnv: Array<string | undefined>;
let home: string;
let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  savedEnv = envKeys.map(key => process.env[key]);
  home = mkdtempSync(join(tmpdir(), "ocx-capability-access-"));
  for (const key of envKeys) process.env[key] = home;
  delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  output.mockRestore(); errors.mockRestore();
  envKeys.forEach((key, index) => {
    const value = savedEnv[index];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  rmSync(home, { recursive: true, force: true });
});
function capability(key: string) {
  const value = ACCESS_REMOTE_CAPABILITIES.find(row => row.command.join(" ") === key);
  if (!value) throw new Error(`Missing capability: ${key}`);
  return value;
}
function transport(payload: unknown = {}) {
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  const deps: RuntimeApiDeps = {
    baseUrl: "http://capability.invalid",
    fetchImpl: async (input, init) => {
      expect(new Headers(init?.headers).has("X-OpenCodex-API-Key")).toBe(false);
      requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json(payload);
    },
  };
  return { deps, requests };
}

describe("access capability workflows preserve consent and handler grammar", () => {
  test("published key listing requires the explicit action before JSON", async () => {
    expect(capability("access key").usage).toBe("ocx access key list [--json]");
    const io = transport({ keys: [] });
    expect(await handleAccessCommand(["key", "--json"], io.deps)).toBe(2);
    expect(io.requests).toEqual([]);
    expect(await handleAccessCommand(["key", "list", "--json"], io.deps)).toBe(0);
    expect(io.requests).toHaveLength(1);
  });
  test("masked list and get use one real list endpoint, with ID/name resolution", async () => {
    const row = { id: "fixture-id", name: "Fixture", prefix: "masked", allowedProviders: ["fixture"] };
    const io = transport({ keys: [row] });
    for (const key of ["access key list", "access key get"]) {
      expect(capability(key).routes).toEqual([{ method: "GET", path: "/api/keys" }]);
      expect(capability(key).mutates).toBe(false);
    }
    expect(await handleAccessCommand(["key", "list", "--json"], io.deps)).toBe(0);
    expect(await handleAccessCommand(["key", "get", "FIXTURE", "--json"], io.deps)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[1]![0]))).toEqual(row);
    expect(io.requests).toEqual([
      { method: "GET", path: "/api/keys", body: null },
      { method: "GET", path: "/api/keys", body: null },
    ]);
  });
  test("key list prints each key's status so disabled and expired keys stand out", async () => {
    const io = transport({ keys: [
      { id: "live-id", name: "live", status: "active", prefix: "p" },
      { id: "off-id", name: "off", status: "disabled", prefix: "p" },
      { id: "old-id", name: "old", status: "expired", prefix: "p" },
      { id: "legacy-id", name: "legacy", prefix: "p" },
    ] });
    expect(await handleAccessCommand(["key", "list"], io.deps)).toBe(0);
    const lines = output.mock.calls.map(call => String(call[0])).join("\n").split("\n");
    expect(lines[0]).toMatch(/^ID\s+NAME\s+STATUS\s+PREFIX/);
    const statusOf = (id: string) => lines.find(line => line.startsWith(id + " "))?.split(/\s+/)[2];
    expect([statusOf("live-id"), statusOf("off-id"), statusOf("old-id"), statusOf("legacy-id")])
      .toEqual(["active", "disabled", "expired", "-"]);
  });
  test("key get prints every budget with its provider, model, reset and unpriced requests", async () => {
    const resetsAt = "2027-01-01T00:00:00.000Z";
    const io = transport({ keys: [{ id: "fixture-id", name: "Fixture", status: "active", expiresAt: "2027-06-01T00:00:00.000Z", budgets: [
      { id: "b1", metric: "usd", limit: 5, period: "month", provider: "p", model: "m", used: 1.5, unpricedRequests: 3, resetsAt, exhausted: false },
      { id: "b2", metric: "tokens", limit: 1000, period: "day", model: "p/m", used: 1000, unpricedRequests: 2, resetsAt, exhausted: true },
      { id: "b3", metric: "requests", limit: 10, period: "total", used: 4, unpricedRequests: 0, resetsAt: null, exhausted: false },
      { id: "b4", metric: "usd", limit: 20, period: "month", used: 0, unpricedRequests: 0, resetsAt, exhausted: false, unavailable: "storage" },
      { id: "b5", metric: "requests", limit: 10, period: "day", used: 0, unpricedRequests: 0, resetsAt, exhausted: false, unavailable: "importing" },
      { id: "b6", metric: "tokens", limit: 5000, period: "month", provider: "openai", used: 200, unpricedRequests: 0, resetsAt, exhausted: false, ambiguous: 1200 },
    ] }] });
    expect(await handleAccessCommand(["key", "get", "Fixture"], io.deps)).toBe(0);
    const budgetLines = output.mock.calls.map(call => String(call[0])).join("\n").split("\n")
      .filter(line => line.trimStart().startsWith("budget:"))
      .map(line => line.replace(/^\s*budget:\s+/, ""));
    expect(budgetLines).toEqual([
      "usd $1.50 / $5.00 per month on provider p, model m, resets " + resetsAt + ", 3 unpriced requests counted as $0",
      "tokens 1,000 / 1,000 per day on model p/m, resets " + resetsAt + " (exhausted)",
      "requests 4 / 10 per total on all models",
      // Unreadable storage reports a zero that measures nothing, so the line says so instead.
      "usd unavailable / $20.00 per month on all models, resets " + resetsAt + " (storage unreadable: requests it covers are refused)",
      // So does a history import still counting earlier usage, which ends on its own.
      "requests unavailable / 10 per day on all models, resets " + resetsAt + " (counting earlier usage: requests it covers are refused for now)",
      "tokens 200 / 5,000 per month on provider openai, resets " + resetsAt + ", 1,200 of earlier usage not counted (logged provider is ambiguous)",
    ]);
  });
  test("scope set replaces named dimensions and preserves repeatable values", async () => {
    const io = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
    const leaf = capability("access key set");
    expect(leaf.routes).toEqual([{ method: "GET", path: "/api/keys" }, { method: "PATCH", path: "/api/keys" }]);
    expect(leaf.flags.map(flag => flag.name)).toEqual([
      "--allow-provider", "--allow-model", "--clear", "--disable", "--enable", "--expires", "--budget", "--clear-budgets",
      "--accept-missing-usage", "--json",
    ]);
    expect(await handleAccessCommand(["key", "set", "Fixture", "--clear", "--allow-provider", "p1", "--allow-provider", "p2", "--json"], io.deps)).toBe(0);
    expect(io.requests).toEqual([
      { method: "GET", path: "/api/keys", body: null },
      { method: "PATCH", path: "/api/keys", body: { id: "fixture-id", allowedProviders: ["p1", "p2"], allowedModels: null } },
    ]);
  });
  test("lifecycle and budget options become one PATCH without touching the scope", async () => {
    const io = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
    expect(await handleAccessCommand([
      "key", "set", "Fixture", "--disable", "--expires", "never",
      "--budget", "usd:20/month", "--budget", "tokens:500000/day@p/model", "--budget", "requests:10/week@provider=p", "--json",
    ], io.deps)).toBe(0);
    expect(io.requests[1]).toEqual({ method: "PATCH", path: "/api/keys", body: {
      id: "fixture-id",
      disabled: true,
      expiresAt: null,
      budgets: [
        { metric: "usd", limit: 20, period: "month" },
        { metric: "tokens", limit: 500000, period: "day", model: "p/model" },
        { metric: "requests", limit: 10, period: "week", provider: "p" },
      ],
    } });
    const refused = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
    expect(await handleAccessCommand(["key", "set", "Fixture", "--budget", "euros:5/month", "--json"], refused.deps)).toBe(2);
    expect(refused.requests).toEqual([]);
  });
  test("accept-missing-usage alone is one PATCH accepting the key's unrecovered usage", async () => {
    const io = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
    expect(await handleAccessCommand(["key", "set", "Fixture", "--accept-missing-usage", "--json"], io.deps)).toBe(0);
    expect(io.requests[1]).toEqual({ method: "PATCH", path: "/api/keys", body: { id: "fixture-id", acceptMissingBudgetUsage: true } });
  });
  test("enable, an expiry instant and clear-budgets reach the PATCH as sent", async () => {
    const io = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
    expect(await handleAccessCommand([
      "key", "set", "Fixture", "--enable", "--expires", "2027-01-31T00:00:00+01:00", "--clear-budgets", "--json",
    ], io.deps)).toBe(0);
    // The server parses and normalizes the instant; the CLI passes it through untouched.
    expect(io.requests[1]).toEqual({ method: "PATCH", path: "/api/keys", body: {
      id: "fixture-id", disabled: false, expiresAt: "2027-01-31T00:00:00+01:00", budgets: null,
    } });
  });
  test("contradictory lifecycle or budget options refuse before any request", async () => {
    for (const flags of [["--disable", "--enable"], ["--budget", "usd:5/day", "--clear-budgets"]]) {
      const io = transport({ keys: [{ id: "fixture-id", name: "Fixture" }] });
      expect(await handleAccessCommand(["key", "set", "Fixture", ...flags, "--json"], io.deps)).toBe(2);
      expect(io.requests).toEqual([]);
    }
  });
  test("ambiguous key name refuses without changing either key", async () => {
    const io = transport({ keys: [{ id: "one", name: "same" }, { id: "two", name: "same" }] });
    expect(capability("access key set").mutates).toBe(true);
    expect(await handleAccessCommand(["key", "set", "same", "--allow-model", "p/model", "--json"], io.deps)).toBe(2);
    expect(io.requests).toEqual([{ method: "GET", path: "/api/keys", body: null }]);
  });
  test("endpoints is a filtered envelope, models is the public data-plane catalog", async () => {
    const io = transport({ baseUrl: "http://fixture.invalid", responsesEndpoint: "http://fixture.invalid/v1/responses", keys: [], audio: { enabled: false } });
    expect(capability("access endpoints").json).toBe("envelope");
    expect(await handleAccessCommand(["endpoints", "--json"], io.deps)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]![0]))).toEqual({ baseUrl: "http://fixture.invalid", responsesEndpoint: "http://fixture.invalid/v1/responses" });
    expect(capability("access models").routes).toEqual([]);
    expect(await handleAccessCommand(["models", "--json"], io.deps)).toBe(0);
    expect(io.requests).toEqual([{ method: "GET", path: "/api/keys", body: null }, { method: "GET", path: "/v1/models", body: null }]);
  });
  test.each(["commit", "abort"])("rotation %s requires both IDs before transport", async operation => {
    const leaf = capability("access key rotate " + operation);
    expect(leaf.usage).toBe("ocx access key rotate " + operation + " <id> <rotation-id> [--json]");
    expect(leaf.routes).toEqual([{ method: operation === "commit" ? "POST" : "DELETE", path: operation === "commit" ? "/api/keys/rotate/commit" : "/api/keys/rotate" }]);
    const io = transport();
    expect(await handleAccessCommand(["key", "rotate", operation, "fixture-id", "--json"], io.deps)).toBe(2);
    expect(io.requests).toEqual([]);
    // Source proof for destructive completion; never complete a real or fake rotation here.
    const source = readFileSync(repoPath("src/cli/access.ts"), "utf8");
    expect(source).toContain('body: JSON.stringify({ id, rotationId })');
    expect(source).toContain('method: operation === "commit" ? "POST" : "DELETE"');
  });
  test("revocation requires explicit confirmation before transport", async () => {
    expect(capability("access key remove").flags.find(flag => flag.name === "--yes")?.required).toBe(true);
    const io = transport();
    expect(await handleAccessCommand(["key", "remove", "fixture-id", "--json"], io.deps)).toBe(2);
    expect(io.requests).toEqual([]);
  });
  test.each([
    ["chat", "/v1/chat/completions", { model: "fixture/model", messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16, stream: false }],
    ["responses", "/v1/responses", { model: "fixture/model", input: "Reply with OK.", max_output_tokens: 16 }],
    ["messages", "/v1/messages", { model: "fixture/model", messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16 }],
  ] as const)("inference %s uses only a fake transport and the existing body", async (protocol, path, body) => {
    const leaf = capability("access test");
    expect(leaf.mutates).toBe(true);
    expect(leaf.routes).toEqual([]);
    const io = transport({ ok: true });
    expect(await handleAccessCommand(["test", "fixture/model", "--protocol", protocol, "--json"], io.deps)).toBe(0);
    expect(io.requests).toEqual([{ method: "POST", path, body }]);
  });
  test("chosen-key, rename and audio capabilities match supported explicit workflows", async () => {
    const leaf = capability("access test");
    expect(leaf.flags.map(flag => flag.name)).toEqual(["--protocol", "--json", "--api-key-stdin"]);
    const io = transport();
    expect(await handleAccessCommand(["test", "fixture/model", "--api-key-stdin", "--api-key-stdin"], io.deps)).toBe(2);
    expect(io.requests).toEqual([]);
    const keys = ACCESS_REMOTE_CAPABILITIES.map(row => row.command.join(" "));
    expect(keys).toContain("access key rename");
    expect(keys).toContain("access audio transcribe");
    expect(keys).toContain("access audio live-check");
  });
  test("secret-returning actions are family handoffs, never executable headings", () => {
    const family = capability("access key");
    expect(family.mutates).toBe(true);
    expect(family.usage).toBe("ocx access key list [--json]");
    for (const leaf of ACCESS_REMOTE_CAPABILITIES) {
      const key = leaf.command.join(" ");
      expect(key).not.toBe("access key create");
      expect(key).not.toBe("access key rotate");
      expect(leaf.usage).not.toMatch(/access key create|access key rotate (?:<|start)/);
    }
  });
  test("new literals are unique, disjoint from baseline and import types only", () => {
    const rows = [...OBSERVE_SYSTEM_CAPABILITIES, ...ACCESS_REMOTE_CAPABILITIES];
    const keys = rows.map(row => row.command.join(" "));
    expect(new Set(keys).size).toBe(keys.length);
    const baselineKeys = new Set(BASE.map(row => row.command.join(" ")));
    expect(keys.filter(key => baselineKeys.has(key))).toEqual([]);
    for (const name of ["capabilities-observe-system.ts", "capabilities-access-remote.ts"]) {
      const source = readFileSync(repoPath("src/cli", name), "utf8");
      expect(source.match(/^import .*$/gm)).toEqual(['import type { Capability } from "./capability-types";']);
      expect(source).not.toMatch(/import\(|require\(|process\.|Bun\./);
    }
    for (const leaf of rows) {
      if (leaf.command.join(" ") === "config export") expect(leaf.usage).toBeUndefined();
      else expect(leaf.usage?.startsWith("ocx " + leaf.command.join(" "))).toBe(true);
      expect(leaf.flags.map(flag => flag.name)).not.toContain("--live");
    }
  });
});
