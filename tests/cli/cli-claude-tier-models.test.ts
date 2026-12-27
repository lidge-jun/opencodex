/**
 * Claude tier defaults in the CLI: `config set --tier-model` saves the models and
 * `config tier-defaults` writes them to Claude's settings.json. Both show the change and write only
 * with --yes. The second half runs the command against the real route and a temporary Claude home.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capabilitiesForRoute, capabilityInvocation } from "../../src/cli/capabilities";
import { handleClaudeConfigCommand } from "../../src/cli/integrations";
import { handleAgentSettingsRoutes } from "../../src/server/management/agent-settings-routes";
import { prepareClaudeCodePatch } from "../../src/server/management/claude-code-settings-patch";
import type { ManagementContext } from "../../src/server/management/context";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let log: Mock<typeof console.log>;
let error: Mock<typeof console.error>;
beforeEach(() => {
  log = spyOn(console, "log").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { log.mockRestore(); error.mockRestore(); });
const printed = (): string => log.mock.calls.flat().join("\n");
const failed = (): string => error.mock.calls.flat().join("\n");

type Sent = { method: string; path: string; body: unknown };
/** A proxy that stores tier models through the route's own patch validation. */
function runtime(tierModels: unknown, options: { ignoreWrites?: boolean; failReread?: boolean; warnings?: string[] } = {}) {
  const sent: Sent[] = [];
  const config = { claudeCode: { tierModels } } as unknown as OcxConfig;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? null : JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push({ method, path: new URL(String(input)).pathname, body });
    if (method === "GET") {
      if (options.failReread && sent.length > 1) return Response.json({ error: "busy" }, { status: 503 });
      return Response.json({ tierModels: tierModels === undefined ? undefined : config.claudeCode?.tierModels ?? {} });
    }
    const prepared = prepareClaudeCodePatch(config, body!);
    if (prepared instanceof Response) return prepared;
    if (!options.ignoreWrites) config.claudeCode = prepared.next;
    return Response.json({ ok: true, enabled: true, warnings: options.warnings ?? [] });
  }) as typeof fetch;
  return { sent, config, deps: { baseUrl: "http://127.0.0.1:9", fetchImpl } };
}
const writes = (sent: Sent[]) => sent.filter(request => request.method !== "GET");

