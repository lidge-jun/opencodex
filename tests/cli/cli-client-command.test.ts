/**
 * `ocx client`: the command that covers every client action of the dashboard.
 *
 * The parity block drives the dashboard's own API functions and the CLI against the same recorder. What they send and
 * what `--json` prints is compared, so neither side can change its contract alone.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as asideApi from "../../gui/src/pages/integrations/aside-profile-api";
import * as cursorApi from "../../gui/src/pages/integrations/cursor-api";
import * as gatewayApi from "../../gui/src/pages/integrations/gateway-clients-api";
import * as hermesApi from "../../gui/src/pages/integrations/hermes-profile-api";
import * as fileApi from "../../gui/src/pages/integrations/integration-api";
import * as nativeApi from "../../gui/src/pages/integrations/native-api";
import { CLIENT_COMMAND_USAGE, handleClientCommand } from "../../src/cli/client-command";
import { printSubcommandUsage } from "../../src/cli/help";
import { resolveHelpPath } from "../../src/cli/help-catalog";
import { handleClientIntegrationCommand } from "../../src/cli/integrations";
import type { RouteToDeps } from "../../src/cli/route-to";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import { handleManagementAPI } from "../../src/server/management-api";
import { loadExportModels } from "../../src/server/management/model-rows";
import { setIntegrationMutationFlightTestHooks, setIntegrationPathTestHooks } from "../../src/server/management/integration-routes";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { interruptLatestChange } from "../helpers/interrupted-integration";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Sent = { method: string; path: string; body: unknown };
let output: ReturnType<typeof spyOn<typeof console, "log">>;
let errors: ReturnType<typeof spyOn<typeof console, "error">>;
beforeEach(() => {
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); });

const printed = () => output.mock.calls.flat().join("\n");
const printedErrors = () => errors.mock.calls.flat().join("\n");
const printedJson = () => { expect(output.mock.calls).toHaveLength(1); return JSON.parse(printed()) as Record<string, any>; };

function recorder(answer: (sent: Sent) => unknown) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input, init) => {
    const url = new URL(String(input));
    const request = { method: init?.method ?? "GET", path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : null };
    sent.push(request);
    const result = answer(request);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch;
  const deps: RouteToDeps = { baseUrl: "http://fixture.invalid", findLiveProxy: async () => null, readChildContext: () => null, fetchImpl };
  return { sent, deps, fetchImpl };
}
const refuse = (status: number, body: unknown) => Response.json(body, { status });

const TOKEN = `p8:${"b".repeat(32)}`;
const status = (clientId: string, extra: object = {}) => ({
  clientId, state: "current", unifiedState: "on", safetyState: "current", installed: true, configPath: `/fixture/${clientId}.json`,
  snapshotCount: 1, retentionDegraded: false, ...extra,
});
const asideRow = (profileId: number, extra: object = {}) => status("aside", { profileId, current: profileId === 0, enabled: true, ...extra });
const plan = (clientId: string, operation: string, extra: object = {}) => ({
  version: 1, clientId, operation, state: "absent", foreignEdit: "none", changes: [], fingerprint: TOKEN, canApply: true, willChange: false, ...extra,
});
/** Fields a reduced receipt would lose. */
const changed = (clientId: string, extra: object = {}) => ({
  ok: true, clientId, state: "current", changed: true, opId: "op-1", message: "written", advisorMcp: { ok: true }, ...extra,
});

