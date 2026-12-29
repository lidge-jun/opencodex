/**
 * #1942 / #1849: transactional update invariant — the live tree is always either
 * old-complete or new-complete, never a partial skeleton, across every injected fault.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  bootRestoreProbe,
  verifyInstallTree,
} from "../../src/update/transactional-install.mjs";
import { journaledNpmUpdate } from "../helpers/journaled-npm-update";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const PKG = "@bitkyc08/opencodex";

function writeTree(packageDir: string, version: string): void {
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  mkdirSync(join(packageDir, "node_modules", "bun"), { recursive: true });
  mkdirSync(join(packageDir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({
    name: PKG, version, dependencies: { bun: "1", zod: "1" },
  }));
  writeFileSync(join(packageDir, "bin", "ocx.mjs"), "#!/usr/bin/env node\n" + "x".repeat(2048));
  writeFileSync(join(packageDir, "node_modules", "bun", "package.json"), JSON.stringify({ name: "bun" }));
  // The manifest size-gates the real Bun binary (>= 10MB); give the fixture one.
  writeFileSync(join(packageDir, "node_modules", "bun", "bun.exe"), Buffer.alloc(10 * 1024 * 1024 + 1024));
  writeFileSync(join(packageDir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod" }));
}

function liveVersion(packageDir: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/** npm stub that materializes a GLOBAL-style staged tree (deps nested inside the package). */
function stagingNpm(version: string, opts: { fail?: boolean; truncate?: boolean } = {}) {
  return (args: string[]) => {
    if (opts.fail) return { status: 1 };
    const prefixIndex = args.indexOf("--prefix");
    const stageRoot = args[prefixIndex + 1]!;
    // Mirror npm -g layout on POSIX: <prefix>/lib/node_modules/<pkg>.
    const staged = join(stageRoot, "lib", "node_modules", ...PKG.split("/"));
    writeTree(staged, version);
    if (opts.truncate) rmSync(join(staged, "bin", "ocx.mjs"));
    return { status: 0 };
  };
}

