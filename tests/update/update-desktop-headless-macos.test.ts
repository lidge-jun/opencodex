import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macApplier, macDesktopInstall, parseTeamIdentifier, type BundleInfo, type Journal, type MacApplierDeps, type MacDesktopInstall } from "../../src/desktop-update/macos";
import type { ApplyInput } from "../../src/desktop-update/apply";
import { swapEntries } from "../../src/desktop-update/posix-system";

const APP = "/Applications/OpenCodex.app";
const INSTALL: MacDesktopInstall = { platform: "macos", kind: "app-bundle", appPath: APP, ocx: `${APP}/Contents/MacOS/ocx`, desktopExe: `${APP}/Contents/MacOS/opencodex-desktop` };
const STAGE = "/Applications/.ocx-desktop-update-0123456789abcdef0123456789abcdef";
const STAGED = `${STAGE}/new/OpenCodex.app`;
const bundle = (version: string | null, id = "com.opencodex.desktop"): BundleInfo => ({ id, version, executable: "opencodex-desktop" });

interface World {
  bundles: Map<string, BundleInfo | null>;
  journals: Map<string, Journal>;
  dirs: Set<string>;
  events: string[];
}

function harness(o: {
  installed?: string; staged?: BundleInfo | null; codesignOk?: boolean; teams?: [string | null, string | null];
  stagedVersion?: string | null; readBack?: string | null; swapError?: string; writable?: boolean; leftovers?: Array<[string, Journal | null, BundleInfo | null]>;
} = {}) {
  const world: World = { bundles: new Map([[APP, bundle(o.installed ?? "2.100.17")]]), journals: new Map(), dirs: new Set(), events: [] };
  for (const [stage, journal, staged] of o.leftovers ?? []) {
    world.dirs.add(stage);
    if (journal) world.journals.set(stage, journal);
    if (staged) world.bundles.set(`${stage}/new/OpenCodex.app`, staged);
  }
  let swaps = 0;
  const deps: MacApplierDeps = {
    arch: "arm64",
    run: async (file, args) => {
      world.events.push(`${file.split("/").pop()} ${args.join(" ")}`);
      if (file.endsWith("codesign") && args[0] === "--verify") return { code: o.codesignOk === false ? 1 : 0, stdout: "", stderr: "" };
      if (file.endsWith("codesign")) {
        const team = o.teams ? o.teams[args.at(-1) === APP ? 0 : 1] : "U9ATA49N28";
        return { code: 0, stdout: "", stderr: `Identifier=com.opencodex.desktop\nTeamIdentifier=${team ?? "not set"}\n` };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    bundleInfo: path => world.bundles.get(path) ?? null,
    writable: () => o.writable ?? true,
    createStage: (parent, name) => { world.dirs.add(`${parent}/${name}`); world.events.push(`mkdir ${name}`); },
    randomHex: () => "0123456789abcdef0123456789abcdef",
    list: () => [...world.dirs].filter(dir => dir.split("/").length === 3).map(dir => dir.split("/").pop()!),
    isOwnDirectory: path => world.dirs.has(path),
    writeJournal: (dir, journal) => { world.journals.set(dir, journal); world.events.push(`journal ${journal.state}`); },
    readJournal: dir => world.journals.get(dir) ?? null,
    remove: path => { world.dirs.delete(path); world.journals.delete(path); world.events.push(`remove ${path}`); },
    extract: async (_bytes, destination) => { world.events.push("extract"); world.bundles.set(`${destination}/OpenCodex.app`, o.staged === undefined ? bundle("2.100.18") : o.staged); },
    swap: (left, right) => {
      if (o.swapError && swaps === 0) { const error = new Error(o.swapError) as Error & { code?: string }; error.code = o.swapError; throw error; }
      swaps++;
      const a = world.bundles.get(left) ?? null; const b = world.bundles.get(right) ?? null;
      world.bundles.set(left, b); world.bundles.set(right, a);
      world.events.push("swap");
    },
    readVersion: async path => (path === INSTALL.ocx ? (o.readBack === undefined ? world.bundles.get(APP)?.version ?? null : o.readBack) : (o.stagedVersion === undefined ? "2.100.18" : o.stagedVersion)),
    lease: () => ({ release() {} }),
  };
  return { world, deps, applier: macApplier(INSTALL, deps) };
}

const input = (): ApplyInput => ({ candidate: { version: "2.100.18", url: "u", signature: "s" }, bytes: new Uint8Array([0x1f, 0x8b]), sha256: "0".repeat(64), verify: () => {}, log: () => {} });

describe("macOS bundle install", () => {
  test("verifies identity, version, signature and team before running staged code, then swaps once", async () => {
    const h = harness();
    const result = await h.applier.apply(input());
    expect(result).toMatchObject({ kind: "installed", backup: STAGED });
    expect(h.world.bundles.get(APP)?.version).toBe("2.100.18");
    expect(h.world.bundles.get(STAGED)?.version).toBe("2.100.17");
    const order = h.world.events.map(event => event.split(" ")[0]);
    expect(order).toEqual(["codesign", "mkdir", "journal", "mkdir", "extract", "codesign", "codesign", "codesign", "xattr", "journal", "swap", "journal", "journal"]);
    expect(h.world.journals.get(STAGE)?.state).toBe("committed");
    if (result.kind === "installed") result.finalize(false);
    expect(h.world.dirs.has(STAGE)).toBe(false);
  });

  test("a wrong bundle, version, signature or signer is refused before anything is replaced", async () => {
    const cases: Array<[Parameters<typeof harness>[0], string]> = [
      [{ staged: bundle("2.100.18", "com.example.other") }, "bundle_identity"],
      [{ staged: bundle("2.100.16") }, "bundle_version"],
      [{ codesignOk: false }, "code_signature"],
      [{ teams: ["U9ATA49N28", "OTHERTEAM1"] }, "signer_changed"],
      [{ teams: ["U9ATA49N28", null] }, "signer_changed"],
      [{ stagedVersion: "2.100.17" }, "staged_version"],
    ];
    for (const [options, reason] of cases) {
      const h = harness(options);
      expect(await h.applier.apply(input())).toMatchObject({ kind: "stopped", outcome: "refused", exitCode: 1, reason });
      expect(h.world.events).not.toContain("swap");
      expect(h.world.bundles.get(APP)?.version).toBe("2.100.17");
      expect(h.world.dirs.has(STAGE)).toBe(false);
    }
    // An ad-hoc installed bundle accepts any staged bundle macOS verifies.
    expect(await harness({ teams: [null, "U9ATA49N28"] }).applier.apply(input())).toMatchObject({ kind: "installed" });
  });

  test("the staged ocx never runs before the bundle checks pass", async () => {
    const h = harness({ codesignOk: false });
    let ran = false;
    h.deps.readVersion = async () => { ran = true; return "2.100.18"; };
    await macApplier(INSTALL, h.deps).apply(input());
    expect(ran).toBe(false);
  });

  test("a volume without atomic exchange refuses with nothing changed", async () => {
    const h = harness({ swapError: "ENOTSUP" });
    expect(await h.applier.apply(input())).toMatchObject({ outcome: "refused", reason: "swap_unsupported" });
    expect(h.world.bundles.get(APP)?.version).toBe("2.100.17");
  });

  test("a bundle that does not read back after the swap is swapped back", async () => {
    const h = harness({ readBack: "2.100.17-bad" });
    expect(await h.applier.apply(input())).toMatchObject({ outcome: "rolled-back", exitCode: 1 });
    expect(h.world.bundles.get(APP)?.version).toBe("2.100.17");
    expect(h.world.events.filter(event => event === "swap")).toHaveLength(2);
  });

  test("capability says when this account cannot replace the bundle", async () => {
    expect(await harness({ writable: false }).applier.capability()).toMatchObject({ supported: true, elevation: "unavailable" });
    expect(await harness().applier.capability()).toEqual({ supported: true, elevation: "not-required", reason: null });
  });
});

describe("macOS interrupted-update recovery", () => {
  const journal = (state: Journal["state"]): Journal => ({ schema: "ocx.desktop.update-transaction/1", state, appPath: APP, target: "2.100.18", previousVersion: "2.100.17" });

  test("reporting is read only", () => {
    const h = harness({ leftovers: [[STAGE, journal("swapped"), bundle("2.100.16")]] });
    expect(h.applier.pendingRecovery()).toEqual([{ stage: STAGE, state: "swapped", detail: "update to 2.100.18 from 2.100.17" }]);
    expect(h.world.events).toEqual([]);
  });

  test("an install that was never swapped, or already put back, is cleaned up", async () => {
    for (const state of ["staging", "swapping", "swapped"] as const) {
      const h = harness({ leftovers: [[STAGE, journal(state), bundle("2.100.18")]] });
      expect(await h.applier.recover(() => {})).toEqual({ unresolved: [], restored: [] });
      expect(h.world.dirs.has(STAGE)).toBe(false);
      expect(h.world.events).not.toContain("swap");
    }
  });

  test("a swapped but unconfirmed install is undone; a committed one is finished", async () => {
    const swapped = harness({ installed: "2.100.18", leftovers: [[STAGE, journal("swapping"), bundle("2.100.17")]] });
    expect(await swapped.applier.recover(() => {})).toEqual({ unresolved: [], restored: [APP] });
    expect(swapped.world.bundles.get(APP)?.version).toBe("2.100.17");
    const committed = harness({ installed: "2.100.18", leftovers: [[STAGE, journal("committed"), bundle("2.100.17")]] });
    expect(await committed.applier.recover(() => {})).toEqual({ unresolved: [], restored: [] });
    expect(committed.world.bundles.get(APP)?.version).toBe("2.100.18");
    expect(committed.world.events).not.toContain("swap");
  });

  test("nothing is removed or swapped back unless the bundle that stays verifies", async () => {
    const broken = harness({ codesignOk: false, leftovers: [[STAGE, journal("staging"), bundle("2.100.18")]] });
    expect((await broken.applier.recover(() => {})).unresolved).toMatchObject([{ stage: STAGE }]);
    expect(broken.world.dirs.has(STAGE)).toBe(true);
    const undo = harness({ codesignOk: false, installed: "2.100.18", leftovers: [[STAGE, journal("swapped"), bundle("2.100.17")]] });
    expect((await undo.applier.recover(() => {})).unresolved).toHaveLength(1);
    expect(undo.world.events).not.toContain("swap");
  });

  test("an unlistable folder is never read as nothing to recover", async () => {
    const h = harness();
    h.deps.list = () => { throw new Error("EACCES: permission denied"); };
    const applier = macApplier(INSTALL, h.deps);
    expect(applier.pendingRecovery()).toMatchObject([{ stage: "/Applications", state: "uninspectable" }]);
    expect((await applier.recover(() => {})).unresolved).toMatchObject([{ state: "uninspectable" }]);
  });

  test("an installation that was unsigned before the update is cleaned up without a signature", async () => {
    const h = harness({ codesignOk: false, leftovers: [[STAGE, { ...journal("staging"), previousVerified: false }, bundle("2.100.18")]] });
    expect(await h.applier.recover(() => {})).toEqual({ unresolved: [], restored: [] });
    expect(h.world.dirs.has(STAGE)).toBe(false);
  });

  test("anything unproven is kept and reported; unjournaled or foreign directories are never touched", async () => {
    const odd = harness({ installed: "2.100.99", leftovers: [[STAGE, journal("swapped"), bundle("2.100.17")]] });
    expect((await odd.applier.recover(() => {})).unresolved).toMatchObject([{ stage: STAGE, state: "swapped" }]);
    expect(odd.world.dirs.has(STAGE)).toBe(true);
    const bare = harness({ leftovers: [[STAGE, null, null]] });
    expect((await bare.applier.recover(() => {})).unresolved).toMatchObject([{ stage: STAGE, state: "unrecognized" }]);
    expect(bare.world.dirs.has(STAGE)).toBe(true);
    const foreign = harness({ leftovers: [[STAGE, { ...journal("staging"), appPath: "/Applications/Other.app" }, null]] });
    expect((await foreign.applier.recover(() => {})).unresolved).toMatchObject([{ state: "unrecognized" }]);
    expect(foreign.world.dirs.has(STAGE)).toBe(true);
    const badName = harness({ leftovers: [["/Applications/.ocx-desktop-update-x", journal("staging"), null]] });
    expect((await badName.applier.recover(() => {})).unresolved).toMatchObject([{ state: "unrecognized" }]);
  });
});

describe("macOS installation detection", () => {
  const defaults = { realpath: (path: string) => path, exists: () => true, bundleInfo: () => bundle("2.100.17") };
  test("only the bundle's own ocx beside opencodex-desktop, with this bundle id", () => {
    expect(macDesktopInstall({ platform: "darwin", standalone: true, execPath: INSTALL.ocx }, defaults)).toEqual(INSTALL);
    expect(macDesktopInstall({ platform: "darwin", standalone: false, execPath: INSTALL.ocx }, defaults)).toBeNull();
    expect(macDesktopInstall({ platform: "linux", standalone: true, execPath: INSTALL.ocx }, defaults)).toBeNull();
    expect(macDesktopInstall({ platform: "darwin", standalone: true, execPath: "/usr/local/bin/ocx" }, defaults)).toBeNull();
    expect(macDesktopInstall({ platform: "darwin", standalone: true, execPath: INSTALL.ocx }, { ...defaults, bundleInfo: () => bundle("1", "com.other") })).toBeNull();
    expect(macDesktopInstall({ platform: "darwin", standalone: true, execPath: INSTALL.ocx }, { ...defaults, exists: () => false })).toBeNull();
  });
  test("team identifier parsing", () => {
    expect(parseTeamIdentifier("Identifier=x\nTeamIdentifier=U9ATA49N28\n")).toBe("U9ATA49N28");
    expect(parseTeamIdentifier("TeamIdentifier=not set\n")).toBeNull();
    expect(parseTeamIdentifier("")).toBeNull();
  });
});

describe.skipIf(process.platform !== "darwin")("real macOS exchange", () => {
  test("renamex_np exchanges two directories in one step", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-swap-test-"));
    try {
      mkdirSync(join(dir, "a.app")); mkdirSync(join(dir, "b.app"));
      writeFileSync(join(dir, "a.app", "v"), "old"); writeFileSync(join(dir, "b.app", "v"), "new");
      swapEntries(join(dir, "b.app"), join(dir, "a.app"));
      expect(readFileSync(join(dir, "a.app", "v"), "utf8")).toBe("new");
      expect(readFileSync(join(dir, "b.app", "v"), "utf8")).toBe("old");
      let code: string | undefined;
      try { swapEntries(join(dir, "missing.app"), join(dir, "a.app")); } catch (error) { code = (error as { code?: string }).code; }
      expect(code).toBe("ENOENT");
      expect(createHash("sha256").update(readFileSync(join(dir, "a.app", "v"))).digest("hex")).toBe(createHash("sha256").update("new").digest("hex"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
