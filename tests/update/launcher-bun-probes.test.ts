import { launcherServiceSource } from "../helpers/launcher-service-source";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { updateSourceFunction } from "../helpers/update-source-body";
import { updateHomeProbeEnvironment } from "../../src/update/service-home-probe.mjs";
import { copyUpdateRuntime } from "../helpers/update-runtime-tree";

const launcher = repoPath("bin/ocx.mjs");
const node = Bun.which("node")!;
const moduleUrl = (path: string) => JSON.stringify(pathToFileURL(repoPath(path)).href);
let box: TempHome, project: string, marker: string, env: NodeJS.ProcessEnv;

beforeEach(() => {
  box = createTempHome("ocx-bun-probes-");
  project = box.path("project with spaces");
  marker = box.path("preloaded");
  mkdirSync(project);
  writeFileSync(box.path("config.json"), JSON.stringify({ port: 1 }));
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./marker.js"]\n');
  writeFileSync(join(project, "marker.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded")`);
  env = { ...process.env, HOME: box.root, USERPROFILE: box.root, OPENCODEX_HOME: box.root,
    CODEX_HOME: box.codexHome, OPENCODEX_BUN_PATH: process.execPath, OCX_NO_DESKTOP_HANDOFF: "1" };
});
afterEach(() => box.remove());

function run(file: string, args: string[], status = 0, cwd = project) {
  const result = spawnSync(file, args, { cwd, env, encoding: "utf8", timeout: 30_000, windowsHide: true });
  expect(result.status, result.error?.message ?? result.stderr + result.stdout).toBe(status);
  return result.stdout.trim();
}

test("a project preload runs with dotenv disabled and ordinary launcher commands retain the project", () => {
  expect(run(process.execPath, ["--no-env-file", "-e", "console.log(42)"])).toBe("42");
  expect(existsSync(marker)).toBe(true);
  writeFileSync(join(project, "marker.js"), 'console.log("ordinary project preload")');
  expect(run(node, [launcher, "--version"])).toContain("ordinary project preload");
}, 45_000);

test("the service-home probe ignores project preloads and returns a verified foreign home", () => {
  mkdirSync(box.path("other"));
  writeFileSync(box.path("service-state.json"), JSON.stringify({ version: 1, codexHome: box.codexHome, opencodexHome: box.path("other") }));
  expect(JSON.parse(run(node, [launcher, "__update-home-probe"]))).toMatchObject({ kind: "foreign", launcherProtocolVersion: 1 });
  expect(existsSync(marker)).toBe(false);
}, 45_000);

test("the private orchestrated identity probe ignores project preloads", () => {
  expect(JSON.parse(run(node, [launcher, "__update-orchestrated-identity"]))).toMatchObject({ kind: "absent", cliRoot: repoRoot() });
  expect(existsSync(marker)).toBe(false);
}, 45_000);

test("the plain Home downgrade probe ignores project preloads", () => {
  const code = `import { probeHomeDowngrade } from ${moduleUrl("src/update/plain-downgrade-guard.mjs")};
    import { spawnSync } from "node:child_process";
    console.log(JSON.stringify(probeHomeDowngrade(spawnSync, process.env.OPENCODEX_BUN_PATH,
      ${JSON.stringify(repoPath("src/update/home-downgrade-probe-entry.ts"))}, "2.101.0", "2.100.0", process.env)));`;
  expect(JSON.parse(run(node, ["--input-type=module", "-e", code]))).toEqual({ blocked: false, notice: null });
  expect(existsSync(marker)).toBe(false);
}, 45_000);

test("the apply parent reads a real plan outside the project and refuses a mismatched token", () => {
  const pkg = box.path("lib/node_modules/@bitkyc08/opencodex");
  copyUpdateRuntime(pkg);
  copyFileSync(repoPath("package.json"), join(pkg, "package.json"));
  symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"), "junction");
  env.npm_config_offline = "true";
  const result = run(node, [join(pkg, "bin/ocx.mjs"), "update", "--yes", "--json", "--version", "2.101.0",
    "--expect-plan", "definitely-not-the-plan", "--not-after", "1"], 10);
  expect(JSON.parse(result)).toMatchObject({ applied: false, error: "plan-changed", installer: "npm" });
  expect(existsSync(marker)).toBe(false);
}, 60_000);

test("PATH Bun validation runs the real identity expression outside the project", () => {
  // Simulate a trusted candidate independently of the permissions on the test runner's ancestors.
  const code = `import { findPathBun } from ${moduleUrl("src/lib/bun-path-runtime.mjs")};
    import { spawnSync } from "node:child_process";
    const calls = [];
    const match = findPathBun({ platform: "win32", env: { ...process.env, PATH: "C:/fixture" },
      pinnedVersion: "1.3.0", deadlineMs: 20000, io: { realpath: p => p, access() {},
        stat: () => ({isFile: () => true}), isRealBunBinary: () => true,
        spawnSync(_, args, options) {
          calls.push(options.cwd);
          return spawnSync(process.env.OPENCODEX_BUN_PATH, args, options);
        } } });
    console.log(JSON.stringify({ version: match?.version, calls }));`;
  const result = JSON.parse(run(node, ["--input-type=module", "-e", code]));
  expect(result.version).toBe(Bun.version);
  expect(existsSync(marker)).toBe(false);
  expect(result.calls).toEqual([repoPath("src/update"), repoPath("src/update")]);
}, 45_000);

for (const [name, body, answer] of [
  ["cache", `import { runNpmCachePreflight } from ${moduleUrl("src/update/npm-cache-preflight.mjs")};
    console.log(runNpmCachePreflight({ cachePath: process.env.OPENCODEX_HOME }).ok)`, "true"],
  ["endpoint", `import { probeProxyEndpoint } from ${moduleUrl("src/update/proxy-liveness-probe.mjs")};
    console.log(probeProxyEndpoint(1))`, "dead"],
]) {
  test(`Bun-hosted ${name} probe ignores project preloads`, () => {
    const code = `process.chdir(${JSON.stringify(project)}); ${body}`;
    expect(run(process.execPath, ["--no-env-file", "-e", code], 0, repoRoot())).toBe(answer);
    expect(existsSync(marker)).toBe(false);
  }, 45_000);
}

test.skipIf(process.platform !== "linux")("service-home keeps relative SQLite config ahead of the environment after cwd isolation", () => {
  for (const dir of ["codex", "sqlite", "elsewhere"]) mkdirSync(join(project, dir));
  writeFileSync(join(project, "codex/config.toml"), 'sqlite_home = "sqlite"\n');
  writeFileSync(join(project, "systemctl"), '#!/bin/sh\nprintf "LoadState=not-found\\nActiveState=inactive\\nFragmentPath=\\nNeedDaemonReload=no\\n"\n', { mode: 0o755 });
  Object.assign(env, { PATH: project, CODEX_HOME: "codex", OPENCODEX_HOME: "..", CODEX_SQLITE_HOME: "elsewhere",
    OCX_UPDATE_PROBE_CWD: box.root });
  for (const [dir, kind] of [["sqlite", "same"], ["elsewhere", "foreign"]]) {
    writeFileSync(box.path("service-state.json"), JSON.stringify({ version: 1, codexHome: join(project, "codex"),
      opencodexHome: box.root, codexSqliteHome: join(project, dir) }));
    expect(JSON.parse(run(node, [launcher, "__update-home-probe"])).kind).toBe(kind);
  }
  expect(existsSync(marker)).toBe(false);
}, 45_000);

test.each(["stage", "active"])("the %s service probe isolates the entry directory and its ancestors", phase => {
  const dir = box.path(phase, "src/update");
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, "service-home-probe-entry.ts");
  const code = `import { probeUpdateServiceHome } from ${moduleUrl("src/update/service-home-probe.mjs")};
    import { spawnSync } from "node:child_process";
    console.log(probeUpdateServiceHome(spawnSync, process.env.OPENCODEX_BUN_PATH,
      [${JSON.stringify(entry)}], { env: process.env }).kind);`;
  const config = `preload = [${JSON.stringify(join(project, "marker.js"))}]\n`;
  writeFileSync(box.path(phase, "bunfig.toml"), config);
  writeFileSync(box.path(".bunfig.toml"), config);
  // A partial v1 target without its resolvers can establish absence, but cannot prove a registered home.
  writeFileSync(entry, 'console.log(JSON.stringify({schemaVersion:1,kind:"absent"}))');
  expect(run(node, ["--input-type=module", "-e", code])).toBe("absent");
  expect(existsSync(marker)).toBe(false);
  writeFileSync(entry, 'console.log(JSON.stringify({schemaVersion:1,kind:"same"}))');
  expect(run(node, ["--input-type=module", "-e", code])).toBe("unknown");
  writeFileSync(join(dir, "bunfig.toml"), config);
  writeFileSync(entry, 'console.log(JSON.stringify({schemaVersion:1,kind:"absent"}))');
  expect(run(node, ["--input-type=module", "-e", code])).toBe("unknown");
  expect(existsSync(marker)).toBe(false);
  const shipped = repoPath("src/update/bun-probe.toml");
  // Bun 1.3 rejects preload = []. Keep the shared config free of settings.
  expect(readFileSync(shipped, "utf8").replace(/#.*$/gm, "").trim()).toBe("");
  copyFileSync(shipped, join(dir, "bun-probe.toml"));
  writeFileSync(entry, `if (process.cwd() === ${JSON.stringify(dir)}) console.log(JSON.stringify({schemaVersion:1,kind:"absent"}))`);
  expect(run(node, ["--input-type=module", "-e", code])).toBe("absent");
  expect(existsSync(marker)).toBe(false);
}, 45_000);

test.skipIf(process.platform === "win32")("identity survives a removed or unreadable caller directory", () => {
  const code = `import { rmdirSync, chmodSync } from "node:fs";
    process.chdir(process.argv[1]);
    if (process.argv[2] === "removed") rmdirSync(process.argv[1]); else chmodSync(process.argv[1], 0);
    process.argv = [process.execPath, ${JSON.stringify(launcher)}, "__update-orchestrated-identity"];
    await import(${moduleUrl("bin/ocx.mjs")});`;
  for (const mode of ["removed", "unreadable"]) {
    const cwd = box.path(mode);
    mkdirSync(cwd);
    try {
      const out = run(node, ["--input-type=module", "-e", code, cwd, mode]);
      expect(JSON.parse(out).kind).toBe("absent");
    } finally {
      if (existsSync(cwd)) chmodSync(cwd, 0o700);
    }
  }
}, 60_000);

// Exercise the actual callbacks without entering the updater's mutation path.
// The injected spawn supplies the hostile cwd only when the launcher omits it.
for (const role of ["child", "parent", "status"]) {
  test(`the update ${role} callback runs its diagnostic outside the project`, () => {
    const source = role === "status" ? launcherServiceSource : readFileSync(launcher, "utf8");
    const start = role === "status" ? "const st = probeSpawnSync(process.execPath, [launcherPath,"
      : "const probe = probeSpawnSync(bun.path,";
    const from = role === "parent" ? source.lastIndexOf(start) : source.indexOf(start);
    const end = source.indexOf("});", from);
    expect(from).toBeGreaterThan(0);
    if (role !== "status") expect(source.indexOf(start)).not.toBe(source.lastIndexOf(start));
    expect(end).toBeGreaterThan(from);
    const call = source.slice(from, end + 3);
    const invoke = updateSourceFunction("deps", `with (deps) { ${call} return ${role === "status" ? "st" : "probe"}; }`);
    const result = invoke({
      process: { env, execPath: node }, here: repoPath("bin"), join, resolve, configDir: () => box.root,
      bun: { path: process.execPath }, child: { version: "2.101.0" }, manager: "npm", updateHomeProbeEnvironment,
      launcherPath: launcher, UPDATED_STATUS_PROBE_MS: 30_000,
      spawnSync: (file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) =>
        spawnSync(file, args, { cwd: project, ...options, env: { ...options.env, ...env } }),
    });
    expect(result.status, result.stderr ?? result.error?.message).toBe(0);
    const answer = JSON.parse(result.stdout);
    if (role === "status") expect(typeof answer.startup.serviceInstalled).toBe("boolean");
    else {
      expect(answer).toMatchObject({ cliRoot: repoRoot(), kind: "absent" });
      if (role === "child") expect(typeof answer.planToken).toBe("string");
    }
    expect(existsSync(marker)).toBe(false);
  }, 45_000);
}

test("plan and nested status probes reject invalid OpenCodex home values before resolving relative paths", () => {
  const code = `import { probeOptions, statusProbeOptions } from ${moduleUrl("src/update/bun-probe-policy.mjs")};
    import { throws, equal } from "node:assert/strict";
    import { resolve } from "node:path";
    for (const options of [() => probeOptions(), () => statusProbeOptions(${JSON.stringify(launcher)})]) {
      for (const invalid of ["undefined", " ./undefined "]) {
        process.env.OPENCODEX_HOME = invalid;
        throws(options, /OPENCODEX_HOME/);
      }
      process.env.OPENCODEX_HOME = "relative";
      equal(options().env.OPENCODEX_HOME, resolve("relative"));
    }`;
  run(node, ["--input-type=module", "-e", code]);
}, 45_000);