describe("ocx claude config set --tier-model", () => {
  test("without --yes it shows the change and sends no write", async () => {
    const { sent, deps } = runtime({ opus: "a/old" });
    expect(await handleClaudeConfigCommand(["set", "--tier-model", "opus=a/new", "--tier-model", "haiku=b/h"], deps)).toBe(0);
    expect(writes(sent)).toEqual([]);
    expect(printed()).toBe([
      "Claude tier defaults would change:", "  opus: a/old -> a/new", "  haiku: unset -> b/h",
      "Nothing was saved. Run the same command with --yes to save it.",
    ].join("\n"));
  });

  test("--yes saves the named tiers, clears with - and keeps the others", async () => {
    const { sent, config, deps } = runtime({ opus: "a/old", sonnet: "a/keep", fable: "a/f" });
    expect(await handleClaudeConfigCommand(["set", "--tier-model", "OPUS=x/y=z", "--tier-model", "fable=-", "--yes", "--json"], deps)).toBe(0);
    expect(writes(sent)).toEqual([{ method: "PUT", path: "/api/claude-code", body: { tierModelEdits: { opus: "x/y=z", fable: null } } }]);
    expect(config.claudeCode?.tierModels).toEqual({ opus: "x/y=z", sonnet: "a/keep" });
    expect(JSON.parse(printed())).toEqual({
      saved: true, warnings: [],
      changes: [{ tier: "opus", before: "a/old", after: "x/y=z" }, { tier: "fable", before: "a/f", after: null }],
    });
  });

  test("two commands that name different tiers at the same time both keep their change", async () => {
    const { config, deps } = runtime({});
    // Hold every write until both commands have read the same starting value.
    let reads = 0;
    let release = () => {};
    const bothRead = new Promise<void>(resolve => { release = resolve; });
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      if (init?.method === "PUT") await bothRead;
      else if (++reads === 2) release();
      return deps.fetchImpl(input, init);
    }) as typeof fetch;
    const codes = await Promise.all(["opus=a/o", "haiku=a/h"].map(edit =>
      handleClaudeConfigCommand(["set", "--tier-model", edit, "--yes"], { ...deps, fetchImpl })));
    expect(codes).toEqual([0, 0]);
    expect(config.claudeCode?.tierModels).toEqual({ opus: "a/o", haiku: "a/h" });
  });

  test.each([
    ["beside tierModels", { tierModels: {}, tierModelEdits: { opus: "a/b" } }],
    ["empty", { tierModelEdits: {} }],
    ["not an object", { tierModelEdits: ["opus"] }],
    ["an unknown tier", { tierModelEdits: { mythos: "a/b" } }],
    ["an empty model", { tierModelEdits: { opus: " " } }],
    ["a non-string model", { tierModelEdits: { opus: 5 } }],
  ])("the route refuses edits it cannot apply: %s", (_label, body) => {
    const config = { claudeCode: { tierModels: { opus: "a/old" } } } as unknown as OcxConfig;
    const result = prepareClaudeCodePatch(config, body);
    expect(result instanceof Response && result.status).toBe(400);
    expect(config.claudeCode?.tierModels).toEqual({ opus: "a/old" });
  });

  test("clearing the last tier removes the setting", async () => {
    const { config, deps } = runtime({ opus: "a/old" });
    expect(await handleClaudeConfigCommand(["set", "--tier-model", "opus=-", "--yes"], deps)).toBe(0);
    expect(config.claudeCode).toEqual({});
  });

  test("--yes sends every named tier, also one the proxy already uses, because the config file can differ", async () => {
    const { sent, deps } = runtime({ opus: "a/b" });
    const argv = ["set", "--tier-model", "opus=a/b", "--tier-model", "haiku=-", "--json"];
    expect(await handleClaudeConfigCommand(argv, deps)).toBe(0);
    expect(writes(sent)).toEqual([]);
    expect(JSON.parse(printed())).toEqual({ saved: false, changes: [], warnings: [] });
    log.mockClear();
    expect(await handleClaudeConfigCommand([...argv, "--yes"], deps)).toBe(0);
    expect(writes(sent).map(request => request.body)).toEqual([{ tierModelEdits: { opus: "a/b", haiku: null } }]);
    expect(JSON.parse(printed())).toEqual({ saved: true, changes: [], warnings: [] });
  });

  test("a server warning is shown", async () => {
    expect(await handleClaudeConfigCommand(["set", "--tier-model", "opus=a/b", "--yes"], runtime({}, { warnings: ["launchd refused"] }).deps)).toBe(0);
    expect(printed()).toContain("Warning: launchd refused");
  });

  test.each([["the proxy kept the old value", { ignoreWrites: true }], ["the confirming read failed", { failReread: true }]])(
    "an unconfirmed write is an error that says it was sent: %s", async (_label, options) => {
      const { sent, deps } = runtime({}, options);
      expect(await handleClaudeConfigCommand(["set", "--tier-model", "opus=a/b", "--yes"], deps)).toBe(1);
      expect(writes(sent)).toHaveLength(1);
      expect(failed()).toContain("The change was sent");
      expect(printed()).toBe("");
    });

  test("a proxy that does not report tier models gets no write", async () => {
    const { sent, deps } = runtime(undefined);
    expect(await handleClaudeConfigCommand(["set", "--tier-model", "opus=a/b", "--yes"], deps)).toBe(1);
    expect(writes(sent)).toEqual([]);
  });

  test.each([
    ["an unknown tier", ["--tier-model", "mythos=a/b"]],
    ["no model", ["--tier-model", "opus="]],
    ["no equals sign", ["--tier-model", "opus"]],
    ["no value", ["--tier-model"]],
    ["the same tier twice", ["--tier-model", "opus=a/b", "--tier-model", "opus=a/c"]],
    ["another setting beside it", ["--tier-model", "opus=a/b", "--fast-mode", "on"]],
    ["--yes without a tier model", ["--fast-mode", "on", "--yes"]],
  ])("%s is usage (exit 2) and sends nothing", async (_label, argv) => {
    const { sent, deps } = runtime({});
    expect(await handleClaudeConfigCommand(["set", ...argv], deps)).toBe(2);
    expect(sent).toEqual([]);
  });
});