describe("one contract for the dashboard and the terminal", () => {
  const base = "http://fixture.invalid";
  const bind = (operation: "apply" | "overwrite" | "disable" | "restore") => ({ operation, planFingerprint: TOKEN });
  const cases: Array<{ name: string; answer: unknown; gui: () => Promise<unknown>; cli: string[] }> = [
    ...([
      { label: "a plain client", client: "pi", flags: [], scope: {}, extra: {} },
      { label: "an Aside profile", client: "aside", flags: ["--profile", "2"], scope: { profileId: 2 }, extra: { profileId: 2 } },
      { label: "a Hermes profile", client: "hermes", flags: ["--profile", "work"], scope: { hermesProfile: "work" }, extra: {} },
    ] as const).flatMap(({ label, client, flags, scope, extra }) => {
      const { profileId, hermesProfile } = scope as { profileId?: number; hermesProfile?: string };
      const row = client === "aside" ? asideRow(2) : status(client, hermesProfile ? { hermesProfile } : {});
      const restoreScope = client === "pi" ? [] : ["--client", client, ...flags];
      return [
        { name: `status of ${label}`, answer: row, gui: () => fileApi.loadIntegrationState(base, client, undefined, profileId, hermesProfile), cli: ["status", client, ...flags] },
        { name: `on for ${label}`, answer: changed(client, extra), gui: () => fileApi.toggleIntegration(base, client, { enabled: true, binding: bind("apply"), ...scope }), cli: ["on", client, ...flags, "--plan-fingerprint", TOKEN] },
        { name: `overwrite for ${label}`, answer: changed(client, extra), gui: () => fileApi.toggleIntegration(base, client, { enabled: true, overwriteConflict: true, binding: bind("overwrite"), ...scope }), cli: ["on", client, ...flags, "--overwrite-conflict", "--plan-fingerprint", TOKEN] },
        { name: `off for ${label}`, answer: changed(client, extra), gui: () => fileApi.toggleIntegration(base, client, { enabled: false, binding: bind("disable"), ...scope }), cli: ["off", client, ...flags, "--plan-fingerprint", TOKEN] },
        ...(["apply", "overwrite", "disable"] as const).map(operation => ({
          name: `preview ${operation} for ${label}`, answer: plan(client, operation, extra),
          gui: () => fileApi.previewIntegrationMutation(base, client, operation, undefined, profileId, undefined, hermesProfile),
          cli: [operation === "disable" ? "off" : "on", client, ...flags, ...(operation === "overwrite" ? ["--overwrite-conflict"] : []), "--preview"],
        })),
        { name: `recover ${label}`, answer: { ok: true, clientId: client, changed: true, message: "settled", ...extra, ...(client === "aside" ? {} : { resume: { operation: "disable" } }) }, gui: () => fileApi.recoverIntegration(base, client, scope), cli: ["recover", client, ...flags] },
        { name: `history of ${label}`, answer: { operations: [] }, gui: () => fileApi.loadIntegrationJournal(base, client, undefined, profileId, hermesProfile), cli: ["history", client, ...flags] },
        { name: `history removal for ${label}`, answer: { ok: true, opId: "op-1", clientId: client, snapshotRemoved: true, laterField: 1, ...extra }, gui: () => fileApi.deleteJournalEntry(base, "op-1", undefined, profileId, hermesProfile), cli: ["history", "remove", "--op", "op-1", "--yes", ...restoreScope] },
        { name: `restore preview for ${label}`, answer: plan(client, "restore", extra), gui: () => fileApi.previewIntegrationRestore(base, "op-1", true, undefined, profileId, hermesProfile), cli: ["restore", "--op", "op-1", "--confirm-drift", "--preview", ...restoreScope] },
        { name: `restore for ${label}`, answer: changed(client, extra), gui: () => fileApi.restoreIntegration(base, { opId: "op-1", confirmDrift: true, binding: bind("restore"), ...scope }), cli: ["restore", "--op", "op-1", "--confirm-drift", "--plan-fingerprint", TOKEN, ...restoreScope] },
      ];
    }),
    { name: "on for every Aside profile", answer: { ok: true, clientId: "aside", changed: true, state: "current", message: "done", results: [{ profileId: 0, ok: true }] }, gui: () => fileApi.toggleIntegration(base, "aside", { enabled: true }), cli: ["on", "aside"] },
    { name: "Droid defaults", answer: changed("droid"), gui: () => fileApi.toggleIntegration(base, "droid", { enabled: true, binding: bind("apply"), droidReasoningDefaults: { "a/m": "high" } }), cli: ["on", "droid", "--reasoning-default", "a/m=high", "--plan-fingerprint", TOKEN] },
    { name: "Aside profiles", answer: { clientId: "aside", profiles: [asideRow(0)], total: 1, enabledCount: 1, appliedCount: 1, allEnabled: true }, gui: () => asideApi.loadAsideProfiles(base), cli: ["profiles", "aside"] },
    { name: "Hermes profiles", answer: { profiles: [status("hermes", { hermesProfile: "default" })] }, gui: () => hermesApi.loadHermesProfiles(base), cli: ["profiles", "hermes"] },
    { name: "Aside sync", answer: { ok: true, results: [{ client: "aside", profileId: 0, ok: true, changed: false }] }, gui: () => asideApi.syncAsideProfiles(base), cli: ["sync", "aside"] },
    ...nativeApiClients().flatMap(client => [true, false].map(enabled => ({
      name: `${enabled ? "on" : "off"} for ${client}`, answer: { ok: true, clientId: client, changed: true, state: "current", message: "done", desiredEnabled: enabled },
      gui: () => nativeApi.toggleNativeIntegration(base, client, enabled), cli: [enabled ? "on" : "off", client],
    }))),
    { name: "connect Antigravity with a model", answer: { ok: true, changed: true, message: "done" }, gui: () => gatewayApi.runGatewayClientAction(base, "antigravity", "connect", "a/m"), cli: ["on", "antigravity", "--model", "a/m"] },
    { name: "disconnect agy", answer: { ok: true, changed: true, message: "done", restore: "exact" }, gui: () => gatewayApi.runGatewayClientAction(base, "agy", "disconnect"), cli: ["off", "agy"] },
  ];
  function nativeApiClients(): nativeApi.NativeIntegrationClientId[] { return ["claude", "claude-desktop", "codex", "grok"]; }

  test.each(cases)("$name", async ({ answer, gui, cli }) => {
    const { sent, deps, fetchImpl } = recorder(() => answer);
    const network = spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    try { await gui(); } finally { network.mockRestore(); }
    expect(await handleClientCommand([...cli, "--json"], deps)).toBe(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(printedJson()).toEqual(answer as Record<string, unknown>);
  });

  test("list reads the four sources the dashboard overview reads", async () => {
    const { sent, deps, fetchImpl } = recorder(sources());
    const network = spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    try {
      await nativeApi.loadNativeIntegrations(base); await gatewayApi.loadGatewayClients(base);
      await cursorApi.loadCursorIntegrationStatus(base); await fileApi.loadIntegrationStates(base);
    } finally { network.mockRestore(); }
    const dashboard = sent.splice(0);
    expect(await handleClientCommand(["--json"], deps)).toBe(0);
    expect(sent).toEqual(dashboard);
  });
});

const CURSOR = { unifiedState: "off", privateInference: { installed: true, path: null, version: null }, lastSeen: null };
function sources(overrides: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    "/api/native-integrations": { clients: [status("codex", { desiredEnabled: true, disableBlocked: null })] },
    "/api/gateway-clients": { clients: [{ id: "agy", label: "agy", state: "disconnected", unifiedState: "unavailable", files: [{ path: "/fixture/agy", role: "profile", exists: false }], overrides: [], notes: [] }] },
    "/api/native-integrations/cursor": CURSOR,
    "/api/client-integrations": { clients: [status("pi"), status("omp", { installed: false, state: "absent", unifiedState: "unavailable" })] },
    ...overrides,
  };
  return ({ path }: Sent) => Object.hasOwn(answers, path) ? answers[path] : refuse(404, { error: "not_found", path, method: "GET" });
}

describe("list", () => {
  test("shows one row per client in one shape", async () => {
    const { deps } = recorder(sources());
    expect(await handleClientCommand(["list", "--json"], deps)).toBe(0);
    expect(printedJson()).toEqual({
      schema: "ocx.clients/1", unavailable: [],
      clients: [
        { clientId: "codex", family: "native", unifiedState: "on", installed: true, desiredEnabled: true, configPath: "/fixture/codex.json" },
        { clientId: "agy", family: "gateway", unifiedState: "unavailable", installed: false, desiredEnabled: null, configPath: "/fixture/agy" },
        { clientId: "cursor", family: "observed", unifiedState: "off", installed: true, desiredEnabled: null, configPath: null },
        { clientId: "pi", family: "file", unifiedState: "on", installed: true, desiredEnabled: null, configPath: "/fixture/pi.json" },
        { clientId: "omp", family: "file", unifiedState: "unavailable", installed: false, desiredEnabled: null, configPath: "/fixture/omp.json" },
      ],
    });
  });

  test("a source that fails is named, exits 1 and hides no other row", async () => {
    const { deps } = recorder(sources({ "/api/gateway-clients": refuse(500, { error: "boom" }) }));
    expect(await handleClientCommand([], deps)).toBe(1);
    expect(printed()).toMatch(/^codex +on +yes/m);
    expect(printed()).toMatch(/^pi +on +yes/m);
    expect(printedErrors()).toBe("Could not read gateway: boom");
  });

  test("a source with an answer it does not understand counts as unread", async () => {
    const { deps } = recorder(sources({ "/api/client-integrations": { clients: [{ clientId: "pi" }] } }));
    expect(await handleClientCommand(["status", "--json"], deps)).toBe(1);
    expect(printedJson().unavailable).toMatchObject([{ source: "file", status: null }]);
  });

  test.each([
    ["/api/client-integrations", { clients: [{ clientId: "pi", installed: true }] }],
    ["/api/client-integrations", { clients: [{ clientId: "pi", installed: true, state: "current", unifiedState: "later" }] }],
    ["/api/native-integrations", { clients: [{ clientId: "codex", installed: true, state: "later" }] }],
    ["/api/gateway-clients", { clients: [{ id: "agy", files: [] }] }],
    ["/api/native-integrations/cursor", { privateInference: { installed: true } }],
  ])("a state it does not know in %s is unread, never off", async (path, answer) => {
    const { deps } = recorder(sources({ [path]: answer }));
    for (const verb of ["list", "doctor"]) {
      output.mockClear();
      expect(await handleClientCommand([verb, "--json"], deps)).toBe(1);
      expect(printedJson().unavailable).toHaveLength(1);
    }
  });

  test("server text cannot drive the terminal", async () => {
    const { deps } = recorder(sources({ "/api/gateway-clients": refuse(500, { error: "\u001b[2Jboom" }) }));
    for (const verb of ["list", "doctor"]) expect(await handleClientCommand([verb], deps)).toBe(1);
    expect(printed() + printedErrors()).not.toContain("\u001b");
    expect(printedErrors()).toContain("boom");
  });

  test("without a proxy it says so once and prints no rows", async () => {
    let looked = 0;
    expect(await handleClientCommand([], { findLiveProxy: async () => { looked += 1; return null; } })).toBe(1);
    expect({ looked, rows: output.mock.calls.length }).toEqual({ looked: 1, rows: 0 });
    expect(printedErrors()).toContain("Proxy is not running");
  });
});

