/**
 * The npm updater asks whether the staged package can read this home before it touches the live
 * package. A refusal has to leave the live tree and the home byte for byte as they were.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { buildUpdateContract } from "../../scripts/update-contract";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "../../src/state/formats";
import { stateManifestPath, writeStateManifest } from "../../src/state/manifest";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../src/update/pre-contract-stores.mjs";
import { stateCompatibilityRefusal, UPDATE_CONTRACT_FILENAME, type UpdateContract } from "../../src/update/state-compatibility.mjs";
import { launcherUsableAfterNpmUpdate } from "../../src/update/transactional-install.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";
import { journaledNpmUpdate } from "../helpers/journaled-npm-update";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { restoreReleaseHome } from "../helpers/release-home";
import { fixturePath, repoPath } from "../helpers/repo-root";

const PKG = "@fixture/opencodex";
const SHA = "a".repeat(40);
const TARGET = "2.0.0";

let root = "";
let packageDir = "";
let home = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-contract-gate-")));
  packageDir = join(root, "scope", "opencodex");
  home = join(root, "home");
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), "{\"port\":10100}\n");
  writeFileSync(join(home, "auth.json"), "{}");
  writeTree(packageDir, "1.0.0");
});
afterEach(() => removeTreeWithRetry(root));

function writeTree(dir: string, version: string): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG, version, dependencies: { zod: "1" } }));
  writeFileSync(join(dir, "bin", "ocx.mjs"), "// fixture\n".repeat(200));
  writeFileSync(join(dir, "node_modules", "zod", "package.json"), "{}");
}

/** Every file below a directory with its bytes and mtime. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .map(path => [relative(dir, path), statSync(path).mtimeMs + ":" + readFileSync(path, "base64")]));
}

const withStore = (id: string, change: Partial<StateStoreFormat>): StateStoreFormat[] =>
  STATE_STORE_FORMATS.map(store => store.id === id ? { ...store, ...change } : store);
const recordHome = (stores: readonly StateStoreFormat[] = STATE_STORE_FORMATS): void => {
  writeStateManifest({ version: "1.0.0", configDir: home, stores });
};
/** The table as the last builds without a contract had it. */
const preContractTable = STATE_STORE_FORMATS.filter(store => store.rollback === "rebuild" || Object.hasOwn(PRE_CONTRACT_READS, store.id))
  .map(store => store.rollback === "rebuild" ? store : { ...store, format: PRE_CONTRACT_READS[store.id]![1], minReader: PRE_CONTRACT_READS[store.id]![1] });
const newStore: StateStoreFormat = { ...STATE_STORE_FORMATS.find(store => store.id === "config-owner")!, id: "added-later", filename: "added-later.json" };
const newCredential: StateStoreFormat = { ...STATE_STORE_FORMATS.find(store => store.id === "auth")!, id: "added-secret", filename: "added-secret.json" };
const contractOf = (stores: readonly StateStoreFormat[] = STATE_STORE_FORMATS): UpdateContract =>
  buildUpdateContract({ version: TARGET, buildSha: SHA, stores });

/** Run the real transaction with a package that ships `contract` (text as is, undefined for none). */
function update(contract: UpdateContract | string | undefined) {
  const calls: string[] = [];
  const result = journaledNpmUpdate({
    journalHome: join(root, "journal-home"),
    packageDir, stateHome: home, pkgName: PKG, targetVersion: TARGET, tag: "latest",
    runNpm: args => {
      const staged = join(args[args.indexOf("--prefix") + 1]!, "node_modules", ...PKG.split("/"));
      writeTree(staged, TARGET);
      if (contract !== undefined) {
        writeFileSync(join(staged, UPDATE_CONTRACT_FILENAME), typeof contract === "string" ? contract : JSON.stringify(contract));
      }
      return { status: 0 };
    },
    checkStagedPackage: () => { calls.push("staged code"); return undefined; },
    mayReplacePackage: () => { calls.push("authorize"); return true; },
  });
  return { result, calls };
}

