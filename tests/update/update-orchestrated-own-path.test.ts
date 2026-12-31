import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import { realpathSync as kernelRealpath } from "node:fs";
import { repoPath } from "../helpers/repo-root";
import { NPM_STUB_SOURCE } from "../helpers/npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { appendOwnPackageManagerPath, ownPackageManagerDirs, trustedCanonicalPath } from "../../src/update/own-tool-path.mjs";

// A fake filesystem: d = directory, f = file, l = symlink (target), each with its owner and mode.
type Entry = { uid: number; mode: number; link?: string };
const ME = 501, OTHER = 502;
function fakeFs(entries: Record<string, Entry>) {
  const lstat = (path: string) => {
    const entry = entries[path];
    if (!entry) throw Object.assign(new Error("missing " + path), { code: "ENOENT" });
    const type = entry.link !== undefined ? 0o120000 : entry.mode & 0o170000;
    return { uid: entry.uid, mode: entry.mode, isDirectory: () => type === 0o040000, isFile: () => type === 0o100000, isSymbolicLink: () => type === 0o120000 };
  };
  const readlink = (path: string) => { const link = entries[path]?.link; if (link === undefined) throw new Error("not a link"); return link; };
  return { uid: ME, lstat, readlink };
}
const dir = (uid = ME, mode = 0o755) => ({ uid, mode: 0o040000 | mode });
const file = (uid = ME, mode = 0o755) => ({ uid, mode: 0o100000 | mode });
const link = (target: string, uid = ME) => ({ uid, mode: 0o120777, link: target });
const base: Record<string, Entry> = {
  "/": dir(0), "/usr": dir(0), "/usr/bin": dir(0), "/usr/bin/node": file(0), "/tmp": dir(0, 0o1777),
  "/home": dir(0), "/home/me": dir(ME, 0o750), "/home/other": dir(OTHER), "/home/other/bin": dir(OTHER), "/home/other/bin/npm": file(OTHER),
  "/home/me/.npm-global": dir(), "/home/me/.npm-global/bin": dir(), "/home/me/.npm-global/lib": dir(),
  "/home/me/.npm-global/lib/node_modules": dir(), "/home/me/.npm-global/lib/node_modules/npm": dir(),
  "/home/me/.npm-global/lib/node_modules/npm/bin": dir(), "/home/me/.npm-global/lib/node_modules/npm/bin/npm-cli.js": file(),
  "/home/me/.npm-global/bin/npm": link("../lib/node_modules/npm/bin/npm-cli.js"),
};
const npmRoot = "/home/me/.npm-global/lib/node_modules/@bitkyc08/opencodex";
const dirsFor = (entries: Record<string, Entry>, packageRoot = npmRoot, execPath = "/usr/bin/node") =>
  ownPackageManagerDirs({ packageRoot, execPath, platform: "linux", trust: fakeFs(entries) });

// The layout cases below are POSIX paths; on Windows node:path would rewrite them to drive paths.
const posix = test.skipIf(process.platform === "win32");

test("appending directories preserves each PATH entry and the caller's original spelling", () => {
  const current = ["original", "", "with spaces"].join(delimiter);
  const ambiguous = ["tools", "archive"].join(delimiter);
  expect(appendOwnPackageManagerPath(current, [ambiguous, "", "tool directory"])).toBe([current, "tool directory"].join(delimiter));
  expect(appendOwnPackageManagerPath(undefined, [ambiguous, ""])).toBeUndefined();
  expect(appendOwnPackageManagerPath(current, [ambiguous])).toBe(current);
});

test("the own-prefix lookup adds nothing outside Linux", () => {
  for (const platform of ["darwin", "win32"] as const) {
    expect(ownPackageManagerDirs({ packageRoot: "/opt/node/lib/node_modules/@bitkyc08/opencodex", execPath: "/usr/bin/node", platform })).toEqual([]);
  }
});

