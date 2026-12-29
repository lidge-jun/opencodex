/** U-09a: the new package is downloaded and verified while the running proxy keeps serving. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { WINDOWS_UPDATE_STOP_DEADLINE_MS } from "../../src/service/windows-stop-budget";
import { WINDOWS_SERVICE_REPAIR_TIMEOUT_MS } from "../../src/update/job";
import { UPDATED_STATUS_PROBE_MS } from "../../src/update/launcher-service-flow.mjs";
import { activatePreparedNpmUpdate } from "../../src/update/npm-activate.mjs";
import { runNpmInstall, setWindowsInstallerSupervisorForTests } from "../../src/update/npm-install.mjs";
import { defaultNpmPrepareTimeouts, discardPreparedNpmUpdate, prepareNpmUpdate, type PrepareNpmUpdateOptions, releaseOpenStages } from "../../src/update/npm-prepare.mjs";
import { ORCHESTRATED_MUTATION_BOUND_MS } from "../../src/update/orchestrated-plan";
import { STALE_STAGE_MIN_AGE_MS, UPDATE_OWNER_MARKER } from "../../src/update/transactional-install.mjs";
import { FakeNpm, installedNode, integrityOf, LiveProxy, PKG, replaceLivePackage, stagedPackageIn, updateFixture, versionOf, writePackageTree, type UpdateFixture } from "../helpers/npm-prepare-fixture";
import { repoPath } from "../helpers/repo-root";

let fixture: UpdateFixture;
beforeEach(() => { fixture = updateFixture(); });
afterEach(() => { fixture.cleanup(); });

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]!;

/** The order the updater uses: only a prepared package may lead to a stop. */
async function update(options: PrepareNpmUpdateOptions, proxy: LiveProxy) {
  const prepared = await prepareNpmUpdate(options);
  if (!prepared.ok) return prepared;
  return activatePreparedNpmUpdate({
    prepared: prepared.prepared, stopRuntime: proxy.stop, resumeRuntime: () => ({ ok: true }), swap: () => ({ ok: true }),
  });
}

const failNpm = (step: string, result: object) => (npm: FakeNpm) => {
  npm.before = (_args, current) => current.name === step ? { status: 1, processTreeExited: true, ...result } : undefined;
};
const damageStage = (damage: (staged: string) => void) => (npm: FakeNpm) => {
  npm.after = (args, step) => { if (step.name === "install") damage(stagedPackageIn(flag(args, "--prefix"))); };
};
const damageFetch = (damage: (directory: string) => void) => (npm: FakeNpm) => {
  npm.after = (args, step) => { if (step.name === "fetch") damage(flag(args, "--pack-destination")); };
};
type Case = [name: string, reason: string, arrange: (npm: FakeNpm) => Partial<PrepareNpmUpdateOptions> | void];
const probe = (answer: (launcher: boolean) => object): Partial<PrepareNpmUpdateOptions> => ({
  deps: { probe: (_file, args) => ({ status: 0, signal: null, stdout: "1.5.0\n", ...answer(args.some(arg => arg.endsWith("ocx.mjs"))) }) },
});

