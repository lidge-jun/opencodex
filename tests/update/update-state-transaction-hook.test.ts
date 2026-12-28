import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { rollbackUnhealthyUpdate } from "../../src/update/update-rollback.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";

const PKG = "@bitkyc08/opencodex";
let scope: string;
let packageDir: string;

function writeTree(dir: string, version: string): void {
  mkdirSync(join(dir, "bin", "node_modules", "zod"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG, version }));
  writeFileSync(join(dir, "bin", "ocx.mjs"), "#!/usr/bin/env node\n" + "x".repeat(2048));
  writeFileSync(join(dir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod" }));
}
const version = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
const stagingNpm = (target: string) => (args: string[]) => {
  const stage = join(args[args.indexOf("--prefix") + 1]!, "lib", "node_modules", ...PKG.split("/"));
  writeTree(stage, target);
  return { status: 0 };
};

beforeEach(() => { scope = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-state-hook-"))); packageDir = join(scope, "opencodex"); writeTree(packageDir, "1.0.0"); });
afterEach(() => rmSync(scope, { recursive: true, force: true }));

describe("U-06 transactional snapshot hook", () => {
  test("runs after staging and before the first live-tree rename", () => {
    const order: string[] = [];
    const result = transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: args => { order.push("install"); return stagingNpm("2.0.0")(args); },
      beforeSwap: () => { order.push("snapshot"); expect(version()).toBe("1.0.0"); return { relativePath: "backups/update-attempt" }; },
    });
    expect(result).toMatchObject({ ok: true, snapshot: "backups/update-attempt" });
    expect(order).toEqual(["install", "snapshot"]);
    expect(version()).toBe("2.0.0");
  });

  test("the swap is recorded while neither version is live, and a failed record puts the previous one back", () => {
    const snapshot = { path: "/snapshot", relativePath: "backups/update-attempt" };
    const update = (beforeActivate: (value: unknown) => void, onAbort = (_value: unknown) => {}) => transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"), beforeSwap: () => snapshot, beforeActivate, onAbort,
    });
    const aborted: unknown[] = [];
    expect(update(() => { throw new Error("no space left"); }, value => aborted.push(value))).toMatchObject({ ok: false, phase: "swap-live", rolledBack: true });
    expect(aborted).toEqual([snapshot]);
    expect(version()).toBe("1.0.0");
    const seen: unknown[] = [];
    expect(update(value => seen.push(value, existsSync(packageDir)))).toMatchObject({ ok: true });
    expect(seen).toEqual([snapshot, false]);
    expect(version()).toBe("2.0.0");
  });

  test("snapshot failure leaves the live package untouched", () => {
    const result = transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
      beforeSwap: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); },
    });
    expect(result).toMatchObject({ ok: false, phase: "snapshot", snapshotFailed: true });
    expect(version()).toBe("1.0.0");
  });
  test("keeps N's rejected package when state restore fails", () => {
    const update = transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
    });
    const result = rollbackUnhealthyUpdate({
      packageDir, backup: update.backup!, previousVersion: "1.0.0", mayReplacePackage: () => true,
      deps: { afterPackageRollback: () => ({ keepRejected: true, result: { ok: false, error: "state failed" } }) },
    });
    expect(result).toMatchObject({ ok: false, phase: "state-restore" });
    expect(version()).toBe("1.0.0");
    expect(existsSync(result.rejected!)).toBe(true);
  });

  test("reports snapshot failures as keeping the previous package", () => {
    expect(npmUpdateFailureGuidance({ phase: "snapshot", pkgName: PKG, version: "2.0.0" }).previousVersionKept).toBe(true);
  });

});