posix("the install's own npm prefix and the running Node are appended when every hop is the user's or root's", () => {
  expect(dirsFor(base)).toEqual(["/home/me/.npm-global/bin", "/usr/bin"]);
  // A Bun global install looks in its own BUN_INSTALL/bin.
  expect(dirsFor({ ...base, "/home/me/.bun": dir(), "/home/me/.bun/bin": dir(), "/home/me/.bun/bin/bun": file() },
    "/home/me/.bun/install/global/node_modules/@bitkyc08/opencodex")).toEqual(["/home/me/.bun/bin", "/usr/bin"]);
  // No owning layout (a source checkout, a pnpm store, a bare node_modules) adds nothing, not even Node.
  for (const packageRoot of ["/src/opencodex", "/w/node_modules/@bitkyc08/opencodex", "/p/global/5/.pnpm/x/node_modules/@bitkyc08/opencodex"]) {
    expect(dirsFor(base, packageRoot)).toEqual([]);
  }
});

posix("only directories representable as one PATH entry qualify for discovery", () => {
  const unusual = "/home/me/tool:versions";
  const entries = { ...base, [unusual]: dir() };
  expect(dirsFor({ ...entries, "/home/me/.npm-global/bin": link(unusual) })).toEqual([]);
  expect(dirsFor(entries, npmRoot, join(unusual, "node"))).toEqual(["/home/me/.npm-global/bin"]);
  const safe = { ...base, [unusual]: link("/usr/bin") };
  expect(dirsFor(safe, npmRoot, join(unusual, "node"))).toEqual(["/home/me/.npm-global/bin", "/usr/bin"]);
});

posix("a directory reached through a link appends its canonical form, and only through owned hops", () => {
  const linked = { ...base, "/home/me/.npm-global/bin": link("/home/me/real-bin"), "/home/me/real-bin": dir() };
  expect(dirsFor(linked)).toEqual(["/home/me/real-bin", "/usr/bin"]);
  // Review round 2: a link another user owns, even in sticky /tmp, can be swapped after the check.
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin": link("/tmp/attacker-link"), "/tmp/attacker-link": link("/usr/bin", OTHER) })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin": link("/home/other/bin") })).toEqual([]);
  // A writable directory anywhere on the way, or another user's directory, disqualifies it.
  expect(dirsFor({ ...base, "/home/me/.npm-global": dir(ME, 0o775) })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin": dir(ME, 0o757) })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin": link("/tmp/shared"), "/tmp/shared": dir(0, 0o1777) })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me": dir(OTHER) })).toEqual([]);
});

posix("a looked-up tool in a trusted directory must itself resolve through trusted hops", () => {
  // Review round 2: a trusted bin whose npm links into a tree another user controls.
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin/npm": link("/home/other/bin/npm") })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me/.npm-global/bin/node": link("/tmp/node"), "/tmp/node": file(OTHER) })).toEqual([]);
  expect(dirsFor({ ...base, "/home/me/.npm-global/lib/node_modules/npm/bin/npm-cli.js": file(ME, 0o777) })).toEqual([]);
  // A Node directory with an untrusted tool is skipped, while the owned prefix stays.
  expect(dirsFor({ ...base, "/usr/bin/npm": link("/home/other/bin/npm", 0) })).toEqual(["/home/me/.npm-global/bin"]);
  // Review round 3: ".." in a link target applies after the link before it is followed, as the
  // kernel does, so safe/link/../tool names the tool beside the link's target, not beside the link.
  const dotdot = { ...base, "/home/me/.npm-global/bin/npm": link("../safe/link/../npm-cli.js"), "/home/me/.npm-global/safe": dir(),
    "/home/me/.npm-global/safe/link": link("/home/other/sub"), "/home/me/.npm-global/safe/npm-cli.js": file(),
    "/home/other/sub": dir(OTHER), "/home/other/npm-cli.js": file(OTHER) };
  expect(trustedCanonicalPath("/home/me/.npm-global/bin/npm", { ...fakeFs(dotdot), kind: "file" })).toBeNull();
  expect(dirsFor(dotdot)).toEqual([]);
  const ownedDotdot = { ...dotdot, "/home/me/.npm-global/safe/link": link("/home/me/sub"), "/home/me/sub": dir(), "/home/me/npm-cli.js": file() };
  expect(trustedCanonicalPath("/home/me/.npm-global/bin/npm", { ...fakeFs(ownedDotdot), kind: "file" })).toBe("/home/me/npm-cli.js");
  // A walk that ends through ".." on a shared directory is checked as the final entry.
  expect(trustedCanonicalPath("/home/me/up", { ...fakeFs({ ...base, "/home/me/up": link("/tmp/x/.."), "/tmp/x": dir() }), kind: "directory" })).toBeNull();
  // Review round 4: a link target ending in a separator must name a directory, as the kernel requires.
  expect(trustedCanonicalPath("/home/me/slash", { ...fakeFs({ ...base, "/home/me/slash": link("/usr/bin/node/") }), kind: "file" })).toBeNull();
  expect(trustedCanonicalPath("/home/me/slash", { ...fakeFs({ ...base, "/home/me/slash": link("/usr/bin/") }), kind: "directory" })).toBe("/usr/bin");
  // A link loop never resolves.
  expect(trustedCanonicalPath("/loop", { ...fakeFs({ "/": dir(0), "/loop": link("/loop") }), kind: "file" })).toBeNull();
  expect(trustedCanonicalPath("/home/me/.npm-global/bin/npm", { ...fakeFs(base), kind: "file" })).toBe("/home/me/.npm-global/lib/node_modules/npm/bin/npm-cli.js");
});