const failures: Case[] = [
  ["the registry is unreachable", "registry-unavailable", failNpm("resolve", { stdout: "" })],
  ["the registry query times out", "registry-unavailable", failNpm("resolve", { status: null, error: { code: "ETIMEDOUT" } })],
  ["the registry answers with something else", "registry-invalid", failNpm("resolve", { status: 0, stdout: "<html>" })],
  ["the registry names no sha512", "registry-invalid", npm => { npm.integrity = "sha1-AAAA"; }],
  ["the download fails", "download-failed", failNpm("fetch", {})],
  ["the download times out", "download-timeout", failNpm("fetch", { status: null, error: { code: "ETIMEDOUT" } })],
  ["the tarball is corrupt", "integrity-mismatch", damageFetch(dir => writeFileSync(join(dir, "bitkyc08-opencodex-2.0.0.tgz"), "corrupt"))],
  ["the tarball changes while npm reads it", "integrity-mismatch", npm => {
    npm.after = (args, step) => { if (step.name === "install") writeFileSync(args.at(-1)!, "other bytes"); };
  }],
  ["no tarball arrives", "tarball-missing", damageFetch(dir => rmSync(join(dir, "bitkyc08-opencodex-2.0.0.tgz")))],
  ["two tarballs arrive", "tarball-missing", damageFetch(dir => writeFileSync(join(dir, "other.tgz"), "x"))],
  ["the disk is full before the stage exists", "stage-create-failed", () => ({ deps: { mkdir: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } } })],
  ["the disk fills during the install", "install-failed", npm => {
    npm.before = (args, step) => {
      if (step.name !== "install") return undefined;
      mkdirSync(join(stagedPackageIn(flag(args, "--prefix")), "bin"), { recursive: true });
      return { status: 228, error: { code: "ENOSPC" }, processTreeExited: true };
    };
  }],
  ["the install times out", "install-timeout", failNpm("install", { status: null, error: { code: "ETIMEDOUT" } })],
  ["npm reports success without a package", "tree-invalid", failNpm("install", { status: 0 })],
  ["the staged version differs", "tree-invalid", damageStage(staged => writePackageTree(staged, "2.0.1"))],
  ["the staged package has another name", "tree-invalid", npm => { npm.manifest = { name: "other" }; }],
  ["the launcher is truncated", "tree-invalid", damageStage(staged => truncateSync(join(staged, "bin", "ocx.mjs"), 10))],
  ["the Bun binary is truncated", "tree-invalid", damageStage(staged => truncateSync(join(staged, "node_modules", "bun", "bin", "bun.exe"), 100))],
  ["this Node is too old", "node-unsupported", npm => { npm.manifest = { engines: { node: ">=99" } }; }],
  ["the Node range cannot be read", "node-unsupported", npm => { npm.manifest = { engines: { node: "soon" } }; }],
  ["the staged Bun does not start", "bun-unusable", () => probe(launcher => launcher ? {} : { status: 1 })],
  ["the staged Bun is another version", "bun-unusable", () => probe(launcher => launcher ? {} : { stdout: "1.0.0" })],
  ["the staged launcher does not start", "launcher-unusable", () => probe(launcher => launcher ? { status: 1 } : {})],
  ["the staged launcher hangs", "launcher-unusable", () => probe(launcher => launcher ? { status: null, signal: "SIGTERM" } : {})],
  ["the staged launcher names another version", "launcher-unusable", () => probe(launcher => launcher ? { stdout: "opencodex v2.0.01" } : {})],
  ["the package cannot read this home", "state-incompatible", damageStage(staged => writeFileSync(join(staged, "update-contract.json"), "{}"))],
  ["the caller refuses the target", "target-refused", () => ({ checkTarget: () => "older than a linked Child allows" })],
  ["the caller refuses the staged package", "staged-package-refused", () => ({ checkStagedPackage: () => "no service check" })],
  ["the live package changes meanwhile", "live-changed", npm => {
    npm.after = (_args, step) => { if (step.name === "install") replaceLivePackage(fixture.packageDir, "1.5.0"); };
  }],
];

describe("prepare leaves the running proxy alone", () => {
  test("every preparation failure keeps the process, its open stream and the live package", async () => {
    const proxy = await LiveProxy.start();
    try {
      for (const [name, reason, arrange] of failures) {
        const run = updateFixture();
        const previous = fixture;
        fixture = run;
        try {
          const result = await update(run.options(arrange(run.npm) ?? {}), proxy);
          expect({ name, ok: result.ok, reason: result.ok ? undefined : result.reason }).toEqual({ name, ok: false, reason });
          expect({ name, stages: run.stages() }).toEqual({ name, stages: [] });
          expect(result).toMatchObject({ live: "untouched" });
          expect(versionOf(run.packageDir)).toBe(reason === "live-changed" ? "1.5.0" : "1.0.0");
          await proxy.expectUndisturbed();
        } finally { fixture = previous; run.cleanup(); }
      }
    } finally { proxy.close(); }
  }, 60_000);

  test("a prepared package does stop it, so the check above can fail", async () => {
    const proxy = await LiveProxy.start();
    try {
      expect(await update(fixture.options(), proxy)).toMatchObject({ ok: true, runtime: "stopped" });
      expect(proxy.stops).toBe(1);
      expect(await proxy.streamEnded()).toBe(true);
      await expect(proxy.expectUndisturbed()).rejects.toThrow();
    } finally { proxy.close(); }
  });
});