/** The update is refused for `reason` before anything but the stage was written. */
function expectRefusal(contract: UpdateContract | string | undefined, reason: string | RegExp): void {
  const live = snapshot(packageDir), state = snapshot(home);
  const { result, calls } = update(contract);
  expect(result).toMatchObject({ ok: false, phase: "compatibility" });
  if (typeof reason === "string") expect(result.error).toContain(reason);
  else expect(result.error).toMatch(reason);
  // Neither code of the refused version nor the swap was reached.
  expect(calls).toEqual([]);
  expect(snapshot(packageDir)).toEqual(live);
  expect(snapshot(home)).toEqual(state);
  expect(readdirSync(dirname(packageDir))).toEqual(["opencodex"]);
  expect(launcherUsableAfterNpmUpdate(result)).toBe(true);
}

function expectSwap(contract: UpdateContract | string | undefined): void {
  const state = snapshot(home);
  const { result, calls } = update(contract);
  expect(result).toMatchObject({ ok: true, phase: "done" });
  expect(calls[0]).toBe("staged code");
  expect(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version).toBe(TARGET);
  expect(snapshot(home)).toEqual(state);
}

describe("a package with an update contract", () => {
  test("replaces the live one when it reads every recorded format", () => {
    recordHome();
    expectSwap(contractOf());
  });

  test("may raise a format, because it still reads the older one", () => {
    recordHome();
    expectSwap(contractOf(withStore("auth", { format: 2, minReader: 2 })));
  });

  test("is refused when the home holds a newer format than it reads", () => {
    recordHome(withStore("config", { format: 3, minReader: 3 }));
    expectRefusal(contractOf(), "config is format 3 here, and version 2.0.0 reads formats 1 to 2");
  });

  test("is refused for a newer format even when an older reader could use it", () => {
    recordHome(withStore("config", { format: 3, minReader: 2 }));
    expectRefusal(contractOf(), "config is format 3 here");
  });

  test("is refused when it no longer reads the older format of the home", () => {
    recordHome();
    expectRefusal(contractOf(withStore("auth", { format: 3, minReader: 3, oldestReadable: 2 })), "auth is format 1 here, and version 2.0.0 reads formats 2 to 3");
  });

  test("is refused when it does not know a store that holds data", () => {
    recordHome();
    expectRefusal(contractOf(STATE_STORE_FORMATS.filter(store => store.id !== "link-child-state")), "link-child-state is format 1 here and unknown to version 2.0.0");
    expectRefusal(contractOf(STATE_STORE_FORMATS.filter(store => store.id !== "auth")), "auth is format 1 here and unknown to version 2.0.0");
  });

  test("is refused for a store only a newer build knew once that store is past format 1", () => {
    recordHome([...STATE_STORE_FORMATS, { ...newStore, format: 2, minReader: 2 }]);
    expectRefusal(contractOf(), "added-later is format 2 here and unknown to version 2.0.0");
    recordHome([...STATE_STORE_FORMATS, { ...newStore, format: 2, minReader: 2 }, { ...newCredential, format: 2, minReader: 2 }]);
    expectRefusal(contractOf(), "added-secret is format 2 here and unknown to version 2.0.0");
  });

  test("is not refused for a store added later that is still at format 1", () => {
    recordHome([...STATE_STORE_FORMATS, newStore, newCredential]);
    expectSwap(contractOf());
  });

  test("is not refused for data it may recreate or a lock it does not use", () => {
    recordHome(withStore("usage-filter-index", { format: 99, minReader: 99 }));
    expectSwap(contractOf(STATE_STORE_FORMATS.filter(store => store.id !== "usage-totals-cache" && store.id !== "spend-ledger-owner")));
  });

  test("is refused when a lock it does use has a newer format", () => {
    recordHome(withStore("spend-ledger-owner", { format: 2, minReader: 2 }));
    expectRefusal(contractOf(), "spend-ledger-owner is format 2 here");
  });

  test("names at most five stores", () => {
    recordHome(STATE_STORE_FORMATS.map(store => ({ ...store, format: store.format + 1 })));
    expectRefusal(contractOf(), /config is format 3 here.*; and \d+ more$/);
  });
});

