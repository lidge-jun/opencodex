import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { findWslWindowsCodexHome } from "../../src/codex/home";
import { compareServicePathToInstall } from "../../src/service/state";
import { probeOptions } from "../../src/update/bun-probe-policy.mjs";
import { parseUpdateHomeProbe } from "../../src/update/service-home-policy.mjs";
import { probeUpdateServiceHome } from "../../src/update/service-home-probe.mjs";
import { repoPath } from "../helpers/repo-root";

test.skipIf(process.platform === "win32")("WSL probe preserves the explicit Windows profile among two Codex homes", () => {
  const profile = "Alice";
  const userProfile = win32.join("C:\\Users", profile);
  const { env } = probeOptions({ USERPROFILE: userProfile, WSL_DISTRO_NAME: "Ubuntu" });
  const selected = findWslWindowsCodexHome({
    env, platform: "linux", wslConf: null, readdirSync: () => ["Bob", profile],
    existsSync: () => true, realpathSync: path => path, statSync: () => statSync(repoPath("src")),
  });
  expect(selected).toBe(posix.join("/mnt/c/Users", profile, ".codex"));
  expect(env.USERPROFILE).toBe(userProfile);
});

// Supply Windows path semantics on every host. A one-argument resolve runs
// from the package drive, exactly as it does in the isolated Bun child.
function windowsAuthority(recorded: string, configured: string, caller = "C:\\work", env: NodeJS.ProcessEnv = {},
  driveCwd?: (drive: string) => string | undefined) {
  const paths = readFileSync(repoPath("src/codex/paths.ts"), "utf8");
  const authority = readFileSync(repoPath("src/update/service-home-authority.ts"), "utf8");
  const code = paths.slice(paths.indexOf("function readAuthoritativeRootTomlString("), paths.indexOf("export function resolveCodexStateDbPath("))
    + authority.slice(authority.indexOf("export function inspectUpdateServiceHome("));
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(code.replaceAll("export function", "function"));
  const probe = new Function("io", `with (io) { ${js}; return inspectUpdateServiceHome(deps); }`);
  const cwd = () => "D:\\package\\src\\update";
  return probe({
    process: { platform: "win32", cwd, env }, win32, isAbsolute: win32.isAbsolute,
    join: win32.join, resolve: (...parts: string[]) => win32.resolve(cwd(), ...parts),
    expandUserPath: (path: string) => path, readFileSync: () => "sqlite_home = " + JSON.stringify(configured),
    createHash, isDeepStrictEqual, compareServicePathToInstall,
    deps: { cwd: () => caller, driveCwd, statePaths: [], currentHomes: { codexHome: "C:\\codex", opencodexHome: "C:\\ocx" },
      realpathSync: (value: string) => value.toLowerCase() },
    inspectServiceStateEvidence: () => [], inspectNativeCodexOwnership: () => ({ ownership: "owned" }),
    resolveServiceState: () => ({ kind: "state", state: { codexSqliteHome: recorded } }),
  });
}

test.each(["\\sqlite", "/sqlite"])("a Windows probe refuses the package drive's false match for %s", path => {
  expect(windowsAuthority("D:\\sqlite", path).kind).toBe("foreign");
});
test.each(["\\sqlite", "/sqlite"])("a Windows probe recognizes the caller drive's registration for %s", path => {
  expect(windowsAuthority("C:\\sqlite", path).kind).toBe("same");
});
test("a rooted SQLite home needs a caller volume but qualified Windows homes do not", () => {
  expect(windowsAuthority("D:\\sqlite", "\\sqlite", "\\work").kind).toBe("unknown");
  expect(windowsAuthority("\\\\host\\share\\sqlite", "/sqlite", "\\\\host\\share\\work").kind).toBe("same");
  for (const home of ["D:\\sqlite", "\\\\host\\share\\sqlite"]) {
    expect(windowsAuthority(home, home, "").kind).toBe("same");
  }
});

