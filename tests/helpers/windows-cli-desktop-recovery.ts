import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import { createWorkerCommitWindow, createCodexCliUpdateFence, allocateCodexCliUpdateGateOwner } from "../../src/codex/cli-update-selection-gate";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { type createWindowsApplyFixtures, mainRoot, backingRoot, write } from "./codex-cli-windows-apply-fixture";
import { startWindowsCliChild } from "../../src/codex/windows-cli-child";
import { basename, join } from "node:path";
import { CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS } from "../../src/update/codex-cli-update-launch-policy.mjs";
import * as acl from "../../src/lib/windows-owner-acl";
import * as desktopPublication from "../../src/codex/cli-update-windows-publish";
import * as folders from "../../src/codex/windows-local-appdata";
import { windowsShimContent } from "../../src/codex/shim-wrapper-write";
import { withWindowsDesktopSelection } from "../../src/codex/cli-update-windows-desktop";
import { recoverWindowsCodexCliInstallations } from "../../src/codex/cli-update-windows-apply";
import { applyCodexCliUpdate } from "../../src/codex/cli-update-apply";
import { inspectCodexCliInstall } from "../../src/codex/cli-install-provenance";
import { createCodexCliUpdatePlan } from "../../src/codex/cli-update-plan";

export async function exerciseDesktopRecovery({ fixture, liveFixtureRoots }: ReturnType<typeof createWindowsApplyFixtures>, unmodified: boolean) {
  const f = await fixture(), { configDir, env } = f.deps.inspectionDeps;
  mkdirSync(configDir);
  const prior = new Map(["OPENCODEX_HOME", "CODEX_CLI_PATH", "NODE_PATH", ...CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS]
    .map(name => [name, process.env[name]] as const));
  // Only substitute the sidecar's known folders. Exercise real file handles, the
  // selection WeakMap and the plan's private provenance on both sides of apply.
  const paths = spyOn(folders, "windowsDesktopNpmRoots").mockReturnValue({ prefix: f.prefix, nodeDir: env.PATH });
  const gate = new SharedArrayBuffer(8), fence = createCodexCliUpdateFence();
  let installs = 0, probes = 0, waits = 0, terminal = false, deferredScans = 0;
  let finalPins: boolean[] = [], restorationReads = 0, unchangedCalls = 0;
  let finalChecks = 0, refused = 0;
  const unchanged = unmodified ? spyOn(desktopPublication, "installDesktopPackages").mockImplementation(() => {
    unchangedCalls++;
    return "unmodified";
  }) : undefined;
  // The temp fixture already maps its ancestry. Preserve that implementation.
  const aclCheck = spyOn(acl, "verifyWindowsEntriesAclAsync");
  const verify = aclCheck.getMockImplementation();
  if (!verify) throw new Error("missing_temp_ancestry_verifier");
  aclCheck.mockImplementation(async (entries, timeout) => {
    if (terminal && entries.some(entry => entry.path.endsWith("codex-shim.json"))) {
      // Pause the last ACL check before it returns to the record owner.
      await Promise.resolve();
      finalPins = [join(configDir, "codex-shim.json"), ...["codex", "codex.cmd", "codex.ps1"].flatMap(name =>
        [join(f.prefix, name), join(f.prefix, name.replace(/^codex/, "codex.opencodex-real"))])].map(path => {
        try { fs.closeSync(fs.openSync(path, "r+")); return false; } catch { return true; }
      });
      if (unmodified && ++finalChecks === 1) return false;
    }
    return verify(entries, timeout);
  });
  try {
    for (const name of prior.keys()) delete process.env[name];
    process.env.OPENCODEX_HOME = configDir;
    const wrappers = ["codex", "codex.cmd", "codex.ps1"].map(name => {
      const wrapperPath = join(f.prefix, name), backupPath = join(f.prefix, name.replace(/^codex/, "codex.opencodex-real"));
      writeFileSync(backupPath, readFileSync(wrapperPath));
      writeFileSync(wrapperPath, windowsShimContent(wrapperPath, backupPath,
        { path: process.execPath, source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH" }));
      return { wrapperPath, backupPath, originalPath: wrapperPath };
    });
    const state = join(configDir, "codex-shim.json"), names = [state, ...wrappers.flatMap(w => [w.wrapperPath, w.backupPath])];
    writeFileSync(state, JSON.stringify({ platform: "win32", ...wrappers[0], wrappers }));
    const original = names.map(name => readFileSync(name));
    const plan = await withWindowsDesktopSelection(inspectionDeps => createCodexCliUpdatePlan({ ...f.deps, inspectionDeps }));
    expect(paths).toHaveBeenCalledTimes(1);
    expect(plan).toMatchObject({ applicable: true, refusal: null });
    liveFixtureRoots.add(f.root);
    const pending = await withWindowsDesktopSelection(inspectionDeps => applyCodexCliUpdate(plan!.planId!, {
      ...f.deps, inspectionDeps,
      inspect: async input => {
        const readingOriginal = unmodified ? unchangedCalls > 0 : terminal && deferredScans === 2;
        if (readingOriginal && ++restorationReads === 1) throw new Error("fixture_read_interrupted");
        const seen = await inspectCodexCliInstall(input);
        if (unmodified && restorationReads === 3) return { ...seen, packageVersion: "0.0.0" };
        return seen;
      },
      scanProcesses: () => terminal && ++deferredScans === 1 ? { kind: "unavailable" } : f.deps.scanProcesses(),
      commitWindow: createWorkerCommitWindow({ gate, fence, owner: allocateCodexCliUpdateGateOwner(gate) }),
      install: async command => {
        installs++;
        const stage = command.args[command.args.indexOf("--prefix") + 1]!;
        if (stage !== join(f.prefix, ".ocx-codex-cli-apply.lock", "stage", "payload")) throw new Error("wrong prefix");
        for (const [path, bytes] of Object.entries(f.target.mainFiles)) write(join(stage, mainRoot, path), bytes);
        for (const [path, bytes] of Object.entries(f.target.backingFiles)) write(join(stage, backingRoot, path), bytes);
        for (const item of wrappers) write(join(stage, basename(item.wrapperPath)), readFileSync(item.backupPath));
        return { terminal: true, exitCode: 0 };
      },
      startWindowsChild: command => {
        const child = startWindowsCliChild(command);
        if (command.policy !== "version") return child;
        probes++;
        const wait = child.wait.bind(child), observe = child.observe.bind(child);
        child.observe = () => terminal ? observe() : { terminal: false, exitCode: null, unknown: false };
        child.wait = async () => ++waits > 1 ? wait() : { terminal: false, exitCode: null, failed: false,
          cleanupComplete: false, stdout: "", overflow: false, reason: null, observerFailure: null };
        return child;
      },
    }));
    if (!pending?.leaseRetained) liveFixtureRoots.delete(f.root);
    expect(pending).toMatchObject({ outcome: "ambiguous", leaseRetained: true,
      reason: unmodified ? "installation_readback_unverified" : "version_process_state_unknown" });
    if (unmodified) expect(restorationReads).toBe(1);
    else expect(await recoverWindowsCodexCliInstallations()).toBe(0);
    expect(Atomics.load(new Int32Array(gate), 0)).not.toBe(0);
    for (const name of names) expect(() => fs.closeSync(fs.openSync(name, "r+"))).toThrow();
    terminal = true;
    let recovered = 0;
    const deadline = performance.now() + 5000;
    while (!recovered && performance.now() < deadline) {
      recovered = await recoverWindowsCodexCliInstallations();
      if (unmodified && finalChecks === 1) {
        expect(recovered).toBe(0);
        expect(Atomics.load(new Int32Array(gate), 0)).not.toBe(0);
        for (const name of names) expect(() => fs.closeSync(fs.openSync(name, "r+"))).toThrow();
        refused++;
      }
      if (deferredScans === 1) {
        expect(recovered).toBe(0);
        expect(Atomics.load(new Int32Array(gate), 0)).not.toBe(0);
        expect(JSON.parse(readFileSync(join(f.prefix, mainRoot, "package.json"), "utf8")).version).toBe("1.1.0");
      }
      if (restorationReads === 1) {
        expect(recovered).toBe(0);
        expect(Atomics.load(new Int32Array(gate), 0)).not.toBe(0);
        expect(JSON.parse(readFileSync(join(f.prefix, mainRoot, "package.json"), "utf8")).version).toBe("1.0.0");
      }
      if (!recovered) await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (recovered) liveFixtureRoots.delete(f.root);
    expect(deferredScans).toBe(unmodified ? 0 : 2);
    if (unmodified) expect([refused, finalChecks]).toEqual([2, 2]);
    expect(restorationReads).toBe(unmodified ? 4 : 2);
    expect(finalPins).toEqual(names.map(() => true));
    expect([recovered, await recoverWindowsCodexCliInstallations(), installs]).toEqual([1, 0, 1]);
    expect([unchangedCalls, probes, waits]).toEqual(unmodified ? [1, 0, 0] : [0, 1, 2]);
    expect(Atomics.load(new Int32Array(gate), 0)).toBe(0);
    expect(existsSync(join(f.prefix, ".ocx-codex-cli-apply.lock"))).toBe(false);
    expect(names.map(name => readFileSync(name))).toEqual(original);
    for (const name of names) fs.closeSync(fs.openSync(name, "r+"));
    for (const path of [mainRoot, backingRoot]) {
      expect(JSON.parse(readFileSync(join(f.prefix, path, "package.json"), "utf8")).version).toBe("1.0.0");
    }
  } finally {
    unchanged?.mockRestore();
    aclCheck.mockImplementation(verify);
    paths.mockRestore();
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}