describe("a contract the updater cannot use", () => {
  const broken: [string, (contract: any) => unknown, string][] = [
    ["a later schema", contract => ({ ...contract, schema: 2 }), "it uses schema 2, and this updater understands schema 1"],
    ["no schema", contract => ({ ...contract, schema: undefined }), "no valid schema number"],
    ["another version", contract => ({ ...contract, version: "2.0.1" }), "its version differs from package.json"],
    ["no commit", contract => ({ ...contract, buildSha: "commit-sha" }), "buildSha is not a commit"],
    ["no engine", contract => ({ ...contract, engines: [] }), "engines is not a list of names"],
    ["no rollback floor", contract => ({ ...contract, rollbackFloor: undefined }), "rollbackFloor is neither null nor a version"],
    ["no stores", contract => ({ ...contract, reads: {}, writes: {} }), "it lists no stores"],
    ["a reversed range", contract => ({ ...contract, reads: { ...contract.reads, config: [2, 1] } }), "the read range of config is invalid"],
    ["a range of text", contract => ({ ...contract, reads: { ...contract.reads, config: ["1", "2"] } }), "the read range of config is invalid"],
    ["a written format it cannot read", contract => ({ ...contract, writes: { ...contract.writes, config: 3 } }), "the written format of config is invalid"],
    ["a store it reads but does not write", contract => ({ ...contract, writes: { config: 2 } }), "the written format of"],
    ["a store it writes but does not read", contract => ({ ...contract, writes: { ...contract.writes, extra: 1 } }), "reads and writes list different stores"],
  ];
  test.each(broken)("stops the update: %s", (_name, change, reason) => {
    recordHome();
    expectRefusal(JSON.stringify(change(contractOf())), reason);
  });

  test("stops the update when it is not JSON, whatever the home holds", () => {
    for (const text of ["", "null", "[]", JSON.stringify(contractOf()).slice(0, 200)]) expectRefusal(text, "cannot be used");
  });

  test("a contract that exists but cannot be read does not count as a package without one", () => {
    const staged = join(root, "staged");
    mkdirSync(join(staged, UPDATE_CONTRACT_FILENAME), { recursive: true });
    expect(stateCompatibilityRefusal({ packageDir: staged, packageVersion: TARGET, stateHome: home })).toContain("could not be read");
  });

  test("extra fields of the same schema are accepted", () => {
    recordHome();
    expectSwap(JSON.stringify({ ...contractOf(), note: "later addition" }));
  });
});

describe("a package from before the contract", () => {
  test("replaces the live one in a home without a manifest", () => expectSwap(undefined));

  test("replaces the live one in a home on the formats of that time", () => {
    recordHome(preContractTable);
    expectSwap(undefined);
  });

  test("is refused once the home holds a later format", () => {
    recordHome(withStore("config", { format: 3, minReader: 3 }));
    expectRefusal(undefined, "config is format 3 here, and version 2.0.0 reads formats 1 to 2");
  });

  test("is refused for a later format of a store that was at format 1", () => {
    recordHome(withStore("spend-ledger", { format: 2, minReader: 2 }));
    expectRefusal(undefined, "spend-ledger is format 2 here, and version 2.0.0 reads format 1");
  });
});

describe("the limits of a package from before the contract", () => {
  test("it is refused for a store it never knew once that store is past format 1", () => {
    recordHome([...preContractTable, { ...newStore, format: 2, minReader: 2 }]);
    expectRefusal(undefined, "added-later is format 2 here and unknown to version 2.0.0");
    recordHome([...preContractTable, { ...newStore, format: 2, minReader: 2 }, { ...newCredential, format: 2, minReader: 2 }]);
    expectRefusal(undefined, "added-secret is format 2 here and unknown to version 2.0.0");
  });

  test("it replaces the live one while every store added later is at format 1", () => {
    recordHome([...preContractTable, newStore, newCredential]);
    expectSwap(undefined);
  });

  test("it is refused for a format older than its readers accept", () => {
    const older = (id: string, format: number) => preContractTable.map(store => store.id === id ? { ...store, format, minReader: format } : store);
    recordHome(older("thought-signature-replay", 3));
    expectRefusal(undefined, "thought-signature-replay is format 3 here, and version 2.0.0 reads format 4");
    rmSync(stateManifestPath(home));
    recordHome(older("native-profile-stage-marker", 1));
    expectRefusal(undefined, "native-profile-stage-marker is format 1 here, and version 2.0.0 reads format 2");
  });
});

