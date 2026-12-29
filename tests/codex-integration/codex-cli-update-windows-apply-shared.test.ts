import { createCodexCliTestRoot } from "../helpers/codex-cli-fixture-root";
import { windowsTempAncestryPreload } from "../helpers/windows-temp-ancestry";
import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as proof from "../../src/codex/cli-windows-plan-provenance";
import { createWorkerCommitWindow, createCodexCliUpdateFence, allocateCodexCliUpdateGateOwner } from "../../src/codex/cli-update-selection-gate";
import { installDesktopPackages } from "../../src/codex/cli-update-windows-publish";
import { verifyWindowsCodexCliLayout } from "../../src/codex/cli-update-windows-layout";
import { mkdirSync, readFileSync, writeFileSync, existsSync, symlinkSync, unlinkSync, linkSync } from "node:fs";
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
import { windowsImageTransition } from "../../src/codex/cli-windows-plan-provenance";
import { createCodexCliUpdatePlan } from "../../src/codex/cli-update-plan";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { startWindowsCliChild, type WindowsCliChild } from "../../src/codex/windows-cli-child";
import { windowsInstallNamespaceSupported } from "../../src/codex/cli-update-windows-observation";
import { artifacts, createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS, WINDOWS_APPLY_CHILD_BUDGET_MS, mainRoot, backingRoot, write } from "../helpers/codex-cli-windows-apply-fixture";

const { roots, liveFixtureRoots, fixture, approved } = createWindowsApplyFixtures();

native("Desktop keeps all selection pins until a late version child is recovered once",
  () => exerciseDesktopRecovery(false), WINDOWS_APPLY_BUDGET_MS);
native("Desktop retries only readback after an unmodified publication",
  () => exerciseDesktopRecovery(true), WINDOWS_APPLY_BUDGET_MS);

async function exerciseDesktopRecovery(unmodified: boolean) {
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
        return inspectCodexCliInstall(input);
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
    for (let attempt = 0; !recovered && attempt < 100; attempt++) {
      recovered = await recoverWindowsCodexCliInstallations();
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
      if (!recovered) await Bun.sleep(50);
    }
    if (recovered) liveFixtureRoots.delete(f.root);
    expect(deferredScans).toBe(unmodified ? 0 : 2);
    expect(restorationReads).toBe(2);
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

for (const wrongVersion of [true, false]) {
  native("Desktop keeps the original npm shims and releases the gate after " +
    (wrongVersion ? "reverting a failed version check" : "verifying a successful publication"), async () => {
    const f = await fixture(undefined, root => liveFixtureRoots.add(root));
    const names = ["codex", "codex.cmd", "codex.ps1"];
    const wrappers = names.map(name => readFileSync(join(f.prefix, name)));
    names.forEach((name, i) => write(join(f.prefix, name.replace(/^codex/, "codex.opencodex-real")), wrappers[i]!));
    // The disposable prefix has real npm shims. Mark just this fixture for the Desktop staging path.
    const evidence = proof.windowsCodexCliPlanEvidence;
    const selected = spyOn(proof, "windowsCodexCliPlanEvidence").mockImplementation(report => {
      const captured = evidence(report);
      return captured && { ...captured, desktopBinding: "fixture" };
    });
    const gate = new SharedArrayBuffer(8), fence = createCodexCliUpdateFence();
    let installs = 0, probes = 0;
    try {
      const id = await approved(f);
      const result = await applyCodexCliUpdate(id, { ...f.deps,
        commitWindow: createWorkerCommitWindow({ gate, fence, owner: allocateCodexCliUpdateGateOwner(gate) }),
        install: async invocation => {
          installs++;
          const stage = invocation.args[invocation.args.indexOf("--prefix") + 1]!;
          if (stage !== join(f.prefix, ".ocx-codex-cli-apply.lock", "stage", "payload")) throw new Error("wrong prefix");
          for (const [path, bytes] of Object.entries(f.target.mainFiles)) write(join(stage, mainRoot, path), bytes);
          for (const [path, bytes] of Object.entries(f.target.backingFiles)) write(join(stage, backingRoot, path), bytes);
          names.forEach((name, i) => write(join(stage, name), wrappers[i]!));
          return { terminal: true, exitCode: 0 };
        },
        startWindowsChild: command => {
          const child = startWindowsCliChild(command);
          if (command.policy !== "version") return child;
          probes++;
          const wait = child.wait.bind(child);
          child.wait = async () => {
            const r = await wait();
            return wrongVersion ? { ...r, stdout: "codex-cli 0.1.0" } : r;
          };
          return child;
        },
      });
      if (!result.leaseRetained) liveFixtureRoots.delete(f.root);
      expect(installs).toBe(1);
      expect(probes).toBe(1);
      const version = wrongVersion ? "1.0.0" : "1.1.0";
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: wrongVersion ? "not_applied" : "applied",
        installedVersion: version, leaseRetained: false, cleanupErrors: [] });
      expect(Atomics.load(new Int32Array(gate), 0)).toBe(0);
      expect(existsSync(join(f.prefix, ".ocx-codex-cli-apply.lock"))).toBe(false);
      for (const path of [mainRoot, backingRoot]) {
        expect(JSON.parse(readFileSync(join(f.prefix, path, "package.json"), "utf8")).version).toBe(version);
      }
      names.forEach((name, i) => {
        expect(readFileSync(join(f.prefix, name))).toEqual(wrappers[i]!);
        expect(readFileSync(join(f.prefix, name.replace(/^codex/, "codex.opencodex-real")))).toEqual(wrappers[i]!);
      });
    } finally { selected.mockRestore(); }
  }, WINDOWS_APPLY_BUDGET_MS);
}

