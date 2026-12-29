// The startup selector in the three service definitions.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { buildServiceShellCommand } from "../../src/service/definition";
import { buildPlist, launchdJobMatchesPlist, launchdListenPort } from "../../src/service/launchd";
import { selectorNodePath, selectorPackageRoot } from "../../src/service/selector-runtime";
import { publishServiceSelector, serviceSelector, withStartupSelector, type ServiceSelector } from "../../src/service/startup-selector";
import { parseServiceInstallState, readServiceInstallState, writeServiceInstallState } from "../../src/service/state";
import { buildUnit, systemdListenPort } from "../../src/service/systemd";
import { buildWindowsServiceScript } from "../../src/service/windows-taskxml";
import { installSelector } from "../../src/update/selector-install.mjs";
import { repoPath } from "../helpers/repo-root";
import { createSelectorFixture, folderIdentity, writeTree, type SelectorFixture } from "../helpers/update-selector-fixture";

const posix = process.platform !== "win32";
let fx: SelectorFixture;
let previousHome: string | undefined;
beforeEach(() => {
  fx = createSelectorFixture();
  previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = fx.home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  fx.cleanup();
});
const selector = (): ServiceSelector => ({ home: fx.home, root: fx.live, installedBun: join(fx.live, "node_modules", "bun", "bin", "bun.exe") });
const source = readFileSync(repoPath("src/update/selector.mjs"), "utf8");

