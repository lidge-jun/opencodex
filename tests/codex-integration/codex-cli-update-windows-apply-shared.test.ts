import { createCodexCliTestRoot } from "../helpers/codex-cli-fixture-root";
import { windowsTempAncestryPreload } from "../helpers/windows-temp-ancestry";
import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as proof from "../../src/codex/cli-windows-plan-provenance";
import { verifyWindowsCodexCliLayout } from "../../src/codex/cli-update-windows-layout";
import { mkdirSync, readFileSync, existsSync, symlinkSync, unlinkSync, linkSync } from "node:fs";
import { join } from "node:path";
import { CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS } from "../../src/update/codex-cli-update-launch-policy.mjs";
import * as acl from "../../src/lib/windows-owner-acl";
import * as desktopPublication from "../../src/codex/cli-update-windows-publish";
import * as folders from "../../src/codex/windows-local-appdata";
import { withWindowsDesktopSelection } from "../../src/codex/cli-update-windows-desktop";
import { recoverWindowsCodexCliInstallations } from "../../src/codex/cli-update-windows-apply";
import { applyCodexCliUpdate } from "../../src/codex/cli-update-apply";
import { inspectCodexCliInstall } from "../../src/codex/cli-install-provenance";
import { createCodexCliUpdatePlan } from "../../src/codex/cli-update-plan";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { startWindowsCliChild, type WindowsCliChild } from "../../src/codex/windows-cli-child";
import { windowsInstallNamespaceSupported } from "../../src/codex/cli-update-windows-observation";
import { artifacts, createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS, WINDOWS_APPLY_CHILD_BUDGET_MS, mainRoot, backingRoot, write } from "../helpers/codex-cli-windows-apply-fixture";

import { desktop, publishFiles, sample } from "../helpers/codex-cli-windows-desktop";

const { roots, liveFixtureRoots, fixture, approved } = createWindowsApplyFixtures();
function verifyDesktop(f: ReturnType<typeof desktop>, prefix: string, expected: string) {
  expect(f.owner()).toBe(0);
  expect(existsSync(join(prefix, ".ocx-codex-cli-apply.lock"))).toBe(false);
  expect([mainRoot, backingRoot].map(f.version)).toEqual([expected, expected]);
  expect(f.snapshot()).toEqual(f.original);
}

native("Desktop keeps all selection pins until a late version child is recovered once",
  () => exerciseDesktopRecovery(false), WINDOWS_APPLY_BUDGET_MS);
native("Desktop retries only readback after an unmodified publication",
  () => exerciseDesktopRecovery(true), WINDOWS_APPLY_BUDGET_MS);