native("Desktop publication keeps prior packages on a partial reversal and leaves launchers alone", async () => {
  const archive = artifacts("1.1.0");
  const layout = await verifyWindowsCodexCliLayout(archive.set, archive.main, archive.backing);
  for (const mode of ["publish", "rollback", "blocked-rollback", "unknown-owner"]) {
    const root = createCodexCliTestRoot("ocx-win-payload-");
    roots.push(root);
    const stage = join(root, "stage"), prefix = join(root, "prefix");
    const sample = (dir: string, version: string) => {
      for (const path of [mainRoot, backingRoot]) write(join(dir, path, "version"), version);
      const directories = ["node_modules", "node_modules/@openai", mainRoot, backingRoot].map(path => {
        const stats = fs.lstatSync(join(dir, path), { bigint: true });
        return path + ":" + stats.dev + ":" + stats.ino;
      });
      return { files: [], directories, absent: [] };
    };
    const original = sample(prefix, "old"), staged = sample(join(stage, "payload"), "new");
    write(join(prefix, "codex.cmd"), "wrapper");
    if (mode === "unknown-owner") original.directories[1] += "changed";
    const rename = fs.renameSync;
    let count = 0;
    const fault = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      ++count;
      if ((count === 3 && mode !== "publish") || (count === 4 && mode === "blocked-rollback")) throw new Error("busy");
      rename(from, to);
    });
    let result;
    try { result = installDesktopPackages(prefix, stage, layout, original, staged); }
    finally { fault.mockRestore(); }
    expect(readFileSync(join(prefix, "codex.cmd"), "utf8")).toBe("wrapper");
    expect(readFileSync(join(prefix, mainRoot, "version"), "utf8")).toBe(mode === "publish" ? "new" : "old");
    if (mode === "blocked-rollback") {
      expect(result).toBe("recovery-required");
      expect(readFileSync(join(stage, "previous-0", "version"), "utf8")).toBe("old");
      expect(count).toBe(4);
    } else {
      if (mode === "publish") expect(typeof result).toBe("object");
      else expect(result).toBe("unmodified");
      expect(readFileSync(join(prefix, backingRoot, "version"), "utf8")).toBe(mode === "publish" ? "new" : "old");
      expect(count).toBe(mode === "publish" ? 4 : mode === "rollback" ? 5 : 0);
      if (typeof result === "object") {
        let starts = 0;
        const begin = () => { starts++; };
        const busy = spyOn(fs, "lstatSync").mockImplementationOnce(() => {
          throw Object.assign(new Error("fixture_busy"), { code: "EBUSY" });
        });
        try { expect(result.rollback(begin)).toBe(false); }
        finally { busy.mockRestore(); }
        expect(starts).toBe(0);
        expect(readFileSync(join(prefix, backingRoot, "version"), "utf8")).toBe("new");
        expect(result.rollback(begin)).toBe(true);
        expect(result.rollback(begin)).toBe(false);
        expect(starts).toBe(1);
        expect(readFileSync(join(prefix, backingRoot, "version"), "utf8")).toBe("old");
      }
    }
  }
}, WINDOWS_APPLY_BUDGET_MS);

