import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adjustCatalogForCodex, catalogAdjustmentNotice } from "../../src/client/catalog-adjustment";
import { assertClientCatalogCompatible, ClientCatalogIncompatibleError, inspectClientCatalogReadiness } from "../../src/client/catalog-compatibility";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmModuleGraph } from "../helpers/cold-spawn-warmup";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

/** Codex 0.137.0: a closed list, so any other level makes it exit. */
const OLD = new Set(["low", "medium", "high", "xhigh"]);
const row = (slug: string, levels: string[], defaultLevel?: string) => ({
  slug, supported_reasoning_levels: levels.map(effort => ({ effort, description: `about ${effort}` })),
  ...(defaultLevel ? { default_reasoning_level: defaultLevel } : {}), context_window: 1000,
});
const CHILD_IMPORT = `const { disconnectClient, syncConnectedClient } = require("./src/client/connect");`;
const mockLimit = (bytes: number) => `
  const path = "./src/server/catalog-download";
  const real = require(path);
  require("bun:test").mock.module(path, () => ({ ...real, MAX_REMOTE_CATALOG_BYTES: ${bytes} }));
`;
const catalog = (...models: object[]) => JSON.stringify({ models });
type Row = ReturnType<typeof row>;
const levels = (model: Row) => model.supported_reasoning_levels.map(level => level.effort);
const adjusted = (body: string, supported = OLD, version: string | null = "0.137.0") => {
  const result = adjustCatalogForCodex(body, supported, version);
  return result && { ...JSON.parse(result.body) as { models: Row[] }, adjustment: result.adjustment };
};

