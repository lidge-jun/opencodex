/** Config warnings and refusals name key paths, and a path never identifies an account, a device or a key row. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, getDefaultConfig, loadConfig, readConfigDiagnostics, saveConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import { configFieldShape } from "../../src/config/schema/unknown-field-shapes";
import { unknownFieldPaths, type FieldShape } from "../../src/config/unknown-fields";
import { persistRoutingSelection } from "../../src/codex/routing/active-account";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Json = Record<string, any>;

// The forms an account id takes in the file: a bare UUID, a chosen or derived name, and an email address.
const IDS = ["7c9e6679-7425-40de-944b-e07fc1f90ae7", "team-account-two", "owner@example.test"];
const DEVICE = "lnk_0123456789abcdef";
const AT = "2026-01-02T03:04:05.000Z";

let home = "";
let previousHome: string | undefined;
let logged: string[] = [];
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-config-paths-"));
  process.env.OPENCODEX_HOME = home;
  logged = [];
  spies = (["log", "info", "warn", "error", "debug"] as const).map(method =>
    spyOn(console, method).mockImplementation((...values: unknown[]) => { logged.push(values.map(value => typeof value === "string" ? value : Bun.inspect(value)).join(" ")); }));
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function write(document: Json): void {
  writeFileSync(getConfigPath(), JSON.stringify(document, null, 2) + "\n");
}

function expectNoIdentifier(text: string): void {
  for (const id of [...IDS, DEVICE]) expect(text).not.toContain(id);
}

function rows(row: Json): Json {
  return Object.fromEntries(IDS.map(id => [id, structuredClone(row)]));
}

/** The error, with everything a logger would print of it. */
function refusal(save: () => void): { message: string; printed: string } {
  try { save(); } catch (error) {
    return { message: (error as Error).message, printed: `${Bun.inspect(error)} ${JSON.stringify(error)} ${(error as Error).stack}` };
  }
  throw new Error("the save was not refused");
}

/** For every map of the config: a document whose only unknown field is below a row called `row`. */
function mapDocuments(shape: FieldShape, row: string): Map<string, unknown> {
  const found = new Map<string, unknown>();
  /** The nearest closed object below, holding an unknown field. */
  const below = (at: FieldShape): unknown => {
    if (at.kind === "array") { const item = below(at.element); return item === undefined ? undefined : [item]; }
    if (at.kind === "record") { const item = below(at.value); return item === undefined ? undefined : { x: item }; }
    if (at.kind !== "object") return undefined;
    if (!at.open) return { futureField: 1 };
    for (const [key, field] of at.fields) { const item = below(field); if (item !== undefined) return { [key]: item }; }
    return undefined;
  };
  const walk = (at: FieldShape, path: string, wrap: (value: unknown) => unknown): void => {
    if (at.kind === "array") walk(at.element, `${path}[]`, value => wrap([value]));
    else if (at.kind === "record") {
      const value = below(at.value);
      if (value !== undefined) found.set(path, wrap({ [row]: value }));
      walk(at.value, `${path}.*`, inner => wrap({ x: inner }));
    } else if (at.kind === "object") for (const [key, field] of at.fields) walk(field, path ? `${path}.${key}` : key, value => wrap({ [key]: value }));
  };
  walk(shape, "", value => value);
  return found;
}