describe("ocx claude config tier-defaults against the real route", () => {
  let home = "";
  let settings = "";
  let previousHome: string | undefined;
  beforeEach(() => {
    previousHome = process.env.CLAUDE_CONFIG_DIR;
    home = mkdtempSync(join(tmpdir(), "ocx-tier-defaults-"));
    settings = join(home, "settings.json");
    process.env.CLAUDE_CONFIG_DIR = home;
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousHome;
    removeTreeWithRetry(home);
  });

  function proxy(tierModels: Record<string, string>, beforePost: () => void = () => {}) {
    const methods: string[] = [];
    const config = { port: 10100, providers: {}, defaultProvider: "openai", claudeCode: { tierModels } } as unknown as OcxConfig;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      methods.push(init?.method ?? "GET");
      if (init?.method === "POST") beforePost();
      return (await handleAgentSettingsRoutes({ config, url, req: new Request(url, init), deps: {} } as ManagementContext))!;
    }) as typeof fetch;
    return { methods, deps: { baseUrl: "http://127.0.0.1:9", fetchImpl } };
  }
  const run = (deps: object, ...argv: string[]) => handleClaudeConfigCommand(["tier-defaults", ...argv], deps);
  const env = () => (JSON.parse(readFileSync(settings, "utf8")) as { env: Record<string, string> }).env;

  test("a preview writes nothing, and its fingerprint then applies it with a backup", async () => {
    const before = JSON.stringify({ model: "opus", env: { KEEP: "1", ANTHROPIC_DEFAULT_OPUS_MODEL: "old" } });
    writeFileSync(settings, before);
    const { methods, deps } = proxy({ opus: "combo/opus" });
    expect(await run(deps, "--json")).toBe(0);
    const preview = JSON.parse(printed()) as { path: string; fingerprint: string; changes: unknown[] };
    expect(preview).toMatchObject({ path: settings, changes: [{ key: "ANTHROPIC_DEFAULT_OPUS_MODEL", before: "old", after: "combo/opus" }] });
    log.mockClear();
    expect(await run(deps)).toBe(0);
    expect(printed()).toContain("ANTHROPIC_DEFAULT_OPUS_MODEL: old -> combo/opus");
    expect(printed()).toContain(`ocx claude config tier-defaults --yes --plan-fingerprint ${preview.fingerprint}`);
    expect(methods).toEqual(["GET", "GET"]);
    expect(readFileSync(settings, "utf8")).toBe(before);

    log.mockClear();
    expect(await run(deps, "--yes", "--plan-fingerprint", preview.fingerprint, "--json")).toBe(0);
    const applied = JSON.parse(printed()) as { changed: boolean; path: string; backupPath: string };
    expect(applied).toMatchObject({ changed: true, path: settings });
    expect(readFileSync(applied.backupPath, "utf8")).toBe(before);
    expect(env()).toEqual({ KEEP: "1", ANTHROPIC_DEFAULT_OPUS_MODEL: "combo/opus" });
  });

  test("--yes alone applies what it prints, and a second run has nothing to do", async () => {
    const { methods, deps } = proxy({ haiku: "combo/h" });
    expect(await run(deps, "--yes")).toBe(0);
    expect(printed()).toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL: unset -> combo/h");
    expect(env()).toEqual({ ANTHROPIC_DEFAULT_HAIKU_MODEL: "combo/h" });
    log.mockClear();
    expect(await run(deps, "--yes", "--json")).toBe(0);
    expect(JSON.parse(printed())).toEqual({ changed: false, path: settings });
    expect(methods).toEqual(["GET", "POST", "GET"]);
  });

  test("a reviewed preview that is out of date exits 5 before any write", async () => {
    const { methods, deps } = proxy({ opus: "combo/opus" });
    expect(await run(deps, "--yes", "--plan-fingerprint", "0".repeat(64))).toBe(5);
    expect(methods).toEqual(["GET"]);
    expect(existsSync(settings)).toBe(false);
    expect(failed()).toContain("nothing was applied");
  });

  test("an edit between the preview and the write is refused by the route and kept", async () => {
    const edit = JSON.stringify({ env: { LATE: "1" } });
    const { deps } = proxy({ opus: "combo/opus" }, () => writeFileSync(settings, edit));
    expect(await run(deps, "--yes")).toBe(5);
    expect(failed()).toContain("changed since the preview");
    expect(readFileSync(settings, "utf8")).toBe(edit);
  });

  test("a corrupt settings file is refused with what to check", async () => {
    writeFileSync(settings, "{");
    expect(await run(proxy({ opus: "combo/opus" }).deps, "--yes")).toBe(1);
    expect(failed()).toContain("valid JSON");
    expect(readFileSync(settings, "utf8")).toBe("{");
  });

  test("a failed automatic restore names the backup, and other refusals keep their own message", async () => {
    const answer = (status: number, body: object) => ({ baseUrl: "http://127.0.0.1:9", fetchImpl: (async (_url: unknown, init?: RequestInit) => init?.method === "POST"
      ? Response.json(body, { status })
      : Response.json({ path: settings, fingerprint: "a".repeat(64), changes: [{ key: "K", before: null, after: "v" }] })) as typeof fetch });
    expect(await run(answer(500, { error: "settings_recovery_required", code: "settings_recovery_required", backupPath: "/b/settings.json" }), "--yes")).toBe(1);
    expect(failed()).toContain("/b/settings.json");
    expect(await run(answer(409, { error: "Client routing stays on the proxy at port 10100", code: "sibling_instance" }), "--yes")).toBe(5);
    expect(failed()).toContain("Client routing stays on the proxy at port 10100");
    log.mockClear();
    for (const body of [{}, { changed: true }, { changed: true, path: settings, backupPath: 5 }]) {
      expect(await run(answer(200, body), "--yes", "--json")).toBe(1);
    }
    expect(failed()).toContain("did not return a result this CLI knows");
    expect(printed()).toBe("");
  });

  test.each([
    ["a fingerprint without --yes", ["--plan-fingerprint", "a".repeat(64)]],
    ["a malformed fingerprint", ["--yes", "--plan-fingerprint", "abc"]],
    ["a stray argument", ["opus"]],
  ])("%s is usage (exit 2) and sends nothing", async (_label, argv) => {
    const { methods, deps } = proxy({ opus: "combo/opus" });
    expect(await run(deps, ...argv)).toBe(2);
    expect(methods).toEqual([]);
  });
});

test("both tier-default methods are declared on the command and carry no exemption", () => {
  const routes = MANAGEMENT_ROUTES.filter(route => route.path === "/api/claude-code/model-defaults");
  expect(routes.map(route => [route.method, route.exempt])).toEqual([["GET", undefined], ["POST", undefined]]);
  const [cap, ...rest] = capabilitiesForRoute("/api/claude-code/model-defaults");
  expect(rest).toEqual([]);
  expect([capabilityInvocation(cap!), cap!.mutates, cap!.routes.map(route => route.method)]).toEqual(["ocx claude config tier-defaults", true, ["GET", "POST"]]);
});