describe("a catalog with a level this Codex cannot use (#10018)", () => {
  test("only the affected model changes", () => {
    const [a, b] = [row("vendor/a", ["low", "high"], "high"), row("vendor/b", ["medium"])];
    const result = adjusted(catalog(a, row("vendor/new", ["low", "high", "future"], "low"), b))!;
    expect(result.models).toEqual([a, row("vendor/new", ["low", "high"], "low"), b]);
    expect(result.adjustment).toEqual({
      removedLevels: ["future"], changedModels: [{ model: "vendor/new" }], omittedModels: [],
    });
  });

  test("persistent is removed before Codex 0.177.0, and other new levels stay from 0.138.0", () => {
    const result = adjusted(catalog(row("vendor/new", ["low", "future", "persistent"], "future")), OLD, "0.176.0")!;
    expect(levels(result.models[0]!)).toEqual(["low", "future"]);
    expect(result.models[0]!.default_reasoning_level).toBe("future");
  });

  test.each([
    ["max", ["low", "high", "xhigh", "max"], "xhigh"],
    ["ultra", ["low", "medium", "ultra"], "medium"],
    ["future", ["low", "medium", "high", "future"], "medium"],
    ["future", ["low", "future"], "low"],
    ["future", ["high", "xhigh", "future"], "high"],
    ["future", ["none", "future"], "none"],
    ["future", ["none", "high", "future"], "high"],
  ])("a removed default %s in %p becomes %s", (removed, all, expected) => {
    const result = adjusted(catalog(row("vendor/new", all, removed)))!;
    expect(result.models[0]!.default_reasoning_level).toBe(expected);
    expect(result.adjustment.changedModels).toEqual([{ model: "vendor/new", defaultLevel: expected }]);
  });

  test("a model without a usable level is left out, and never given levels it does not have", () => {
    const result = adjusted(catalog(row("vendor/a", ["low"]), row("vendor/only", ["future"], "future")))!;
    expect(result.models.map(model => model.slug)).toEqual(["vendor/a"]);
    expect(result.adjustment.omittedModels).toEqual(["vendor/only"]);
    expect(result.adjustment.omittedContextWindows).toEqual({ "vendor/only": 1000 });
    expect(adjusted(catalog(row("vendor/only", ["future"])))).toBeUndefined();
  });

  test("a reviewer row does not stay without an ordinary native model", () => {
    const result = adjusted(catalog(row("gpt-5.5", ["future"]), row("codex-auto-review", ["low"]), row("vendor/a", ["low"])))!;
    expect(result.models.map(model => model.slug)).toEqual(["vendor/a"]);
    expect(result.adjustment.omittedModels).toEqual(["gpt-5.5", "codex-auto-review"]);
    expect(result.adjustment.omittedContextWindows).toEqual({ "gpt-5.5": 1000, "codex-auto-review": 1000 });
  });

  test("omittedContextWindows records positive finite windows for omitted models and skips missing or invalid ones (#10035)", () => {
    const million = { ...row("vendor/new", ["future"]), context_window: 1_000_000 };
    const noWindow = { slug: "vendor/no-window", supported_reasoning_levels: [{ effort: "future", description: "future" }] };
    const zeroWindow = { ...row("vendor/zero-window", ["future"]), context_window: 0 };
    const result = adjusted(catalog(row("vendor/a", ["low"]), million, noWindow, zeroWindow))!;
    expect(result.models.map(model => model.slug)).toEqual(["vendor/a"]);
    expect(result.adjustment.omittedModels).toEqual(["vendor/new", "vendor/no-window", "vendor/zero-window"]);
    expect(result.adjustment.omittedContextWindows).toEqual({ "vendor/new": 1_000_000 });
    // Catalog without omitted models does not carry omittedContextWindows.
    const kept = adjusted(catalog(row("vendor/a", ["low", "future"])))!;
    expect(kept.adjustment.omittedContextWindows).toBeUndefined();
  });

  test("a model with an empty level name is left out as a whole, and the message names it", () => {
    const result = adjusted(catalog(row("vendor/a", ["low"]), row("vendor/b", ["low", "", "future"])))!;
    expect(result.models.map(model => model.slug)).toEqual(["vendor/a"]);
    const notice = catalogAdjustmentNotice(result.adjustment, join(tmpdir(), "ocx-no-such-catalog.json"))!;
    expect(notice).toBe("Left out, because Codex cannot read its reasoning levels: vendor/b. Correct or remove it on the Hub, then run `ocx sync`.");
  });

  test("the message names at most three models", () => {
    const { adjustment } = adjustCatalogForCodex(catalog(...["a", "b", "c", "d", "e"].map(name => row(name, ["low", "future"]))), OLD, null)!;
    expect(catalogAdjustmentNotice(adjustment, join(tmpdir(), "ocx-no-such-catalog.json"))).toContain("Removed from a, b, c and 2 more.");
  });

  test("a long list of levels stays a short message", () => {
    const many = Array.from({ length: 5_000 }, (_, i) => `new-${i}`);
    const { adjustment } = adjustCatalogForCodex(catalog(row("vendor/a", ["low", ...many])), OLD, null)!;
    expect(catalogAdjustmentNotice(adjustment, join(tmpdir(), "ocx-no-such-catalog.json"))!.length).toBeLessThan(300);
  });

  test("only the displayed names are shortened, including defaults and refusal reasons", () => {
    const name = "a".repeat(95) + "🧑" + "한".repeat(2_000);
    const effort = "\u001b" + "x".repeat(2_000);
    const body = catalog(row(name, ["low", effort], effort));
    const { adjustment, body: copy } = adjustCatalogForCodex(body, OLD, "0.137.0")!;
    expect(JSON.parse(copy).models[0].slug).toBe(name);
    expect(adjustment.changedModels).toEqual([{ model: name, defaultLevel: "low" }]);
    expect(adjustment.removedLevels).toEqual([effort]);
    const notice = catalogAdjustmentNotice(adjustment, join(tmpdir(), "ocx-no-such-catalog.json"))!;
    const refusal = new ClientCatalogIncompatibleError([effort], [name]);
    const ready = inspectClientCatalogReadiness("present", body, { supportedEfforts: () => OLD });
    if (ready.kind !== "incompatible") throw new Error("expected the installed catalog to be incompatible");
    for (const line of [notice, refusal.message, ready.reason]) {
      expect(line.length).toBeLessThan(900);
      expect(line).toContain("a".repeat(95) + "…");
      expect(line).not.toMatch(/[\uD800-\uDBFF]/);
    }
    expect(notice).not.toContain("\u001b");
    expect(refusal.message).toContain("\u001b");
    expect(ready.reason).toContain("\u001b");
    expect(notice).toContain("… (low)");
    expect(ready.affectedModels).toEqual([name]);
  });

  test("a name from the Hub cannot control the terminal", () => {
    const { adjustment } = adjustCatalogForCodex(catalog(row("vendor/\u001b[2Jnew", ["low", "future"])), OLD, null)!;
    const notice = catalogAdjustmentNotice(adjustment, join(tmpdir(), "ocx-no-such-catalog.json"))!;
    expect(notice).toContain("Removed from vendor/");
    expect(notice).not.toContain("\u001b");
  });
});