// The walk must name what the kernel names: compare with realpath on a real tree that mixes links and "..".
test.skipIf(process.platform === "win32")("the checked path agrees with the kernel's resolution of links and dot-dot", () => {
  const root = kernelRealpath(mkdtempSync(join(tmpdir(), "ocx-own-walk-")));
  try {
    mkdirSync(join(root, "safe")); mkdirSync(join(root, "other/sub"), { recursive: true });
    writeFileSync(join(root, "safe/tool"), ""); writeFileSync(join(root, "other/tool"), "");
    symlinkSync(join(root, "other/sub"), join(root, "safe/link"));
    symlinkSync("safe/link/../tool", join(root, "entry"));
    expect(kernelRealpath(join(root, "entry"))).toBe(join(root, "other/tool"));
    expect(trustedCanonicalPath(join(root, "entry"), { kind: "file" })).toBe(join(root, "other/tool"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

posix("own directories are appended after the caller's PATH and never reorder it", () => {
  expect(appendOwnPackageManagerPath(["/a", "/opt/node/bin"].join(delimiter), ["/opt/node/bin", "/x/bin"])).toBe(["/a", "/opt/node/bin", "/x/bin"].join(delimiter));
  // An empty PATH entry searches the current directory; appending keeps it first.
  expect(appendOwnPackageManagerPath("", ["/x/bin"])).toBe(["", "/x/bin"].join(delimiter));
  expect(appendOwnPackageManagerPath(["/a", ""].join(delimiter), ["/x/bin"])).toBe(["/a", "", "/x/bin"].join(delimiter));
  expect(appendOwnPackageManagerPath(undefined, ["/x/bin"])).toBe("/x/bin");
  expect(appendOwnPackageManagerPath("/a", [])).toBe("/a");
});

// GOAT and SSH commands start ocx by absolute path in a shell whose PATH has no npm. The npm that
// owns the install still sits in its own prefix; plan and apply must find it there.
test.skipIf(process.platform !== "linux")("an npm install plans and applies a pinned version with npm only in its own prefix", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-own-npm-")));
  const home = join(root, "home"), pkg = join(root, "lib/node_modules/@bitkyc08/opencodex"), empty = join(root, "empty-path");
  const log = join(root, "npm.log"), cache = join(root, "cache");
  mkdirSync(home); mkdirSync(empty); mkdirSync(cache); mkdirSync(join(root, "bin")); mkdirSync(pkg, { recursive: true });
  try {
    // A runner's umask (often 002) makes new directories group-writable, which the lookup refuses
    // by design; the prefix must look like a real one: owned and writable only by its owner.
    for (const path of [root, join(root, "bin"), join(root, "lib")]) chmodSync(path, 0o755);
    copyUpdateRuntime(pkg);
    const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.0.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    copyRuntimeDependencies(pkg);
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const executable = Bun.which("node"); if (!executable) throw new Error("Node required");
    const node = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    // The fake npm lives only in the install's own prefix and starts through env, as the real npm does;
    // Node itself is outside the prefix and PATH, as when an orchestrator runs ocx by absolute path.
    // Where this host's Node directory does not pass the ownership check, the lookup rightly skips
    // it, so the fixture names Node absolutely there and still proves the prefix lookup.
    const shebang = trustedCanonicalPath(dirname(node), { kind: "directory" }) ? "/usr/bin/env node" : node;
    writeFileSync(join(root, "bin", "npm"), `#!${shebang}\n${NPM_STUB_SOURCE}const fs=require('node:fs'),p=require('node:path'),a=process.argv.slice(2);\nfs.appendFileSync(process.env.OCX_FIXTURE_LOG,JSON.stringify(a)+'\\n');\nif(stubRegistry(a,'2.1.0')) process.exit(0);\nif(a[0]==='config') console.log(process.env.OCX_FIXTURE_CACHE);\nelse if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':'2.1.0');\nelse if(a[0]==='install'){const s=stubPrefix(a),d=p.join(s,'node_modules/@bitkyc08/opencodex');fs.cpSync(process.env.OCX_FIXTURE_PKG,d,{recursive:true});const m=JSON.parse(fs.readFileSync(p.join(d,'package.json')));m.version='2.1.0';fs.writeFileSync(p.join(d,'package.json'),JSON.stringify(m));stubCommitLock(a);}\nelse process.exit(90);\n`);
    chmodSync(join(root, "bin", "npm"), 0o755);
    const env = { HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"),
      OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_NO_DESKTOP_HANDOFF: "1",
      OPENCODEX_BUN_PATH: process.execPath, PATH: empty, OCX_FIXTURE_LOG: log, OCX_FIXTURE_CACHE: cache, OCX_FIXTURE_PKG: pkg };
    const ocx = (...args: string[]) => spawnSync(node, [join(pkg, "bin/ocx.mjs"), "update", ...args], { cwd: root, env, encoding: "utf8", timeout: 60000 });

    const plan = ocx("--plan", "--json", "--version", "2.1.0");
    expect({ status: plan.status, stdout: plan.stdout }).toMatchObject({ status: 0 });
    expect(JSON.parse(plan.stdout)).toMatchObject({ installer: "npm", currentVersion: "2.0.0", targetVersion: "2.1.0", canApply: true });

    const apply = ocx("--yes", "--json", "--version", "2.1.0");
    expect({ status: apply.status, stdout: apply.stdout, stderr: apply.stderr.slice(-2000) }).toMatchObject({ status: 0 });
    expect(JSON.parse(apply.stdout)).toMatchObject({ schema: "ocx.update.result/1", applied: true, healthy: true, fromVersion: "2.0.0", toVersion: "2.1.0", installer: "npm" });
    expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.1.0");
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    // The view resolves the exact version and the shallow install uses the pinned stage lockfile directly (no npm pack).
    expect(calls.some(args => args[0] === "view" && args.includes("dist.tarball") && args.includes("@bitkyc08/opencodex@2.1.0"))).toBe(true);
    expect(calls.some(args => args[0] === "pack")).toBe(false);
    expect(calls.find(args => args[0] === "install")).toEqual(expect.arrayContaining(["--install-strategy=shallow", "--package-lock", "--ignore-scripts", "--no-strict-allow-scripts"]));
    expect(calls.find(args => args[0] === "rebuild")).toEqual(expect.arrayContaining(["rebuild", "bun", "--no-ignore-scripts", "--no-strict-allow-scripts"]));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120000);