async function exerciseDesktopRecovery(unmodified: boolean) {
  const f = await fixture(), { configDir, env } = f.deps.inspectionDeps;
  mkdirSync(configDir);
  const prior = new Map(["OPENCODEX_HOME", "CODEX_CLI_PATH", "NODE_PATH", ...CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS]
    .map(name => [name, process.env[name]] as const));
  const open = (path: string) => fs.closeSync(fs.openSync(path, "r+"));
  const paths = spyOn(folders, "windowsDesktopNpmRoots").mockReturnValue({ prefix: f.prefix, nodeDir: env.PATH });
  let waits = 0, terminal = false, deferredScans = 0, restorationReads = 0, unchangedCalls = 0;
  let finalPins: boolean[] = [];
  const unchanged = unmodified ? spyOn(desktopPublication, "installDesktopPackages")
    .mockImplementation(() => { unchangedCalls++; return "unmodified"; }) : undefined;
  let finalChecks = 0, heldAfterRefusal = 0;
  const aclCheck = spyOn(acl, "verifyWindowsEntriesAclAsync");
  const verify = aclCheck.getMockImplementation();
  if (!verify) throw new Error("missing_temp_ancestry_verifier");
  try {
    for (const name of prior.keys()) delete process.env[name];
    process.env.OPENCODEX_HOME = configDir;
    const d = desktop(f, true);
    aclCheck.mockImplementation(async (entries, timeout) => {
      if (terminal && entries.some(entry => entry.path.endsWith("codex-shim.json"))) {
        await Promise.resolve();
        finalPins = d.paths.map(path => { try { open(path); return false; } catch { return true; } });
        if (unmodified && ++finalChecks === 1) return false;
      }
      return verify(entries, timeout);
    });
    const plan = await withWindowsDesktopSelection(inspectionDeps => createCodexCliUpdatePlan({ ...f.deps, inspectionDeps }));
    expect(paths).toHaveBeenCalledTimes(1);
    expect(plan).toMatchObject({ applicable: true, refusal: null });
    liveFixtureRoots.add(f.root);
    const pending = await withWindowsDesktopSelection(inspectionDeps => applyCodexCliUpdate(plan!.planId!, {
      ...f.deps, ...d.deps, inspectionDeps,
      inspect: async input => {
        const readingOriginal = unmodified ? unchangedCalls > 0 : terminal && deferredScans === 2;
        if (readingOriginal && ++restorationReads === 1) throw new Error("fixture_read_interrupted");
        const seen = await inspectCodexCliInstall(input);
        if (unmodified && restorationReads === 3) return { ...seen, packageVersion: "0.0.0" };
        return seen;
      },
      scanProcesses: () => terminal && ++deferredScans === 1 ? { kind: "unavailable" } : f.deps.scanProcesses(),
      startWindowsChild: command => {
        const child = startWindowsCliChild(command);
        if (command.policy !== "version") return child;
        d.calls.probes++;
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
    expect(d.owner()).not.toBe(0);
    for (const path of d.paths) expect(() => open(path)).toThrow();
    terminal = true;
    let recovered = 0, retries = 0;
    const deadline = performance.now() + WINDOWS_APPLY_CHILD_BUDGET_MS;
    do {
      recovered = await recoverWindowsCodexCliInstallations();
      if (unmodified && finalChecks === 1) {
        expect(recovered).toBe(0);
        expect(d.owner()).not.toBe(0);
        for (const path of d.paths) expect(() => open(path)).toThrow();
        heldAfterRefusal++;
      }
      if (deferredScans === 1 || restorationReads === 1) {
        expect(deferredScans === 1 && restorationReads === 1).toBe(false);
        expect(recovered).toBe(0);
        expect(d.owner()).not.toBe(0);
        expect(d.version(mainRoot)).toBe(deferredScans === 1 ? "1.1.0" : "1.0.0");
      }
      if (!recovered) await new Promise<void>(resolve => setImmediate(resolve));
    } while (!recovered && performance.now() < deadline && (!deferredScans && !restorationReads || ++retries < 100));
    if (recovered) liveFixtureRoots.delete(f.root);
    if (unmodified) expect([heldAfterRefusal, finalChecks]).toEqual([2, 2]);
    expect([deferredScans, restorationReads]).toEqual(unmodified ? [0, 4] : [2, 2]);
    expect(finalPins).toEqual(d.paths.map(() => true));
    expect([recovered, await recoverWindowsCodexCliInstallations(), d.calls.installs]).toEqual([1, 0, 1]);
    expect([unchangedCalls, d.calls.probes, waits]).toEqual(unmodified ? [1, 0, 0] : [0, 1, 2]);
    verifyDesktop(d, f.prefix, "1.0.0");
    d.paths.forEach(open);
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
    const d = desktop(f, false), evidence = proof.windowsCodexCliPlanEvidence;
    const selected = spyOn(proof, "windowsCodexCliPlanEvidence").mockImplementation(report => {
      const captured = evidence(report);
      return captured && { ...captured, desktopBinding: "fixture" };
    });
    try {
      const result = await applyCodexCliUpdate(await approved(f), { ...f.deps, ...d.deps,
        startWindowsChild: command => {
          const child = startWindowsCliChild(command);
          if (command.policy !== "version") return child;
          d.calls.probes++;
          const wait = child.wait.bind(child);
          if (wrongVersion) child.wait = async () => ({ ...await wait(), stdout: "codex-cli 0.1.0" });
          return child;
        },
      });
      if (!result.leaseRetained) liveFixtureRoots.delete(f.root);
      expect(d.calls).toEqual({ installs: 1, probes: 1 });
      const version = wrongVersion ? "1.0.0" : "1.1.0";
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: wrongVersion ? "not_applied" : "applied",
        installedVersion: version, leaseRetained: false, cleanupErrors: [] });
      verifyDesktop(d, f.prefix, version);
    } finally { selected.mockRestore(); }
  }, WINDOWS_APPLY_BUDGET_MS);
}

native("Desktop publication keeps prior packages on a partial reversal and leaves launchers alone", async () => {
  const archive = artifacts("1.1.0");
  const layout = await verifyWindowsCodexCliLayout(archive.set, archive.main, archive.backing);
  for (const [mode, renames] of [["publish", 4], ["rollback", 5], ["blocked-rollback", 4], ["unknown-owner", 0]] as const) {
    const root = createCodexCliTestRoot("ocx-win-payload-");
    roots.push(root);
    const stage = join(root, "stage"), prefix = join(root, "prefix");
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
    let result: ReturnType<typeof desktopPublication.installDesktopPackages>;
    try { result = desktopPublication.installDesktopPackages(prefix, stage, layout, original, staged); }
    finally { fault.mockRestore(); }
    expect(count).toBe(renames);
    const version = (root: string) => readFileSync(join(prefix, root, "version"), "utf8");
    expect(readFileSync(join(prefix, "codex.cmd"), "utf8")).toBe("wrapper");
    expect(version(mainRoot)).toBe(mode === "publish" ? "new" : "old");
    if (mode === "blocked-rollback") {
      expect(result).toBe("recovery-required");
      expect(readFileSync(join(stage, "previous-0", "version"), "utf8")).toBe("old");
      continue;
    }
    expect(version(backingRoot)).toBe(mode === "publish" ? "new" : "old");
    if (mode !== "publish") { expect(result).toBe("unmodified"); continue; }
    if (typeof result !== "object") throw new Error("missing rollback authority");
    let starts = 0;
    const begin = () => { starts++; };
    const busy = spyOn(fs, "lstatSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture_busy"), { code: "EBUSY" });
    });
    try { expect(result.rollback(begin)).toBe(false); } finally { busy.mockRestore(); }
    expect([starts, version(backingRoot)]).toEqual([0, "new"]);
    expect(result.rollback(begin)).toBe(true);
    expect(result.rollback(begin)).toBe(false);
    expect([starts, version(backingRoot)]).toEqual([1, "old"]);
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
  const firstRead = proof.windowsImageTransition(observed[0]!, observed[1]!);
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

async function unrelatedFixture() {
  const f = await fixture();
  write(join(f.prefix, "node_modules/unrelated/package.json"), '{"name":"unrelated","version":"2.0.0"}');
  write(join(f.prefix, "unrelated.cmd"), "original");
  return f;
}
native.each(["package", "shim", "new-entry"] as const)("Windows shared prefix unexpected %s mutation is ambiguous", async kind => {
  const f = await unrelatedFixture();
  const id = await approved(f);
  const result = await applyCodexCliUpdate(id, { ...f.deps, install: async () => {
    publishFiles(f, f.prefix);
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
  const f = await unrelatedFixture();
  const id = await approved(f);
  const result = await applyCodexCliUpdate(id, { ...f.deps, install: async () => ({ terminal: true, exitCode: 0 }) });
  expect(result).toMatchObject({ outcome: "not_applied", reason: "original_install_unchanged", leaseRetained: false, cleanupErrors: [] });
}, WINDOWS_APPLY_BUDGET_MS);
