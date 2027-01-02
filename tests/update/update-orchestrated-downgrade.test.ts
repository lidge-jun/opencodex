import { orchestratedUpdateStderrLine } from "../../src/update/orchestrated-stderr.mjs";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { NPM_STUB_SOURCE } from "../helpers/npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { isOrchestratedUpdateArgv, parseOrchestratedUpdateArgs } from "../../src/update/orchestrated-arguments.mjs";
import { buildOrchestratedPlan, type PlanInputs } from "../../src/update/orchestrated-plan";
import { observeOrchestratedPlan, type OrchestratedPlanDeps } from "../../src/update/orchestrated-entry";
import { applyNodeOrchestratedUpdate } from "../../src/update/orchestrated-node-driver.mjs";

const base: PlanInputs = {
  currentVersion: "2.98.0", targetVersion: "2.99.0", installer: "npm", runtimeOwner: "none",
  cliRoot: "/fixture/ocx", identity: { kind: "absent" }, ownershipPermits: true, updateInFlight: false,
};

test("--allow-downgrade is accepted only with an exact --version, and never reaches legacy update", () => {
  expect(parseOrchestratedUpdateArgs(["--plan", "--json", "--version", "2.97.0", "--allow-downgrade"]))
    .toEqual({ ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true });
  expect(parseOrchestratedUpdateArgs(["--yes", "--json", "--allow-downgrade", "--version", "2.97.0", "--not-after", "5"]))
    .toEqual({ ok: true, mode: "apply", version: "2.97.0", allowDowngrade: true, notAfter: 5 });
  expect(parseOrchestratedUpdateArgs(["--yes", "--json", "--version", "2.97.0"])).not.toHaveProperty("allowDowngrade");
  for (const args of [
    ["--yes", "--json", "--allow-downgrade"], ["--yes", "--json", "--tag", "latest", "--allow-downgrade"],
    ["--yes", "--json", "--version", "2.97.0", "--allow-downgrade", "--allow-downgrade"], ["--yes", "--json", "--version", "2.97.0", "--allow-downgrade=true"],
  ]) expect(parseOrchestratedUpdateArgs(args)).toEqual({ ok: false });
  // Without orchestration it would otherwise be ignored by the legacy updater, which installs the newest release.
  expect(isOrchestratedUpdateArgv(["--allow-downgrade"])).toBe(true);
  expect(isOrchestratedUpdateArgv(["--allow-downgrade=1"])).toBe(true);
});

test("a lower target plans as applicable only with an explicit downgrade", () => {
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.0" })).toMatchObject({ canApply: false, reason: "downgrade-refused" });
  const allowed = buildOrchestratedPlan({ ...base, targetVersion: "2.97.0", allowDowngrade: true });
  expect(allowed).toMatchObject({ canApply: true, targetVersion: "2.97.0", currentVersion: "2.98.0" });
  expect("reason" in allowed).toBe(false);
  // The flag changes the version rule only: every other refusal and up-to-date still win.
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.98.0", allowDowngrade: true })).toMatchObject({ canApply: false, reason: "up-to-date" });
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.0", allowDowngrade: true, installer: "desktop-app" })).toMatchObject({ reason: "desktop-app-owned" });
  // Review round 1: nothing older than the first release with this contract, whose tree the verifier knows
  // and which an orchestrator can move forward again.
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.96.0", allowDowngrade: true })).toMatchObject({ canApply: false, reason: "downgrade-refused" });
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.0-preview.1", allowDowngrade: true })).toMatchObject({ canApply: false, reason: "downgrade-refused" });
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.0", allowDowngrade: true, rollbackFloor: "2.97.5" } as never)).toMatchObject({ canApply: false, reason: "downgrade-refused" });
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.5", allowDowngrade: true, rollbackFloor: "2.97.5" } as never)).toMatchObject({ canApply: true });
  expect(buildOrchestratedPlan({ ...base, targetVersion: null, allowDowngrade: true })).toMatchObject({ reason: "target-unresolved" });
  expect(buildOrchestratedPlan({ ...base, targetVersion: "2.97.0", allowDowngrade: true, ownershipPermits: false })).toMatchObject({ reason: "runtime-ownership-refused" });
});

