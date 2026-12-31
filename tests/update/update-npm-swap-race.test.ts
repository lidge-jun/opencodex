/**
 * U-09a: the prepared package goes through the real transaction, and other installers may write at any
 * moment. The live folder always holds one complete version, and nothing foreign is deleted.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { activatePreparedNpmUpdate, transactionAdapter, type ActivationHandoff } from "../../src/update/npm-activate.mjs";
import { discardPreparedNpmUpdate, prepareNpmUpdate, type PreparedNpmUpdate } from "../../src/update/npm-prepare.mjs";
import { fingerprintTree, nodeSatisfies } from "../../src/update/npm-stage-checks.mjs";
import { recoveryMarkerPath } from "../../src/update/transactional-install.mjs";
import { journaledNpmUpdateAsync } from "../helpers/journaled-npm-update";
import { PKG, replaceLivePackage, stagedPackageIn, transactionPackageIn, updateFixture, versionOf, writePackageTree, type UpdateFixture } from "../helpers/npm-prepare-fixture";

let fixture: UpdateFixture;
let events: string[];
let prepareDeps: { rename?: (from: string, to: string) => void };
beforeEach(() => { fixture = updateFixture(); events = []; prepareDeps = {}; });
afterEach(() => { fixture.cleanup(); });

async function prepare(): Promise<PreparedNpmUpdate> {
  const result = await prepareNpmUpdate(fixture.options({ deps: prepareDeps }));
  if (!result.ok) throw new Error(result.error);
  return result.prepared;
}

type Move = (from: string, to: string) => void;
/** The launcher's swap: the journaled transaction, fed by the adapter. "around" sees every rename. */
function transaction(around: (move: Move, from: string, to: string) => void = (move, from, to) => move(from, to), authorized: () => boolean = () => true) {
  return (handoff: ActivationHandoff) => {
    const adapter = transactionAdapter(handoff);
    return journaledNpmUpdateAsync({
      packageDir: fixture.packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome: fixture.stateHome,
      runNpm: adapter.runNpm, mayReplacePackage: () => authorized() && adapter.mayReplacePackage(),
      deps: { ...adapter.deps, rename: (from, to) => around(adapter.deps.rename, from, to), sleep: () => {} } as { rename: Move },
    });
  };
}
async function activate(swap: ReturnType<typeof transaction>, maxReprepares = 0) {
  return activatePreparedNpmUpdate({
    prepared: await prepare(), stopRuntime: () => { events.push("stop"); return { ok: true, stopped: true }; },
    resumeRuntime: ({ reason }) => { events.push("resume after " + reason); return { ok: true }; }, swap, maxReprepares,
  });
}

/** Packages that were moved aside. */
const kept = () => readdirSync(fixture.scopeDir).filter(name => name.startsWith(".ocx-lkg-") || name.startsWith(".ocx-failed-") || name.startsWith(".ocx-backup-"));

