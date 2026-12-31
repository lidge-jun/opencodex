import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { capabilityDataBoundary } from "../helpers/cli-capability-data";
import {
  CAPABILITIES,
  HEAD_CAPABILITIES,
  capabilitiesForRoute,
  capabilityInvocation,
  capabilityRouteKeys,
} from "../../src/cli/capabilities";
import { CLI_COMMANDS, findCommand } from "../../src/cli/registry";
import { runCapabilities } from "../../src/cli/capabilities-command";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";

const repoRoot = resolveRepoRoot();

function captureStdout(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  return { lines, restore: () => { console.log = original; } };
}

describe("capability table is a checked data graph", () => {
  test("reset inventories are read-only and dashboard redemption has no CLI driver", async () => {
    const credits = "/api/codex-auth/reset-credits", coupons = "/api/grok/reset-coupons";
    const out = captureStdout();
    try {
      for (const [name, path, flags] of [
        ["reset-credits", credits, ["--confirm-account", "--json"]],
        ["grok-reset-coupons", coupons, ["--json"]],
      ] as const) {
        const cap = CAPABILITIES.find(c => c.command.join(" ") === "account " + name);
        expect(cap?.routes).toEqual([{ method: "GET", path }]);
        expect(cap?.flags.map(f => f.name)).toEqual(flags);
        expect(cap?.mutates).toBe(false);
      }
      for (const route of [credits + "/consume", credits + "/consume-selected", credits + "/consume-confirmed", coupons + "/consume"]) {
        expect(await runCapabilities(["--route", route, "--json"])).toBe(4);
        expect(JSON.parse(out.lines.at(-1)!)).toMatchObject({ route, capabilities: [] });
      }
    } finally { out.restore(); }
  });

  test("discovery lists canonical effort, conversation and restore options only", () => {
    const names = CAPABILITIES.map(capabilityInvocation);
    expect(names).toContain("ocx effort set");
    expect(names.filter(name => /^ocx (agent effort|account (strategy|sticky))( |$)/.test(name))).toEqual([]);
    expect(JSON.stringify(CAPABILITIES)).not.toMatch(/--conversationId|--op-id|--consume\b/);
    for (const cap of CAPABILITIES) {
      const name = cap.command.join(" ");
      if (/^(observe )?logs( history| filter)?$/.test(name)) expect(cap.flags.map(f => f.name)).toContain("--conversation");
      if (["integration client restore", "commandcode restore"].includes(name)) expect(cap.flags.map(f => f.name)).toContain("--op");
    }
  });

  test("native toggle APIs are the routes ocx integrations native drives, with no exemption", async () => {
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    for (const client of ["codex", "claude", "claude-desktop", "grok"]) {
      const route = MANAGEMENT_ROUTES.find(row => row.method === "PUT" && row.path === `/api/native-integrations/${client}`);
      expect(route).toBeDefined();
      expect(route?.exempt).toBeUndefined();
      expect(capabilityRouteKeys().has(`PUT /api/native-integrations/${client}`)).toBe(true);
    }
    expect(capabilityRouteKeys().has("PUT /api/route-to")).toBe(true);
  });

  test("capability discovery has only the allowed transitive data/type edges", () => {
    expect(capabilityDataBoundary(join(repoRoot, "src/cli"))).toEqual([]);
  });

  test("every capability renders a non-empty invocation and summary", () => {
    // Guards the degraded-cycle failure mode directly: an empty string here means the
    // table resolved to undefined somewhere rather than throwing.
    const empty = CAPABILITIES.filter(c => capabilityInvocation(c).trim() === "ocx" || c.summary.trim() === "");
    expect(empty).toEqual([]);
    for (const head of HEAD_CAPABILITIES) {
      expect(head.invocations.length).toBeGreaterThan(0);
      expect(head.summary.trim().length).toBeGreaterThan(0);
      expect(head.bannerLine.trim().length).toBeGreaterThan(0);
    }
  });

  test("a capability declaring routes marks mutation consistently", async () => {
    // A capability that drives only reads must not claim to mutate, and one driving a
    // write must not claim otherwise -- the flag is what --mutating-only filters on. The
    // registry's `mutates` decides, so a read-only POST (`POST /api/protocols/plan`, a
    // preview that sends nothing) is a read; an undeclared route falls back to its method.
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    const declared = new Map(MANAGEMENT_ROUTES.map(r => [`${r.method} ${r.path}`, r.mutates] as const));
    const wrong: string[] = [];
    for (const cap of CAPABILITIES) {
      if (cap.routes.length === 0) continue;
      const anyWrite = cap.routes.some(r => declared.get(`${r.method} ${r.path}`) ?? r.method !== "GET");
      if (anyWrite !== cap.mutates) wrong.push(capabilityInvocation(cap));
    }
    expect(wrong).toEqual([]);
  });

  test("head-handled surfaces are NOT registry commands", () => {
    // tests/cli/cli-registry.test.ts excludes help/--help/-h as head-handled pseudo-cases,
    // and --version exits in the CLI head before dispatch. Declaring either as a
    // CLI_COMMANDS entry would break the runner-key parity assertion.
    const names = new Set(CLI_COMMANDS.map(e => e.name));
    for (const head of HEAD_CAPABILITIES) {
      for (const invocation of head.invocations) {
        expect(names.has(invocation), `${invocation} must stay head-handled`).toBe(false);
      }
    }
  });

  test("the capabilities verb itself is a registered command", () => {
    expect(findCommand("capabilities")?.name).toBe("capabilities");
    expect(CAPABILITIES.some(c => c.command[0] === "capabilities")).toBe(true);
  });

  test("Colab agent stops use the active-account route while a user can also stop saved runtimes", async () => {
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    const agent = "/api/colab/agent/runtimes/{id}";
    const user = "/api/colab/runtimes/{id}";
    for (const path of [agent, user]) {
      expect(MANAGEMENT_ROUTES.find(r => r.method === "DELETE" && r.path === path))
        .toMatchObject({ mechanism: "regex", mutates: true, module: "server/management/colab-routes" });
    }
    expect(capabilitiesForRoute(agent).map(capabilityInvocation).sort()).toEqual(["ocx colab mcp", "ocx colab stop"]);
    expect(capabilitiesForRoute(user).map(capabilityInvocation)).toEqual(["ocx colab stop"]);
  });

  test("stop discovery covers preservation preflight and shutdown with its JSON envelope", () => {
    // ocx restart stops an older standalone proxy through the same route.
    expect(capabilitiesForRoute("/api/stop").map(capabilityInvocation).sort()).toEqual(["ocx restart", "ocx stop"]);
    const stop = CAPABILITIES.filter(cap => capabilityInvocation(cap) === "ocx stop");
    expect(stop[0]?.routes).toEqual([
      { method: "GET", path: "/api/stop" },
      { method: "POST", path: "/api/stop" },
    ]);
    expect(stop[0]?.mutates).toBe(true);
    expect(stop[0]?.json).toBe("envelope");
    expect(stop[0]?.usage).toBe("ocx stop [--json]");
  });

  test("logs follow does not claim to imply JSONL output", () => {
    const logs = CAPABILITIES.find(c => c.command.length === 1 && c.command[0] === "logs");
    const follow = logs?.flags.find(flag => flag.name === "--follow");
    expect(follow?.summary).toBe("Poll for new rows; add --jsonl to emit JSONL.");
  });

  test("the check-only Codex CLI updater is declared as a local read capability", () => {
    const cap = CAPABILITIES.find(c => c.command.join(" ") === "system codex-cli-update check");
    expect(cap).toBeDefined();
    expect(cap?.routes).toEqual([]);
    expect(cap?.mutates).toBe(false);
    expect(cap?.json).toBe("envelope");
    expect(cap?.flags.some(flag => flag.name === "--json")).toBe(true);
    expect(cap?.summary).toContain("configured Codex CLI candidate");
    expect(cap?.details.join(" ")).toContain("reports rather than admits a runtime");
    expect(cap?.details.join(" ")).not.toContain("dry-run");
  });
});