describe("a home whose formats are unknown", () => {
  const replaceManifest = (change: (manifest: any) => unknown) => {
    recordHome();
    const path = stateManifestPath(home);
    writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))));
  };

  test("stops the update when the manifest is damaged, and says how to repair it", () => {
    const damaged: ((manifest: any) => unknown)[] = [
      () => null, () => [], () => ({}),
      () => ({ schema: 1, stores: {} }),
      manifest => ({ ...manifest, stores: [] }),
      manifest => ({ ...manifest, stores: {} }),
      manifest => ({ ...manifest, stores: { config: manifest.stores.config } }),
      manifest => ({ ...manifest, homeId: "short" }),
      manifest => ({ ...manifest, writtenBy: undefined }),
      manifest => ({ ...manifest, stores: { ...manifest.stores, config: { format: "2" } } }),
      manifest => ({ ...manifest, stores: { ...manifest.stores, config: null } }),
      manifest => ({ ...manifest, stores: { ...manifest.stores, config: { rollback: "rebuild" } } }),
    ];
    for (const change of damaged) {
      replaceManifest(change);
      expectRefusal(contractOf(), "state-manifest.json in this OpenCodex home is damaged. Start OpenCodex once");
      expectRefusal(undefined, "is damaged");
    }
    writeFileSync(stateManifestPath(home), "{\"schema\":1,");
    expectRefusal(contractOf(), "is damaged");
  });

  test("a row cannot declare a store that holds data to be expendable", () => {
    const expendable = { minReader: 1, kind: "derived", rollback: "rebuild" };
    replaceManifest(manifest => ({ ...manifest, stores: { ...manifest.stores, config: { ...expendable, format: 3 } } }));
    expectRefusal(contractOf(), "config is format 3 here");
    expectRefusal(undefined, "config is format 3 here");
    replaceManifest(manifest => ({ ...manifest, stores: { ...manifest.stores, auth: { ...expendable, format: 1 } } }));
    expectRefusal(contractOf(STATE_STORE_FORMATS.filter(store => store.id !== "auth")), "auth is format 1 here and unknown to version 2.0.0");
  });

  test("a row this updater does not know may have another shape if it can be recreated", () => {
    replaceManifest(manifest => ({ ...manifest, stores: { ...manifest.stores, "later-cache": { rollback: "rebuild", note: "no format" } } }));
    expectSwap(contractOf());
  });

  test("a bad row of a store this updater does not know is not said to be repaired by a start", () => {
    replaceManifest(manifest => ({ ...manifest, stores: { ...manifest.stores, "added-later": null } }));
    expectRefusal(contractOf(), "state-manifest.json in this OpenCodex home has no valid format for added-later. Start a version that knows this store once, then update again");
  });

  test("stops the update when a newer OpenCodex wrote the manifest", () => {
    replaceManifest(manifest => ({ ...manifest, schema: 2 }));
    expectRefusal(contractOf(), "was written by a newer OpenCodex (schema 2)");
  });

  test("stops the update when the manifest cannot be read", () => {
    mkdirSync(stateManifestPath(home));
    expectRefusal(contractOf(), "could not be read");
  });

  test("a home without a manifest counts as one on the formats before the contract", () => {
    expectSwap(contractOf());
    expect(stateCompatibilityRefusal({ packageDir, packageVersion: TARGET, stateHome: home })).toBeUndefined();
  });

  test("a home without a manifest stops a package that does not know one of the stores of that time", () => {
    expectRefusal(contractOf(STATE_STORE_FORMATS.filter(store => store.id !== "auth")), "auth is format 1 here and unknown to version 2.0.0");
  });

  test("a home without a manifest stops a package that dropped those formats", () => {
    expectRefusal(contractOf(withStore("config", { format: 4, minReader: 4, oldestReadable: 3 })), "config is format 2 here, and version 2.0.0 reads formats 3 to 4");
  });
});

describe("the stores of published builds", () => {
  test("a home of v2.100.38 can move to this build and back", () => {
    home = join(root, "release-home");
    restoreReleaseHome(fixturePath("homes", "v2.100.38", "linux-x64"), "clean", home);
    expectSwap(contractOf());
    recordHome();
    // The older package again, which ships no contract.
    expectSwap(undefined);
  });

  // Fails when a row is deleted or its oldestReadable goes past a published format. Either one would
  // make every updater refuse the next release.
  test("this build can still replace the last ones without a contract", () => {
    const contract = contractOf();
    for (const [id, { format }] of Object.entries(PRE_CONTRACT_HOME)) {
      expect(contract.reads[id], id).toBeDefined();
      expect(contract.reads[id]![0], id).toBeLessThanOrEqual(format);
      expect(contract.reads[id]![1], id).toBeGreaterThanOrEqual(format);
    }
    recordHome(preContractTable);
    expectSwap(contract);
  });

  test("a store counts as data or as a lock, like in the table", () => {
    for (const { id, kind } of STATE_STORE_FORMATS.filter(store => Object.hasOwn(PRE_CONTRACT_HOME, store.id))) {
      expect(PRE_CONTRACT_HOME[id]!.kind, id).toBe(kind === "derived" ? "derived" : "data");
    }
  });
});