describe("through the real transaction", () => {
  test("the prepared package is swapped in without npm running again", async () => {
    const result = await activate(transaction());
    expect(result).toMatchObject({ ok: true, version: "2.0.0", swap: { ok: true, phase: "done" } });
    expect(versionOf(fixture.packageDir)).toBe("2.0.0");
    expect(fixture.npm.count("install")).toBe(1);
    expect(kept()).toEqual([".ocx-lkg-1.0.0"]);
    expect(versionOf(join(fixture.scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("a refused authorization leaves the live package", async () => {
    const result = await activate(transaction(undefined, () => false));
    // The caller said no, and nothing had changed: this is not a reason to try again.
    expect(result).toMatchObject({ ok: false, phase: "swap", runtime: "stopped", swap: { ok: false, phase: "authorize" } });
    expect(events).toEqual(["stop"]);
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("a version that breaks while it is placed is rolled back", async () => {
    const result = await activate(transaction((move, from, to) => {
      move(from, to);
      if (to === fixture.packageDir && versionOf(to) === "2.0.0") writeFileSync(join(to, "bin", "ocx.mjs"), "");
    }));
    expect(result).toMatchObject({ ok: false, swap: { phase: "post-verify", rolledBack: true } });
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
  });

  test("another installer that wins after the last check keeps its version", async () => {
    let moves = 0;
    const result = await activate(transaction((move, from, to) => {
      if ((moves += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0");
      move(from, to);
    }));
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "live-changed", live: "untouched", runtime: "resumed" });
    expect(events).toEqual(["stop", "resume after live-changed"]);
    expect(versionOf(fixture.packageDir)).toBe("1.5.0");
    expect(kept()).toEqual([]);
    expect(fixture.stages()).toEqual([]);
  });

  test("another installer between the two renames is not overwritten, and the moved package is kept", async () => {
    let moves = 0;
    const result = await activate(transaction((move, from, to) => {
      if ((moves += 1) === 2) writePackageTree(fixture.packageDir, "1.5.0");
      move(from, to);
    }));
    expect(result).toMatchObject({ ok: false, live: "unknown", swap: { phase: "external-install" } });
    expect(events).toEqual(["stop"]);
    expect(versionOf(fixture.packageDir)).toBe("1.5.0");
    expect(versionOf(join(fixture.scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
  });

  test("another installer's package that cannot go back is kept and named, and never called untouched", async () => {
    let moves = 0;
    prepareDeps = { rename: (from, to) => {
      if (from.includes(".ocx-lkg-")) throw Object.assign(new Error("denied"), { code: "EROFS" });
      renameSync(from, to);
    } };
    const result = await activate(transaction((move, from, to) => {
      if ((moves += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0");
      move(from, to);
    }), 1);
    const place = join(fixture.scopeDir, ".ocx-lkg-1.0.0");
    expect(result).toMatchObject({ ok: false, live: "unknown", runtime: "stopped", reprepared: 0, swap: { phase: "double-fault", rolledBack: false, error: expect.stringContaining(place) } });
    expect(events).toEqual(["stop"]);
    expect(versionOf(place)).toBe("1.5.0");
    expect(JSON.parse(readFileSync(recoveryMarkerPath(fixture.scopeDir), "utf8")).backup).toBe(place);
  });

  test("a rollback never takes away what another installer placed over the new version", async () => {
    const result = await activate(transaction((move, from, to) => {
      move(from, to);
      if (to !== fixture.packageDir || versionOf(to) !== "2.0.0") return;
      replaceLivePackage(fixture.packageDir, "1.5.0");
      writeFileSync(join(fixture.packageDir, "foreign.txt"), "keep");
    }));
    expect(result).toMatchObject({ ok: false, live: "unknown", swap: { phase: "external-install" } });
    expect(versionOf(fixture.packageDir)).toBe("1.5.0");
    expect(existsSync(join(fixture.packageDir, "foreign.txt"))).toBe(true);
    expect(versionOf(join(fixture.scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
  });

  test("a staged package that changes between the two renames is not placed", async () => {
    let moves = 0;
    const result = await activate(transaction((move, from, to) => {
      if ((moves += 1) === 2) appendFileSync(join(from, "bin", "ocx.mjs"), "// changed\n");
      move(from, to);
    }));
    // No new preparation is allowed here, so the undone swap is all there is to report.
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "stage-changed", runtime: "resumed", rolledBack: true });
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    expect(readFileSync(join(fixture.packageDir, "bin", "ocx.mjs"), "utf8")).not.toContain("// changed");
  });

  test("a changed staged package is not placed either when the previous version is damaged as well", async () => {
    let moves = 0;
    const result = await activate(transaction((move, from, to) => {
      if ((moves += 1) === 2) {
        appendFileSync(join(from, "bin", "ocx.mjs"), "// changed\n");
        writeFileSync(join(fixture.scopeDir, ".ocx-lkg-1.0.0", "bin", "ocx.mjs"), "");
      }
      move(from, to);
    }), 1);
    expect(result).toMatchObject({ ok: false, live: "unknown", runtime: "stopped", swap: { ok: false, phase: "double-fault" } });
    expect(events).toEqual(["stop"]);
    expect(existsSync(fixture.packageDir)).toBe(false);
    expect(JSON.parse(readFileSync(recoveryMarkerPath(fixture.scopeDir), "utf8")).backup).toBe(join(fixture.scopeDir, ".ocx-lkg-1.0.0"));
    // Both copies stay for a repair by hand.
    expect(kept()).toEqual([".ocx-lkg-1.0.0"]);
    expect(result.stagesRetained).toEqual(fixture.stages().map(name => join(fixture.scopeDir, name)));
  });

  test("a staged package that changes while the previous one is being put back is not placed instead", async () => {
    let moves = 0, asked = 0, staged = "";
    const previous = join(fixture.scopeDir, ".ocx-lkg-1.0.0");
    const result = await activate(handoff => {
      const adapter = transactionAdapter(handoff);
      return journaledNpmUpdateAsync({
        packageDir: fixture.packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome: fixture.stateHome, ...adapter,
        deps: {
          rename: (from: string, to: string) => {
            if ((moves += 1) === 2) staged = from;
            if (moves === 2) throw Object.assign(new Error("fixture: not now"), { code: "EXDEV" });
            adapter.deps.rename(from, to);
          },
          // Both copies are fine when the way back begins. Then neither is.
          stagedIsCurrent: () => {
            const current = adapter.deps.stagedIsCurrent();
            if (moves === 2 && (asked += 1) === 1) {
              appendFileSync(join(staged, "bin", "ocx.mjs"), "// changed\n");
              writeFileSync(join(previous, "package.json"), readFileSync(join(previous, "package.json"), "utf8") + " ");
            }
            return current;
          },
        },
      });
    });
    expect(result).toMatchObject({ ok: false, live: "unknown", swap: { ok: false, phase: "double-fault" } });
    expect(asked).toBeGreaterThan(1);
    expect(existsSync(fixture.packageDir)).toBe(false);
    expect(versionOf(previous)).toBe("1.0.0");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a stage that the transaction could neither set up nor remove is named", async () => {
    let locked = "";
    try {
      const result = await activate(handoff => {
        const adapter = transactionAdapter(handoff);
        return journaledNpmUpdateAsync({
          packageDir: fixture.packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome: fixture.stateHome, ...adapter,
          log: line => { fixture.log.push(line); },
          deps: { ...adapter.deps, mkdir: (path: string) => {
            if (!path.endsWith("lib")) { mkdirSync(path); return; }
            locked = dirname(path);
            chmodSync(locked, 0o500);
            throw Object.assign(new Error("full"), { code: "ENOSPC" });
          } },
        });
      });
      expect(result).toMatchObject({ ok: false, swap: { phase: "stage", code: "ENOSPC", stageRetained: locked }, stagesRetained: [locked] });
      expect(fixture.log.join("\n")).toContain("from it: " + basename(locked));
      expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    } finally { if (locked) chmodSync(locked, 0o700); }
  });

  test.each([
    ["at the last authorization", (move: Move, from: string, to: string) => move(from, to), true],
    ["right before the first rename", (move: Move, from: string, to: string) => {
      if (from === fixture.packageDir && versionOf(from) === "1.0.0") replaceLivePackage(from, "1.5.0");
      move(from, to);
    }, false],
  ] as const)("a live change seen %s resumes the proxy and prepares again", async (_name, around, atAuthorization) => {
    let asked = 0;
    const result = await activate(transaction(around, () => {
      if (atAuthorization && (asked += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0");
      return true;
    }), 1);
    expect(result).toMatchObject({ ok: true, version: "2.0.0", reprepared: 1, runtime: "stopped" });
    expect(events).toEqual(["stop", "resume after live-changed", "stop"]);
    expect(fixture.npm.count("install")).toBe(2);
    expect(versionOf(fixture.packageDir)).toBe("2.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("the transaction's stage is named when the outcome is unknown", async () => {
    const prefix = join(fixture.scopeDir, ".ocx-staging-transaction");
    const lost = await activate(handoff => {
      mkdirSync(prefix);
      expect(transactionAdapter(handoff).runNpm(["install", "--prefix", prefix])).toMatchObject({ status: 0 });
      throw new Error("lost");
    });
    expect(lost).toMatchObject({ ok: false, phase: "swap", live: "unknown", stagesRetained: [prefix] });
    expect([versionOf(transactionPackageIn(prefix)), fixture.log.find(line => line.endsWith(basename(prefix)))]).toEqual(["2.0.0", expect.stringContaining("Keep it until ocx start works again")]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that cannot be read after the swap still gives a full result", async () => {
    const prefix = join(fixture.scopeDir, ".ocx-staging-transaction");
    let stageRoot = "";
    try {
      const result = await activate(handoff => {
        ({ stageRoot } = handoff);
        mkdirSync(prefix);
        transactionAdapter(handoff).runNpm(["install", "--prefix", prefix]);
        chmodSync(fixture.scopeDir, 0);
        return Promise.resolve({ ok: false, phase: "swap-live", error: "denied" } as Awaited<ReturnType<ReturnType<typeof transaction>>>);
      });
      expect(result).toMatchObject({ ok: false, phase: "swap", runtime: "stopped", live: "unknown", swap: { phase: "swap-live" }, stagesRetained: [prefix, stageRoot] });
    } finally { chmodSync(fixture.scopeDir, 0o755); }
  });

  test("the transaction's stage is named when it refused the package and could not be removed", async () => {
    const result = await activate(handoff => {
      const adapter = transactionAdapter(handoff);
      appendFileSync(join(handoff.stagedPackage, "bin", "ocx.mjs"), "// changed\n");
      return journaledNpmUpdateAsync({
        packageDir: fixture.packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome: fixture.stateHome, ...adapter,
        deps: { ...adapter.deps, rm: () => { throw Object.assign(new Error("denied"), { code: "EROFS" }); } },
      });
    });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "stage-changed", live: "untouched", runtime: "resumed" });
    expect(fixture.stages()).toHaveLength(1);
    expect(result.stagesRetained).toEqual(fixture.stages().map(name => join(fixture.scopeDir, name)));
  });

  test("the adapter serves one install of an active handoff", async () => {
    let kept: ActivationHandoff | undefined;
    const result = await activate(async handoff => {
      kept = handoff;
      const adapter = transactionAdapter(handoff);
      expect(adapter.runNpm(["install", "--prefix", fixture.root])).toMatchObject({ status: 1 });
      expect(adapter.runNpm(["view"])).toMatchObject({ status: 1 });
      const swap = await transaction()(handoff);
      expect(adapter.runNpm(["install", "--prefix", join(fixture.scopeDir, "x")])).toMatchObject({ status: 1 });
      return swap;
    });
    expect(result.ok).toBe(true);
    expect(kept!.stillCurrent()).toBe(false);
    expect(() => transactionAdapter(kept!)).toThrow("not active");
  });
});

describe("what counts as a change", () => {
  const file = () => join(fixture.packageDir, "node_modules", "zod", "package.json");
  /** Windows stamps files from a clock with coarse steps, and two changes within one step get the same time. */
  const afterClockStep = (path: string) => {
    const clock = join(fixture.root, "clock"), changed = statSync(path, { bigint: true }).ctimeNs, giveUp = Date.now() + 5_000;
    do {
      if (Date.now() > giveUp) throw new Error("the file system clock stands still");
      writeFileSync(clock, "");
    } while (statSync(clock, { bigint: true }).ctimeNs <= changed);
  };

  test("a rewrite that restores size and modification time", () => {
    // A whole second, so that setting it again restores every digit.
    utimesSync(file(), 1_700_000_000, 1_700_000_000);
    const before = fingerprintTree(fixture.packageDir), { size, mtimeNs } = statSync(file(), { bigint: true });
    afterClockStep(file());
    writeFileSync(file(), readFileSync(file(), "utf8").replace("1.0.0", "6.6.6"));
    utimesSync(file(), 1_700_000_000, 1_700_000_000);
    expect(statSync(file(), { bigint: true })).toMatchObject({ size, mtimeNs });
    expect(fingerprintTree(fixture.packageDir)).not.toBe(before);
  });

  test("not a rename of the whole package", () => {
    const before = fingerprintTree(fixture.packageDir), moved = join(fixture.root, "moved");
    renameSync(fixture.packageDir, moved);
    expect(fingerprintTree(moved)).toBe(before);
  });

  test("a nested file behind a link that leaves the live package", () => {
    const outside = join(fixture.root, "outside");
    mkdirSync(join(outside, "lib"), { recursive: true });
    writeFileSync(join(outside, "lib", "index.js"), "one");
    symlinkSync(outside, join(fixture.packageDir, "node_modules", "linked"), "junction");
    const before = fingerprintTree(fixture.packageDir);
    expect(fingerprintTree(fixture.packageDir)).toBe(before);
    afterClockStep(join(outside, "lib", "index.js"));
    writeFileSync(join(outside, "lib", "index.js"), "two");
    expect(fingerprintTree(fixture.packageDir)).not.toBe(before);
  });

  test("a stage may only hold links inside itself", async () => {
    const outside = join(fixture.root, "outside");
    mkdirSync(outside);
    fixture.npm.after = (args, step) => {
      if (step.name !== "install") return;
      const root = step.cwd ?? args[args.indexOf("--prefix") + 1]!;
      const modules = join(stagedPackageIn(root), "node_modules");
      symlinkSync(outside, join(modules, "linked"), "junction");
    };
    const result = await prepareNpmUpdate(fixture.options());
    expect(result).toMatchObject({ ok: false, reason: "tree-invalid" });
    expect(existsSync(outside)).toBe(true);
    expect(fixture.stages()).toEqual([]);
  });
});

describe("a package that is not a real folder where it seems to be", () => {
  test.each(["the package", "its scope"])("is refused when %s is a link inside the stage", async which => {
    fixture.npm.after = (args, step) => {
      if (step.name !== "install") return;
      const root = step.cwd ?? args[args.indexOf("--prefix") + 1]!, staged = stagedPackageIn(root);
      const linked = which === "the package" ? staged : dirname(staged);
      renameSync(linked, join(root, "real"));
      symlinkSync(join(root, "real"), linked, "junction");
    };
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, phase: "verify", reason: "tree-invalid" });
    expect(fixture.stages()).toEqual([]);
  });

  test("is refused when the live package is a link", async () => {
    const real = join(fixture.root, "real");
    renameSync(fixture.packageDir, real);
    symlinkSync(real, fixture.packageDir, "junction");
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, reason: "live-unreadable" });
    expect(fixture.npm.calls).toEqual([]);
    expect(versionOf(real)).toBe("1.0.0");
  });

  type Moment = "before the stop" | "during the stop" | "in the swap" | "between the renames";
  test.each<Moment>(["before the stop", "during the stop", "in the swap", "between the renames"])("is not activated when its scope becomes a link %s", async moment => {
    const outside = join(fixture.root, "outside"), prepared = await prepare();
    // The very same package, with unchanged files, but now at the end of a link.
    const divert = (staged: string) => { renameSync(dirname(staged), outside); symlinkSync(outside, dirname(staged), "junction"); };
    const at = (now: Moment, staged = prepared.stagedPackage) => { if (now === moment) divert(staged); };
    at("before the stop");
    let moves = 0;
    const result = await activatePreparedNpmUpdate({
      prepared, maxReprepares: 0, resumeRuntime: () => ({ ok: true }),
      stopRuntime: () => { events.push("stop"); at("during the stop"); return { ok: true, stopped: true }; },
      swap: handoff => {
        at("in the swap");
        return transaction((move, from, to) => { if ((moves += 1) === 2) at("between the renames", from); move(from, to); })(handoff);
      },
    });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "stage-changed", live: "untouched", runtime: moment === "before the stop" ? "untouched" : "resumed" });
    expect(events).toEqual(moment === "before the stop" ? [] : ["stop"]);
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    expect(versionOf(join(outside, "opencodex"))).toBe("2.0.0");
  });

  test("becomes no update when a link takes the stage's place before the swap", async () => {
    const result = await activate(handoff => {
      const real = join(fixture.root, "real");
      renameSync(handoff.stagedPackage, real);
      symlinkSync(real, handoff.stagedPackage, "junction");
      return transaction()(handoff);
    });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "stage-changed", live: "untouched" });
    expect(lstatSync(fixture.packageDir).isDirectory()).toBe(true);
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a new stage that cannot be inspected is named", async () => {
  let created = "";
  const result = await prepareNpmUpdate(fixture.options({ deps: { mkdir: path => { mkdirSync(path); created = path; chmodSync(fixture.scopeDir, 0); } } }))
    .finally(() => chmodSync(fixture.scopeDir, 0o755));
  expect(result).toMatchObject({ ok: false, reason: "stage-create-failed", code: "EACCES", stageRetained: created });
  expect(fixture.stages()).toHaveLength(1);
});

describe("removing a stage", () => {
  const victim = () => {
    const path = join(fixture.root, "victim");
    mkdirSync(path);
    writeFileSync(join(path, "keep.txt"), "keep");
    return path;
  };
  const kept = (path: string) => existsSync(join(path, "keep.txt"));

  test.each(["link", "folder"])("never follows a %s put in its place", async kind => {
    const moves: string[] = [];
    const result = await prepareNpmUpdate(fixture.options({ deps: { rename: from => { moves.push(from); } } }));
    if (!result.ok) throw new Error(result.error);
    const { prepared } = result, other = victim();
    renameSync(prepared.stageRoot, join(fixture.root, "elsewhere"));
    if (kind === "link") symlinkSync(other, prepared.stageRoot, "junction"); else renameSync(other, prepared.stageRoot);
    expect(discardPreparedNpmUpdate(prepared)).toEqual({ removed: false, stageRetained: prepared.stageRoot });
    expect(kept(prepared.stageRoot)).toBe(true);
    // What is recognisably foreign is not even moved.
    expect(moves).toEqual([]);
    expect(fixture.log.at(-1)).toContain("Delete it by hand");
  });

  test("never follows a link that appears between the check and the removal", async () => {
    const other = victim();
    let stageRoot = "", swapped = false;
    const result = await prepareNpmUpdate(fixture.options({ deps: { rename: (from, to) => {
      // The stage was recognised at its old path a moment ago.
      if (!swapped) { swapped = true; stageRoot = from; renameSync(from, from + "-aside"); symlinkSync(other, from, "junction"); }
      renameSync(from, to);
    } } }));
    if (!result.ok) throw new Error(result.error);
    expect(discardPreparedNpmUpdate(result.prepared)).toEqual({ removed: false, stageRetained: stageRoot });
    expect(lstatSync(stageRoot).isSymbolicLink()).toBe(true);
    expect(kept(other)).toBe(true);
  });

  test("keeps a folder whose marker names another attempt", async () => {
    const prepared = await prepare();
    appendFileSync(join(prepared.stageRoot, ".ocx-update-owner.json"), " broken");
    expect(discardPreparedNpmUpdate(prepared)).toEqual({ removed: false, stageRetained: prepared.stageRoot });
    expect(dirname(prepared.stageRoot)).toBe(fixture.scopeDir);
  });
});

test.each([
  [">=18", "18.0.0", true], [">=18", "17.9.9", false], [">= 18.17", "18.16.9", false], [">18", "18.9.0", false], [">18", "19.0.0", true],
  ["<=20", "20.99.0", true], ["<20", "20.0.0", false], ["^18.17.0 || >=20.5", "19.0.0", false], ["^18.17.0 || >=20.5", "20.5.0", true],
  ["^18.17.0 || >=20.5", "18.20.8", true], ["~22.1", "22.1.9", true], ["~22.1", "22.2.0", false], ["^0.2.3", "0.3.0", false],
  ["18.x", "18.3.1", true], ["*", "1.0.0", true], [">=18 <21", "21.0.0", false], [">=18", "26.0.0-nightly", true],
  ["18 - 20", "17.9.9", false], ["18 - 20", "20.10.0", true], ["18 - 20", "21.0.0", false], ["18.2 - 20.1.0 || 24", "20.1.1", false],
  ["18.2 - 20.1.0 || 24", "24.3.0", true], ["", "19.0.0", true], ["x.x || 1", "19.0.0", true], [">=*", "19.0.0", true],
  [">=20.0.0-rc.1", "20.0.0", true], [">20.0.0-rc.1", "20.0.0", true], ["<=20.0.0-rc.1", "20.0.0", false], ["<21.0.0-0", "20.9.0", true],
  ["20.0.0-rc.1", "20.0.0", false], ["^18.0.0-0", "18.3.0", true], [">=18.0.0+build", "18.0.0", true],
  ["~>20.1", "20.1.5", true], ["~> 20.1", "20.2.0", false],
  // Prereleases of Node count the way npm's own engine check counts them.
  [">=22", "22.0.0-rc.1", true], [">=22.0.0", "22.0.0-rc.1", false], ["<22", "22.0.0-rc.1", false], ["22.0.0-rc.1", "22.0.0-rc.1", true],
  [">=22.0.0-rc.2", "22.0.0-rc.1", false], [">=22.0.0-rc.2", "22.0.0-rc.10", true], [">22.0.0-rc", "22.0.0-rc.1", true], ["<=22.0.0-9", "22.0.0-rc", false], ["22.0.0 - 23", "22.0.0-rc.1", true],
  ["18 -20", "19.0.0", undefined], [">=18 - 20", "19.0.0", undefined], ["18 || soon", "18.0.0", undefined], ["latest", "19.0.0", undefined], [18, "19.0.0", undefined],
] as const)("Node range %p with %p", (range, version, expected) => {
  expect(nodeSatisfies(version, range)).toBe(expected);
});