describe("the catalog gate", () => {
  const partly = catalog(row("vendor/a", ["low"]), row("vendor/new", ["low", "future"]));
  const old = { supportedEfforts: () => OLD, observedVersion: () => "0.137.0" };
  const written = (body: string, deps: Parameters<typeof assertClientCatalogCompatible>[1]) => {
    let result = body;
    assertClientCatalogCompatible(body, deps, bytes => { result = bytes; });
    return result;
  };

  test("another installed Codex that reads the full catalog comes first", () => {
    expect(written(partly, { ...old, recoverRuntime: () => true })).toBe(partly);
    expect(written(partly, { ...old, observedVersion: () => "0.138.0" })).toBe(partly);
    expect(JSON.parse(written(partly, { ...old, recoverRuntime: () => false })).models).toHaveLength(2);
  });

  test("a Codex whose version is unknown gets no level that is new to OpenCodex, and keeps the known ones", () => {
    const search = { recoverRuntime: () => { throw new Error("nothing is known to be wrong, so no other Codex is searched"); } };
    const unknown = { supportedEfforts: () => null, observedVersion: () => null, ...search };
    const known = row("vendor/a", ["none", "low", "max", "ultra", "persistent"], "max");
    const body = catalog(known, row("vendor/new", ["low", "high", "future"], "future"), row("vendor/only", ["future"]));
    const result = JSON.parse(written(body, unknown));
    expect(result.models).toEqual([known, row("vendor/new", ["low", "high"], "low")]);
    expect(result.opencodex_adjusted).toEqual({
      removedLevels: ["future"],
      changedModels: [{ model: "vendor/new", defaultLevel: "low" }],
      omittedModels: ["vendor/only"],
      omittedContextWindows: { "vendor/only": 1000 },
      unknownCodex: true,
    });
    expect(catalogAdjustmentNotice(result.opencodex_adjusted, "/nonexistent")).toBe("OpenCodex could not find out whether this Codex can use the reasoning level future. "
      + "Removed from vendor/new. New default level: vendor/new (low). Left out, because no usable level remains: vendor/only. "
      + "Run `ocx doctor` to see which Codex was found, then `ocx sync` to restore the full list.");
    expect(written(catalog(known), unknown)).toBe(catalog(known));
    expect(written(body, { ...unknown, observedVersion: () => "0.138.0" })).toBe(body);
    expect(() => written(catalog(row("vendor/only", ["future"])), unknown)).toThrow(ClientCatalogIncompatibleError);
    // The same with a model that no Codex can read beside it.
    const damaged = JSON.parse(written(catalog(row("vendor/new", ["low", "future"]), { slug: "vendor/b" }), unknown));
    expect(damaged.models).toEqual([row("vendor/new", ["low"])]);
    expect(damaged.opencodex_adjusted).toMatchObject({ removedLevels: ["future"], unreadableModels: ["vendor/b"], unknownCodex: true });
  });

  test("a caller that cannot write an adjusted copy, and a catalog without a usable model, are refused", () => {
    expect(() => assertClientCatalogCompatible(partly, old)).toThrow(ClientCatalogIncompatibleError);
    expect(() => written(catalog(row("vendor/new", ["future"])), old)).toThrow(ClientCatalogIncompatibleError);
  });

  test.each([
    ["a bare name", { ...row("vendor/b", []), supported_reasoning_levels: ["low"] }],
    ["null", { ...row("vendor/b", []), supported_reasoning_levels: [null] }],
    ["a number", { ...row("vendor/b", []), supported_reasoning_levels: [{ effort: 3 }] }],
    ["a missing list", { slug: "vendor/b" }],
    ["null instead of a list", { slug: "vendor/b", supported_reasoning_levels: null }],
    ["a name instead of a list", { slug: "vendor/b", supported_reasoning_levels: "low" }],
    ["a default that is not a name", { ...row("vendor/b", ["low"]), default_reasoning_level: 3 }],
  ])("a model with %s is left out on every Codex, and the others stay", (_name, bad) => {
    const good = row("vendor/a", ["low"]);
    const noOtherCodex = { recoverRuntime: () => { throw new Error("no Codex can read this row, so none is searched"); } };
    for (const [levels, version] of [[OLD, "0.137.0"], [OLD, "0.179.0"], [null, null]] as const) {
      const deps = { supportedEfforts: () => levels, observedVersion: () => version, ...noOtherCodex };
      const result = JSON.parse(written(catalog(good, bad), deps));
      expect(result.models).toEqual([good]);
      expect(result.opencodex_adjusted).toEqual({ removedLevels: [], changedModels: [], omittedModels: [], unreadableModels: ["vendor/b"] });
      expect(() => written(catalog(bad), deps)).toThrow(ClientCatalogIncompatibleError);
      expect(() => assertClientCatalogCompatible(catalog(good, bad), { ...deps, recoverRuntime: () => false })).toThrow(ClientCatalogIncompatibleError);
    }
  });

  test("an unreadable model does not stop another Codex from getting every level of the others", () => {
    const body = catalog(row("vendor/new", ["low", "future"]), { slug: "vendor/b" });
    const asked: boolean[] = [];
    const result = JSON.parse(written(body, { ...old, recoverRuntime: accepts => { asked.push(accepts(OLD, "0.137.0"), accepts(OLD, "0.138.0")); return true; } }));
    expect(asked).toEqual([false, true]);
    expect(result.models).toEqual([row("vendor/new", ["low", "future"])]);
    const both = JSON.parse(written(body, { ...old, recoverRuntime: () => false }));
    expect(both.models).toEqual([row("vendor/new", ["low"])]);
    expect(both.opencodex_adjusted).toMatchObject({ removedLevels: ["future"], changedModels: [{ model: "vendor/new" }], unreadableModels: ["vendor/b"] });
  });

  test("a refused catalog says what helps", () => {
    const message = (body: string) => { try { written(body, { ...old, recoverRuntime: () => false }); return ""; } catch (error) { return String(error); } };
    const unreadable = message(catalog({ slug: "vendor/b" }));
    expect(unreadable).toContain("Correct or remove these models on the Hub, then run `ocx sync`, or `ocx connect` if this machine is not connected yet.");
    expect(unreadable).not.toContain("Upgrade the Codex CLI");
    expect(message(catalog(row("vendor/new", ["future"])))).toContain("Upgrade the Codex CLI");
  });

  test("with both causes, the refusal and the readiness check name both remedies", () => {
    const refusal = (body: string) => { try { assertClientCatalogCompatible(body, { ...old, recoverRuntime: () => false }); return ""; } catch (error) { return String(error); } };
    const installed = (body: string) => { const state = inspectClientCatalogReadiness("present", body, old); return state.kind === "incompatible" ? state.reason : state.kind; };
    const damaged = { slug: "vendor/b" };
    const unknown = row("vendor/new", ["future"]);
    for (const reason of [refusal, installed]) {
      const both = reason(catalog(damaged, unknown));
      expect(both).toContain("(missing or malformed)");
      expect(both).toContain("future");
      expect(both).toContain("vendor/b, vendor/new");
      expect(both).toMatch(/on the Hub/);
      expect(both).toMatch(/upgrade/i);
      expect(reason(catalog(damaged))).toMatch(/on the Hub/);
      expect(reason(catalog(damaged))).not.toMatch(/upgrade/i);
      expect(reason(catalog(unknown))).not.toMatch(/on the Hub/);
    }
  });

  test("a model without reasoning levels or without a default is accepted", () => {
    const body = catalog(row("vendor/a", []), row("vendor/b", ["low"]), { ...row("vendor/c", ["low"]), default_reasoning_level: null });
    expect(written(body, old)).toBe(body);
  });

  test("the selection is confirmed against the bytes that are written", () => {
    const seen: boolean[] = [];
    const observation = { observedCatalog: { models: [row("native", [...OLD])] }, observedVersion: "0.137.0" };
    written(partly, { recoverRuntime: () => false, observeForWrite: () => ({
      ...observation, confirmSelection: accepts => { seen.push(accepts(observation)); return undefined; },
    }) });
    expect(seen).toEqual([true]);
  });
});