describe("input that names nothing valid sends nothing", () => {
  test.each([
    ["on"], ["off"], ["recover"], ["on", "nobody"], ["on", "pi", "--client", "pi"], ["wat"], ["list", "pi"],
    ["on", "cursor"], ["off", "cursor"], ["on", "codex", "--preview"], ["off", "codex", "--profile", "1"], ["on", "agy", "--model", "a/m"], ["on", "antigravity", "--overwrite-conflict"],
    ["on", "pi", "--model", "a/m"], ["off", "pi", "--overwrite-conflict", "--preview"], ["off", "pi", "--overwrite-conflict"],
    ["on", "pi", "--profile", "work"], ["on", "hermes", "--profile", "../x"], ["on", "aside", "--profile", "work"], ["on", "aside", "--preview"],
    ["on", "pi", "--preview", "--plan-fingerprint", TOKEN],
    ["recover", "aside"], ["recover", "codex"], ["recover", "agy"], ["recover", "pi", "--profile", "1"],
    ["profiles", "pi"], ["profiles"], ["sync"], ["sync", "pi"], ["history", "codex"], ["restore", "--op", "op-1", "--client", "pi"],
    ["doctor", "--profile", "1"], ["doctor", "pi", "--profile", "1"], ["doctor", "nobody"],
  ].map(argv => ({ argv })))("$argv", async ({ argv }) => {
    const { sent, deps } = recorder(() => ({}));
    expect(await handleClientCommand(argv, deps)).toBe(2);
    expect({ sent, printed: output.mock.calls }).toEqual({ sent: [], printed: [] });
  });
});

test("a switch says what it did and how to take it back", async () => {
  const { deps } = recorder(({ path }) => ({ ok: true, clientId: path.includes("hermes") ? "hermes" : "pi", state: "current", changed: path.includes("hermes"), opId: "op-9", message: "ok" }));
  expect(await handleClientCommand(["on", "hermes", "--profile", "work"], deps)).toBe(0);
  expect(await handleClientCommand(["off", "pi"], deps)).toBe(0);
  expect(output.mock.calls.flat()).toEqual([
    "hermes (work): connected. To undo: ocx client restore --op op-9 --client hermes --profile work", "pi: already disconnected.",
  ]);
});

test("an option may carry its value in one word, whichever handler reads it", async () => {
  const { sent, deps } = recorder(({ path }) => path.includes("gateway") ? { ok: true, changed: true } : status("hermes", { hermesProfile: "work", ok: true, changed: true }));
  for (const argv of [
    ["status", "hermes", "--profile=work"], ["on", "hermes", "--profile=work"], ["history", "--client=hermes", "--profile=work"],
    ["on", "antigravity", "--model=a/m"], ["on", "droid", "--reasoning-default=a/m=high", `--plan-fingerprint=${TOKEN}`],
  ]) await handleClientCommand([...argv, "--json"], deps);
  expect(sent.map(({ path, body }) => [path, body])).toEqual([
    ["/api/client-integrations/hermes?profile=work", null], ["/api/client-integrations/hermes?profile=work", { enabled: true }],
    ["/api/client-integrations/journal?client=hermes&profile=work", null], ["/api/gateway-clients/antigravity/connect", { model: "a/m" }],
    ["/api/client-integrations/droid", { enabled: true, operation: "apply", planFingerprint: TOKEN, droidReasoningDefaults: { "a/m": "high" } }],
  ]);
});

describe("a Remote Link Child", () => {
  const child = { linkId: "lnk_0123456789abcdef", homePhrase: "the Home", connection: {} as never };
  test.each([["pi", "on"], ["pi", "off"], ["codex", "on"]])("refuses to switch %s %s and names the Home command", async (client, verb) => {
    const { sent, deps } = recorder(() => ({}));
    expect(await handleClientCommand([verb, client], { ...deps, readChildContext: () => child })).toBe(5);
    expect(sent).toEqual([]);
    expect(printedErrors()).toContain(`Run on the Home: ocx route to ${client} ${verb} --device lnk_0123456789abcdef`);
  });
  test("is told that a client Remote Link does not route is switched only on the Home itself", async () => {
    for (const client of ["gemini-cli", "github-copilot", "github-copilot-app"]) {
      const { sent, deps } = recorder(() => ({}));
      const linked = { ...deps, readChildContext: () => child };
      expect(await handleClientCommand(["on", client, "--overwrite-conflict"], linked)).toBe(5);
      expect(printedErrors()).toContain(`run on the Home: ocx client on ${client} --overwrite-conflict`);
      expect(await handleClientIntegrationCommand(["disable", "--client", client], linked)).toBe(5);
      expect(printedErrors()).toContain(`run on the Home: ocx client off ${client}`);
      expect(printedErrors()).not.toContain("ocx route to " + client);
      expect(sent).toEqual([]);
    }
  });
  const link = "--device lnk_0123456789abcdef";
  test.each([
    [["on", "gemini-cli", "--plan-fingerprint", TOKEN], "ocx client on gemini-cli", true],
    [["off", "github-copilot", `--plan-fingerprint=${TOKEN}`, "--json"], "ocx client off github-copilot", true],
    [["on", "pi", "--plan-fingerprint", TOKEN], `ocx route to pi on ${link}`, false],
    [["on", "pi", "--overwrite-conflict", "--plan-fingerprint", TOKEN], `ocx route to pi on ${link} --overwrite-conflict`, false],
    [["on", "hermes", "--profile", "work"], "ocx client on hermes --profile work", false],
    [["off", "aside", "--profile", "1", "--plan-fingerprint", TOKEN], "ocx client off aside --profile 1", true],
    [["on", "droid", "--reasoning-default", "a/it's=low"], "ocx client on droid --reasoning-default 'a/it'\\''s=low'", false],
    [["on", "droid", "--reasoning-default", "a/m=high", "--reasoning-default", "a/m[1m]=low"], "ocx client on droid --reasoning-default a/m=high --reasoning-default 'a/m[1m]=low'", false],
  ] as Array<[string[], string, boolean]>)("refuses %j and names a command that works on the Home", async (argv, command, again) => {
    const { sent, deps } = recorder(() => ({}));
    expect(await handleClientCommand(argv, { ...deps, readChildContext: () => child })).toBe(5);
    expect(printedErrors().split("\n").some(line => line.endsWith(`un on the Home: ${command}`))).toBe(true);
    expect(printedErrors().includes("Make it again there first")).toBe(again);
    expect(sent).toEqual([]);
  });
  test("cannot reach an option of ocx route to through a switch", async () => {
    for (const argv of [["off", "pi", "--local"], ["on", "pi", "--device", "this"], ["on", "aside", "--accounts", "1"], ["off", "gemini-cli", "--local"]]) {
      for (const context of [child, null]) {
        const { sent, deps } = recorder(() => ({}));
        const loadLocal = () => { throw new Error("a switch must not load the local writer"); };
        expect({ argv, exit: await handleClientCommand(argv, { ...deps, readChildContext: () => context, loadLocal }), sent }).toEqual({ argv, exit: 2, sent: [] });
      }
    }
    expect(printedErrors()).not.toContain("must not load");
  });
  test("still gets a usage error for a switch that is wrong anywhere", async () => {
    for (const argv of [["on", "gemini-cli", "--profile", "x"], ["off", "gemini-cli", "--overwrite-conflict"], ["on", "gemini-cli", "--bogus"],
      ["on", "gemini-cli", "--plan-fingerprint", "x"], ["on", "aside", "--plan-fingerprint", TOKEN], ["on", "pi", "--clear-reasoning-defaults"]]) {
      const { sent, deps } = recorder(() => ({}));
      expect({ argv, exit: await handleClientCommand(argv, { ...deps, readChildContext: () => child }), sent }).toEqual({ argv, exit: 2, sent: [] });
    }
  });
  test("keeps the older spelling's refusal of a routed client's bound change", async () => {
    const { sent, deps } = recorder(() => changed("pi"));
    expect(await handleClientIntegrationCommand(["enable", "--client", "pi", "--plan-fingerprint", TOKEN], { ...deps, readChildContext: () => child })).toBe(0);
    // On a real Child the shared transport refuses this request before it is sent.
    expect(sent).toHaveLength(1);
    expect(await handleClientIntegrationCommand(["enable", "--client", "gemini-cli", "--plan-fingerprint", TOKEN], { ...deps, readChildContext: () => child })).toBe(5);
    expect(sent).toHaveLength(1);
  });
  test("is mentioned after a switch on the Home only for a client it has a default for", async () => {
    for (const [client, mentioned] of [["pi", true], ["gemini-cli", false], ["github-copilot", false]] as const) {
      errors.mockClear();
      const { deps } = recorder(() => changed(client));
      expect(await handleClientCommand(["on", client], deps)).toBe(0);
      expect(printedErrors().includes("ocx route to")).toBe(mentioned);
    }
  });
});