native("Windows shared prefix preserves unrelated package and shims while executing x64 backing", async () => {
  // Use the existing Windows compiler, with no package install or downloaded binary.
  // This is a CLR x64 executable fixture with actual Win32 Job observation, not vendor Codex.
  const build = createCodexCliTestRoot("ocx-win-apply-"); roots.push(build);
  const source = join(build, "Backing.cs"), exe = join(build, "backing.exe"), trace = join(build, "native.json");
  write(source, [
    'using System; using System.IO; using System.Runtime.InteropServices;',
    'class Backing {',
    '[DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();',
    '[DllImport("kernel32.dll")] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool inside);',
    'static int Main(string[] args) { bool inside;',
    'if(IntPtr.Size!=8 || args.Length!=1 || args[0]!="--version" || !IsProcessInJob(GetCurrentProcess(),IntPtr.Zero,out inside) || !inside)return 93;',
    'var self=System.Diagnostics.Process.GetCurrentProcess();',
    `File.WriteAllText(@"${trace.replaceAll('"', '""')}", "{\\"inJob\\":true,\\"x64\\":true,\\"pid\\":"+self.Id+",\\"startUtc\\":\\""+self.StartTime.ToUniversalTime().ToString("o")+"\\"}");`,
    'Console.WriteLine("codex-cli 1.1.0"); return 0; } }',
  ].join("\n"));
  const compiler = join(process.env.SystemRoot ?? "C:/Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  expect(existsSync(compiler), "x64 fixture compiler must be available; do not substitute a synthetic PE").toBe(true);
  // A cold .NET Framework compiler on a fresh runner can take seconds before it emits anything;
  // it is a real external binary, so it gets the shared spawn budget (still well inside the test's).
  const compiled = await spawnTestChild([compiler, "/nologo", "/platform:x64", "/target:exe", `/out:${exe}`, source],
    { cwd: build, env: process.env, deadlineMs: SPAWN_BUDGET_MS });
  const compileReport = JSON.stringify({ timedOut: compiled.timedOut, elapsedMs: compiled.elapsedMs, signal: compiled.signal });
  expect(compiled.reaped && compiled.pipesClosed, compileReport).toBe(true);
  expect(compiled.exitCode, `${compileReport}\n${compiled.stdout}${compiled.stderr}`).toBe(0);
  const f = await fixture(readFileSync(exe));
  const unrelated = { "node_modules/unrelated/package.json": '{"name":"unrelated","version":"2.0.0","bin":"index.js"}',
    "node_modules/unrelated/index.js": '#!/usr/bin/env node\nconsole.log("unrelated");\n',
    "unrelated": "unrelated bare shim\n", "unrelated.cmd": "unrelated cmd shim\n", "unrelated.ps1": "unrelated powershell shim\n" };
  for (const [path, bytes] of Object.entries(unrelated)) write(join(f.prefix, path), bytes);
  const children: WindowsCliChild[] = [], runs: string[] = [];
  const observed: Awaited<ReturnType<typeof inspectCodexCliInstall>>[] = [];
  const id = await approved(f), result = await applyCodexCliUpdate(id, { ...f.deps,
    inspect: async input => {
      const report = await inspectCodexCliInstall(input);
      if (report.packageVersion === "1.1.0") observed.push(report);
      return report;
    },
    startWindowsChild: invocation => {
      const child = startWindowsCliChild(invocation);
      children.push(child); runs.push(invocation.policy);
      return child;
    },
  });
  expect(result, JSON.stringify(result)).toMatchObject({ outcome: "applied", reason: "verified_target", installerExitCode: 0,
    installedVersion: "1.1.0", leaseRetained: false, cleanupErrors: [], verificationPid: null });
  const backing = JSON.parse(readFileSync(trace, "utf8"));
  expect(backing).toMatchObject({ inJob: true, x64: true }); expect(backing.pid).toBeGreaterThan(0);
  expect(Number.isNaN(Date.parse(backing.startUtc))).toBe(false);
  const firstRead = windowsImageTransition(observed[0]!, observed[1]!);
  expect(firstRead).toBeDefined();
  const stamped = firstRead!.before !== firstRead!.after;
  expect(runs).toEqual(stamped ? ["installer", "version", "version"] : ["installer", "version"]);
  expect(observed).toHaveLength(stamped ? 3 : 2);
  expect(observed.at(-1)!.installContentDigest).toBe(observed.at(-2)!.installContentDigest);
  for (const child of children) {
    expect(child.observe()).toMatchObject({ terminal: true, unknown: false });
    expect((await child.wait()).cleanupComplete).toBe(true); expect(child.native.handles.size).toBe(0);
  }
  // Preserve actual descendant identity in the supervisor's bounded test log.
  console.log("owned x64 fixture", JSON.stringify({ backing, jobs: children.map(c => ({ pid: c.pid, start: c.creationTime })) }));
  for (const [path, bytes] of Object.entries(unrelated)) expect(readFileSync(join(f.prefix, path), "utf8")).toBe(bytes);
  expect(existsSync(join(f.prefix, ".ocx-codex-cli-apply.lock"))).toBe(false);
}, WINDOWS_APPLY_BUDGET_MS);

native.each(["package", "shim", "new-entry"] as const)("Windows shared prefix unexpected %s mutation is ambiguous", async kind => {
  const f = await fixture();
  write(join(f.prefix, "node_modules/unrelated/package.json"), '{"name":"unrelated","version":"2.0.0"}');
  write(join(f.prefix, "unrelated.cmd"), "original");
  const id = await approved(f);
  const result = await applyCodexCliUpdate(id, { ...f.deps, install: async () => {
    for (const [path, bytes] of Object.entries(f.target.mainFiles)) write(join(f.prefix, mainRoot, path), bytes);
    for (const [path, bytes] of Object.entries(f.target.backingFiles)) write(join(f.prefix, backingRoot, path), bytes);
    write(join(f.prefix, kind === "package" ? "node_modules/unrelated/package.json" : kind === "shim" ? "unrelated.cmd" : "unexpected"), "changed");
    return { terminal: true, exitCode: 0 };
  } });
  expect(result).toMatchObject({ outcome: "ambiguous", leaseRetained: false });
}, WINDOWS_APPLY_BUDGET_MS);

native("Windows shared namespace still refuses linked unrelated entries", async () => {
  const f = await fixture(), outside = join(f.root, "outside"), alias = join(f.prefix, "node_modules/unrelated");
  mkdirSync(outside); write(join(outside, "value"), "must not be followed or changed");
  symlinkSync(outside, alias, "junction");
  expect(windowsInstallNamespaceSupported(f.prefix)).toBe(false);
  expect((await createCodexCliUpdatePlan(f.deps)).refusal).toBe("windows_apply_disabled");
  unlinkSync(alias);
  linkSync(join(outside, "value"), join(f.prefix, "unrelated.cmd"));
  expect(windowsInstallNamespaceSupported(f.prefix)).toBe(false);
  expect(readFileSync(join(outside, "value"), "utf8")).toBe("must not be followed or changed");
}, WINDOWS_APPLY_BUDGET_MS);

native.each(["installer", "version"] as const)("Windows %s terminal EOF with native CloseHandle failure retains owner and reports cleanup", async policy => {
  const f = await fixture(), id = await approved(f);
  const entry = join(f.root, "cleanup.test.ts"), receipt = join(f.root, "cleanup.json");
  const literals = JSON.stringify({ id, inspectionDeps: f.deps.inspectionDeps, target: f.deps.resolveTarget(),
    main: f.target.main.toString("base64"), backing: f.target.backing.toString("base64"), receipt, prefix: f.prefix, policy,
    mainFiles: f.target.mainFiles, backingFiles: Object.fromEntries(Object.entries(f.target.backingFiles).map(([p, b]) => [p, Buffer.from(b).toString("base64")])) });
  write(entry, [
    'import { test, expect } from "bun:test";',
    'import { existsSync, writeFileSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `import { applyCodexCliUpdate } from ${JSON.stringify(repoPath("src/codex/cli-update-apply.ts"))};`,
    `import { WindowsChildNative } from ${JSON.stringify(repoPath("src/codex/windows-cli-child-native.ts"))};`,
    `import { startWindowsCliChildWithNative } from ${JSON.stringify(repoPath("src/codex/windows-cli-child.ts"))};`,
    `import { normalizeCodexCliJobResult } from ${JSON.stringify(repoPath("src/codex/cli-update-job-execution.ts"))};`,
    `import { projectCodexCliUpdateJobLifecycle } from ${JSON.stringify(repoPath("src/codex/cli-update-job.ts"))};`,
    `const f=${literals};`,
    'test("terminal cleanup ownership",async()=>{ let child, realClose; const native=new WindowsChildNative();',
    'try { const result=await applyCodexCliUpdate(f.id,{platform:"win32",inspectionDeps:f.inspectionDeps,',
    'resolveTarget:()=>f.target,scanProcesses:()=>({kind:"observed",processes:[]}),',
    'fetchArtifact:async a=>Buffer.from(a.installName==="@openai/codex"?f.main:f.backing,"base64"),',
    'install:f.policy==="version"?async()=>{ for(const [p,b] of Object.entries(f.mainFiles))writeFileSync(join(f.prefix,"node_modules/@openai/codex",p),b);',
    'for(const [p,b] of Object.entries(f.backingFiles))writeFileSync(join(f.prefix,"node_modules/@openai/codex-win32-x64",p),Buffer.from(b,"base64"));return {terminal:true,exitCode:0}; }:undefined,',
    'startWindowsChild: invocation=>{ child=startWindowsCliChildWithNative(invocation,native);realClose=native.k.CloseHandle;',
    'native.k.CloseHandle=h=>h===child.process?0:realClose(h);return child; }});',
    'expect(child.observe().terminal).toBe(true);expect(child.pipe.eof).toBe(true);',
    'expect((await child.wait()).cleanupComplete).toBe(false);expect(native.handles.has(child.process)).toBe(true);',
    'expect(result).toMatchObject({outcome:"ambiguous",reason:"child_cleanup_unverified",leaseRetained:true,cleanupErrors:["child_cleanup_failed"]});',
    'expect(JSON.parse(readFileSync(join(f.prefix,"node_modules/@openai/codex/package.json"),"utf8")).version).toBe("1.1.0");',
    'expect(normalizeCodexCliJobResult(result)).toEqual(result);',
    'expect(projectCodexCliUpdateJobLifecycle({...result,status:"finished",active:false})).toMatchObject({childState:"terminal",leaseState:"retained"});',
    'const stage=existsSync(join(f.prefix,".ocx-codex-cli-apply.lock/stage"));expect(stage).toBe(true);',
    'writeFileSync(f.receipt,JSON.stringify({result,stage,terminal:child.observe().terminal,handles:native.handles.size}));',
    '} finally { if(realClose)native.k.CloseHandle=realClose; for(const h of [...native.handles])native.close(h);expect(native.dispose()).toBe(true); }',
    `},${WINDOWS_APPLY_CHILD_BUDGET_MS});`,
  ].join("\n"));
  const result = await spawnTestChild([process.execPath, "test", "--preload", windowsTempAncestryPreload(f.root),
    "--no-env-file", "--no-install", "--timeout", String(WINDOWS_APPLY_CHILD_BUDGET_MS), entry],
    { cwd: repoRoot(), env: process.env, deadlineMs: WINDOWS_APPLY_CHILD_BUDGET_MS + 5000 });
  expect(result.reaped && result.pipesClosed).toBe(true); expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ terminal: true, handles: 1, stage: true });
  // Retained authority is intentionally not released by production. This isolated
  // owner has exited, so only now may afterEach remove its private fixture prefix.
}, WINDOWS_APPLY_BUDGET_MS);

native("Windows shared prefix terminal no-op preserves full observed original", async () => {
  const f = await fixture();
  write(join(f.prefix, "node_modules/unrelated/package.json"), '{"name":"unrelated","version":"2.0.0"}');
  write(join(f.prefix, "unrelated.cmd"), "original");
  const id = await approved(f);
  const result = await applyCodexCliUpdate(id, { ...f.deps, install: async () => ({ terminal: true, exitCode: 0 }) });
  expect(result).toMatchObject({ outcome: "not_applied", reason: "original_install_unchanged", leaseRetained: false, cleanupErrors: [] });
}, WINDOWS_APPLY_BUDGET_MS);