describe("config paths in messages", () => {
  test("loading and saving a later build's fields prints no account or device id", () => {
    const document = {
      ...getDefaultConfig(),
      codexAccounts: IDS.map(id => ({ id, email: "owner@example.test", isMain: false, egress: { proxy: "direct", futureField: 1 } })),
      codexAccountPauseState: rows({ revision: "r1", futureField: 1, details: { reason: "later", pausedAt: 1, futureField: 1 } }),
      codexQuotaActivationHolds: rows({ weekly: 5, futureField: 1 }),
      codexQuotaAutoRefresh: rows({ weekly: true, futureField: 1 }),
      fallback: { devices: { [DEVICE]: { localFallback: true, futureField: 1 } } },
      // A later build may key a block by account where this one has a fixed key list.
      privacy: { maskEmails: false, [IDS[0]!]: 1, [IDS[2]!]: 1 },
    };
    write(document);
    const config = loadConfig();
    config.port = 23999;
    saveConfig(config);
    const text = [...logged, ...(readConfigDiagnostics().warnings ?? [])].join("\n");
    expectNoIdentifier(text);
    // The setting is still named, once for all of its rows.
    for (const path of ["codexAccountPauseState.*.futureField", "codexAccountPauseState.*.details.futureField", "codexQuotaActivationHolds.*.futureField",
      "codexQuotaAutoRefresh.*.futureField", "fallback.devices.*.futureField"]) {
      const counts = logged.filter(line => line.includes(path)).map(line => line.split(path).length - 1);
      expect([path, [...new Set(counts)]]).toEqual([path, [1]]);
    }
    expect(text).toContain("codexAccounts.1.egress.futureField");
    // The file keeps every row under its own name.
    const saved = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Json;
    for (const key of ["codexAccounts", "codexAccountPauseState", "codexQuotaActivationHolds", "codexQuotaAutoRefresh", "fallback", "privacy"] as const) {
      expect([key, saved[key]]).toEqual([key, document[key]]);
    }
  });

  test("only maps named by provider, model or combo print their row names", () => {
    const printed = [...mapDocuments(configFieldShape(), "private-row")]
      .map(([pattern, document]) => ({ pattern, paths: unknownFieldPaths(configFieldShape(), document) }));
    for (const { pattern, paths } of printed) expect([pattern, paths.length]).toEqual([pattern, 1]);
    // A new map keyed by an account, a device or anything private must stay out of this list.
    expect(printed.filter(({ paths }) => paths[0]!.includes("private-row")).map(({ pattern }) => pattern).sort()).toEqual([
      "claudeCode.desktopProfile.assignments", "combos", "fallback.providers", "fallback.routes", "providers",
      "providers.*.modelCapabilities", "providers.*.modelCapabilityProbes", "providers.*.modelCosts", "providers.*.modelOpenRouterRouting",
      "providers.*.modelPriceReferences", "providers.*.modelVercelGatewayRouting", "providers.*.requestPacing.models",
    ]);
    expect(printed.filter(({ paths }) => !paths[0]!.includes("private-row")).map(({ pattern }) => pattern).sort()).toEqual([
      "codexAccountPauseState", "codexQuotaActivationHolds", "codexQuotaAutoRefresh", "fallback.devices",
      "providers.*.modelPersistent",
    ]);
  });

  test("a refused edit names the setting without the row's id", () => {
    const [account, name] = IDS as [string, string];
    const key = (id: string, extra: Json = {}): Json => ({ id, name: "ci", key: `ocx_${id.length}`, createdAt: AT, ...extra });
    write({
      ...getDefaultConfig(),
      codexQuotaAutoRefresh: { [account]: { weekly: true, futureField: 1 } },
      apiKeys: [key("first"), key(name, { pendingRotation: { id: "r", key: "ocx_next", createdAt: AT, expiresAt: AT, futureField: 1 } })],
    });
    const edits: [string, (config: Json) => void][] = [
      ["codexQuotaAutoRefresh", config => { config.codexQuotaAutoRefresh = { [account]: { weekly: false } }; }],
      ["apiKeys.1.pendingRotation", config => { config.apiKeys[1].pendingRotation = { id: "mine", key: "ocx_mine", createdAt: AT, expiresAt: AT }; }],
    ];
    for (const live of [false, true]) for (const [path, edit] of edits) {
      const config = loadConfig();
      if (live) armClaudeCodeBaseline(config);
      edit(config as unknown as Json);
      const refused = refusal(() => live ? saveConfigPreservingClaudeCode(config) : saveConfig(config));
      expect(refused.message).toContain(path);
      expectNoIdentifier(refused.message);
      expectNoIdentifier(refused.printed);
    }
    expectNoIdentifier(logged.join("\n"));
  });

  test("a selection that cannot be saved is logged without an account id", () => {
    const row = { id: IDS[1]!, name: "ci", key: "ocx_datakey", createdAt: AT, pendingRotation: { id: "r", key: "ocx_next", createdAt: AT, expiresAt: AT, futureField: 1 } };
    write({ ...getDefaultConfig(), codexQuotaAutoRefresh: rows({ weekly: true, futureField: 1 }), apiKeys: [row] });
    const config = loadConfig();
    armClaudeCodeBaseline(config);
    config.apiKeys![0]!.pendingRotation = { id: "mine", key: "ocx_mine", createdAt: AT, expiresAt: AT };
    persistRoutingSelection(config);
    const text = logged.join("\n");
    expect(text).toContain("The selected Codex account was not saved");
    expect(text).toContain("apiKeys.0.pendingRotation");
    expectNoIdentifier(text);
  });
});