describe("doctor", () => {
  const files = (...clients: object[]) => sources({ "/api/client-integrations": { clients } });

  test("exits 0 when nothing needs attention, and an absent client is no finding", async () => {
    const { deps } = recorder(sources());
    expect(await handleClientCommand(["doctor"], deps)).toBe(0);
    expect(printed()).toBe("No client needs attention.");
  });

  test("names the command for each state, and only reads", async () => {
    const { sent, deps } = recorder(sources({
      "/api/native-integrations": { clients: [status("codex", { unifiedState: "modified", desiredEnabled: false }), status("grok", { unifiedState: "modified", desiredEnabled: true })] },
      "/api/gateway-clients": { clients: [{ id: "agy", state: "connected", unifiedState: "recovering", files: [] }, { id: "antigravity", state: "disconnected", unifiedState: "unavailable", unavailableEvidence: true, files: [] }] },
      "/api/client-integrations": { clients: [
        status("pi", { unifiedState: "recovering" }), status("omp", { unifiedState: "conflict", reason: "unowned-key" }),
        status("kilo", { unifiedState: "conflict", reason: "candidate-conflict" }), status("droid", { unifiedState: "unavailable" }),
        status("zcode", { supersededBy: "/fixture/other.json" }),
      ] },
    }));
    expect(await handleClientCommand(["doctor", "--json"], deps)).toBe(1);
    const report = printedJson();
    expect(report).toMatchObject({ schema: "ocx.client-doctor/1", ok: false, recovered: [], failed: [], unavailable: [] });
    expect(report.findings.map((entry: Record<string, string>) => [entry.clientId, entry.problem, entry.command])).toEqual([
      ["codex", "modified", "ocx client off codex"],
      ["grok", "modified", "ocx client on grok"],
      ["agy", "interrupted", "ocx client on agy"],
      ["antigravity", "unreadable", "ocx client status antigravity"],
      ["pi", "interrupted", "ocx client recover pi"],
      ["omp", "conflict", "ocx client on omp --overwrite-conflict --preview"],
      ["kilo", "conflict", "ocx client status kilo"],
      ["droid", "unreadable", "ocx client status droid"],
      ["zcode", "superseded", "ocx client status zcode"],
    ]);
    expect(sent.every(request => request.method === "GET")).toBe(true);
  });

  test("judges Aside and Hermes by profile", async () => {
    const { deps } = recorder(sources({
      "/api/client-integrations": { clients: [status("aside", { unifiedState: "recovering" }), status("hermes")] },
      "/api/client-integrations/aside/profiles": { profiles: [asideRow(0), asideRow(3, { unifiedState: "recovering" })] },
      "/api/client-integrations/hermes/profiles": { profiles: [status("hermes", { hermesProfile: "default", unifiedState: "modified" }), status("hermes", { hermesProfile: "work", unifiedState: "modified" })] },
    }));
    expect(await handleClientCommand(["doctor", "--json"], deps)).toBe(1);
    expect(printedJson().findings.map((entry: Record<string, string>) => entry.command)).toEqual([
      "ocx client recover aside --profile 3", "ocx client on hermes", "ocx client on hermes --profile work",
    ]);
  });

  test("an interrupted change of a profile Aside no longer lists is reported without a command that cannot work", async () => {
    const { sent, deps } = recorder(sources({
      "/api/client-integrations": { clients: [status("aside", { unifiedState: "recovering" })] },
      "/api/client-integrations/aside/profiles": { profiles: [asideRow(0)] },
    }));
    expect(await handleClientCommand(["doctor", "aside", "--retry", "--json"], deps)).toBe(1);
    expect(printedJson().findings).toEqual([expect.objectContaining({ clientId: "aside", problem: "interrupted" })]);
    expect(printed()).not.toContain('"command"');
    expect(sent.some(request => request.method === "POST")).toBe(false);
  });

  test("a client that is named but not installed is a finding", async () => {
    const { deps } = recorder(sources());
    expect(await handleClientCommand(["doctor", "omp", "--json"], deps)).toBe(1);
    expect(printedJson().findings).toMatchObject([{ clientId: "omp", problem: "not_installed" }]);
  });

  test("profiles that cannot be read are reported beside the client itself", async () => {
    const { deps } = recorder(files(status("hermes", { unifiedState: "modified" })));
    expect(await handleClientCommand(["doctor", "--json"], deps)).toBe(1);
    expect(printedJson()).toMatchObject({ findings: [{ clientId: "hermes" }], unavailable: [{ source: "hermes-profiles", status: 404 }] });
  });

  test("--retry settles each interrupted change, starts no other one and reads again", async () => {
    let state = "recovering";
    const { sent, deps } = recorder(request => {
      if (request.method === "GET") return files(status("pi", { unifiedState: state }), status("omp"))(request);
      state = "off";
      return { ok: true, clientId: "pi", changed: true, message: "settled", resume: { operation: "restore", opId: "op-7" } };
    });
    expect(await handleClientCommand(["doctor", "--retry"], deps)).toBe(0);
    expect(sent.filter(request => request.method !== "GET")).toEqual([{ method: "POST", path: "/api/client-integrations/recover", body: { clientId: "pi" } }]);
    expect(printed().split("\n")).toEqual([
      "pi: the interrupted change was settled. It did not take effect. To make it now: ocx client restore --op op-7", "No client needs attention.",
    ]);
  });

  test("a settled change is reported even when the state cannot be read again", async () => {
    let settled = false;
    const { deps } = recorder(request => {
      if (request.method === "GET") return settled ? refuse(500, { error: "boom" }) : files(status("pi", { unifiedState: "recovering" }))(request);
      settled = true;
      return { ok: true, clientId: "pi", changed: true, message: "settled", resume: { operation: "disable" } };
    });
    expect(await handleClientCommand(["doctor", "--retry", "--json"], deps)).toBe(1);
    expect(printedJson()).toMatchObject({ recovered: [{ clientId: "pi", next: "ocx client off pi" }], findings: [], unavailable: [{ status: 500, message: "boom" }] });
  });

  test("a refused recovery exits 5, keeps the finding and does not stop the next one", async () => {
    const { deps } = recorder(request => {
      const body = request.body as { clientId?: string } | null;
      if (request.method === "GET") return files(status("pi", { unifiedState: "recovering" }), status("omp", { unifiedState: "recovering" }))(request);
      return body?.clientId === "pi"
        ? refuse(409, { error: "integration config is unsafe", code: "integration_unsafe", clientId: "pi", reason: "unsafe", residual: true, message: "/fixture is missing. If it is gone for good, delete /fixture/pending-pi.json" })
        : { ok: true, clientId: "omp", changed: true, message: "settled" };
    });
    expect(await handleClientCommand(["doctor", "--retry", "--json"], deps)).toBe(5);
    const report = printedJson();
    expect(report.failed).toMatchObject([{ clientId: "pi", status: 409 }]);
    expect(report.failed[0].message).toContain("delete /fixture/pending-pi.json");
    expect(report.recovered).toMatchObject([{ clientId: "omp" }]);
    expect(report.findings).toContainEqual(expect.objectContaining({ clientId: "pi", problem: "interrupted" }));
  });
});