test("the refusal advice names no command that would install the refused version", () => {
  const guidance = npmUpdateFailureGuidance({ phase: "compatibility", pkgName: PKG, version: TARGET, tag: "latest" });
  expect(guidance.previousVersionKept).toBe(true);
  expect(guidance.lines.join("\n")).not.toContain("npm install");
  expect(guidance.lines.join("\n")).toContain("Do not install the refused version by hand");
});

test("the check runs under Node, as the launcher needs", () => {
  const node = Bun.which("node");
  expect(node).not.toBeNull();
  recordHome(withStore("config", { format: 3, minReader: 3 }));
  const script = "import { stateCompatibilityRefusal } from " + JSON.stringify(pathToFileURL(repoPath("src", "update", "state-compatibility.mjs")).href) + ";"
    + "process.stdout.write(String(stateCompatibilityRefusal(" + JSON.stringify({ packageDir, packageVersion: "1.0.0", stateHome: home }) + ")));";
  const result = Bun.spawnSync([node!, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.stdout.toString()).toContain("version 1.0.0 cannot read the data in this OpenCodex home: config is format 3 here");
});

describe("rollback floor enforcement (U-28)", () => {
  test("rejects malformed or above-version rollbackFloor in update-contract.json", () => {
    recordHome();
    expectRefusal(JSON.stringify({ ...contractOf(), rollbackFloor: "not-a-version" }), "rollbackFloor");
    expectRefusal(JSON.stringify({ ...contractOf(), rollbackFloor: "v2.0.0" }), "rollbackFloor");
    expectRefusal(JSON.stringify({ ...contractOf(), rollbackFloor: "9.9.9" }), "rollbackFloor");
  });

  test("refuses downgrades below the home manifest or live package rollbackFloor", () => {
    writeStateManifest({ version: "2.100.0", configDir: home });
    const liveWithFloor = join(root, "live-with-floor");
    writeTree(liveWithFloor, "2.100.0");
    writeFileSync(join(liveWithFloor, UPDATE_CONTRACT_FILENAME), JSON.stringify(
      buildUpdateContract({ version: "2.100.0", buildSha: SHA }),
    ));
    const targetOld = join(root, "target-old");
    writeTree(targetOld, "2.96.9");
    const targetPreview = join(root, "target-preview");
    writeTree(targetPreview, "2.97.0-preview.1");
    const targetAtFloor = join(root, "target-at-floor");
    writeTree(targetAtFloor, "2.97.0");
    writeFileSync(join(targetAtFloor, UPDATE_CONTRACT_FILENAME), JSON.stringify(
      buildUpdateContract({ version: "2.97.0", buildSha: SHA }),
    ));

    expect(stateCompatibilityRefusal({ packageDir: targetOld, packageVersion: "2.96.9", stateHome: home }))
      .toContain("rollback floor 2.97.0");
    expect(stateCompatibilityRefusal({ packageDir: targetPreview, packageVersion: "2.97.0-preview.1", stateHome: home }))
      .toContain("rollback floor 2.97.0");
    expect(stateCompatibilityRefusal({ packageDir: targetAtFloor, packageVersion: "2.97.0", stateHome: home }))
      .toBeUndefined();

    // Even a home without a manifest respects the live package contract's rollbackFloor.
    const freshHome = join(root, "fresh-home");
    mkdirSync(freshHome);
    expect(stateCompatibilityRefusal({
      packageDir: targetOld,
      packageVersion: "2.96.9",
      stateHome: freshHome,
      currentPackageDir: liveWithFloor,
    })).toContain("rollback floor 2.97.0");

    // Missing/unreadable targetVersion fails closed when an active rollbackFloor is set.
    expect(stateCompatibilityRefusal({
      packageDir: targetOld,
      packageVersion: undefined,
      stateHome: home,
    })).toContain("rollback floor 2.97.0");
  });
});