test("the observed plan carries the request's downgrade permission", async () => {
  const deps: OrchestratedPlanDeps = {
    install: () => ({ installer: "npm", cliRoot: "/fixture/ocx", desktopPath: false }), currentVersion: () => "2.98.0",
    identity: async () => ({ kind: "absent" }), ownership: () => ({ runtimeOwner: "none", permits: true }),
    target: selector => selector, inFlight: () => false, children: async () => ({ blocked: false, notice: null }),
  };
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0" }, deps)).toMatchObject({ canApply: false, reason: "downgrade-refused" });
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true }, deps)).toMatchObject({ canApply: true, targetVersion: "2.97.0" });
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true }, { ...deps, rollbackFloor: () => "2.97.5" }))
    .toMatchObject({ canApply: false, reason: "downgrade-refused" });
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true }, { ...deps, rollbackFloor: () => { throw new Error("corrupt"); } }))
    .toMatchObject({ canApply: false, reason: "plan-unavailable" });
  expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true }, {
    ...deps,
    install: () => ({ installer: "standalone", cliRoot: process.execPath, desktopPath: true }),
    rollbackFloor: () => { throw new Error("ENOTDIR"); },
  })).toMatchObject({ canApply: false, reason: "desktop-app-owned" });
});

test("bun and pnpm orchestrated plans enforce recorded home manifest and package rollbackFloor", async () => {
  const { readEffectiveRollbackFloor } = await import("../../src/update/state-compatibility.mjs");
  const root = mkdtempSync(join(tmpdir(), "ocx-orchestrated-floor-"));
  const home = join(root, "home");
  const pkg = join(root, "pkg");
  mkdirSync(home, { recursive: true });
  mkdirSync(pkg, { recursive: true });
  try {
    writeFileSync(join(home, "state-manifest.json"), JSON.stringify({
      schema: 1,
      writtenBy: { version: "2.98.0", engine: "ts" },
      rollbackFloor: "2.97.5",
      stores: {},
    }));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version: "2.98.0" }));
    writeFileSync(join(pkg, "update-contract.json"), JSON.stringify({
      schema: 1,
      version: "2.98.0",
      buildSha: "a".repeat(40),
      engines: ["ts"],
      rollbackFloor: "2.97.6",
      reads: { config: [1, 1] },
      writes: { config: 1 },
    }));
    const readFloor = (cliRoot: string): string | null => {
      const resolved = readEffectiveRollbackFloor({ stateHome: home, currentPackageDir: cliRoot });
      if (!resolved.ok) throw new Error(resolved.reason);
      return resolved.floor;
    };
    for (const installer of ["bun", "pnpm"] as const) {
      const deps: OrchestratedPlanDeps = {
        install: () => ({ installer, cliRoot: pkg, desktopPath: false }),
        currentVersion: () => "2.98.0",
        identity: async () => ({ kind: "absent" }),
        ownership: () => ({ runtimeOwner: "none", permits: true }),
        target: selector => selector,
        inFlight: () => false,
        children: async () => ({ blocked: false, notice: null }),
        rollbackFloor: readFloor,
      };
      expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.5", allowDowngrade: true }, deps))
        .toMatchObject({ canApply: false, reason: "downgrade-refused" });
      expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.6", allowDowngrade: true }, deps))
        .toMatchObject({ canApply: true, targetVersion: "2.97.6" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a downgrade that would leave a linked Child behind is refused, and stderr says how to go on", async () => {
  const asked: string[][] = [], lines: string[] = [];
  const guard = { blocked: true, notice: "Downgrade the Children first" };
  const deps = (over: Partial<OrchestratedPlanDeps> = {}): OrchestratedPlanDeps => ({
    install: () => ({ installer: "npm", cliRoot: "/fixture/ocx", desktopPath: false }), currentVersion: () => "2.98.0",
    identity: async () => ({ kind: "absent" }), ownership: () => ({ runtimeOwner: "none", permits: true }),
    target: selector => selector, inFlight: () => false, children: async (...versions) => { asked.push(versions); return guard; }, ...over,
  });
  const error = spyOn(console, "error").mockImplementation(line => { lines.push(String(line)); });
  try {
    const down = { ok: true, mode: "plan", version: "2.97.0", allowDowngrade: true } as const;
    const plan = await observeOrchestratedPlan(down, deps());
    // The reason stays inside ocx.update.plan/1's closed set, which an older Home checks.
    expect(plan).toMatchObject({ canApply: false, reason: "downgrade-refused", targetVersion: "2.97.0" });
    expect(asked).toEqual([["2.98.0", "2.97.0"]]);
    expect(lines).toEqual(["Downgrade the Children first"]);
    // Nothing shows that no Child is linked when the records cannot be read.
    expect(await observeOrchestratedPlan(down, deps({ children: async () => { throw new Error("links.json"); } }))).toMatchObject({ canApply: false, reason: "plan-unavailable" });
    // Children whose version is unknown are named and do not block.
    expect(await observeOrchestratedPlan(down, deps({ children: async () => ({ blocked: false, notice: "unknown" }) }))).toMatchObject({ canApply: true });
    expect(lines).toEqual(["Downgrade the Children first", "unknown"]);
    // Only a downgrade that would otherwise apply asks: an update, a missing flag and another refusal do not.
    asked.length = 0;
    expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.99.0" }, deps())).toMatchObject({ canApply: true });
    expect(await observeOrchestratedPlan({ ok: true, mode: "plan", version: "2.97.0" }, deps())).toMatchObject({ reason: "downgrade-refused" });
    expect(await observeOrchestratedPlan(down, deps({ ownership: () => ({ runtimeOwner: "none", permits: false }) }))).toMatchObject({ reason: "runtime-ownership-refused" });
    expect(asked).toEqual([]);
  } finally { error.mockRestore(); }
});

test("the Node launcher's npm apply asks its Bun plan for the same downgrade permission", async () => {
  for (const allowDowngrade of [true, false]) {
    const seen: unknown[][] = [];
    const plan = buildOrchestratedPlan({ ...base, targetVersion: "2.97.0", cliRoot: "/" });
    const result = await applyNodeOrchestratedUpdate({ ok: true, mode: "apply", version: "2.97.0", ...(allowDowngrade ? { allowDowngrade: true } : {}) }, {
      installer: "npm", currentVersion: "2.98.0", cliRoot: "/", home: "/fixture-home", launcher: "/fixture/bin/ocx.mjs",
      resolveBun: () => ({ path: "/fixture/bun" }),
      plan: (...args: unknown[]) => { seen.push(args); return { status: 0, stdout: JSON.stringify(plan) }; },
      identity: () => { throw new Error("stop after admission"); }, spawn: () => { throw new Error("no child expected"); },
    });
    expect(seen).toEqual([[{ path: "/fixture/bun" }, "2.97.0", undefined, allowDowngrade]]);
    expect(result).toMatchObject({ exitCode: 10, result: { error: "downgrade-refused" } });
  }
});

test("while a state restore is unfinished, an orchestrated apply is refused before anything is asked", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-orchestrated-unfinished-"));
  const never = () => { throw new Error("must not be reached"); };
  try {
    mkdirSync(join(home, "backups/update-attempt-0001"), { recursive: true });
    writeFileSync(join(home, "backups/update-attempt-0001/update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    const result = await applyNodeOrchestratedUpdate({ ok: true, mode: "apply", version: "2.97.0" }, {
      installer: "npm", currentVersion: "2.98.0", cliRoot: "/", home, launcher: "/fixture/bin/ocx.mjs",
      resolveBun: never, plan: never, identity: never, spawn: never,
    });
    expect(result).toMatchObject({ exitCode: 10, result: { applied: false, error: "state-restore-unfinished" } });
    expect(orchestratedUpdateStderrLine(result.exitCode, result.result)).toContain("ocx start");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// A real pinned downgrade through the Node launcher, with the transactional npm install and its
// verification, and the two refusals around it.
const FAKE_NPM = "#!@@NODE@@\n" + NPM_STUB_SOURCE + "const fs=require('node:fs'),p=require('node:path'),a=process.argv.slice(2);\nfs.appendFileSync(process.env.OCX_FIXTURE_LOG,JSON.stringify(a)+'\\n');\nconst spec=a.find(x=>x.startsWith('@bitkyc08/opencodex@'));const v=spec?spec.split('@').pop():'';\nif(stubRegistry(a,v)) process.exit(0);\nif(a[0]==='config') console.log(process.env.OCX_FIXTURE_CACHE);\nelse if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':v);\nelse if(a[0]==='install'){const s=stubPrefix(a),d=p.join(s,'node_modules/@bitkyc08/opencodex');fs.cpSync(process.env.OCX_FIXTURE_PKG,d,{recursive:true,mode:fs.constants.COPYFILE_FICLONE});const m=JSON.parse(fs.readFileSync(p.join(d,'package.json')));m.version=stubVersion(a);fs.writeFileSync(p.join(d,'package.json'),JSON.stringify(m));stubCommitLock(a);}\nelse process.exit(90);\n";
test.skipIf(process.platform === "win32")("an npm install downgrades to an exact version only with --allow-downgrade and never below the floor", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-downgrade-npm-")));
  const home = join(root, "home"), pkg = join(root, "lib/node_modules/@bitkyc08/opencodex"), path = join(root, "path");
  const log = join(root, "npm.log"), cache = join(root, "cache");
  mkdirSync(home); mkdirSync(path); mkdirSync(cache); mkdirSync(pkg, { recursive: true });
  try {
    copyUpdateRuntime(pkg);
    const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.98.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    copyRuntimeDependencies(pkg);
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const executable = Bun.which("node"); if (!executable) throw new Error("Node required");
    const node = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    // The registry knows every requested version; install writes the requested one.
    writeFileSync(join(path, "npm"), FAKE_NPM.replace("@@NODE@@", node));
    chmodSync(join(path, "npm"), 0o755);
    const env = { HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"), OCX_TEST_HOME_GUARD: "1",
      OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath,
      PATH: path, OCX_FIXTURE_LOG: log, OCX_FIXTURE_CACHE: cache, OCX_FIXTURE_PKG: pkg };
    const ocx = (...args: string[]) => spawnSync(node, [join(pkg, "bin/ocx.mjs"), "update", "--yes", "--json", ...args], { cwd: root, env, encoding: "utf8", timeout: 60000 });
    const installs = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => JSON.parse(line)[0] === "install").length : 0;
    const version = () => JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;

    const refused = ocx("--version", "2.97.5");
    expect({ status: refused.status, result: JSON.parse(refused.stdout) }).toMatchObject({ status: 10, result: { applied: false, error: "downgrade-refused" } });
    const floor = ocx("--version", "2.96.0", "--allow-downgrade");
    expect({ status: floor.status, result: JSON.parse(floor.stdout) }).toMatchObject({ status: 10, result: { applied: false, error: "downgrade-refused" } });
    expect({ installs: installs(), version: version() }).toEqual({ installs: 0, version: "2.98.0" });

    const applied = ocx("--version", "2.97.5", "--allow-downgrade");
    expect({ status: applied.status, stdout: applied.stdout, stderr: applied.stderr.slice(-1500) }).toMatchObject({ status: 0 });
    expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true, healthy: true, fromVersion: "2.98.0", toVersion: "2.97.5", installer: "npm" });
    expect({ installs: installs(), version: version() }).toEqual({ installs: 1, version: "2.97.5" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120000);