describe("settings that cannot be judged are not mistaken for a missing client", () => {
  const unsafe = { state: "unsafe", safetyState: "unsafe", unifiedState: "unavailable", installed: false, reason: "unresolvable-path" };
  const doctor = async (...rows: object[]) => {
    const { deps } = recorder(request => request.path.endsWith("/profiles") ? { profiles: rows.filter(row => "profileId" in row || "hermesProfile" in row) } : sources({ "/api/client-integrations": { clients: rows.filter(row => !("profileId" in row)) } })(request));
    const exit = await handleClientCommand(["doctor", "--json"], deps);
    return { exit, findings: printedJson().findings };
  };
  test("an unsafe client is reported even when its app was not detected", async () => {
    expect(await doctor(status("zcode", unsafe))).toMatchObject({ exit: 1, findings: [{ clientId: "zcode", problem: "unreadable", reason: "unresolvable-path", command: "ocx client status zcode" }] });
  });
  test("an unsafe Aside profile is reported with the server's explanation", async () => {
    expect(await doctor(status("aside", unsafe), asideRow(1, { ...unsafe, error: "It belongs to a different profile." })))
      .toMatchObject({ exit: 1, findings: [{ clientId: "aside", profile: 1, problem: "unreadable", message: "Its settings cannot be read or changed safely. It belongs to a different profile." }] });
  });
  test("an Aside that is not here needs nothing, and one that cannot be read does", async () => {
    expect(await doctor(status("aside", unsafe))).toEqual({ exit: 0, findings: [] });
    output.mockClear();
    expect(await doctor(status("aside", { ...unsafe, unavailableEvidence: true }))).toMatchObject({ exit: 1, findings: [{ clientId: "aside", problem: "unreadable" }] });
  });
});

describe("what is left of a profile Aside no longer lists is not hidden by a listed one", () => {
  const absent = { state: "absent", safetyState: "absent", unifiedState: "unavailable", installed: false };
  const evidence = { state: "absent", safetyState: "absent", unifiedState: "unavailable", unavailableEvidence: true };
  const answers = (client: string, whole: object, ...own: object[]) => recorder(sources({
    "/api/client-integrations": { clients: [status(client, whole)] },
    [`/api/client-integrations/${client}/profiles`]: { profiles: own },
  })).deps;

  test.each([
    ["everything", ["doctor"]], ["Aside alone", ["doctor", "aside"]],
  ])("a record that cannot be read beside a profile that is only not installed: %s", async (_name, argv) => {
    const deps = answers("aside", { ...evidence, installed: false }, asideRow(1, absent));
    expect(await handleClientCommand([...argv, "--json"], deps)).toBe(1);
    const report = printedJson();
    expect(report.ok).toBe(false);
    expect(report.findings.filter((finding: { problem: string }) => finding.problem === "unreadable"))
      .toEqual([expect.objectContaining({ clientId: "aside", unifiedState: "unavailable", command: "ocx client status aside" })]);
    output.mockClear();
    expect(await handleClientCommand(argv, deps)).toBe(1);
    expect(printed()).toContain("aside: Its settings cannot be read or changed safely.");
    expect(printed()).not.toContain("No client needs attention.");
  });

  test.each([
    ["one whose own file cannot be read", evidence, asideRow(1, { state: "unsafe", safetyState: "unsafe", unifiedState: "unavailable" })],
    ["one with an interrupted change of its own", { ...evidence, unifiedState: "recovering" }, asideRow(1, { unifiedState: "recovering" })],
  ])("and beside %s both are reported", async (_name, whole, own) => {
    expect(await handleClientCommand(["doctor", "--json"], answers("aside", whole, own))).toBe(1);
    expect(printedJson().findings.map((finding: { profile?: number }) => finding.profile ?? "aside")).toEqual([1, "aside"]);
  });

  test.each([
    ["everything", ["doctor"]], ["Aside alone", ["doctor", "aside"]],
  ])("an interrupted change beside one of a listed profile: %s", async (_name, argv) => {
    const interrupted = { unifiedState: "recovering" };
    const deps = answers("aside", { ...interrupted, unlistedPending: true }, asideRow(1, interrupted));
    expect(await handleClientCommand([...argv, "--json"], deps)).toBe(1);
    expect(printedJson().findings.map(({ profile, problem }: { profile?: number; problem: string }) => [profile ?? "aside", problem]))
      .toEqual([[1, "interrupted"], ["aside", "interrupted"]]);
    output.mockClear();
    expect(await handleClientCommand(argv, deps)).toBe(1);
    expect(printed()).toContain("A change that no listed Aside profile shows did not finish.");
  });

  test("an interrupted change of a listed profile alone is reported once", async () => {
    const interrupted = { unifiedState: "recovering" };
    expect(await handleClientCommand(["doctor", "--json"], answers("aside", interrupted, asideRow(1, interrupted)))).toBe(1);
    expect(printedJson().findings).toEqual([expect.objectContaining({ profile: 1, problem: "interrupted" })]);
  });

  test("without such a record a profile that is not installed still needs nothing", async () => {
    expect(await handleClientCommand(["doctor"], answers("aside", absent, asideRow(1, absent)))).toBe(0);
  });

  test("Hermes itself is its default profile and is reported once", async () => {
    const unsafe = { state: "unsafe", safetyState: "unsafe", unifiedState: "unavailable" };
    expect(await handleClientCommand(["doctor", "--json"], answers("hermes", unsafe, status("hermes", { ...unsafe, hermesProfile: "default" })))).toBe(1);
    expect(printedJson().findings).toHaveLength(1);
  });
});

