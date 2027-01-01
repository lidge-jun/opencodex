import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transform } from "node:stream";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { prepareOrcaHelper } from "../../src/clients/orca/launcher-build";
import { desktopEnvironment, orcaLauncher } from "../../src/clients/orca/launcher";
import { codexCapacity, projectUsage, rpcLines, usageReader } from "../../src/clients/orca/protocol";
import { nativeCodex, orcaClient, routeArgs, routeMode } from "../../src/clients/orca/route";
import { CODEX_CAPACITY_MAX_QUOTA_AGE_MS } from "../../src/codex/quota-types";
import type { CodexCapacityAggregation } from "../../src/providers/codex-capacity";
import type { ManagementContext } from "../../src/server/management/context";
import { handleOrcaRoutes } from "../../src/server/management/orca-routes";

const origin = "http://127.0.0.1:10100";

function context(method: string, body?: unknown, extra?: Record<string, string>) {
  const url = new URL("/api/orca/" + (method === "POST" ? "launch" : "route"), origin);
  const req = new Request(url, {
    method, headers: { origin, "content-type": "application/json", ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    url, req, principal: "gui-session", guiSessionIssuance: "loopback", trustedLoopbackIngress: true,
    sessionControl: { isCurrent: () => true }, config: { port: 10100 }, deps: {},
  } as unknown as ManagementContext;
}

function fixture() {
  let enabled = false;
  const calls: string[] = [];
  const launcher: typeof orcaLauncher = {
    supported: () => true, read: () => enabled,
    save: value => { enabled = value; calls.push("save"); },
    launch: async (value, port, current) => {
      if (!current()) return "forbidden";
      if (value !== enabled) return "changed";
      calls.push("launch " + port);
      return "started";
    },
  };
  return { calls, handle: (ctx: ManagementContext) => handleOrcaRoutes(ctx, launcher) };
}

describe("Orca is launched explicitly from the local dashboard", () => {
  test("saving never launches, stale launches conflict and the server supplies the port", async () => {
    const { calls, handle } = fixture();
    expect(await (await handle(context("GET")))!.json()).toEqual({ supported: true, enabled: false });
    expect((await handle(context("PUT", { enabled: true })))?.status).toBe(200);
    expect((await handle(context("POST", { enabled: false })))?.status).toBe(409);
    expect(calls).toEqual(["save"]);
    expect((await handle(context("POST", { enabled: true })))?.status).toBe(202);
    expect(calls).toEqual(["save", "launch 10100"]);
  });

  test("strict payloads and local sessions for both mutations", async () => {
    const { calls, handle } = fixture();
    for (const method of ["POST", "PUT"]) {
      for (const body of [null, {}, [], { enabled: 1 }, { enabled: false, path: "custom" }, { enabled: true, port: 42 }]) {
        expect((await handle(context(method, body)))?.status).toBe(400);
      }
      const valid = { enabled: false };
      for (const override of [
        { principal: "admin-token" }, { guiSessionIssuance: "remembered-admin" },
        { guiSessionIssuance: "tailscale-identity" }, { trustedLoopbackIngress: false },
        { sessionControl: undefined }, { config: { port: 10100, runtimeRole: "hub" } },
        { deps: { liveListenPort: () => 18400 } },
      ]) expect((await handle(Object.assign(context(method, valid), override)))?.status).toBe(403);
      expect((await handle(context(method, valid, { "x-forwarded-for": "127.0.0.1" })))?.status).toBe(403);
      expect((await handle(context(method, valid, { origin: "https://example.org" })))?.status).toBe(403);
      let current = true;
      const ctx = context(method, valid);
      ctx.sessionControl!.isCurrent = () => { const result = current; current = false; return result; };
      expect((await handle(ctx))?.status).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  test("only the child inherits a route, never service credentials", () => {
    const env = { PATH: "original", APPDATA: "dir", OPENCODEX_HOME: "custom", OPENAI_API_KEY: "fixture", NODE_OPTIONS: "ignored" };
    expect(desktopEnvironment(env, "bridge", 1234)).toEqual({ APPDATA: "dir", Path: "bridge;original", OCX_ORCA_ROUTE: "1234" });
    expect(desktopEnvironment(env, "bridge", "direct").OCX_ORCA_ROUTE).toBe("direct");
    expect(env.PATH).toBe("original");
    for (const bad of ["0", "65536", "-1", "1/route", "https://example.org"]) expect(routeMode(bad)).toBeUndefined();
  });

  test("only the two Orca handshakes select per-process Codex overrides", () => {
    for (const name of ["orca", "orca_desktop", "codex_cli_rs"]) {
      const line = JSON.stringify({ method: "initialize", params: { clientInfo: { name } } });
      expect(orcaClient(line)).toBe(name === "codex_cli_rs" ? undefined : name);
    }
    expect(orcaClient("malformed")).toBeUndefined();
    const args = ["-c", "features.plugins=false", "app-server"];
    expect(routeArgs(args, 12000)).toContain('openai_base_url="http://127.0.0.1:12000/backend-api/codex"');
    expect(routeArgs(args, "direct")).toContain('openai_base_url="https://chatgpt.com/backend-api/codex"');
    expect(routeArgs(["--version"], 12000)).toEqual(["--version"]);
    expect(args).toHaveLength(3);
  });

  test("the native Codex lookup accepts the npm sibling layout and prefers the nested package", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-orca-"));
    try {
      const scope = join(home, "npm", "node_modules", "@openai");
      const bin = join("codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin");
      const sibling = join(scope, bin);
      const nested = join(scope, "codex", "node_modules", "@openai", bin);
      mkdirSync(sibling, { recursive: true });
      writeFileSync(join(sibling, "codex.exe"), "sibling");
      expect(nativeCodex(home)).toBe(join(sibling, "codex.exe"));
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "codex.exe"), "nested");
      expect(nativeCodex(home)).toBe(join(nested, "codex.exe"));
    } finally { removeTreeWithRetry(home); }
  });

  test("a missing or non-file Codex executable cannot select a command from PATH", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-orca-"));
    try {
      writeFileSync(join(home, "codex.exe"), "unrelated");
      expect(nativeCodex(home)).toBeUndefined();
      mkdirSync(join(home, "npm", "node_modules", "@openai", "codex-win32-x64", "vendor",
        "x86_64-pc-windows-msvc", "bin", "codex.exe"), { recursive: true });
      expect(nativeCodex(home)).toBeUndefined();
    } finally { removeTreeWithRetry(home); }
  });

  test("a clean installation prepares a private helper only on launch and leaves no partial update", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-orca-"));
    try {
      const dir = await prepareOrcaHelper(home, async path => { writeFileSync(path, "first"); });
      const path = join(dir, "codex.exe");
      expect(readFileSync(path, "utf8")).toBe("first");
      await expect(prepareOrcaHelper(home, async file => {
        writeFileSync(file, "incomplete");
        throw new Error("build failed");
      })).rejects.toThrow("build failed");
      expect(readFileSync(path, "utf8")).toBe("first");
      expect(readdirSync(home)).toEqual(["orca-launcher"]);
      await prepareOrcaHelper(home, async file => { writeFileSync(file, "updated"); });
      expect(readFileSync(path, "utf8")).toBe("updated");
      writeFileSync(join(dir, "other.exe"), "foreign");
      await expect(prepareOrcaHelper(home, async () => {})).rejects.toThrow("Orca launcher directory");
      expect(readFileSync(path, "utf8")).toBe("updated");
    } finally { removeTreeWithRetry(home); }
  });

  test("an existing unmanaged Codex executable is never replaced or added to PATH", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-orca-"));
    try {
      const dir = join(home, "orca-launcher");
      mkdirSync(dir);
      writeFileSync(join(dir, "codex.exe"), "foreign");
      let built = false;
      await expect(prepareOrcaHelper(home, async () => { built = true; })).rejects.toThrow("Orca launcher directory");
      expect(built).toBe(false);
      expect(readFileSync(join(dir, "codex.exe"), "utf8")).toBe("foreign");
    } finally { removeTreeWithRetry(home); }
  });
});