describe("which installation gets one", () => {
  test("npm only, because only its updates keep a previous version beside the package", () => {
    const npm = "/usr/lib/node_modules/@bitkyc08/opencodex";
    expect(selectorPackageRoot(npm + "/src/cli/index.ts")).toBe(npm);
    // A backslash is an ordinary letter of a folder name outside Windows.
    expect(selectorPackageRoot("/opt/ocx\\prefix/lib/node_modules/@bitkyc08/opencodex/src/cli/index.ts")).toBe("/opt/ocx\\prefix/lib/node_modules/@bitkyc08/opencodex");
    expect(selectorPackageRoot("C:/npm/node_modules/@bitkyc08/opencodex/src/cli/index.ts")).toBe("C:\\npm\\node_modules\\@bitkyc08\\opencodex");
    // Windows would ask the network for that server, and its answer decides the result.
    if (posix) expect(selectorPackageRoot("\\\\server\\share\\node_modules\\@bitkyc08\\opencodex\\src\\cli\\index.ts")).toBe("\\\\server\\share\\node_modules\\@bitkyc08\\opencodex");
    expect(selectorPackageRoot("C:\\npm\\node_modules\\@bitkyc08\\opencodex\\src\\cli\\index.ts")).toBe("C:\\npm\\node_modules\\@bitkyc08\\opencodex");
    for (const cli of [null, "/work/opencodex/src/cli/index.ts", "/home/a/.bun/install/global/node_modules/@bitkyc08/opencodex/src/cli/index.ts",
      "/home/a/.local/share/pnpm/global/5/node_modules/.pnpm/x/node_modules/@bitkyc08/opencodex/src/cli/index.ts"]) {
      expect([cli, selectorPackageRoot(cli)]).toEqual([cli, null]);
      expect(serviceSelector({ bun: "/bun", cli })).toBeNull();
    }
    expect(serviceSelector({ bun: "/bun", cli: join(fx.live, "src", "cli", "index.ts") })).toMatchObject({ home: fx.home, root: fx.live, installedBun: "/bun" });
  });

  test.skipIf(posix)("a short Windows name is recorded as the long one, which is still known when the folder is missing", () => {
    const short = spawnSync("cmd.exe", ["/d", "/s", "/c", '"for %I in ("' + fx.live + '") do @echo %~sI"'], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
    if (short === fx.live) return console.warn("NOT TESTED: this volume has no short names");
    expect(serviceSelector({ bun: "/bun", cli: join(short, "src", "cli", "index.ts") })).toMatchObject({ root: fx.live });
  });

  test("the recorded Node wins over the PATH of whoever repairs the service, as long as it is there", () => {
    const name = posix ? "node" : "node.exe";
    const program = (folder: string) => {
      const path = join(fx.base, folder, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\n");
      chmodSync(path, 0o755);
      return path;
    };
    const first = program("first"), second = program("second");
    const path = ["relative", join(fx.base, "missing"), dirname(second), dirname(first)].join(delimiter);
    expect(selectorNodePath(undefined, path)).toBe(second);
    expect(selectorNodePath(first, path)).toBe(first);
    rmSync(first);
    expect(selectorNodePath(first, path)).toBe(second);
    expect(selectorNodePath("node", "")).toBeUndefined();
  });

  test("the recorded Node belongs to a valid install state", () => {
    const state = { version: 2, codexHome: "/c", opencodexHome: "/o", backend: "scheduler" };
    expect(parseServiceInstallState({ ...state, selectorNodePath: "/n/node" })).toMatchObject({ selectorNodePath: "/n/node" });
    expect(parseServiceInstallState({ ...state, selectorNodePath: "" })).toBeNull();
  });

  test("the install state keeps the port of the definition, and every definition names it to the selector", () => {
    const previous = process.env.OCX_BAKE_PORT;
    process.env.OCX_BAKE_PORT = "4321";
    try {
      writeServiceInstallState("scheduler", null);
      expect(readServiceInstallState()).toMatchObject({ listenPort: 4321 });
      const entry = { bun: "C:\\ocx\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\ocx\\src\\cli\\index.ts" } as const;
      const definitions = [buildWindowsServiceScript(entry, 4321, [], { selector: selector() }), ...(posix ? [buildUnit([], { launcher: null, selector: selector() }), buildPlist([], { selector: selector() })] : [])];
      for (const text of definitions) expect(text.match(/selector\.mjs[^\n]* start --home [^\n]*? --port 4321[ \n]/)).not.toBeNull();
    } finally { if (previous === undefined) delete process.env.OCX_BAKE_PORT; else process.env.OCX_BAKE_PORT = previous; }
    const state = { version: 2, codexHome: "/c", opencodexHome: "/o", backend: "scheduler" };
    for (const [listenPort, valid] of [[1, true], [65_535, true], [0, false], [65_536, false], ["10100", false]] as const) {
      expect([listenPort, parseServiceInstallState({ ...state, listenPort }) !== null]).toEqual([listenPort, valid]);
    }
  });
});

describe("the copy in the home", () => {
  const copy = () => join(fx.update, "selector.mjs");
  test("is private, replaced as a whole and left alone when nothing changed", () => {
    expect(installSelector({ home: fx.home })).toBe(copy());
    expect(readFileSync(copy(), "utf8")).toBe(source);
    if (posix) expect(statSync(copy()).mode & 0o777).toBe(0o600);
    const { ino } = statSync(copy());
    installSelector({ home: fx.home });
    expect(statSync(copy()).ino).toBe(ino);
    writeFileSync(copy(), "older");
    publishServiceSelector(selector());
    expect(readFileSync(copy(), "utf8")).toBe(source);
    expect(readdirSync(fx.update)).toEqual(["selector.mjs"]);
  });

  test("a failure is reported and keeps the copy that is there", () => {
    installSelector({ home: fx.home });
    const empty = join(fx.base, "empty.mjs");
    writeFileSync(empty, "");
    expect(() => installSelector({ home: fx.home, source: empty })).toThrow("empty");
    expect(readFileSync(copy(), "utf8")).toBe(source);
    rmSync(fx.update, { recursive: true });
    mkdirSync(join(fx.base, "elsewhere"));
    symlinkSync(join(fx.base, "elsewhere"), fx.update, posix ? "dir" : "junction");
    const warn = console.warn, warnings: string[] = [];
    console.warn = (text: string) => { warnings.push(text); };
    try {
      publishServiceSelector(selector());
      publishServiceSelector(null);
    } finally { console.warn = warn; }
    expect(warnings).toHaveLength(1);
    expect(readdirSync(join(fx.base, "elsewhere"))).toEqual([]);
  });
});

describe("the definitions", () => {
  const decode = (text: string) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

  test.skipIf(!posix)("launchd: the previous launch line is still in the loaded one, and an older job is recognized", () => {
    const homes = { codexHome: "/c", opencodexHome: fx.home };
    const command = (plist: string) => decode(/<string>-lc<\/string>\s*<string>([\s\S]*?)<\/string>/.exec(plist)![1]!);
    const before = buildPlist([], { homes, selector: null }), after = buildPlist([], { homes, selector: selector() });
    expect(command(after)).not.toBe(command(before));
    expect(command(after).endsWith("; " + command(before))).toBe(true);
    // Nothing but this one string changed.
    expect(decode(after).replace(command(after), command(before))).toBe(decode(before));
    for (const loaded of [before, after]) {
      const run = () => ({ ok: true, stdout: command(loaded), stderr: "", status: 0 });
      expect(launchdJobMatchesPlist(command(before), { run })).toEqual({ loaded: true, matchesPlist: true });
    }
    expect(launchdListenPort({ readPlist: () => after })).toBe(launchdListenPort({ readPlist: () => before }));
    expect(command(after)).not.toContain("--act-on-start-failures");
  });

  test.skipIf(!posix)("systemd: only ExecStart changes, and the port is still read from it", () => {
    const lines = (unit: string) => unit.split("\n");
    for (const launcher of [null, "/usr/local/bin/ocx"]) {
      const before = buildUnit([], { launcher, selector: null }), after = buildUnit([], { launcher, selector: selector() });
      expect(lines(after).filter((line, index) => line !== lines(before)[index]).map(line => line.slice(0, 10))).toEqual(["ExecStart="]);
      const exec = (unit: string) => lines(unit).find(line => line.startsWith("ExecStart="))!.replace('ExecStart="/bin/sh" -lc "', "");
      expect(exec(after).endsWith("; " + exec(before))).toBe(true);
      expect(systemdListenPort({ readUnit: () => after })).toBe(systemdListenPort({ readUnit: () => before }));
      expect(after).not.toContain("--act-on-start-failures");
      expect(after.includes(" --launcher '/usr/local/bin/ocx'")).toBe(launcher !== null);
    }
  });

  test.skipIf(!posix)("a folder name with a tab or a line break is as good as in v2.100.38", () => {
    const odd: ServiceSelector = { home: "/h\to\nme", root: "/p\t\n/node_modules/@bitkyc08/opencodex", installedBun: "/p\t\n/bun", nodePath: "/n\t\n/node" };
    for (const text of [buildUnit([], { launcher: "/l\t\n/ocx", selector: odd }), buildPlist([], { selector: odd })]) {
      expect(text).toContain("selector.mjs");
      // Nothing breaks the one line that holds the command.
      expect(text.split("\n").filter(line => line.includes("selector.mjs")).every(line => line.includes("start --port "))).toBe(true);
    }
  });

  test.skipIf(!posix)("a path that a plist cannot hold never keeps a service from being installed", () => {
    for (const odd of ["\x01", "\x1f", "\ufffe"]) {
      const node = join(fx.base, "odd" + odd + "node"), good = join(fx.base, "bin", "node");
      // macOS creates no file with U+FFFE in its name, so there the path only has to be refused.
      const files = process.platform === "darwin" && odd === "\ufffe" ? [good] : [node, good];
      for (const path of files) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "#!/bin/sh\n"); chmodSync(path, 0o755); }
      expect(selectorNodePath(node, "")).toBeUndefined();
      expect(selectorNodePath(node, dirname(good))).toBe(good);
      const cli = "/p" + odd + "/node_modules/@bitkyc08/opencodex/src/cli/index.ts";
      expect([serviceSelector({ bun: "/bun", cli }), serviceSelector({ bun: "/b" + odd, cli: join(fx.live, "src", "cli", "index.ts") })]).toEqual([null, null]);
    }
    // As recorded by an earlier installation.
    const recorded = join(fx.base, "old\x01node");
    writeFileSync(recorded, "#!/bin/sh\n");
    chmodSync(recorded, 0o755);
    writeServiceInstallState("scheduler", null);
    const file = join(fx.home, "service-state.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), selectorNodePath: recorded }));
    const selected = serviceSelector({ bun: "/bun", cli: join(fx.live, "src", "cli", "index.ts") });
    expect(selected?.nodePath).not.toBe(recorded);
    expect(buildPlist([], { selector: selected })).toContain("selector.mjs");
  });

  test("a source checkout keeps the definitions it had", () => {
    if (posix) {
      expect(buildUnit([], { launcher: null })).toBe(buildUnit([], { launcher: null, selector: null }));
      expect(buildPlist([])).toBe(buildPlist([], { selector: null }));
    }
    const entry = { bun: "C:\\ocx\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\ocx\\src\\cli\\index.ts" } as const;
    expect(buildWindowsServiceScript(entry, 10100, [])).toBe(buildWindowsServiceScript(entry, 10100, [], { selector: null }));
  });
});

describe.skipIf(!posix)("a service start on Linux and macOS", () => {
  const token = "fixture-service-value";
  /** The restored version notes what it was started with. */
  const begin = () => {
    installSelector({ home: fx.home });
    rmSync(fx.live, { recursive: true });
    rmSync(fx.previous, { recursive: true });
    writeTree(fx.previous, "1.0.0");
    const bun = join(fx.previous, "node_modules", "bun", "bin", "bun.exe");
    rmSync(bun);
    symlinkSync(process.execPath, bun);
    writeFileSync(join(fx.previous, "src", "cli", "index.ts"), 'console.log("served " + process.env.OPENCODEX_API_AUTH_TOKEN + " " + process.argv.slice(2).join(" "));');
    fx.writeJournal({ from: { ...fx.from, identity: folderIdentity(fx.previous) } });
    writeFileSync(join(fx.home, "token"), token);
  };
  const start = () => {
    const { installedBun } = selector();
    const launch = buildServiceShellCommand(installedBun, join(fx.live, "src", "cli", "index.ts"), 10100, join(fx.home, "token"));
    const log = join(fx.home, "service.log");
    const result = spawnSync("/bin/sh", ["-c", withStartupSelector(launch, selector(), { log })], { cwd: fx.base, encoding: "utf8", timeout: 50_000, env: { ...process.env, OPENCODEX_API_AUTH_TOKEN: undefined } });
    return { status: result.status, stdout: result.stdout, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };

  test("an empty installation folder is filled before the unchanged launch line runs", () => {
    begin();
    expect(start()).toEqual({ status: 0, stdout: "served " + token + " start --port 10100\n", log: expect.stringContaining("1.0.0 is back in place") });
    expect(fx.version()).toBe("1.0.0");
  }, 60_000);

  test("without evidence nothing is started and the service manager sees a failure", () => {
    begin();
    fx.writeJournal({ ...fx.readJournal(), phase: "swapped" });
    expect(start()).toMatchObject({ status: 75, stdout: "", log: expect.stringContaining("Folders kept: ") });
    expect(fx.version()).toBeNull();
  }, 60_000);

  test("no program that may run the selector sees a credential of the service", () => {
    begin();
    const node = join(fx.base, "recorded-node"), seen = join(fx.base, "seen");
    writeFileSync(node, "#!/bin/sh\nenv > '" + seen + "'\nexit 1\n");
    chmodSync(node, 0o755);
    rmSync(fx.previous, { recursive: true });
    const line = withStartupSelector("printenv HTTPS_PROXY; printenv OPENCODEX_API_AUTH_TOKEN", { ...selector(), nodePath: node });
    const secrets = { HTTP_PROXY: "http://u:fixture-secret@127.0.0.1:9", HTTPS_PROXY: "http://u:fixture-secret@127.0.0.1:9", ALL_PROXY: "fixture-secret", OPENCODEX_API_AUTH_TOKEN: "fixture-secret",
      http_proxy: "http://u:fixture-secret@127.0.0.1:9", https_proxy: "http://u:fixture-secret@127.0.0.1:9", all_proxy: "fixture-secret" };
    const result = spawnSync("/bin/sh", ["-c", line], { cwd: fx.base, encoding: "utf8", env: { ...process.env, ...secrets } });
    // The launch line still has them.
    expect(result.stdout).toBe(secrets.HTTPS_PROXY + "\nfixture-secret\n");
    expect(readFileSync(seen, "utf8")).toContain("OCX_START_ID=");
    expect(readFileSync(seen, "utf8")).not.toContain("fixture-secret");
  }, 60_000);

  test("a log that cannot be written does not stop the service", () => {
    begin();
    renameSync(fx.previous, fx.live);
    mkdirSync(join(fx.home, "service.log"));
    const { installedBun } = selector();
    const launch = buildServiceShellCommand(installedBun, join(fx.live, "src", "cli", "index.ts"), 10100, join(fx.home, "token"));
    const result = spawnSync("/bin/sh", ["-c", withStartupSelector(launch, selector(), { log: join(fx.home, "service.log") })], { encoding: "utf8", timeout: 50_000 });
    expect([result.status, result.stdout]).toEqual([0, "served " + token + " start --port 10100\n"]);
  }, 60_000);
});