describe("a prepared package", () => {
  test("records the target, the bytes and both installs", async () => {
    const result = await prepareNpmUpdate(fixture.options({ cachePath: join(fixture.root, "cache") }));
    if (!result.ok) throw new Error(result.error);
    const { prepared } = result;
    expect(prepared).toMatchObject({
      version: "2.0.0", integrity: integrityOf(Buffer.from("tarball of 2.0.0")), tarball: "http://127.0.0.1/2.0.0.tgz",
      live: { root: fixture.packageDir, version: "1.0.0" }, staged: { version: "2.0.0" },
    });
    expect(prepared.live.identity).toMatch(/^\d+:\d+:[\d.]+$/);
    expect(prepared.attempt).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(JSON.parse(readFileSync(join(prepared.stageRoot, UPDATE_OWNER_MARKER), "utf8")))
      .toMatchObject({ schema: 1, kind: "staging", pkgName: PKG, pid: process.pid, attempt: prepared.attempt });

    const [view, pack, install] = fixture.npm.calls.map(call => call.args);
    expect(view!.slice(0, 5)).toEqual(["view", PKG + "@latest", "version", "dist.integrity", "dist.tarball"]);
    expect(pack!.slice(0, 2)).toEqual(["pack", PKG + "@2.0.0"]);
    expect(pack).toContain("--ignore-scripts");
    // The install reads the hashed file, never the registry's current answer for the package.
    expect(install!.at(-1)).toBe(join(prepared.stageRoot, "tarball", "bitkyc08-opencodex-2.0.0.tgz"));
    expect(install).toContain("--allow-scripts=bun");
    for (const args of [pack!, install!]) expect(flag(args, "--cache")).toBe(join(fixture.root, "cache"));
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");

    expect(discardPreparedNpmUpdate(prepared)).toEqual({ removed: true });
    expect(fixture.stages()).toEqual([]);
    expect(() => discardPreparedNpmUpdate(prepared)).toThrow("not an open preparation");
  });

  test("an installed target is not downloaded again, unless its files are incomplete", async () => {
    fixture.npm.published = "1.0.0";
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, reason: "already-installed" });
    expect(fixture.npm.count("fetch")).toBe(0);
    rmSync(join(fixture.packageDir, "node_modules", "bun"), { recursive: true });
    const repaired = await prepareNpmUpdate(fixture.options());
    expect(repaired.ok).toBe(true);
    if (repaired.ok) discardPreparedNpmUpdate(repaired.prepared);
  });

  test("is not handed out when the live package changed meanwhile", async () => {
    fixture.npm.after = (_args, step) => { if (step.name === "fetch") replaceLivePackage(fixture.packageDir, "1.5.0"); };
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, phase: "verify", reason: "live-changed" });
    expect(fixture.stages()).toEqual([]);
  });

  test("is not handed out when a file changed after its own check", async () => {
    const result = await prepareNpmUpdate(fixture.options({ checkStagedPackage: staged => {
      writeFileSync(join(staged, "bin", "ocx.mjs"), readFileSync(join(staged, "bin", "ocx.mjs"), "utf8") + "// changed\n");
      return undefined;
    } }));
    expect(result).toMatchObject({ ok: false, phase: "verify", reason: "stage-changed" });
    expect(fixture.stages()).toEqual([]);
  });

  test("a stage that npm may still write to is kept and named", async () => {
    for (const before of [
      () => ({ status: null, processTreeExited: false }),
      // Silence is not a proof, neither after a timeout nor after a success.
      () => ({ status: null, error: { code: "ETIMEDOUT" } }),
      () => ({ status: 0 }),
      () => ({ status: null, groupExited: true }),
      () => { throw new Error("supervisor lost"); },
    ]) {
      const run = updateFixture();
      try {
        run.npm.before = (_args, step) => step.name === "install" ? before() : undefined;
        const result = await prepareNpmUpdate(run.options());
        expect(result).toMatchObject({ ok: false, phase: "stage", reason: "npm-exit-unconfirmed", live: "untouched" });
        expect(run.stages()).toHaveLength(1);
        expect(result.ok ? undefined : result.stageRetained).toBe(join(run.scopeDir, run.stages()[0]!));
      } finally { run.cleanup(); }
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a new stage that cannot be reached any more is named, with the first error", async () => {
    const run = updateFixture();
    try {
      const mkdir = (path: string) => {
        if (!path.endsWith("tarball")) { mkdirSync(path); return; }
        chmodSync(run.scopeDir, 0);
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      };
      const result = await prepareNpmUpdate(run.options({ deps: { mkdir } }));
      chmodSync(run.scopeDir, 0o755);
      expect(run.stages()).toHaveLength(1);
      expect(result).toMatchObject({ ok: false, reason: "stage-create-failed", code: "ENOSPC", stageRetained: join(run.scopeDir, run.stages()[0]!) });
      expect(run.log.join("\n")).toContain("runs from it: " + run.stages()[0]!);
    } finally { chmodSync(run.scopeDir, 0o755); run.cleanup(); }
  });

  test("an updater that ends inside a hook leaves no stage, except the one that npm may be writing to", async () => {
    const checked = updateFixture(), writing = updateFixture();
    try {
      // The launcher's exit handler makes this call.
      let during: string[] | undefined;
      await prepareNpmUpdate(checked.options({ checkStagedPackage: () => { releaseOpenStages(); during = checked.stages(); return undefined; } }));
      expect(during).toEqual([]);
      expect(checked.stages()).toEqual([]);

      writing.npm.before = (_args, step) => { if (step.name === "install") { releaseOpenStages(); during = writing.stages(); } return undefined; };
      await prepareNpmUpdate(writing.options());
      expect(during).toHaveLength(1);
      expect(writing.log.join("\n")).toContain("because npm may still be running: " + during![0]!);
    } finally { checked.cleanup(); writing.cleanup(); }
  });

  test("a new stage that cannot be recognised again is named in the output as well", async () => {
    const run = updateFixture();
    try {
      // The folder is there, but what is at its path now is not a stage this update can identify or clean.
      const mkdir = (path: string) => {
        mkdirSync(path);
        if (path.endsWith("tarball")) { rmSync(join(path, "..", ".ocx-update-owner.json")); throw Object.assign(new Error("full"), { code: "ENOSPC" }); }
      };
      const result = await prepareNpmUpdate(run.options({ deps: { mkdir, rename: () => { throw Object.assign(new Error("busy"), { code: "EXDEV" }); } } }));
      expect(result).toMatchObject({ ok: false, reason: "stage-create-failed", stageRetained: join(run.scopeDir, run.stages()[0]!) });
      expect(run.log.join("\n")).toContain("by hand once no OpenCodex process runs from it: " + run.stages()[0]!);
    } finally { run.cleanup(); }
  });

  test("the registry's answer may come as bytes", async () => {
    const run = fixture.npm.run;
    const result = await prepareNpmUpdate(fixture.options({ runNpm: async (args, step) => {
      const done = await run(args, step);
      return typeof done.stdout === "string" ? { ...done, stdout: new TextEncoder().encode(done.stdout) } : done;
    } }));
    expect(result).toMatchObject({ ok: true, prepared: { version: "2.0.0" } });
    if (result.ok) discardPreparedNpmUpdate(result.prepared);
  });

  test("npm never gets to install bytes the registry did not name", async () => {
    damageFetch(directory => writeFileSync(join(directory, "bitkyc08-opencodex-2.0.0.tgz"), "corrupt"))(fixture.npm);
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, reason: "integrity-mismatch" });
    expect(fixture.npm.count("install")).toBe(0);
  });

  test("the exit of the whole process group is proof as well", async () => {
    fixture.npm.before = (_args, step) => step.name === "install" ? { status: 1, groupExited: true } : undefined;
    expect(await prepareNpmUpdate(fixture.options())).toMatchObject({ ok: false, reason: "install-failed" });
    expect(fixture.stages()).toEqual([]);
  });

  test("malformed requests are refused before npm runs", async () => {
    for (const request of [{ tag: "--prefix=/" }, { tag: "^2" }, { version: "2" }, { version: "2.0.0 || 3" }, {}, { tag: "latest", version: "2.0.0" }]) {
      await expect(prepareNpmUpdate(fixture.options({ request: request as { tag: string } }))).rejects.toThrow(TypeError);
    }
    expect(fixture.npm.calls).toEqual([]);
  });
});

