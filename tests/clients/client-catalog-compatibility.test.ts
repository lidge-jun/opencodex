/**
 * #4207: `ocx connect status` reported connected, catalog present and freshly synced, while
 * the installed Codex CLI exited before its first request because the downloaded catalog used
 * a reasoning level it does not know. Connection state proved the hub and the credential; it
 * never proved the selected local runtime could consume what was written.
 *
 * The gate fails closed: an incompatible catalog is refused before the write, so the previous
 * known-good file survives. It does not rewrite the hub's catalog into a local projection and
 * it does not touch running Codex processes.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { catalogEffortCompatibility } from "../../src/codex/catalog/effort";
import {
  assertClientCatalogCompatible,
  assessClientCatalogCompatibility,
  ClientCatalogIncompatibleError,
  inspectClientCatalogReadiness,
} from "../../src/client/catalog-compatibility";
import { repoPath } from "../helpers/repo-root";

/** The shape the hub publishes: a model row with a reasoning ladder. */
function catalogBody(levels: string[], slug = "gpt-5.6-sol", defaultLevel?: string): string {
  return JSON.stringify({
    models: [{
      slug,
      supported_reasoning_levels: levels.map(effort => ({ effort })),
      ...(defaultLevel ? { default_reasoning_level: defaultLevel } : {}),
    }],
  });
}

/** Codex CLI 0.135.0's ladder, verbatim from the parse error in the issue. */
const OLD_CLI = new Set(["none", "minimal", "low", "medium", "high", "xhigh"]);
const NEW_CLI = new Set([...OLD_CLI, "max", "ultra"]);

test("the injected ladder and its own version stay paired", () => {
  const deps = { supportedEfforts: () => new Set(["high"]), observedVersion: () => "0.138.0" };
  expect(() => assertClientCatalogCompatible(catalogBody(["future"]), deps)).not.toThrow();
  expect(inspectClientCatalogReadiness("present", catalogBody(["future"]), deps).kind).toBe("ready");
});

test("an unversioned observation does not borrow a different observation's version", () => {
  const deps = { observeForWrite: () => ({ observedCatalog: { models: [{ slug: "native", supported_reasoning_levels: [{ effort: "high" }] }] },
    observedVersion: null }), observedVersion: () => "0.179.0" };
  expect(inspectClientCatalogReadiness("present", catalogBody(["future"]), deps).kind).toBe("incompatible");
});

test("empty levels are rejected even without a runtime observation", () => {
  const deps = { supportedEfforts: () => null, recoverRuntime: () => false };
  expect(() => assertClientCatalogCompatible(catalogBody([""]), deps)).toThrow(ClientCatalogIncompatibleError);
  expect(inspectClientCatalogReadiness("present", catalogBody([""]), deps).kind).toBe("incompatible");
  expect(inspectClientCatalogReadiness("present", catalogBody(["future"]), deps).kind).toBe("unverified");
});

test("observed runtime version governs custom reasoning levels", () => {
  const observation = (version: string | null) => ({
    observedCatalog: { models: [{ slug: "native", supported_reasoning_levels: [{ effort: "high" }] }] },
    observedVersion: version,
  });
  for (const version of ["0.138.0", "0.179.0"]) {
    const deps = { observeForWrite: () => observation(version) };
    expect(() => assertClientCatalogCompatible(catalogBody(["future"]), deps)).not.toThrow();
    expect(inspectClientCatalogReadiness("present", catalogBody(["future"]), deps).kind).toBe("ready");
  }
  for (const version of ["0.137.0", "0.138.0-rc.1", null]) {
    expect(() => assertClientCatalogCompatible(catalogBody(["future"]), {
      observeForWrite: () => observation(version), recoverRuntime: () => false,
    })).toThrow(ClientCatalogIncompatibleError);
  }
  for (const [version, accepted] of [["0.176.0", false], ["0.177.0", true]] as const) {
    const check = () => assertClientCatalogCompatible(catalogBody(["persistent"]), {
      observeForWrite: () => observation(version), recoverRuntime: () => false,
    });
    if (accepted) expect(check).not.toThrow(); else expect(check).toThrow(ClientCatalogIncompatibleError);
  }
  expect(() => assertClientCatalogCompatible(catalogBody([""]), {
    observeForWrite: () => observation("0.179.0"), recoverRuntime: () => false,
  })).toThrow(ClientCatalogIncompatibleError);
});

test("a runtime whose own catalog lists persistent accepts it before 0.177.0", () => {
  const models = JSON.parse(catalogBody(["low", "persistent"])).models;
  expect(catalogEffortCompatibility(models, new Set(["low", "persistent"]), "0.177.0-alpha.2").compatible).toBe(true);
  expect(catalogEffortCompatibility(models, new Set(["low"]), "0.177.0-alpha.2").unsupportedEfforts).toEqual(["persistent"]);
});