test("doctor names off only where the server would accept it", async () => {
  const conflict = { state: "conflict", unifiedState: "conflict" };
  const { deps } = recorder(request => request.path.endsWith("/profiles") ? { profiles: [] } : sources({ "/api/client-integrations": { clients: [
    status("gemini-cli", { ...conflict, reason: "foreign-edit", canDisconnect: true }),
    status("kilo", { ...conflict, reason: "candidate-conflict", lastOpId: "op-1" }),
    status("droid", { ...conflict, reason: "foreign-edit", lastOpId: "op-1" }),
  ] } })(request));
  expect(await handleClientCommand(["doctor", "--json"], deps)).toBe(1);
  expect(printedJson().findings.map((finding: { clientId: string; message: string }) => [finding.clientId, finding.message.includes(`ocx client off ${finding.clientId}`)]))
    .toEqual([["gemini-cli", true], ["kilo", true], ["droid", false]]);
});

describe("a row that answers for something else is not repaired", () => {
  const recovering = { unifiedState: "recovering" };
  test.each([
    ["another Hermes profile", ["hermes", "--profile", "work"], status("hermes", { hermesProfile: "default", ...recovering })],
    ["a Hermes row without a profile", ["hermes", "--profile", "work"], status("hermes", recovering)],
    ["another client", ["hermes", "--profile", "work"], status("pi", { hermesProfile: "work", ...recovering })],
    ["another Aside profile", ["aside", "--profile", "1"], asideRow(2, recovering)],
  ] as Array<[string, string[], object]>)("doctor --retry: %s", async (_name, args, answer) => {
    const { sent, deps } = recorder(() => answer);
    expect(await handleClientCommand(["doctor", ...args, "--retry", "--json"], deps)).toBe(1);
    expect(sent.map(request => request.method)).toEqual(["GET"]);
    expect(printed()).toBe("");
    expect(printedErrors()).toContain("answered for another client or profile");
  });
  test("a profile list of another client is reported as unread and starts no recovery", async () => {
    const { sent, deps } = recorder(request => request.path === "/api/client-integrations/hermes/profiles"
      ? { profiles: [status("pi", { hermesProfile: "work", ...recovering })] }
      : { clients: [status("hermes")] });
    expect(await handleClientCommand(["doctor", "hermes", "--retry", "--json"], deps)).toBe(1);
    expect(sent.every(request => request.method === "GET")).toBe(true);
    expect(printedJson().unavailable).toMatchObject([{ source: "hermes-profiles" }]);
  });
  test("the profile that was asked for is repaired", async () => {
    for (const [client, profile, row] of [["hermes", "default", status("hermes", { hermesProfile: "default", ...recovering })], ["aside", "0", asideRow(0, recovering)]] as const) {
      const { sent, deps } = recorder(request => request.method === "GET" ? row : { ok: true, clientId: client, ...(client === "aside" ? { profileId: 0 } : {}), changed: true, message: "settled" });
      await handleClientCommand(["doctor", client, "--profile", profile, "--retry", "--json"], deps);
      expect(sent.filter(request => request.method === "POST")).toHaveLength(1);
    }
  });
});

test("history remove takes Aside with or without a profile, and Hermes only with one", async () => {
  const removed = (clientId: string) => recorder(() => ({ ok: true, opId: "op-1", clientId, ...(clientId === "aside" ? { profileId: 4 } : {}), snapshotRemoved: true }));
  const aside = removed("aside");
  expect(await handleClientCommand(["history", "remove", "--client", "aside", "--op", "op-1", "--yes"], aside.deps)).toBe(0);
  expect(aside.sent).toMatchObject([{ method: "DELETE", path: "/api/client-integrations/aside/profiles/journal?opId=op-1" }]);
  const hermes = removed("hermes");
  expect(await handleClientCommand(["history", "remove", "--client", "hermes", "--op", "op-1", "--yes"], hermes.deps)).toBe(2);
  expect(hermes.sent).toEqual([]);
});

describe("help describes the spelling that was asked for", () => {
  const helpOf = (...path: string[]) => {
    const lines: string[] = [];
    printSubcommandUsage(path[0], path, { write: line => lines.push(line) });
    return lines.join("\n");
  };
  test("every ocx client command has its own grammar", () => {
    const usages = CLIENT_COMMAND_USAGE.split("\n").map(line => line.trim()).filter(line => line.startsWith("ocx client"));
    for (const usage of usages) {
      const verb = /^ocx client (?:\[list\]|(history remove|\w+))/.exec(usage)?.[1] ?? "list";
      expect(helpOf("client", ...verb.split(" "))).toStartWith(`Usage: ${usage}\n`);
    }
    expect(usages).toHaveLength(12);
    expect(helpOf("client")).not.toContain("ocx help integration client");
    for (const [alias, verb] of [["show", "status"], ["enable", "on"], ["disable", "off"], ["journal", "history"]] as const) {
      expect(helpOf("client", alias)).toBe(helpOf("client", verb));
    }
  });
  test("status and sync say what they do here, not what the older spelling does", () => {
    expect(helpOf("client", "status")).toContain("ocx.clients/1");
    expect(helpOf("client", "sync")).toStartWith("Usage: ocx client sync aside [--json]\n");
    expect(helpOf("integration", "client", "sync")).toStartWith("Usage: ocx integration client sync --client aside");
  });
  test("the older list is described as the older list", () => {
    const older = helpOf("integration", "client", "list");
    expect(older).toStartWith("Usage: ocx integration client list [--client <id>]");
    expect(older).not.toContain("ocx.clients/1");
    expect(helpOf("integration", "client")).not.toContain("List every client OpenCodex can connect");
    expect(resolveHelpPath(["integration", "client", "status"])).toMatchObject({ kind: "capability", capability: { command: ["integration", "client", "status"] } });
  });
});