const node = installedNode()?.node ?? Bun.which("node");
const moduleUrl = (name: string) => JSON.stringify(pathToFileURL(repoPath("src/update/" + name)).href);

test("a killed preparation leaves the live package and is never reused", async () => {
  const script = [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    "import { prepareNpmUpdate } from " + moduleUrl("npm-prepare.mjs") + ";",
    "const [packageDir, stateHome, integrity] = process.argv.slice(1);",
    "await prepareNpmUpdate({ packageDir, stateHome, pkgName: " + JSON.stringify(PKG) + ', request: { tag: "latest" }, runNpm: (args, step) => {',
    '  if (step.name === "resolve") return { status: 0, stdout: JSON.stringify({ version: "2.0.0", "dist.integrity": integrity, "dist.tarball": "http://127.0.0.1/x.tgz" }) };',
    '  writeFileSync(args[args.indexOf("--pack-destination") + 1] + "/partial.tgz", "partial");',
    '  console.log("writing");',
    "  return new Promise(() => setInterval(() => {}, 1000));",
    "} });",
  ].join("\n");
  const child = spawn(node ?? process.execPath, ["--input-type=module", "-e", script, fixture.packageDir, fixture.stateHome, integrityOf(Buffer.from("x"))], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  await Promise.race([new Promise(resolve => child.stdout.once("data", resolve)), exited.then(() => { throw new Error("the child ended early"); })]);
  child.kill("SIGKILL");
  await exited;
  const [abandoned] = fixture.stages();
  expect(abandoned).toBeDefined();
  expect(versionOf(fixture.packageDir)).toBe("1.0.0");

  const next = await prepareNpmUpdate(fixture.options());
  if (!next.ok) throw new Error(next.error);
  expect(next.prepared.stageRoot).not.toBe(join(fixture.scopeDir, abandoned!));
  discardPreparedNpmUpdate(next.prepared);
  // A marker can be forged, so a later process reports such a folder and leaves it (#5624).
  expect(fixture.stages()).toEqual([abandoned!]);
  expect(existsSync(join(fixture.scopeDir, abandoned!, "tarball", "partial.tgz"))).toBe(true);
});

const realNode = (): [path: string, version: string] => {
  if (!node) throw new Error("Node required");
  return [node, spawnSync(node, ["-p", "process.versions.node"], { encoding: "utf8" }).stdout.trim()];
};

test("under Bun the caller has to name the Node that will run the launcher", async () => {
  await expect(prepareNpmUpdate(fixture.options({ node: undefined }))).rejects.toThrow("which Node runs the launcher");
  expect(fixture.npm.calls).toEqual([]);
});

test("a staged Bun that hangs is killed, and the launcher is asked to end with its Bun", async () => {
  const signals: unknown[] = [];
  const result = await prepareNpmUpdate(fixture.options({ deps: { probe: (_file, args, options) => {
    signals.push([args.length, (options as { killSignal?: string }).killSignal]);
    return { status: 0, signal: null, stdout: args.length > 1 ? "2.0.0" : "1.5.0" };
  } } }));
  expect(signals).toEqual([[1, "SIGKILL"], [2, undefined]]);
  if (!result.ok) throw new Error(result.error);
  discardPreparedNpmUpdate(result.prepared);
});

test("a timed-out probe that still exits zero with matching output is refused", async () => {
  const timedOut = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
  for (const [target, reason] of [["launcher", "launcher-unusable"], ["bun", "bun-unusable"]] as const) {
    let attempts = 0;
    const result = await prepareNpmUpdate(fixture.options({ deps: { probe: (_file, args) => {
      const isLauncher = args.some(arg => arg.endsWith("ocx.mjs"));
      if ((target === "launcher") === isLauncher) {
        attempts += 1;
        return { status: 0, signal: null, error: timedOut, stdout: isLauncher ? "opencodex v2.0.0\n" : "1.5.0\n" };
      }
      return { status: 0, signal: null, stdout: isLauncher ? "opencodex v2.0.0\n" : "1.5.0\n" };
    } } }));
    expect({ target, attempts, ok: result.ok, reason: result.ok ? undefined : result.reason, live: result.ok ? undefined : result.live })
      .toEqual({ target, attempts: 2, ok: false, reason, live: "untouched" });
    expect(fixture.stages()).toEqual([]);
  }
});

describe.skipIf(process.platform === "win32")("the staged runtime really runs", () => {
  test("a launcher that only Bun can start is refused under Bun as well", async () => {
    const [path, version] = realNode();
    for (const [line, ok] of [["", true], ["if (typeof Bun === 'undefined') process.exit(42);", false]] as const) {
      fixture.npm.after = (args, step) => {
        if (step.name !== "install") return;
        const launcher = join(stagedPackageIn(flag(args, "--prefix")), "bin", "ocx.mjs");
        writeFileSync(launcher, readFileSync(launcher, "utf8") + line + "\n");
      };
      const result = await prepareNpmUpdate(fixture.options({ node: { path, version }, deps: { probe: undefined } }));
      expect({ line, ok: result.ok, reason: result.ok ? undefined : result.reason }).toEqual({ line, ok, reason: ok ? undefined : "launcher-unusable" });
      if (result.ok) discardPreparedNpmUpdate(result.prepared);
    }
  }, 60_000);

  const runtimes: [string, string | null][] = [["plain Node", node], ["Bun", process.execPath]];
  test.each(runtimes)("prepare and activate complete under %s", (_name, runtime) => {
    if (!runtime) throw new Error("Node required");
    const tree = join(fixture.root, "next");
    writePackageTree(tree, "2.0.0");
    const script = [
      'import { cpSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
      'import { createHash } from "node:crypto";',
      'import { dirname, join } from "node:path";',
      "import { prepareNpmUpdate } from " + moduleUrl("npm-prepare.mjs") + ";",
      "import { activatePreparedNpmUpdate } from " + moduleUrl("npm-activate.mjs") + ";",
      "const [packageDir, stateHome, tree, path, version] = process.argv.slice(-5);",
      'const bytes = Buffer.from("package bytes"), steps = [];',
      'const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");',
      "const runNpm = async (args, step) => {",
      "  steps.push(step.name);",
      '  if (step.name === "resolve") return { status: 0, stdout: JSON.stringify({ version: "2.0.0", "dist.integrity": integrity, "dist.tarball": "http://127.0.0.1/x.tgz" }) };',
      '  if (step.name === "fetch") writeFileSync(join(args[args.indexOf("--pack-destination") + 1], "x.tgz"), bytes);',
      '  else { const to = join(args[args.indexOf("--prefix") + 1], "lib", "node_modules", ' + JSON.stringify(PKG) + "); mkdirSync(dirname(to), { recursive: true }); cpSync(tree, to, { recursive: true }); }",
      "  return { status: 0, processTreeExited: true };",
      "};",
      "const result = await prepareNpmUpdate({ packageDir, stateHome, pkgName: " + JSON.stringify(PKG) + ', request: { tag: "latest" }, runNpm, ...(typeof Bun === "object" ? { node: { path, version } } : {}) });',
      "if (!result.ok) throw new Error(result.reason + \": \" + result.error);",
      "const done = await activatePreparedNpmUpdate({ prepared: result.prepared,",
      '  stopRuntime: () => { steps.push("stop"); return { ok: true, stopped: true }; }, resumeRuntime: () => ({ ok: true }),',
      '  swap: handoff => { steps.push("swap"); if (!handoff.stillCurrent()) return { ok: false }; renameSync(packageDir, packageDir + ".old"); renameSync(handoff.stagedPackage, packageDir); return { ok: true }; } });',
      'console.log(JSON.stringify({ ok: done.ok, steps, bun: typeof Bun, version: JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version }));',
    ].join("\n");
    const run = spawnSync(runtime, ["--input-type=module", "-e", script, fixture.packageDir, fixture.stateHome, tree, ...realNode()], { encoding: "utf8", timeout: 60_000 });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(run.stdout)).toEqual({
      ok: true, steps: ["resolve", "fetch", "install", "resolve", "stop", "swap"], bun: runtime === process.execPath ? "object" : "undefined", version: "2.0.0",
    });
    expect(fixture.stages()).toEqual([]);
  }, 90_000);
});