describe("ocx capabilities output", () => {
  test("--json emits a stable envelope with routes and flags", async () => {
    const cap = captureStdout();
    let code: number;
    try { code = await runCapabilities(["--json"]); } finally { cap.restore(); }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.lines.join("\n")) as {
      schemaVersion: number;
      capabilities: { invocation: string; routes: unknown[]; flags: unknown[]; mutates: boolean; json: string }[];
      headCapabilities?: unknown[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.capabilities.length).toBe(CAPABILITIES.length);
    expect(parsed.headCapabilities).toHaveLength(HEAD_CAPABILITIES.length);
    for (const entry of parsed.capabilities) {
      expect(entry.invocation.startsWith("ocx ")).toBe(true);
      expect(Array.isArray(entry.routes)).toBe(true);
      expect(Array.isArray(entry.flags)).toBe(true);
      expect(typeof entry.mutates).toBe("boolean");
      expect(["payload", "envelope", "none"]).toContain(entry.json);
    }
  });

  test("--route resolves to the capabilities driving that route", async () => {
    const target = "/api/codex-auth/accounts";
    expect(capabilitiesForRoute(target).length).toBeGreaterThan(0);
    const cap = captureStdout();
    let code: number;
    try { code = await runCapabilities(["--route", target, "--json"]); } finally { cap.restore(); }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.lines.join("\n")) as { route: string; capabilities: { invocation: string }[] };
    expect(parsed.route).toBe(target);
    expect(parsed.capabilities.map(c => c.invocation)).toContain("ocx account list");
  });

  test("Claude config declares both management methods", () => {
    const claudeConfig = capabilitiesForRoute("/api/claude-code")
      .find(cap => capabilityInvocation(cap) === "ocx claude config");
    expect(claudeConfig?.routes).toEqual([
      { method: "GET", path: "/api/claude-code" },
      { method: "PUT", path: "/api/claude-code" },
    ]);
  });

  test("--route accepts the flag in any argv position", async () => {
    // Order-independence is the point: positional flag reading is why
    // `ocx restore back --json` silently ignored its flag.
    const cap = captureStdout();
    let code: number;
    try { code = await runCapabilities(["--json", "--route", "/api/usage"]); } finally { cap.restore(); }
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.lines.join("\n")) as { capabilities: { invocation: string }[] };
    expect(parsed.capabilities.map(c => c.invocation)).toEqual(["ocx usage", "ocx models order set", "ocx combo stats", "ocx companion usage", "ocx observe usage", "ocx usage compare"]);
  });

  test("an unmatched route exits non-zero instead of reporting empty success", async () => {
    // Reporting success for a route no verb drives is the class of dishonesty wp2 fixed
    // in the transport layer; do not reintroduce it here.
    const cap = captureStdout();
    let code: number;
    try { code = await runCapabilities(["--route", "/api/does-not-exist", "--json"]); } finally { cap.restore(); }
    expect(code).toBe(4);
  });

  test("--mutating-only keeps only mutating capabilities", async () => {
    const expected = CAPABILITIES.filter(c => c.mutates);
    const cap = captureStdout();
    try { await runCapabilities(["--mutating-only", "--json"]); } finally { cap.restore(); }
    const parsed = JSON.parse(cap.lines.join("\n")) as { capabilities: { mutates: boolean }[] };
    expect(parsed.capabilities).toHaveLength(expected.length);
    expect(parsed.capabilities.every(c => c.mutates)).toBe(true);
  });

  test("ocx provider list does not claim GET /api/providers", () => {
    const cap = CAPABILITIES.find(c => c.command[0] === "provider" && c.command[1] === "list");
    expect(cap).toBeDefined();
    expect(cap?.routes).toEqual([]);
  });

  test("--route without a path is usage, not a full table dump", async () => {
    const cap = captureStdout();
    let code: number;
    try { code = await runCapabilities(["--route"]); } finally { cap.restore(); }
    expect(code).toBe(64);
  });

  test("every route a capability declares exists in the management registry", async () => {
    // The capability table must not advertise a route the server does not serve.
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    const declared = new Set(MANAGEMENT_ROUTES.map(r => `${r.method} ${r.path}`));
    const unknown = [...capabilityRouteKeys()].filter(k => !declared.has(k));
    expect(unknown).toEqual([]);
  });
});
describe("capability/route parity is bidirectional", () => {
  test("every management route is capability-covered or exempt", async () => {
    // Without the reverse direction, `capabilities --route /api/keys` returned an empty list
    // while `ocx access key` worked. There is no allowlist: declare the route on the command
    // that sends it, or give it an exemption a reviewer can check.
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    const covered = capabilityRouteKeys();
    const unexplained = MANAGEMENT_ROUTES
      .map(route => ({ key: `${route.method} ${route.path}`, exempt: route.exempt }))
      .filter(route => !covered.has(route.key) && !route.exempt)
      .map(route => route.key);
    expect(unexplained).toEqual([]);
  });

  test("ocx restart declares the restart route and ocx account agy claims none", () => {
    expect(capabilitiesForRoute("/api/system/restart").map(capabilityInvocation)).toEqual(["ocx restart"]);
    const agy = CAPABILITIES.find(cap => cap.command.join(" ") === "account agy");
    expect(agy?.routes).toEqual([]);
    expect(agy?.usage).toContain("remove <name>");
  });

  test("desktop snapshot has an explicit internal exemption, not an operator CLI verb", async () => {
    // Only the Tauri shell holds signed-updater state; a CLI verb could only forge it.
    const { MANAGEMENT_ROUTES } = await import("../../src/server/management/route-registry");
    const row = MANAGEMENT_ROUTES.find(r => r.method === "POST"
      && r.path === "/api/update/desktop-snapshot");
    expect(row?.exempt?.reason).toBe("desktop-internal");
    expect(capabilityRouteKeys().has("POST /api/update/desktop-snapshot")).toBe(false);
  });
});
