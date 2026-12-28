import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { findWslWindowsCodexHome } from "../../src/codex/home";
import { compareServicePathToInstall } from "../../src/service/state";
import { probeOptions } from "../../src/update/bun-probe-policy.mjs";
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
function windowsAuthority(recorded: string, configured: string, caller = "C:\\work") {
  const paths = readFileSync(repoPath("src/codex/paths.ts"), "utf8");
  const authority = readFileSync(repoPath("src/update/service-home-authority.ts"), "utf8");
  const code = paths.slice(paths.indexOf("function readAuthoritativeRootTomlString("), paths.indexOf("export function resolveCodexStateDbPath("))
    + authority.slice(authority.indexOf("export function inspectUpdateServiceHome("));
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(code.replaceAll("export function", "function"));
  const probe = new Function("io", `with (io) { ${js}; return inspectUpdateServiceHome(deps); }`);
  const cwd = () => "D:\\package\\src\\update";
  return probe({
    process: { platform: "win32", cwd, env: {} }, win32, isAbsolute: win32.isAbsolute,
    join: win32.join, resolve: (...parts: string[]) => win32.resolve(cwd(), ...parts),
    expandUserPath: (path: string) => path, readFileSync: () => "sqlite_home = " + JSON.stringify(configured),
    createHash, isDeepStrictEqual, compareServicePathToInstall,
    deps: { cwd: () => caller, statePaths: [], currentHomes: { codexHome: "C:\\codex", opencodexHome: "C:\\ocx" },
      realpathSync: (value: string) => value },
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

// Execute the launcher's actual confirmation program with Windows path APIs.
// Model the v2.100.38 resolver, which treats a rooted path as absolute, and
// its authority, which never forwards the injected cwd hook to that resolver.
test.each(["\\sqlite", "/sqlite", "D:\\sqlite"])("legacy Windows confirmation checks a final SQLite read of %s", finalPath => {
  const installed = "D:\\sqlite";
  const homes = { codexHome: "C:\\codex", opencodexHome: "C:\\ocx" };
  const state = { ...homes, codexSqliteHome: installed };
  let reads = 0;
  const read = () => "sqlite_home = " + JSON.stringify(++reads === 1 ? installed : finalPath);
  const legacySqlite = ({ readConfig = read } = {}) => {
    const raw = Bun.TOML.parse(readConfig()).sqlite_home;
    return win32.resolve("D:\\package\\src\\update", String(raw));
  };
  const compare = (a: string, b: string) => a === b ? "same" : "different";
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
          inspectUpdateServiceHome: () => ({ kind: legacySqlite() === installed ? "same" : "foreign" }),
          console: { log: (line: string) => { stdout = line; } },
        });
      } catch (error) { failure = error; return { status: 1 }; }
    }
    return { status: 0, stdout };
  }, "bun", [repoPath("src/update/service-home-probe-entry.ts")]);
  expect(reads).toBe(2);
  expect(answer.kind).toBe(finalPath === installed ? "same" : "unknown");
  if (finalPath === installed) expect(failure).toBeUndefined();
  else expect(failure).toMatchObject({ message: "missing drive" });
});