describe("prepare step timeouts", () => {
  afterEach(() => { setWindowsInstallerSupervisorForTests(null); });

  const recordStepTimeouts = async (overrides: Partial<PrepareNpmUpdateOptions>) => {
    const seen: [string, number][] = [];
    const result = await prepareNpmUpdate(fixture.options({
      ...overrides,
      runNpm: (args, step) => {
        seen.push([step.name, step.timeoutMs]);
        return fixture.npm.run(args, step);
      },
    }));
    if (!result.ok) throw new Error(result.reason + ": " + result.error);
    discardPreparedNpmUpdate(result.prepared);
    return seen;
  };

  test("uses a 360 s install timeout on Windows and keeps 180 s elsewhere", async () => {
    expect(defaultNpmPrepareTimeouts("win32")).toEqual({ resolve: 20_000, fetch: 180_000, install: 360_000 });
    expect(defaultNpmPrepareTimeouts("linux")).toEqual({ resolve: 20_000, fetch: 180_000, install: 180_000 });
    expect(defaultNpmPrepareTimeouts("darwin")).toEqual({ resolve: 20_000, fetch: 180_000, install: 180_000 });
    expect(Object.isFrozen(defaultNpmPrepareTimeouts("win32"))).toBe(true);
    expect(defaultNpmPrepareTimeouts()).toEqual(defaultNpmPrepareTimeouts(process.platform));

    expect(await recordStepTimeouts({ platform: "win32" })).toEqual([
      ["resolve", 20_000],
      ["fetch", 180_000],
      ["install", 360_000],
    ]);
    expect(await recordStepTimeouts({ platform: "linux" })).toEqual([
      ["resolve", 20_000],
      ["fetch", 180_000],
      ["install", 180_000],
    ]);
    expect(await recordStepTimeouts({ platform: "darwin" })).toEqual([
      ["resolve", 20_000],
      ["fetch", 180_000],
      ["install", 180_000],
    ]);
    expect(await recordStepTimeouts({ platform: "win32", timeouts: { install: 45_000 } })).toEqual([
      ["resolve", 20_000],
      ["fetch", 180_000],
      ["install", 45_000],
    ]);
    expect(await recordStepTimeouts({})).toEqual([
      ["resolve", 20_000],
      ["fetch", 180_000],
      ["install", process.platform === "win32" ? 360_000 : 180_000],
    ]);
  });

  test("Windows prepare timeouts and supervisor headroom stay within the orchestrated mutation bound", async () => {
    const steps = Object.fromEntries(await recordStepTimeouts({ platform: "win32" }));
    const npmInstallSource = readFileSync(repoPath("src/update/npm-install.mjs"), "utf8");
    const joinMatch = /const JOIN_MS = (\d+);/.exec(npmInstallSource);
    const watchdogMatch = /timeoutMs \+ JOIN_MS \+ (\d+)/.exec(npmInstallSource);
    expect(joinMatch).not.toBeNull();
    expect(watchdogMatch).not.toBeNull();
    const joinMs = Number(joinMatch![1]);
    const watchdogHeadroomMs = Number(watchdogMatch![1]);
    const sessionSource = readFileSync(repoPath("src/update/orchestrated-session.mjs"), "utf8");
    const nodeDriverSource = readFileSync(repoPath("src/update/orchestrated-node-driver.mjs"), "utf8");
    expect(ORCHESTRATED_MUTATION_BOUND_MS).toBe(900_000);
    expect(sessionSource).toContain("fenceUntil: startedAt + 900000");
    expect(nodeDriverSource).toContain("const BOUND = 900_000;");

    const prepareSum = steps.resolve! + steps.fetch! + steps.install!;
    expect(prepareSum).toBe(560_000);
    expect(prepareSum + joinMs + watchdogHeadroomMs).toBeLessThan(ORCHESTRATED_MUTATION_BOUND_MS);
    expect(
      prepareSum + joinMs + WINDOWS_UPDATE_STOP_DEADLINE_MS + WINDOWS_SERVICE_REPAIR_TIMEOUT_MS + UPDATED_STATUS_PROBE_MS,
    ).toBeLessThan(ORCHESTRATED_MUTATION_BOUND_MS);
    expect(STALE_STAGE_MIN_AGE_MS).toBeGreaterThan(steps.install!);
  });

  test("runNpmInstall forwards the 360 s Windows install budget and scales its supervisor watchdog", async () => {
    const steps = Object.fromEntries(await recordStepTimeouts({ platform: "win32" }));
    const installTimeoutMs = steps.install!;
    expect(installTimeoutMs).toBe(360_000);

    const npmInstallSource = readFileSync(repoPath("src/update/npm-install.mjs"), "utf8");
    const syncBody = npmInstallSource.slice(
      npmInstallSource.indexOf("export function runWindowsInstallerSync"),
      npmInstallSource.indexOf("function quoteWindowsArg"),
    );
    expect(syncBody).not.toMatch(/\btimeout\s*:/);

    const makeSupervisor = () => {
      let request = "";
      let kills = 0;
      const child = new EventEmitter() as EventEmitter & {
        pid: number; stdin: Writable; stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
      };
      child.pid = 51515;
      child.stdin = new Writable({
        write(chunk, _encoding, done) { request += String(chunk); done(); },
      });
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { kills += 1; return true; };
      queueMicrotask(() => child.emit("spawn"));
      return {
        child,
        get request() { return JSON.parse(request) as { timeoutMs: number; joinMs: number }; },
        get kills() { return kills; },
        answer(value: unknown) {
          child.stdout.end(JSON.stringify(value));
          setImmediate(() => child.emit("close", 0));
        },
      };
    };

    const invocation = { file: "C:\\Program Files\\nodejs\\npm.cmd", args: ["install", "-g", "x.tgz"], options: {} };
    const env = { SystemRoot: "C:\\Windows" };
    const scheduled: { delay: number; callback: () => void; cleared: boolean }[] = [];
    const handles = new Map<object, { delay: number; callback: () => void; cleared: boolean }>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      if (typeof delay === "number" && delay >= 1_000) {
        const entry = { delay, callback, cleared: false };
        const handle = { unref() {} };
        scheduled.push(entry);
        handles.set(handle, entry);
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, delay);
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      const entry = handle && typeof handle === "object" ? handles.get(handle) : undefined;
      if (entry) { entry.cleared = true; return; }
      return realClearTimeout(handle);
    }) as typeof clearTimeout);
    try {
      const okSupervisor = makeSupervisor();
      okSupervisor.child.stdin.on("finish", () => okSupervisor.answer({ status: 0, processTreeExited: true }));
      setWindowsInstallerSupervisorForTests({ platform: "win32", launch: () => okSupervisor.child as unknown as ChildProcess });
      const okResult = await runNpmInstall(invocation, { env, timeoutMs: installTimeoutMs, authorizeMutation: () => true });
      expect(okResult).toEqual({ status: 0, processTreeExited: true });
      expect(okSupervisor.request).toMatchObject({ timeoutMs: 360_000, joinMs: 10_000 });
      expect(okSupervisor.kills).toBe(0);
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]!.delay).toBe(400_000);
      expect(scheduled[0]!.cleared).toBe(true);

      const hungSupervisor = makeSupervisor();
      setWindowsInstallerSupervisorForTests({ platform: "win32", launch: () => hungSupervisor.child as unknown as ChildProcess });
      const pending = runNpmInstall(invocation, { env, timeoutMs: installTimeoutMs, authorizeMutation: () => true });
      await new Promise<void>(resolve => hungSupervisor.child.stdin.on("finish", () => resolve()));
      expect(hungSupervisor.request).toMatchObject({ timeoutMs: 360_000, joinMs: 10_000 });
      expect(scheduled).toHaveLength(2);
      expect(scheduled[1]!.delay).toBe(400_000);
      scheduled[1]!.callback();
      const timedOutResult = await pending;
      expect(hungSupervisor.kills).toBe(1);
      expect(scheduled[1]!.cleared).toBe(true);
      expect(timedOutResult).toMatchObject({
        status: null,
        processTreeExited: false,
        error: { code: "EINSTALLJOIN" },
      });
      expect(timedOutResult.error?.message).toContain("360000 ms");
    } finally {
      timerSpy.mockRestore();
      clearSpy.mockRestore();
      setWindowsInstallerSupervisorForTests(null);
    }
  });
});