test("drive-relative SQLite cannot claim the isolated package directory on another drive", () => {
  expect(windowsAuthority("D:\\package\\src\\update\\sqlite", "D:sqlite").kind).toBe("foreign");
});

test("drive-relative SQLite uses the requested drive root without a saved directory", () => {
  expect(windowsAuthority("D:\\sqlite", "D:sqlite").kind).toBe("same");
  expect(windowsAuthority("D:\\", "d:", "\\\\host\\share\\work").kind).toBe("same");
});

test("drive-relative SQLite honors a saved directory on a different drive", () => {
  expect(windowsAuthority("D:\\saved\\sqlite", "d:sqlite", "C:\\work", { "=D:": "D:\\saved" }).kind).toBe("same");
  expect(windowsAuthority("D:\\saved\\sqlite", "D:sqlite", "C:\\work", { "=d:": "d:/saved" }).kind).toBe("same");
});

test("the caller directory wins over a stale per-drive entry regardless of letter case", () => {
  for (const [caller, path] of [["D:\\work", "d:sqlite"], ["d:\\work", "D:sqlite"]]) {
    expect(windowsAuthority("D:\\work\\sqlite", path, caller, { "=D:": "D:\\stale" }).kind).toBe("same");
  }
});

test("invalid drive context cannot silently fall back to the isolated probe", () => {
  expect(windowsAuthority("D:\\sqlite", "D:sqlite", "\\work").kind).toBe("unknown");
  for (const value of ["D:relative", "C:\\wrong", "\\rooted"]) {
    expect(windowsAuthority("D:\\sqlite", "D:sqlite", "C:\\work", { "=D:": value }).kind).toBe("unknown");
  }
});

// Execute the launcher's actual confirmation program with Windows path APIs.
// Model the v2.100.38 resolver, which treats a rooted path as absolute, and
// its authority, which never forwards the injected cwd hook to that resolver.
test.each(["\\sqlite", "/sqlite", "D:\\sqlite", "D:sqlite", "d:sqlite"])("legacy Windows confirmation checks a final SQLite read of %s", finalPath => {
  const driveRelative = /^[a-z]:[^\\/]/i.test(finalPath);
  const installed = driveRelative ? "D:\\package\\src\\update\\sqlite" : "D:\\sqlite";
  const homes = { codexHome: "C:\\codex", opencodexHome: "C:\\ocx" };
  const state = { ...homes, codexSqliteHome: installed };
  let reads = 0;
  const read = () => "sqlite_home = " + JSON.stringify(++reads === 1 ? installed : finalPath);
  const legacySqlite = ({ readConfig = read } = {}) => {
    const raw = Bun.TOML.parse(readConfig()).sqlite_home;
    return win32.resolve("D:\\package\\src\\update", String(raw));
  };
  const compare = (a: string, b: string) => a.toLowerCase() === b.toLowerCase() ? "same" : "different";
  let failure: unknown;
  const answer = probeUpdateServiceHome((_bin, args) => {
    let stdout = JSON.stringify({ schemaVersion: 1, kind: "same" });
    const evalAt = args.indexOf("-e");
    if (evalAt >= 0) {
      stdout = "";
      const program = args[evalAt + 1].replace(/^\s*import .*;$/gm, "");
      try {
        new Function("io", `with (io) { ${program} }`)({
          process: { platform: "win32" }, parse: win32.parse, isAbsolute: win32.isAbsolute,
          readFileSync: read, resolveCodexSqliteHome: legacySqlite, compareServicePathToInstall: compare,
          currentServiceHomes: () => homes, inspectServiceStateEvidence: () => [{ kind: "valid", state }],
          resolveServiceState: () => ({ kind: "state", state }), inspectRecordedServiceOwnership: () => null,
          inspectServiceManagerInstallation: () => ({ kind: "absent" }),
          inspectUpdateServiceHome: () => ({ kind: compare(legacySqlite(), installed) === "same" ? "same" : "foreign" }),
          console: { log: (line: string) => { stdout = line; } },
        });
      } catch (error) { failure = error; return { status: 1 }; }
    }
    return { status: 0, stdout };
  }, "bun", [repoPath("src/update/service-home-probe-entry.ts")]);
  expect(reads).toBe(2);
  expect(answer.kind).toBe(finalPath === installed ? "same" : "unknown");
  if (finalPath === installed) expect(failure).toBeUndefined();
  else expect(failure).toMatchObject({ message: driveRelative ? "relative sqlite_home" : "missing drive" });
});