function capacity() {
  const weekly = { usedPercent: 42.5, updatedAt: Date.now(), includedAccounts: 2, excludedAccounts: 1, incomplete: true };
  return {
    presentation: "aggregate", scope: "routable-known", kind: "capacity-weighted-v1",
    weekly, fiveHour: { ...weekly, usedPercent: 0 },
  } as CodexCapacityAggregation;
}
const limit = {
  limitId: "codex", planType: "pro", rateLimitReachedType: "rateLimitReached",
  primary: { windowDurationMins: 10080, usedPercent: 99, resetsAt: 123 },
  secondary: { windowDurationMins: 300, usedPercent: 15, resetsAt: 456 },
  credits: { hasCredits: true, unlimited: false },
};
const result = { rateLimits: limit, rateLimitsByLimitId: { codex: limit, other: { ...limit, limitId: "other" } } };
const response = JSON.stringify({ id: 2, result });
const request = '{"id":2,"method":"account/rateLimits/read","params":{}}';

async function transform(stream: Transform, chunks: string[]) {
  const out: Buffer[] = [];
  stream.on("data", chunk => out.push(chunk));
  const end = once(stream, "end");
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await end;
  return Buffer.concat(out).toString();
}

describe("Orca usage projection", () => {
  test("accept only an aggregate for routable Codex accounts", () => {
    const report = { source: "chatgpt:wham", provider: "openai", aggregation: capacity() };
    expect(codexCapacity({ reports: [report] })).toBe(report.aggregation);
    report.aggregation.presentation = "effective-account-fallback";
    expect(codexCapacity({ reports: [report] })).toBeUndefined();
    expect(codexCapacity({ reports: [{ ...report, provider: "other", aggregation: capacity() }] })).toBeUndefined();
  });

  test("preserves real account, credit, other limit and error data, with no invented reset", () => {
    const pool = capacity();
    const shown = JSON.parse(projectUsage(response, 2, pool)).result;
    const expected = { ...limit, primary: { ...limit.primary, usedPercent: 42, resetsAt: null },
      secondary: { ...limit.secondary, usedPercent: 0, resetsAt: null } };
    expect(shown).toEqual({ rateLimits: expected, rateLimitsByLimitId: { codex: expected, other: result.rateLimitsByLimitId.other } });
    expect(projectUsage(response, "2", pool)).toBe(response);
    expect(projectUsage(response, 2, pool, Date.now() + CODEX_CAPACITY_MAX_QUOTA_AGE_MS + 1)).toBe(response);
    pool.weekly!.usedPercent = 110;
    delete pool.fiveHour;
    expect(projectUsage(response, 2, pool)).toBe(response);
  });

  test("pooled usage matches the dashboard's 99.5% exhaustion cutoff", () => {
    const pool = capacity();
    pool.weekly!.usedPercent = 99.5;
    pool.fiveHour!.usedPercent = 99.49;
    const shown = JSON.parse(projectUsage(response, 2, pool)).result;
    for (const window of [shown.rateLimits, shown.rateLimitsByLimitId.codex]) {
      expect(window.primary.usedPercent).toBe(100);
      expect(window.secondary.usedPercent).toBe(99);
    }
  });

  test("streamed reads match only the requested result and preserve malformed or unrelated lines", async () => {
    const pool = capacity();
    const reader = usageReader(async () => pool);
    const init = '{"id":1,"method":"initialize"}';
    expect(await transform(reader.input, [init + "\n" + request.slice(0, 8), request.slice(8) + "\n"])).toBe(init + "\n" + request + "\n");
    const other = '{"id":1,"result":{}}\nnot-json\n';
    expect(await transform(reader.output, [other + response.slice(0, 7), response.slice(7) + "\n" + response + "\n"]))
      .toBe(other + projectUsage(response, 2, pool) + "\n" + response + "\n");
    const large = "a".repeat(260 * 1024);
    expect(await transform(rpcLines(() => "ok"), [large, "b\nfoo\npartial"])).toBe(large + "b\nok\npartial");
  });

  test("native bytes survive a disconnected proxy, RPC failure or unrelated request", async () => {
    for (const body of [response, '{"id":2,"error":{"code":1}}']) {
      const reader = usageReader(async () => { throw new Error("offline"); });
      await transform(reader.input, [request + "\n"]);
      expect(await transform(reader.output, [body + "\n"])).toBe(body + "\n");
    }
    const reader = usageReader(async () => capacity());
    await transform(reader.input, ['{"id":2,"method":"model/list"}\n']);
    expect(await transform(reader.output, [response + "\n"])).toBe(response + "\n");
  });

  test("overlapping quota reads share a lookup and match out-of-order replies by typed ID", async () => {
    const pool = capacity();
    let reads = 0;
    const reader = usageReader(async () => { reads++; return pool; });
    const another = JSON.stringify({ id: "2", method: "account/rateLimits/read" });
    const second = JSON.stringify({ id: "2", result });
    await transform(reader.input, [request + "\n" + another + "\n"]);
    expect(await transform(reader.output, [second + "\n" + response + "\n"]))
      .toBe(projectUsage(second, "2", pool) + "\n" + projectUsage(response, 2, pool) + "\n");
    expect(reads).toBe(1);
  });
});