test.each([
  ...["list", "status", "status codex", "status agy", "status pi", "on codex", "on agy", "on pi", "off pi", "doctor", "doctor pi",
    "doctor hermes --profile work", "recover pi", "profiles hermes", "sync aside", "history", "restore --op op-1"].map(command => [command, "\\x1b[31mRED"]),
  // These answer with a sentence of their own and never quote the server.
  ...["status cursor", "on pi --preview", "preview pi --operation apply", "history remove --op op-1 --yes"].map(command => [command, "before retrying"]),
] as Array<[string, string]>)("%s: a server's error text cannot control the terminal", async (command, shown) => {
  const text = "bad\u001b[31mRED\u001b[0m";
  const { sent, deps } = recorder(() => refuse(500, { error: text, message: text }));
  expect(await handleClientCommand(command.split(" "), deps)).toBe(1);
  expect(sent.length).toBeGreaterThan(0);
  expect(printed() + printedErrors()).toContain(shown);
  expect(printed() + printedErrors()).not.toContain("\u001b");
});

test("the older spelling keeps its reduced receipt, and takes a Hermes profile too", async () => {
  const { sent, deps } = recorder(() => changed("hermes"));
  expect(await handleClientIntegrationCommand(["enable", "--client", "hermes", "--profile", "work", "--plan-fingerprint", TOKEN, "--json"], deps)).toBe(0);
  expect(sent).toEqual([{ method: "PUT", path: "/api/client-integrations/hermes?profile=work", body: { enabled: true, operation: "apply", planFingerprint: TOKEN } }]);
  expect(printedJson()).toEqual({ ok: true, clientId: "hermes", state: "current", operation: "apply", changed: true, opId: "op-1" });
  // Remote Link does not route a named profile, so there is no Child to mention.
  expect(errors.mock.calls).toEqual([]);
});