function windowsHomeProbe() {
  const caller = "C:\\work";
  const env = Object.defineProperty({ OCX_UPDATE_PROBE_DRIVE_CWDS: "stale" }, "=D:", { value: "d:\\saved" });
  // Hidden Windows entries do not survive the launcher's ordinary environment spread.
  const probe = readFileSync(repoPath("src/update/service-home-probe.mjs"), "utf8");
  const body = probe.slice(probe.indexOf("export function probeUpdateServiceHome("), probe.indexOf("/** Separate capability:"));
  const invoke = new Function("io", `with (io) { ${body.replace("export function", "function")} return probeUpdateServiceHome; }`)({
    process: { platform: "win32", cwd: () => caller, env }, probeOptions, bunProbeFlags: () => [],
    isAbsolute: win32.isAbsolute, dirname: win32.dirname, UPDATE_HOME_PROBE_ARGS: ["__update-home-probe"],
    parseUpdateHomeProbe, LEGACY_HOME_CHECK: "legacy confirmation",
  });
  return (run: Parameters<typeof probeUpdateServiceHome>[0]) =>
    invoke(run, "bun", ["D:\\package\\src\\update\\service-home-probe-entry.ts"], { env: { ...env } });
}

test("Windows requires independent confirmation from an older cwd-aware entry", () => {
  const invoke = windowsHomeProbe();
  for (const independent of [false, true]) {
    const calls: string[][] = [];
    const answer = invoke((_bin, args) => {
      calls.push(args);
      if (args.includes("-e")) return independent
        ? { status: 0, stdout: '{"schemaVersion":1,"kind":"same"}' }
        : { status: 1 };
      return { status: 0, stdout: '{"schemaVersion":1,"kind":"same","cwdAware":true}' };
    });
    expect(answer.kind).toBe(independent ? "same" : "unknown");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("-e");
  }
});

test("the Windows home probe carries hidden drive directories across the isolated spawn", () => {
  const invoke = windowsHomeProbe();
  const entry = readFileSync(repoPath("src/update/service-home-probe-entry.ts"), "utf8");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(entry.slice(entry.indexOf("if (import.meta.main)")).replace("import.meta.main", "true"));
  const observed: string[] = [];
  let previous: unknown;
  const result = invoke((_bin, _args, options) => {
    let stdout = "";
    const executeEntry = new Function("io", `with (io) { ${js} }`);
    const run = () => executeEntry({
      process: { platform: "win32", env: options.env, argv: [] }, isUpdateHomeProbe: () => true,
      inspectUpdateServiceHome: (deps: { cwd: () => string; driveCwd?: (drive: string) => string | undefined }) => {
        const probeEnv = { "=D:": "D:\\package", "=E:": "E:\\stale" };
        observed.push(
          windowsAuthority("D:\\saved\\sqlite", "D:sqlite", deps.cwd(), probeEnv, deps.driveCwd).kind,
          windowsAuthority("E:\\sqlite", "e:sqlite", deps.cwd(), probeEnv, deps.driveCwd).kind,
        );
        return { kind: "same" };
      },
      console: { log: (line: string) => { stdout = line; } },
    });
    run();
    const current = stdout;
    // An older sender without a snapshot cannot establish another drive's base.
    delete options.env!.OCX_UPDATE_PROBE_DRIVE_CWDS;
    run();
    previous = JSON.parse(stdout);
    return { status: 0, stdout: current };
  });
  expect(result).toEqual({ kind: "same" });
  expect(previous).toEqual({ schemaVersion: 1, kind: "same", cwdAware: true });
  expect(observed).toEqual(["same", "same", "unknown", "unknown"]);
});