describe("#4207 catalog effort compatibility", () => {
  test("reports the levels an older runtime would reject, without changing the catalog", () => {
    const models = JSON.parse(catalogBody(["low", "high", "max"])).models;
    const before = JSON.stringify(models);

    const result = catalogEffortCompatibility(models, OLD_CLI);

    expect(result.compatible).toBe(false);
    expect(result.unsupportedEfforts).toEqual(["max"]);
    expect(result.affectedModels).toEqual(["gpt-5.6-sol"]);
    // The clamp beside it mutates; this one must not, or the client would silently disagree
    // with hub truth.
    expect(JSON.stringify(models)).toBe(before);
  });

  test("a default level the runtime does not know is an incompatibility too", () => {
    // The CLI parses default_reasoning_level with the same enum, so a ladder that survives
    // the filter can still fail on the default alone.
    const models = JSON.parse(catalogBody(["low", "high"], "gpt-5.6-sol", "ultra")).models;
    const result = catalogEffortCompatibility(models, OLD_CLI);
    expect(result.compatible).toBe(false);
    expect(result.unsupportedEfforts).toEqual(["ultra"]);
  });

  test("a catalog the runtime fully supports is compatible", () => {
    const models = JSON.parse(catalogBody(["low", "high", "max"])).models;
    expect(catalogEffortCompatibility(models, NEW_CLI)).toEqual({
      compatible: true,
      unsupportedEfforts: [],
      affectedModels: [],
    });
  });

  test("parser sentinels are accepted even when absent from observed native ladders", () => {
    // Native bundled rows do not advertise these values, but the Codex catalog parser accepts
    // both. The observed rows therefore cannot be treated as an exhaustive parser enum.
    const observedNativeLadder = new Set(["low", "medium", "high", "xhigh"]);
    const models = JSON.parse(catalogBody(["none", "minimal"], "provider/model", "minimal")).models;

    expect(catalogEffortCompatibility(models, observedNativeLadder)).toEqual({
      compatible: true,
      unsupportedEfforts: [],
      affectedModels: [],
    });
  });

  test("an unobservable runtime ladder is not evidence of incompatibility", () => {
    const models = JSON.parse(catalogBody(["low", "max"])).models;
    expect(catalogEffortCompatibility(models, null).compatible).toBe(true);
  });
});