// The first child would otherwise pay for loading the connect graph out of its own deadline.
beforeAll(async () => {
  await warmModuleGraph({ graph: "client-connect/adjustment-eval", source: CHILD_IMPORT, cwd: repoRoot() });
}, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

test("recovery checks the installed size before selecting, then tries the incumbent if needed", () => {
  const input = (large: number) => {
    const model = row("vendor/new", ["low", "future"]);
    model.supported_reasoning_levels[large]!.description = "long description".repeat(32);
    return catalog(model, { slug: "vendor/malformed" });
  };
  const bodies = [input(0), input(1)];
  const limit = Math.max(...bodies.map(body => Buffer.byteLength(body)));
  const child = spawnSync(process.execPath, ["--eval", `
    ${mockLimit(limit)}
    const { assertClientCatalogCompatible } = require("./src/client/catalog-compatibility");
    const results = ${JSON.stringify(bodies)}.map(body => {
      let probed = false, selected = false, written = null, code = null;
      try {
        assertClientCatalogCompatible(body, {
          supportedEfforts: () => new Set(["low"]), observedVersion: () => "0.137.0",
          recoverRuntime: accepts => {
            probed = true;
            selected = accepts(new Set(["low"]), "0.138.0");
            return selected;
          },
        }, bytes => { written = bytes; });
      } catch (error) { code = error.code; }
      return { code, probed, selected, written };
    });
    console.log(JSON.stringify(results));
  `], { cwd: repoRoot(), encoding: "utf8", timeout: INTERNAL_DEADLINE_MS });
  expect(child.status).toBe(0);
  const [refused, fallback] = JSON.parse(child.stdout.trim());
  expect(refused).toEqual({ code: "body_too_large", probed: true, selected: false, written: null });
  expect(fallback).toMatchObject({ code: null, probed: true, selected: false });
  expect(Buffer.byteLength(fallback.written)).toBeLessThanOrEqual(limit);
  expect(JSON.parse(fallback.written).models).toEqual([row("vendor/new", ["low"])]);
}, SPAWN_BUDGET_MS);

test("a connected client is told once per change and gets the full catalog after an upgrade", () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-adjust-home-"));
  const codexHome = mkdtempSync(join(tmpdir(), "ocx-adjust-codex-"));
  const token = `ocx_data_${"e".repeat(40)}`;
  const file = join(codexHome, "opencodex-catalog.json");
  const installed = catalog();
  const base64 = (body: string) => createHash("sha256").update(body).digest("base64url");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    port: 10100, providers: {}, defaultProvider: "openai", runtimeRole: "client",
    client: {
      serverUrl: "https://hub.example.test", managementUrl: "https://hub.example.test", managementTransport: "direct",
      selectedClients: ["claude"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "client-key-1",
      tokenFingerprint: createHash("sha256").update(token).digest("hex"), protocolVersion: 1,
      connectedAt: "2026-08-28T00:00:00.000Z", catalogFingerprint: base64(installed), catalogSyncedAt: "2026-08-28T00:00:00.000Z",
    },
  }));
  writeFileSync(join(home, "service-api-token"), `${token}\n`, { mode: 0o600 });
  writeFileSync(file, installed);
  writeFileSync(join(codexHome, "config.toml"), 'model_provider = "openai"\n');
  /** Each run is a new process, as it is for the command line. */
  const run = (operation: "sync" | "disconnect", body = "", version: string | null = "0.137.0", limit?: number) => {
    const child = spawnSync(process.execPath, ["--eval", `
      ${limit === undefined ? "" : mockLimit(limit)}
      ${CHILD_IMPORT}
      const lifecycleLockDeps = { lockPath: process.env.OPENCODEX_HOME + "/lifecycle.sqlite" };
      const body = ${JSON.stringify(body)};
      (async () => {
        const result = ${JSON.stringify(operation)} === "disconnect" ? await disconnectClient({}, { lifecycleLockDeps })
          : await syncConnectedClient({}, { lifecycleLockDeps,
            fetchImpl: async () => new Response(body, { headers: { "content-type": "application/json" } }),
            catalogCompatibility: { supportedEfforts: () => ${version === null ? "null" : `new Set(${JSON.stringify([...OLD])})`},
              observedVersion: () => ${JSON.stringify(version)}, recoverRuntime: () => false } });
        console.log(JSON.stringify(result));
      })().catch(error => { console.log(JSON.stringify({ error: String(error), code: error.code })); });
    `], {
      cwd: repoRoot(), encoding: "utf8", timeout: INTERNAL_DEADLINE_MS,
      env: { ...process.env, HOME: home, OPENCODEX_HOME: home, CODEX_HOME: codexHome, OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: join(home, "desktop") },
    });
    const told = child.stderr.split("\n").filter(line => line.startsWith("This Codex cannot use"));
    return { told, result: JSON.parse(child.stdout.trim().split("\n").at(-1) || "{}") };
  };
  const fingerprint = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).client.catalogFingerprint;
  try {
    const wide = catalog(row('한글/"\\'.repeat(20), ["low", "future"], "future"));
    const expected = adjustCatalogForCodex(wide, OLD, "0.137.0")!.body;
    const bytes = Buffer.byteLength(expected);
    expect(Buffer.byteLength(wide)).toBeLessThan(bytes);
    expect(expected.length).toBeLessThan(bytes);
    for (const version of ["0.137.0", null]) {
      const oversized = run("sync", wide, version, bytes - 1);
      expect(oversized.result.code).toBe("body_too_large");
      expect(oversized.told).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(installed);
      expect(fingerprint()).toBe(base64(installed));
    }
    expect(run("sync", wide, "0.137.0", bytes).result.error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(expected);
    expect(fingerprint()).toBe(base64(expected));

    const one = catalog(row("vendor/a", ["low"]), row("vendor/new", ["low", "high", "max"], "max"));
    const first = run("sync", one);
    expect(first.result.error).toBeUndefined();
    expect(first.result.catalogAdjustment.removedLevels).toEqual(["max"]);
    expect(first.told).toEqual([
      "This Codex cannot use the reasoning level max. Removed from vendor/new. New default level: vendor/new (high). Upgrade Codex and run %ocx sync% to restore the full list.".replaceAll("%", "\u0060"),
    ]);
    expect(JSON.parse(readFileSync(file, "utf8")).models.map((model: Row) => model.slug)).toEqual(["vendor/a", "vendor/new"]);
    expect(fingerprint()).toBe(base64(readFileSync(file, "utf8")));
    expect(run("sync", one).told).toEqual([]);

    const two = catalog(row("vendor/a", ["low"]), row("vendor/new", ["low", "max"]), row("vendor/only", ["future"]));
    expect(run("sync", two).told[0]).toContain("Left out, because no usable level remains: vendor/only.");
    const before = readFileSync(file, "utf8");
    expect(run("sync", catalog(row("vendor/only", ["future"]))).result.error).toContain("catalog_incompatible");
    expect(readFileSync(file, "utf8")).toBe(before);

    const upgraded = run("sync", two, "0.138.0");
    expect(upgraded.told).toEqual([]);
    expect(upgraded.result.catalogAdjustment).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(two);
    expect(run("sync", two).told).toHaveLength(1);
    // Codex can no longer be asked: the new level goes, and the ones OpenCodex knows stay.
    expect(run("sync", two, null).result.error).toBeUndefined();
    const unknown = JSON.parse(readFileSync(file, "utf8")).models as Row[];
    expect(unknown.map(model => [model.slug, levels(model)])).toEqual([["vendor/a", ["low"]], ["vendor/new", ["low", "max"]]]);
    expect(run("sync", two).told).toHaveLength(1);
    // A field with the name of the record means nothing when the Hub sent it.
    for (const field of [{ removedLevels: ["future"], changedModels: [null], omittedModels: [] }, { removedLevels: ["future"], changedModels: [{ model: "vendor/a" }], omittedModels: [] }]) {
      const sent = run("sync", JSON.stringify({ models: [row("vendor/a", ["low"])], opencodex_adjusted: field }));
      expect(sent.told).toEqual([]);
      expect(sent.result.error).toBeUndefined();
      expect(sent.result.catalogAdjustment).toBeUndefined();
    }
    const disconnected = run("disconnect").result;
    expect(disconnected.error).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  } finally { for (const path of [home, codexHome]) removeTreeWithRetry(path); }
}, SPAWN_BUDGET_MS * 4);