describe("against the real management routes", () => {
  const CONFIG = {
    port: 10100, hostname: "127.0.0.1", defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "test-placeholder", liveModels: false, models: ["m1"], modelContextWindows: { m1: 128_000 } } },
  } as unknown as OcxConfig;
  const PI_BEFORE = '{\n  "user_note": "keep"\n}\n';
  const HERMES_BEFORE = "# mine\nmodel:\n  default: other/model\n";
  let root: string, home: string, store: IntegrationStateStore, config: OcxConfig, deps: RouteToDeps;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-client-command-"));
    home = join(root, "home");
    store = createIntegrationStateStore(join(root, "store", "integrations"));
    config = structuredClone(CONFIG);
    setIntegrationMutationFlightTestHooks({ store });
    setIntegrationPathTestHooks({ env: {}, home });
    deps = {
      baseUrl: "http://127.0.0.1:10100", readChildContext: () => null,
      fetchImpl: (async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        headers.set("Host", url.host);
        if (init?.body) headers.set("content-type", "application/json");
        return (await handleManagementAPI(new Request(url, { method: init?.method, headers, body: init?.body }), url, config, {
          saveConfigPreservingClaudeCode: () => {}, createManagementConvergeCodex: catalogConvergenceFactory(),
        }))!;
      }) as typeof fetch,
    };
  });
  afterEach(() => {
    setIntegrationMutationFlightTestHooks(null);
    setIntegrationPathTestHooks(null);
    removeTreeWithRetry(root);
  });
  async function json(expected: number, ...argv: string[]): Promise<Record<string, any>> {
    output.mockClear();
    expect({ argv, exit: await handleClientCommand([...argv, "--json"], deps), errors: errors.mock.calls.filter(call => String(call[0]).startsWith("Error")) }).toEqual({ argv, exit: expected, errors: [] });
    return printedJson();
  }
  function install(path: string, text: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }
  const installPi = () => install(INTEGRATION_CLIENTS.pi.configPath({}, home), PI_BEFORE);

  test("on adds only its own settings and off takes only those back", async () => {
    const path = installPi();
    expect(await json(0, "on", "pi")).toMatchObject({ ok: true, clientId: "pi", changed: true });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ user_note: "keep", providers: { opencodex: {} } });
    expect(await json(0, "status", "pi")).toMatchObject({ clientId: "pi", unifiedState: "on" });
    expect(await json(0, "off", "pi")).toMatchObject({ ok: true, changed: true });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ user_note: "keep" });
  });

  test("an interrupted change is found, settled and only then made again", async () => {
    const path = installPi();
    await json(0, "on", "pi");
    interruptLatestChange(store, "pi", readFileSync(path, "utf8"));
    writeFileSync(path, PI_BEFORE);
    expect((await json(1, "doctor", "pi")).findings).toMatchObject([{ problem: "interrupted", command: "ocx client recover pi" }]);
    const report = await json(0, "doctor", "pi", "--retry");
    expect(report).toMatchObject({ ok: true, findings: [], recovered: [{ clientId: "pi", next: "ocx client on pi", result: { changed: true, resume: { operation: "apply" } } }] });
    expect({ text: readFileSync(path, "utf8"), pending: readdirSync(store.root).filter(name => name.includes("pending-")) }).toEqual({ text: PI_BEFORE, pending: [] });
    expect(await json(0, "recover", "pi")).toMatchObject({ ok: true, changed: false });
  });

  test("a recovery the server refuses exits 5 and names the record in the way", async () => {
    const path = installPi();
    await json(0, "on", "pi");
    interruptLatestChange(store, "pi", readFileSync(path, "utf8"));
    renameSync(dirname(path), join(root, "away"));
    expect(await handleClientCommand(["recover", "pi"], deps)).toBe(5);
    expect(printedErrors()).toContain(readdirSync(store.root).find(name => name.includes("pending-"))!);
    expect(existsSync(path)).toBe(false);
  });

  test.each([["work", ["--profile", "work"]], ["default", ["--profile", "default"]], ["the default without a name", []]])("Hermes %s: a preview binds the change, the change binds its undo, and a stale one is refused", async (name, flags) => {
    const hermesHome = INTEGRATION_CLIENTS.hermes.detectDir({}, home);
    const main = install(join(hermesHome, "config.yaml"), HERMES_BEFORE);
    const work = install(join(hermesHome, "profiles", "work", "config.yaml"), HERMES_BEFORE);
    const [mine, other] = name === "work" ? [work, main] : [main, work];
    await loadExportModels(config);
    const first = await json(0, "on", "hermes", ...flags, "--preview");
    expect(first).toMatchObject({ clientId: "hermes", operation: "apply", canApply: true, willChange: true });
    const bound = ["--plan-fingerprint", first.fingerprint as string];
    expect(await json(0, "on", "hermes", ...flags, ...bound)).toMatchObject({ ok: true, clientId: "hermes", changed: true, message: expect.any(String) });
    expect({ mine: readFileSync(mine, "utf8").includes("opencodex"), other: readFileSync(other, "utf8") }).toEqual({ mine: true, other: HERMES_BEFORE });

    expect(await handleClientCommand(["on", "hermes", ...flags, ...bound], deps)).toBe(5);
    expect(printedErrors()).toContain("preview is stale");
    errors.mockClear();

    const opId = (await json(0, "history", "hermes", ...flags)).operations[0].opId as string;
    const scope = flags.length === 0 ? [] : ["--client", "hermes", ...flags];
    const undo = await json(0, "restore", "--op", opId, ...scope, "--preview");
    expect(await json(0, "restore", "--op", opId, ...scope, "--plan-fingerprint", undo.fingerprint as string)).toMatchObject({ ok: true, clientId: "hermes" });
    expect(readFileSync(mine, "utf8")).toBe(HERMES_BEFORE);
    expect((await json(0, "profiles", "hermes")).profiles.map((row: Record<string, string>) => [row.hermesProfile, row.unifiedState])).toEqual([["default", "off"], ["work", "off"]]);
  });

  const fileFindings = async (expected: number, ...argv: string[]) =>
    (await json(expected, "doctor", ...argv)).findings.filter((finding: { clientId: string }) => Object.hasOwn(INTEGRATION_CLIENTS, finding.clientId));
  function installAside(accounts: string): string {
    const aside = join(home, ".aside");
    for (const id of ["0", "1"]) mkdirSync(join(aside, "u", id), { recursive: true });
    return install(join(aside, "accounts.json"), accounts);
  }
  const ACCOUNTS = JSON.stringify({ currentAccountId: 0, accounts: [{ id: 0 }, { id: 1 }] });

  test("clients that are not on this machine are not findings", async () => {
    mkdirSync(home, { recursive: true });
    const report = await handleClientCommand(["doctor", "--json"], deps).then(() => printedJson());
    expect(report.findings.filter((finding: { clientId: string }) => Object.hasOwn(INTEGRATION_CLIENTS, finding.clientId))).toEqual([]);
  });

  test("an Aside profile whose record belongs to another file is a finding", async () => {
    installAside(ACCOUNTS);
    await loadExportModels(config);
    await json(0, "on", "aside", "--profile", "1");
    const owner = [store, createIntegrationStateStore(join(store.root, "aside-profiles", "1"))].find(candidate => candidate.readRecords().aside)!;
    owner.putRecord({ ...owner.readRecords().aside!, configPath: join(home, "elsewhere.json") });
    for (const argv of [["aside"], ["aside", "--profile", "1"]]) {
      expect(await fileFindings(1, ...argv)).toContainEqual(expect.objectContaining({
        clientId: "aside", profile: 1, problem: "unreadable", reason: "unresolvable-path", message: expect.stringContaining("belongs to a different profile"),
      }));
    }
  });

  const problemsOf = async (clientId: string) => {
    output.mockClear();
    await handleClientCommand(["doctor", "--json"], deps);
    return printedJson().findings.filter((finding: { clientId: string }) => finding.clientId === clientId).map((finding: { problem: string }) => finding.problem);
  };
  const asideProblems = () => problemsOf("aside");
  test("an Aside whose account list is damaged is a finding", async () => {
    installAside("{invalid");
    expect(await fileFindings(1, "aside")).toMatchObject([{ clientId: "aside", problem: "unreadable", message: expect.stringContaining("not readable JSON") }]);
  });
  test("an Aside home that is a file is a finding, and one without an account list is not", async () => {
    install(join(home, ".aside"), "");
    expect(await asideProblems()).toEqual(["unreadable"]);
    rmSync(join(home, ".aside"));
    mkdirSync(join(home, ".aside"));
    output.mockClear();
    expect(await asideProblems()).toEqual([]);
  });
  test.skipIf(process.platform === "win32").each(["the account list", "the Aside home"])("a dangling link in place of %s is a finding", async place => {
    mkdirSync(place === "the Aside home" ? home : join(home, ".aside"), { recursive: true });
    symlinkSync(join(root, "missing"), place === "the Aside home" ? join(home, ".aside") : join(home, ".aside", "accounts.json"));
    expect(await asideProblems()).toEqual(["unreadable"]);
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an Aside home that cannot be entered is a finding", async () => {
    installAside(ACCOUNTS);
    chmodSync(join(home, ".aside"), 0o000);
    try { expect(await asideProblems()).toEqual(["unreadable"]); }
    finally { chmodSync(join(home, ".aside"), 0o700); }
  });

  test.each(["0", "1"])("an interrupted change of Aside profile %s stays a finding after the account list, and Aside, are gone", async profile => {
    const list = installAside(ACCOUNTS);
    await loadExportModels(config);
    await json(0, "on", "aside", "--profile", profile);
    const owner = [store, createIntegrationStateStore(join(store.root, "aside-profiles", profile))].find(candidate => candidate.readRecords().aside)!;
    interruptLatestChange(owner, "aside", readFileSync(owner.readRecords().aside!.configPath, "utf8"));
    for (const path of [list, dirname(list)]) {
      rmSync(path, { recursive: true });
      output.mockClear();
      expect(await asideProblems()).toEqual(["interrupted"]);
    }
  });
  test("a store that cannot be read is a finding even without Aside", async () => {
    install(join(store.root, "aside-profiles", "not-a-profile"), "");
    expect(await asideProblems()).toEqual(["unreadable"]);
  });

  test("Gemini CLI connects, and a setting the user changed stays when it is switched off", async () => {
    const gemini = INTEGRATION_CLIENTS["gemini-cli"];
    mkdirSync(gemini.detectDir({}, home), { recursive: true });
    const env = gemini.configPath({}, home);
    const settings = join(dirname(env), "settings.json");
    expect((await json(0, "on", "gemini-cli"))).toMatchObject({ ok: true, clientId: "gemini-cli", changed: true });
    expect(readFileSync(env, "utf8")).toContain("GOOGLE_GEMINI_BASE_URL=");
    expect(await fileFindings(0, "gemini-cli")).toEqual([]);

    writeFileSync(settings, readFileSync(settings, "utf8").replace("gemini-api-key", "oauth-personal"));
    const mine = readFileSync(settings, "utf8");
    expect(await fileFindings(1, "gemini-cli")).toMatchObject([{ problem: "conflict", message: expect.stringContaining("ocx client off gemini-cli") }]);
    expect(await json(0, "off", "gemini-cli")).toMatchObject({ ok: true, changed: true });
    expect({ env: existsSync(env), settings: readFileSync(settings, "utf8") }).toEqual({ env: false, settings: mine });
    // Now it is a Gemini CLI with a Google sign-in, like that of a user who never connected it.
    expect(await problemsOf("gemini-cli")).toEqual([]);
    output.mockClear();
    expect(await fileFindings(1, "gemini-cli")).toMatchObject([{ problem: "conflict", reason: "unowned-key" }]);
  });

  test("a Hermes profile that does not exist exits 4", async () => {
    install(join(INTEGRATION_CLIENTS.hermes.detectDir({}, home), "config.yaml"), HERMES_BEFORE);
    expect(await handleClientCommand(["status", "hermes", "--profile", "ghost"], deps)).toBe(4);
  });
});