describe("#4207 client catalog gate", () => {
  test("the exact ladder from the report is refused", () => {
    const body = catalogBody(["low", "medium", "high", "xhigh", "max"]);

    expect(() => assertClientCatalogCompatible(body, { supportedEfforts: () => OLD_CLI }))
      .toThrow(ClientCatalogIncompatibleError);
  });

  test("the refusal names the level, both remedies, and what was preserved", () => {
    let thrown: unknown;
    try {
      assertClientCatalogCompatible(catalogBody(["low", "max"]), { supportedEfforts: () => OLD_CLI });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ClientCatalogIncompatibleError);
    const message = (thrown as Error).message;
    expect(message).toContain("max");
    // "Incompatible" alone is not actionable: the operator has to know which way out exists.
    expect(message).toContain("Upgrade the Codex CLI");
    expect(message).toContain("CODEX_CLI_PATH");
    expect(message).toContain("The previous catalog was kept");
    expect((thrown as ClientCatalogIncompatibleError).unsupportedEfforts).toEqual(["max"]);
  });

  test("a compatible catalog passes the gate", () => {
    expect(() => assertClientCatalogCompatible(
      catalogBody(["low", "high", "max"]),
      { supportedEfforts: () => NEW_CLI },
    )).not.toThrow();
  });

  test("an unverifiable runtime does not block the connection", () => {
    // A client machine may legitimately have no Codex CLI to observe. Refusing then would
    // block a working configuration on absent evidence rather than on an incompatibility.
    const assessment = assessClientCatalogCompatibility(catalogBody(["max"]), { supportedEfforts: () => null });
    expect(assessment.kind).toBe("unverified");
    expect(() => assertClientCatalogCompatible(catalogBody(["max"]), { supportedEfforts: () => null }))
      .not.toThrow();
  });

  test("an unreadable body is unverified, not blamed on the runtime", () => {
    // The hub client already rejects a malformed body with its own cause. Inventing a second
    // one here would repeat #4169, where a refusal named a cause the server never reported.
    const assessment = assessClientCatalogCompatibility("not json", { supportedEfforts: () => OLD_CLI });
    expect(assessment.kind).toBe("unverified");
  });

  test("both catalog downloads are gated, and the restore paths are not", () => {
    // connect and sync each write the hub's bytes to the same path; a gate on only one of them
    // still lets a sync replace a parseable catalog with an unparseable one.
    const source = readFileSync(repoPath("src", "client", "connect.ts"), "utf8");
    for (const written of ["catalog.body", "downloaded.body"]) {
      const write = source.indexOf(`atomicWriteFile(DEFAULT_CATALOG_PATH, ${written})`);
      expect(write).toBeGreaterThan(0);
      const gate = source.indexOf(`assertClientCatalogCompatible(${written}`);
      expect(gate).toBeGreaterThan(0);
      expect(gate).toBeLessThan(write);
    }
    // Restoring a catalog this machine previously accepted must not be gated on a runtime that
    // may since have changed — that would strand the client with no catalog at all.
    // The snapshot restore lives in the connect-catalog leaf (#9645) and stays ungated there.
    const restore = readFileSync(repoPath("src", "client", "connect-catalog.ts"), "utf8");
    expect(restore).toContain("atomicWriteFile(DEFAULT_CATALOG_PATH, snapshot.body)");
    expect(restore).not.toContain("assertClientCatalogCompatible(");
    // Disconnect restores the prior catalog on its own path (#9645); it must stay ungated too.
    const disconnect = readFileSync(repoPath("src", "client", "disconnect.ts"), "utf8");
    expect(disconnect).toContain("restorePriorCatalog");
    expect(disconnect).not.toContain("assertClientCatalogCompatible(");
    expect(source.match(/assertClientCatalogCompatible\(/g)).toHaveLength(2);
  });
});

describe("#4207 installed catalog readiness", () => {
  test("a catalog the local runtime accepts is ready", () => {
    expect(inspectClientCatalogReadiness("present", catalogBody(["low", "max"]), { supportedEfforts: () => NEW_CLI }))
      .toEqual({ kind: "ready" });
  });

  test("a catalog already on disk that the runtime rejects is an established incompatibility", () => {
    // The write-time gate never saw this file: it may predate the gate, or have been written
    // while the ladder was unverified. Readiness is a question about the bytes that are there.
    const readiness = inspectClientCatalogReadiness(
      "present",
      catalogBody(["low", "medium", "high", "xhigh", "max"]),
      { supportedEfforts: () => OLD_CLI },
    );

    expect(readiness.kind).toBe("incompatible");
    if (readiness.kind !== "incompatible") throw new Error("unreachable");
    expect(readiness.unsupportedEfforts).toEqual(["max"]);
    expect(readiness.affectedModels).toEqual(["gpt-5.6-sol"]);
    expect(readiness.reason).toContain("max");
    expect(readiness.reason).toContain("CODEX_CLI_PATH");
    // The gate's wording promises the previous catalog survived. Nothing survived here, so
    // reusing that message would tell the operator the opposite of what happened.
    expect(readiness.reason).not.toContain("The previous catalog was kept");
  });

  test("an unobservable runtime ladder is unverified, not incompatible", () => {
    const readiness = inspectClientCatalogReadiness("present", catalogBody(["max"]), { supportedEfforts: () => null });

    expect(readiness.kind).toBe("unverified");
  });

  test("an unreadable body is unverified", () => {
    expect(inspectClientCatalogReadiness("present", "not json", { supportedEfforts: () => OLD_CLI }).kind)
      .toBe("unverified");
  });

  test("bytes that could not be read at all are unverified", () => {
    expect(inspectClientCatalogReadiness("present", null, { supportedEfforts: () => OLD_CLI }).kind)
      .toBe("unverified");
  });

  test("an absent or non-regular catalog is a different fault, never an incompatibility", () => {
    // Claiming an incompatibility here would name a cause nothing established -- the same
    // mistake #4169 was filed for.
    for (const file of ["missing", "unsafe"] as const) {
      const readiness = inspectClientCatalogReadiness(file, null, { supportedEfforts: () => OLD_CLI });
      expect(readiness.kind).toBe("unverified");
    }
  });

  test("the runtime is not observed for a file state that was never read", () => {
    // Only 'present' has bytes worth an opinion. Probing the local Codex CLI for a missing file
    // would spend a process on a question its answer cannot change.
    const probe = () => { throw new Error("the runtime was observed for a catalog that was not read"); };
    expect(inspectClientCatalogReadiness("missing", null, { supportedEfforts: probe }).kind).toBe("unverified");
    expect(inspectClientCatalogReadiness("unsafe", null, { supportedEfforts: probe }).kind).toBe("unverified");
  });
});