describe("#1942 transactional update", () => {
  let scopeDir: string;
  let packageDir: string;

  beforeEach(() => {
    scopeDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-tx-update-")));
    packageDir = join(scopeDir, "opencodex");
    writeTree(packageDir, "1.0.0");
  });

  afterEach(() => {
    removeTreeWithRetry(scopeDir);
  });

  test("manifest verifies a complete tree and rejects a truncated one", () => {
    expect(verifyInstallTree(packageDir, "1.0.0").ok).toBe(true);
    expect(verifyInstallTree(packageDir, "9.9.9").ok).toBe(false);
    rmSync(join(packageDir, "bin", "ocx.mjs"));
    expect(verifyInstallTree(packageDir).ok).toBe(false);
  });

  test("happy path swaps and keeps a backup; stage scaffolding is gone", () => {
    const swap = (targetVersion: string) => journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion, tag: "latest",
      runNpm: stagingNpm(targetVersion),
    });
    const first = swap("2.0.0");
    expect(first.ok).toBe(true);
    expect(liveVersion(packageDir)).toBe("2.0.0");
    expect(first.backup).toBe(join(scopeDir, ".ocx-lkg-1.0.0"));
    expect(liveVersion(first.backup!)).toBe("1.0.0");
    // Nothing served the second version, so the version before it stays as well.
    const second = swap("3.0.0");
    expect(second.backup).toBe(join(scopeDir, ".ocx-lkg-2.0.0"));
    expect(liveVersion(packageDir)).toBe("3.0.0");
    expect([first, second].map(result => liveVersion(result.backup!))).toEqual(["1.0.0", "2.0.0"]);
    expect(readdirSync(scopeDir).filter(name => /staging|backup/.test(name))).toEqual([]);
  });

  test("global staging explicitly allows only Bun's required install script", () => {
    let installArgs: string[] = [];
    const stage = stagingNpm("2.0.0");
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: (args: string[]) => {
        installArgs = args;
        return stage(args);
      },
    });

    expect(result.ok).toBe(true);
    expect(installArgs).toContain("--allow-scripts=bun");
    expect(installArgs).not.toContain("--dangerously-allow-all-scripts");
    expect(installArgs).not.toContain("--ignore-scripts");
  });

  test("staging pins the pre-flight's npm cache instead of npm's default root (#6288)", () => {
    // --prefix <stage> moves npm's globalconfig into the stage, so a cache= from the operator's
    // global npmrc would be dropped; the stage must use the root the pre-flight checked.
    const calls: string[][] = [];
    const recording = (version: string) => {
      const stage = stagingNpm(version);
      return (args: string[]) => { calls.push(args); return stage(args); };
    };
    const cachePath = join(scopeDir, "configured cache");

    expect(journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest", cachePath, runNpm: recording("2.0.0"),
    }).ok).toBe(true);
    expect(calls[0]![calls[0]!.indexOf("--cache") + 1]).toBe(cachePath);

    // Without a resolved cache the arguments stay as before.
    expect(journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "3.0.0", tag: "latest", runNpm: recording("3.0.0"),
    }).ok).toBe(true);
    expect(calls[1]).not.toContain("--cache");
  });

  test("npm's strict script policy finds the stage's global root in place (#5760)", () => {
    // With strict-allow-scripts, npm 11.19 plans the global tree before it creates the prefix
    // layout and fails with ENOENT on <prefix>/lib when the stage is bare.
    const stage = stagingNpm("2.0.0");
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: (args: string[]) => {
        const stageRoot = args[args.indexOf("--prefix") + 1]!;
        if (process.platform !== "win32" && !existsSync(join(stageRoot, "lib"))) return { status: 254 };
        return stage(args);
      },
    });
    expect(result.ok).toBe(true);
    expect(liveVersion(packageDir)).toBe("2.0.0");
  });

  test("stage install failure leaves live untouched (D4 row 1)", () => {
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0", { fail: true }),
    });
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("stage");
    expect(liveVersion(packageDir)).toBe("1.0.0");
  });

  test("verification failure leaves live untouched (D4 row 2)", () => {
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0", { truncate: true }),
    });
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("verify");
    expect(liveVersion(packageDir)).toBe("1.0.0");
  });

  test("wrong staged version is refused before any swap", () => {
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("3.0.0"),
    });
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("verify");
    expect(liveVersion(packageDir)).toBe("1.0.0");
  });

  test("swap-live failure rolls back to the old tree (D4 locked-file row)", () => {
    let renames = 0;
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
      deps: {
        rename: (from: string, to: string) => {
          renames += 1;
          if (renames === 2) throw new Error("EBUSY: locked");
          const { renameSync } = require("node:fs");
          renameSync(from, to);
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("swap-live");
    expect(result.rolledBack).toBe(true);
    expect(liveVersion(packageDir)).toBe("1.0.0");
  });

  test("double fault writes the recovery marker with a one-line restore (D4 last row)", () => {
    let renames = 0;
    const result = journaledNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
      deps: {
        rename: (from: string, to: string) => {
          renames += 1;
          if (renames >= 2) {
            // Neither folder is the one that was checked any more, so neither may go into the live path.
            for (const dir of [from, join(scopeDir, ".ocx-lkg-1.0.0")]) utimesSync(dir, 4_000_000_000, 4_000_000_000);
            throw new Error("EPERM: still locked");
          }
          const { renameSync } = require("node:fs");
          renameSync(from, to);
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.phase).toBe("double-fault");
    const marker = JSON.parse(readFileSync(join(scopeDir, ".ocx-recovery.json"), "utf8"));
    expect(marker.restore).toContain("opencodex");
  });

  test("boot probe restores the backup over a broken live tree (D4 power-loss rows)", () => {
    // Simulate: swap moved live aside, then power loss before stage landed.
    const backupRoot = join(scopeDir, ".ocx-backup-2026");
    mkdirSync(backupRoot, { recursive: true });
    const { renameSync } = require("node:fs");
    renameSync(packageDir, join(backupRoot, "opencodex"));
    expect(existsSync(packageDir)).toBe(false);
    const probe = bootRestoreProbe(packageDir);
    expect(probe.action).toBe("restored");
    expect(liveVersion(packageDir)).toBe("1.0.0");
  });

  test("boot probe keeps the backup of a complete live tree, which has not started yet", () => {
    const backupRoot = join(scopeDir, ".ocx-backup-2026");
    mkdirSync(join(backupRoot, "opencodex"), { recursive: true });
    writeFileSync(join(backupRoot, "opencodex", "package.json"), JSON.stringify({ version: "0.9.0" }));
    const probe = bootRestoreProbe(packageDir);
    expect(probe).toEqual({ action: "retained", count: 1 });
    expect(liveVersion(join(backupRoot, "opencodex"))).toBe("0.9.0");
  });
});
