import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import {
  captureFixtureHome, FIXTURE_HOMES_ROOT, makeParents, PINNED_RELEASES, publishFixture, releaseEnvironment, removePaths, restorablePins,
  SHUTDOWN_MESSAGE, SHUTDOWN_SHIM, type CreatedPaths,
} from "../../scripts/capture-fixture-home";
import {
  currentHostFacts, FixtureCaptureRefusal, homeFromPasswd, isSameOrInside, LIVE_PROXY_PORT, parseCaptureArguments, profileFromLocalAppData,
  recordedAccountHome, resolveCaptureTarget, resolveOutputDirectory, type HostFacts,
} from "../../scripts/lib/fixture-home-guard";
import {
  describeTree, findFixtureLeaks, findUserPaths, FIXTURE_VARIANTS, neutralizeHostIdentity, readManifest, verifyFixture, verifyReleaseHomes,
} from "../../scripts/lib/fixture-home-manifest";
import { INIT_PID_NAMESPACE_SCOPE } from "../../src/lib/process-holder.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { restoreReleaseHome } from "../helpers/release-home";
import { fixturePath, helperPath, repoPath, repoRoot } from "../helpers/repo-root";

setDefaultTimeout(30_000);

const VERSION = "2.100.38";
const RELEASE = PINNED_RELEASES[VERSION]!;
const STORED = fixturePath("homes", `v${VERSION}`);
const PLATFORMS = readdirSync(STORED).sort();
const LINUX = join(STORED, "linux-x64");

const temporary: string[] = [];
function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), "ocx-release-home-test-"));
  temporary.push(path);
  return path;
}
afterEach(() => { for (const path of temporary.splice(0)) removeTreeWithRetry(path); });

/**
 * The account's home as another program reports it, so that one mistake cannot satisfy both sides.
 * Windows: the registry, because .NET folder lookups can follow USERPROFILE. Undefined when this
 * system has no such program or no record of the account.
 */
function homeFromAnotherProgram(): string | undefined {
  if (process.platform === "win32") {
    const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
    const sid = /S-1-[\d-]+/.exec(Bun.spawnSync([join(system, "whoami.exe"), "/user", "/fo", "csv", "/nh"]).stdout.toString())?.[0];
    if (sid === undefined) throw new Error("whoami reported no SID");
    const key = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\${sid}`;
    return /ProfileImagePath\s+REG_\w+\s+(\S.*)/.exec(Bun.spawnSync([join(system, "reg.exe"), "query", key, "/v", "ProfileImagePath"]).stdout.toString())?.[1]?.trim();
  }
  const getent = process.platform === "linux" ? Bun.which("getent") : null;
  if (getent === null) return undefined;
  return Bun.spawnSync([getent, "passwd", String(userInfo().uid)]).stdout.toString().trim().split(":")[5];
}

function copyOfFixture(): string {
  const copy = join(temporaryDirectory(), "fixture");
  cpSync(LINUX, copy, { recursive: true });
  return copy;
}

function posixHost(overrides: Partial<HostFacts> = {}): HostFacts {
  return { platform: "linux", env: {}, homes: ["/home/someone"], tempDirectory: "/tmp", hostname: "host", realpath: path => path, isLink: () => false, ...overrides };
}

function refusalCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof FixtureCaptureRefusal) return error.code;
    throw error;
  }
  return "allowed";
}

function refusalOf(argv: readonly string[], host: HostFacts = posixHost()): string {
  return refusalCode(() => resolveCaptureTarget(parseCaptureArguments(["--version", VERSION, ...argv]), host));
}

describe("stored release homes", () => {
  test("every platform copy matches its manifest and the pinned release", () => {
    expect(FIXTURE_HOMES_ROOT).toBe(fixturePath("homes"));
    expect(PLATFORMS).toContain("linux-x64");
    expect(verifyReleaseHomes(FIXTURE_HOMES_ROOT, RELEASE)).toEqual([]);
    for (const platform of PLATFORMS) expect(readManifest(join(STORED, platform)).captured.port).not.toBe(LIVE_PROXY_PORT);
  });

  test("a stray entry at any level above the captured files fails verification", () => {
    const homes = temporaryDirectory();
    const release = join(homes, `v${VERSION}`);
    cpSync(LINUX, join(release, "linux-x64"), { recursive: true });
    mkdirSync(join(homes, "v9.9.9-other"));
    expect(verifyReleaseHomes(homes, RELEASE)).toEqual([]);
    const strays = [join(homes, "loose.txt"), join(release, "notes.md"), join(release, "linux-x64", ".gitattributes")];
    for (const path of strays) writeFileSync(path, "");
    expect(verifyReleaseHomes(homes, RELEASE).sort()).toEqual([
      "linux-x64: unlisted entry: .gitattributes",
      "unexpected entry beside the platforms: notes.md",
      "unexpected entry beside the releases: loose.txt",
    ]);
    for (const path of strays) rmSync(path);
    renameSync(join(release, "linux-x64"), join(release, "win32-x64"));
    expect(verifyReleaseHomes(homes, RELEASE)).toEqual(["win32-x64: the manifest names linux-x64"]);
    rmSync(join(release, "win32-x64"), { recursive: true });
    expect(verifyReleaseHomes(homes, RELEASE)).toEqual([`v${VERSION}: no platform copy`]);
  });

  test("a changed, missing, added or relabelled file fails verification", () => {
    const changed = copyOfFixture();
    appendFileSync(join(changed, "clean", "usage.jsonl"), "\n");
    expect(verifyFixture(changed, RELEASE)).toEqual(["clean/usage.jsonl: content changed"]);

    const sameSize = copyOfFixture();
    const ledger = join(sameSize, "clean", "usage.jsonl");
    const bytes = readFileSync(ledger);
    bytes[10] = bytes[10]! ^ 1;
    writeFileSync(ledger, bytes);
    expect(verifyFixture(sameSize, RELEASE)).toEqual(["clean/usage.jsonl: content changed"]);

    const missing = copyOfFixture();
    rmSync(join(missing, "interrupted", "ocx.pid"));
    expect(verifyFixture(missing, RELEASE)).toEqual(["interrupted/ocx.pid: missing"]);

    const added = copyOfFixture();
    writeFileSync(join(added, "clean", "extra.json"), "{}");
    writeFileSync(join(added, "notes.txt"), "");
    expect(verifyFixture(added, RELEASE)).toEqual(["unlisted entry: notes.txt", "clean/extra.json: not in the manifest"]);

    const relabelled = copyOfFixture();
    const manifest = readManifest(relabelled);
    writeFileSync(join(relabelled, "manifest.json"), JSON.stringify({
      ...manifest, version: "2.100.39", syntheticOnly: false, bunVersion: "1.4.0", captured: null,
      source: { ...manifest.source, gitCommit: "0".repeat(40) }, variants: { ...manifest.variants, torn: manifest.variants.clean },
    }));
    expect(verifyFixture(relabelled, RELEASE)).toEqual([
      "manifest version is 2.100.39, expected 2.100.38",
      "source.gitCommit does not match the pinned release",
      "the manifest does not carry the synthetic-only marker",
      "bunVersion does not match the pinned release",
      "the manifest does not record the captured home and ports",
      "unknown variant: torn",
    ]);
  });

  test("git stores the captured bytes without line-ending conversion", () => {
    const paths = PLATFORMS.flatMap(platform => FIXTURE_VARIANTS.flatMap(variant =>
      readManifest(join(STORED, platform)).variants[variant].files.map(file => `tests/fixtures/homes/v${VERSION}/${platform}/${variant}/${file.path}`)));
    const result = Bun.spawnSync(["git", "check-attr", "--stdin", "text"], { cwd: repoRoot(), stdin: Buffer.from(`${paths.join("\n")}\n`) });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual(paths.map(path => `${path}: text: unset`));
  });

  test("no captured file holds personal data, and every credential is made up", () => {
    for (const platform of PLATFORMS) {
      const root = join(STORED, platform);
      expect(findFixtureLeaks(root)).toEqual([]);
      expect(findUserPaths(root, readManifest(root).captured.userHome)).toEqual([]);
      for (const variant of FIXTURE_VARIANTS) {
        const read = (name: string) => readFileSync(join(root, variant, name), "utf8");
        expect(read("admin-api-token").trim()).toMatch(/^ocx_admin_synthetic-fixture-admin-token0+$/);
        const credentials: string[] = [];
        const collect = (value: unknown, key = ""): void => {
          if (value && typeof value === "object") for (const [name, child] of Object.entries(value)) collect(child, name);
          else if (typeof value === "string" && /^(?:access|refresh|accessToken|refreshToken|apiKey|key|chatgptAccountId|accountId)$/.test(key)) credentials.push(value);
          else if (typeof value === "string" && key === "email") expect(value).toEndWith("@example.com");
        };
        for (const name of ["config.json", "auth.json", "codex-accounts.json"]) collect(JSON.parse(read(name)));
        expect(credentials.length).toBeGreaterThanOrEqual(16);
        expect(credentials.filter(value => !value.startsWith("synthetic-"))).toEqual([]);
      }
    }
  });

  test("no captured file identifies the capturing machine", () => {
    const runtime = JSON.parse(readFileSync(join(LINUX, "interrupted", "runtime-port.json"), "utf8"));
    expect(runtime.startTime).toMatch(/^linux:00000000-0000-4000-8000-000000000000:1+$/);
    expect(runtime.ownerScope).toEqual(Object.fromEntries(["host", "boot", "network", "pidNamespace"].map(name =>
      [name, createHash("sha256").update(`ocx-fixture-home:${name}`).digest("hex").slice(0, 32)])));
    const watched = FIXTURE_VARIANTS.flatMap(variant =>
      [...readFileSync(join(LINUX, variant, "local-credentials.json"), "utf8").matchAll(/:(\d+):(\d+):\d+:\d{16,}:\d{16,}/g)]);
    expect(watched.length).toBeGreaterThan(0);
    for (const [, device, inode] of watched) expect(`${device}${inode}`).toMatch(/^1+$/);
    expect(readManifest(LINUX).neutralized).toEqual([
      "local-credentials.json#coverage.vector",
      ...["boot", "host", "network", "pidNamespace"].map(name => `runtime-port.json#ownerScope.${name}`),
      "runtime-port.json#startTime",
    ]);
  });

  test("the homes carry the state an update test needs", () => {
    const files = (variant: string) => describeTree(join(LINUX, variant)).files.map(file => file.path);
    const written = [
      "auth.json", "codex-accounts.json", "codex-affinity.sqlite", "config-mutation.sqlite", "config.json",
      "responses-state.json", "serving-runtimes.json", "spend-ledger.jsonl", "usage.jsonl",
    ];
    expect(files("clean")).toEqual(expect.arrayContaining(written));
    expect(files("interrupted")).toEqual(expect.arrayContaining([...written, "ocx.pid", "runtime-port.json", "spend-ledger-owner.sqlite-journal"]));
    for (const name of ["ocx.pid", "runtime-port.json", "spend-ledger-owner.sqlite-journal"]) expect(files("clean")).not.toContain(name);

    for (const variant of FIXTURE_VARIANTS) {
      const config = JSON.parse(readFileSync(join(LINUX, variant, "config.json"), "utf8"));
      expect(config.xFutureTopLevel).toEqual({ schema: 99, note: "A later release wrote this block.", nested: { keep: [true, null, "text"] } });
      expect(config.xFutureScalar).toBe("keep-me");
      expect(config.providers["fixture-chat"].xFutureProviderField).toEqual({ mode: "unknown-to-this-release", levels: [1, 2, 3] });
      // Written by the release through its management API, so the unknown keys survived a real save.
      expect(config.combos["fixture-combo"].targets).toHaveLength(2);
      const served = JSON.parse(readFileSync(join(LINUX, variant, "serving-runtimes.json"), "utf8"));
      expect(served.runtimes.map((row: { version: string }) => row.version)).toEqual([VERSION]);
    }
  });

  test("this build keeps the timed records of a restored home and expires those of a plain copy", () => {
    const root = temporaryDirectory();
    // Far enough away that every limit has passed for the captured times.
    const now = Date.UTC(2031, 0, 1);
    const open = (home: string) => {
      const child = Bun.spawnSync([process.execPath, helperPath("release-home-open-child.ts")], {
        cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: home, FIXTURE_NOW: String(now) },
      });
      expect({ exitCode: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
      return JSON.parse(child.stdout.toString());
    };
    const restored = (variant: "clean" | "interrupted") => {
      const home = join(root, variant);
      restoreReleaseHome(LINUX, variant, home, now);
      return open(home);
    };
    // Each store was really written: a new spend record exists, and the pin store closed cleanly.
    const written = { closedCleanly: 1, spendWritten: true, damaged: false };
    expect(restored("clean")).toEqual({ ...written, pins: [expect.stringMatching(/^fixture-pool-[ab]$/)], storedPins: 1, droppedScopes: 0 });
    // The release and this build discard pins after a kill, whatever their age. The file had one row
    // and no clean mark, so both values below are changes that this build made.
    expect(restored("interrupted")).toEqual({ ...written, pins: [], storedPins: 0, droppedScopes: 0 });

    const plain = join(root, "plain");
    cpSync(join(LINUX, "clean"), plain, { recursive: true });
    const expired = open(plain);
    expect(expired).toMatchObject({ ...written, pins: [], storedPins: 0 });
    expect(expired.droppedScopes).toBeGreaterThan(0);
  });

  test("a restored home has current records, the captured modes and nothing else changed", () => {
    const home = join(temporaryDirectory(), "home");
    const now = Date.UTC(2031, 0, 1);
    // A plain copy has lost its pin by then.
    expect(restorablePins(join(LINUX, "clean"), now)).toBe(0);
    restoreReleaseHome(LINUX, "clean", home, now);
    expect(restorablePins(home, now)).toBe(1);
    const timesOf = (root: string): number[] => {
      const { states } = JSON.parse(readFileSync(join(root, "responses-state.json"), "utf8")) as { states: Array<[string, { createdAt: number }]> };
      const spend = readFileSync(join(root, "spend-ledger.jsonl"), "utf8").trim().split("\n").map(line => (JSON.parse(line) as { at: number }).at);
      const database = new Database(join(root, "codex-affinity.sqlite"), { readonly: true });
      try {
        const pins = database.query("SELECT created_at, last_used_at FROM threads").all() as Array<{ created_at: number; last_used_at: number }>;
        expect([states.length, spend.length, pins.length].every(count => count > 0)).toBe(true);
        return [...states.map(([, state]) => state.createdAt), ...spend, ...pins.flatMap(pin => [pin.created_at, pin.last_used_at])];
      } finally {
        database.close(true);
      }
    };
    const before = timesOf(join(LINUX, "clean"));
    const after = timesOf(home);
    expect(Math.max(...after)).toBe(now - 1_000);
    // One shift for every store, so records keep their order and distance across files.
    expect(new Set(after.map((time, index) => time - before[index]!)).size).toBe(1);
    const listed = readManifest(LINUX).variants.clean;
    const actual = describeTree(home);
    expect(actual.files.map(file => file.path)).toEqual(listed.files.map(file => file.path));
    expect(actual.emptyDirectories).toEqual(listed.emptyDirectories);
    if (process.platform !== "win32") expect(actual.files.map(file => file.mode)).toEqual(listed.files.map(file => file.mode));
    const changed = actual.files.filter((file, index) => file.sha256 !== listed.files[index]!.sha256).map(file => file.path);
    expect(changed).toEqual(["codex-affinity.sqlite", "responses-state.json", "spend-ledger.jsonl"]);
    expect(() => restoreReleaseHome(LINUX, "clean", home)).toThrow("already exists");
  });

  test("the captured databases open and pass SQLite's integrity check", () => {
    const copy = copyOfFixture();
    for (const variant of FIXTURE_VARIANTS) {
      const databases = describeTree(join(copy, variant)).files.filter(file => file.path.endsWith(".sqlite") && file.size > 0);
      expect(databases.length).toBeGreaterThanOrEqual(3);
      for (const file of databases) {
        const database = new Database(join(copy, variant, file.path));
        try {
          expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        } finally {
          database.close(true);
        }
      }
    }
  });
});

describe("capture refusals", () => {
  let runs: Array<{ name: string; argv: string[]; code: string; status: number | null; stderr: string; written: string[] }> = [];

  beforeAll(() => {
    // The child sees this directory as the user's home, with live-looking state in it.
    const root = mkdtempSync(join(tmpdir(), "ocx-release-home-cli-"));
    try {
      const home = join(root, "user");
      const temp = join(root, "temp");
      mkdirSync(join(home, ".opencodex"), { recursive: true });
      mkdirSync(temp);
      symlinkSync(join(home, ".opencodex"), join(temp, "link"), "junction");
      const cases: Array<[string, string[], string]> = [
        ["no home chosen", [], "home-required"],
        ["real state directory", ["--home", join(home, ".opencodex")], "real-home"],
        ["below the real state directory", ["--home", join(home, ".opencodex", "new")], "real-home"],
        ["link to the real state directory", ["--home", join(temp, "link", "new")], "real-home"],
        ["real user home", ["--home", home], "real-home"],
        ["live port", ["--temp-home", "--port", String(LIVE_PROXY_PORT)], "live-port"],
        ["live port, inline", ["--temp-home", `--port=${LIVE_PROXY_PORT}`], "live-port"],
      ];
      runs = cases.map(([name, argv, code]) => {
        const child = Bun.spawnSync([process.execPath, repoPath("scripts", "capture-fixture-home.ts"), "--version", VERSION, ...argv], {
          cwd: root,
          env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp, OPENCODEX_HOME: "", CODEX_HOME: "", CLAUDE_CONFIG_DIR: "",
            // The real home then comes from the operating system alone, as the expected code below assumes.
            OCX_REAL_HOME: "", HOMEDRIVE: "", HOMEPATH: "" },
        });
        rmSync(join(temp, "link"), { recursive: false, force: true });
        const tree = describeTree(root);
        symlinkSync(join(home, ".opencodex"), join(temp, "link"), "junction");
        return { name, argv, code, status: child.exitCode, stderr: child.stderr.toString(), written: [...tree.files.map(file => file.path), ...tree.emptyDirectories] };
      });
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("the command exits non-zero and writes nothing for the real home or port 10100", () => {
    // The port is refused while parsing. After that, macOS is refused as a platform, and Windows on
    // ARM because its profile lookup is unavailable.
    const other = process.platform === "darwin" ? "platform" : process.platform === "win32" && process.arch !== "x64" ? "home-unknown" : undefined;
    // The Windows temporary directory is inside the profile. That is refused before links are resolved.
    const recorded = other === undefined ? recordedAccountHome() : undefined;
    const tempInHome = recorded !== undefined && isSameOrInside(resolve(tmpdir()), resolve(recorded), process.platform);
    const expectedCode = (run: { name: string; code: string }) => run.code === "live-port" ? run.code
      : other ?? (tempInHome && run.name === "link to the real state directory" ? "temp-in-home" : run.code);
    expect(runs).toHaveLength(7);
    for (const run of runs) {
      expect({ name: run.name, status: run.status }).toEqual({ name: run.name, status: 2 });
      expect(run.stderr).toStartWith(`Refused (${expectedCode(run)}): `);
      expect(run.written).toEqual(["temp", "user/.opencodex"]);
    }
  });

  test("the capture function itself refuses before creating its temporary root", async () => {
    const tempRoot = join(temporaryDirectory(), "not-created");
    const base = { version: VERSION, tempHome: true, tempRoot, port: 0, replace: false, keepWork: false };
    // Pretend to be Linux so the same cases run on every host.
    const host = posixHost({ homes: ["/home/someone"], tempDirectory: tempRoot });
    await expect(captureFixtureHome({ ...base, port: LIVE_PROXY_PORT }, host)).rejects.toMatchObject({ code: "live-port" });
    await expect(captureFixtureHome({ ...base, tempHome: false }, host)).rejects.toMatchObject({ code: "home-required" });
    await expect(captureFixtureHome({ ...base, version: "constructor" }, host)).rejects.toMatchObject({ code: "version" });
    expect(() => readdirSync(tempRoot)).toThrow("ENOENT");
  });

  test.skipIf(process.platform !== "linux")("the capture itself applies the output checks before it creates anything", async () => {
    const root = realpathSync.native(temporaryDirectory());
    const home = join(root, "user");
    mkdirSync(join(home, ".opencodex"), { recursive: true });
    symlinkSync(join(home, ".opencodex"), join(root, "link"));
    mkdirSync(join(root, "taken"));
    const host: HostFacts = { ...currentHostFacts(), env: {}, homes: [home] };
    const before = readdirSync(root).sort();
    // The tarball does not exist, so a missing check fails here and never reaches the network.
    const capture = (out: string, replace = false) => captureFixtureHome({
      version: VERSION, tempHome: true, tempRoot: join(root, "not-created"), port: 0, out, tarball: join(root, "absent.tgz"), replace, keepWork: false,
    }, host, { [VERSION]: { ...RELEASE, bun: Bun.version } });
    await expect(capture(join(root, "link", "fixture"))).rejects.toMatchObject({ code: "real-home" });
    await expect(capture(join(root, "taken"))).rejects.toMatchObject({ code: "output-exists" });
    await expect(capture(join(root, "taken"), true)).rejects.toMatchObject({ code: "output-foreign" });
    expect(readdirSync(root).sort()).toEqual(before);
    expect(readdirSync(join(home, ".opencodex"))).toEqual([]);
    // Past the checks, a failure removes the temporary root that the run created.
    await expect(capture(join(root, "free"))).rejects.toThrow("absent.tgz");
    expect(readdirSync(root).sort()).toEqual(before);
  });

  test("the output directory cannot be real state, reached directly or through a link", () => {
    const outputOf = (path: string, host: HostFacts = posixHost(), home?: string) =>
      refusalCode(() => resolveOutputDirectory(path, { tempRoot: "/tmp", port: 0, ...(home === undefined ? {} : { home }) }, host));
    expect(outputOf("/srv/fixtures/new")).toBe("allowed");
    expect(outputOf("/home/someone/repo/tests/fixtures/homes/v1")).toBe("allowed");
    expect(outputOf("/home/someone/.opencodex/fixture")).toBe("real-home");
    expect(outputOf("/home/someone")).toBe("real-home");
    expect(outputOf("fixtures/new")).toBe("relative-path");
    expect(outputOf("/tmp/new-home/fixture", posixHost(), "/tmp/new-home")).toBe("output-in-home");
    const linked = posixHost({ realpath: path => path.replace("/srv/link", "/home/someone/.opencodex") });
    expect(outputOf("/srv/link/fixture", linked)).toBe("real-home");
    const linkedState = posixHost({ env: { OPENCODEX_HOME: "/srv/state" }, realpath: path => path.replace("/srv/state", "/data/state") });
    expect(outputOf("/data/state/fixture", linkedState)).toBe("real-home");
    expect(outputOf("/home/someone/custom/fixture", posixHost({ env: { OPENCODEX_HOME: "~/custom" } }))).toBe("real-home");
    const windows = posixHost({ platform: "win32", homes: ["C:\\Users\\Someone"] });
    expect(outputOf("D:\\fixtures\\new", windows)).toBe("allowed");
    expect(outputOf("c:\\USERS\\someone\\.opencodex\\new", windows)).toBe("real-home");
    const mapped = { ...windows, realpath: (path: string) => path.replace(/^Z:/, "\\\\localhost\\C$") };
    expect(outputOf("Z:\\Users\\Someone\\.opencodex\\new", mapped)).toBe("device-path");
    expect(outputOf("/tmp")).toBe("output-over-temp");
    for (const path of ["\\\\?\\C:\\Users\\Someone\\.opencodex", "\\\\localhost\\C$\\Users\\Someone\\.opencodex", "//server/share/new"]) {
      expect(outputOf(path, windows)).toBe("device-path");
      expect(refusalOf(["--home", path, "--temp-root", "C:\\ocx-fixture"], windows)).toBe("device-path");
    }
  });

  test("a real link is resolved before the output is written", () => {
    const root = temporaryDirectory();
    const home = join(root, "user");
    mkdirSync(join(home, ".opencodex"), { recursive: true });
    symlinkSync(join(home, ".opencodex"), join(root, "link"), "junction");
    const host: HostFacts = {
      ...posixHost({ homes: [home] }), platform: process.platform, realpath: path => realpathSync.native(path),
      isLink: path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
    };
    mkdirSync(join(root, "plain"));
    symlinkSync(join(root, "plain"), join(root, "alias"), "junction");
    expect(resolveOutputDirectory(join(root, "alias", "fixture"), { tempRoot: join(root, "temp"), port: 0 }, host)).toBe(join(realpathSync.native(root), "plain", "fixture"));
    symlinkSync(join(root, "missing"), join(root, "dangling"), "junction");
    expect(refusalCode(() => resolveOutputDirectory(join(root, "dangling", "fixture"), { tempRoot: join(root, "temp"), port: 0 }, host))).toBe("path-unresolved");
    expect(refusalCode(() => resolveOutputDirectory(join(root, "link", "fixture"), { tempRoot: root, port: 0 }, host))).toBe("real-home");
    expect(resolveOutputDirectory(join(root, "new", "fixture"), { tempRoot: root, port: 0 }, host)).toBe(join(realpathSync.native(root), "new", "fixture"));
  });

  test("publishing replaces only a fixture, and only when asked to", () => {
    const staged = copyOfFixture();
    const root = temporaryDirectory();
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep.txt"), "keep");
    expect(refusalCode(() => publishFixture(staged, foreign, false))).toBe("output-exists");
    expect(refusalCode(() => publishFixture(staged, foreign, true))).toBe("output-foreign");
    expect(readdirSync(root)).toEqual(["foreign"]);
    expect(readFileSync(join(foreign, "keep.txt"), "utf8")).toBe("keep");

    const output = join(root, "nested", "fixture");
    publishFixture(staged, output, false);
    writeFileSync(join(output, "stale.txt"), "");
    expect(refusalCode(() => publishFixture(staged, output, false))).toBe("output-exists");
    publishFixture(staged, output, true);
    expect(verifyFixture(output, RELEASE)).toEqual([]);
    expect(readdirSync(join(root, "nested"))).toEqual(["fixture"]);
  });

  test("links, configured state and the parent of a home are refused", () => {
    expect(refusalOf(["--temp-home"])).toBe("allowed");
    expect(refusalOf(["--home", "/tmp/new-home"])).toBe("allowed");
    expect(refusalOf(["--home", "/tmp/a/../../home/someone/.opencodex"])).toBe("real-home");
    expect(refusalOf(["--home", "/home"])).toBe("real-home");
    expect(refusalOf(["--home", "/tmp"])).toBe("not-temporary");
    expect(refusalOf(["--home", "/srv/elsewhere"])).toBe("not-temporary");
    expect(refusalOf(["--home", "relative/home"])).toBe("relative-path");
    expect(refusalOf(["--temp-home", "--home", "/tmp/new-home"])).toBe("home-required");
    expect(refusalOf(["--temp-home", "--temp-root", "/home/someone/.codex/tmp"])).toBe("real-home");
    expect(refusalOf(["--temp-home", "--temp-root", "/home/someone/scratch"])).toBe("temp-in-home");

    const linked = posixHost({ realpath: path => path.replace("/tmp/link", "/home/someone/.opencodex") });
    expect(refusalOf(["--home", "/tmp/link"], linked)).toBe("real-home");
    expect(refusalOf(["--home", "/tmp/link/deeper"], linked)).toBe("real-home");
    const configured = posixHost({ env: { OPENCODEX_HOME: "/tmp/live-state", CODEX_HOME: "~/codex-state" } });
    expect(refusalOf(["--home", "/tmp/live-state"], configured)).toBe("real-home");
    expect(refusalOf(["--temp-home", "--temp-root", "/home/someone/codex-state"], configured)).toBe("real-home");
    const unreadable = posixHost({ realpath: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } });
    expect(refusalOf(["--temp-home"], unreadable)).toBe("path-unresolved");
    const dangling = posixHost({
      realpath: path => { if (path.startsWith("/tmp/dangling")) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return path; },
      isLink: path => path === "/tmp/dangling",
    });
    expect(refusalOf(["--home", "/tmp/dangling"], dangling)).toBe("path-unresolved");
    expect(refusalOf(["--home", "/tmp/dangling/new"], dangling)).toBe("path-unresolved");
    expect(refusalOf(["--temp-home"], posixHost({ homes: [] }))).toBe("home-unknown");
    expect(refusalOf(["--temp-home"], posixHost({ platform: "darwin" }))).toBe("platform");
  });

  test("the account's recorded home is parsed without guessing", () => {
    const passwd = [
      "root:x:0:0:root:/root:/bin/sh", "broken:line", "dev:x:1000:1000:Dev,,,:/home/dev:/bin/bash",
      "alias:x:1000:1000::/srv/alias:/bin/sh", "bad:x:7:7::relative:/bin/sh", "",
    ].join("\n");
    expect(homeFromPasswd(passwd, 1000)).toBe("/home/dev");
    expect(homeFromPasswd(passwd, 0)).toBe("/root");
    expect(homeFromPasswd(passwd, 7)).toBeUndefined();
    expect(homeFromPasswd(passwd, 42)).toBeUndefined();
    expect(profileFromLocalAppData("C:\\Users\\Some One\\AppData\\Local")).toBe("C:\\Users\\Some One");
    for (const path of ["D:\\Relocated\\Cache", "C:\\AppData\\Local", "\\\\server\\home\\AppData\\Local", ""]) {
      expect(() => profileFromLocalAppData(path)).toThrow("unexpected form");
    }
  });

  test.skipIf(process.platform === "win32" && process.arch !== "x64")("the account's own home comes first even when HOME is rewritten", () => {
    const module = JSON.stringify(repoPath("scripts", "lib", "fixture-home-guard.ts"));
    const elsewhere = temporaryDirectory();
    const child = Bun.spawnSync([process.execPath, "-e", `import { currentHostFacts } from ${module}; console.log(currentHostFacts().homes[0]);`], {
      cwd: elsewhere, env: { ...process.env, HOME: elsewhere, USERPROFILE: elsewhere },
    });
    const found = child.stdout.toString().trim();
    expect({ exitCode: child.exitCode, empty: found === "", rewritten: found === elsewhere }).toEqual({ exitCode: 0, empty: false, rewritten: false });
    const recorded = homeFromAnotherProgram();
    if (recorded !== undefined) expect(found.toLowerCase()).toBe(recorded.toLowerCase());
  });

  test("Windows paths compare without case and need a root outside the profile", () => {
    const windows = posixHost({ platform: "win32", homes: ["C:\\Users\\Someone"], tempDirectory: "C:\\Users\\Someone\\AppData\\Local\\Temp" });
    expect(refusalOf(["--home", "c:\\users\\SOMEONE\\.OpenCodex"], windows)).toBe("real-home");
    expect(refusalOf(["--home", "C:/Users/Someone"], windows)).toBe("real-home");
    expect(refusalOf(["--temp-home"], windows)).toBe("temp-in-home");
    expect(refusalOf(["--temp-home", "--temp-root", "C:\\ocx-fixture"], windows)).toBe("allowed");
    expect(refusalOf(["--home", "D:\\new", "--temp-root", "C:\\ocx-fixture"], windows)).toBe("not-temporary");
  });

  test("unclear arguments are refused", () => {
    for (const argv of [["--port", "80"], ["--port", "-1"], ["--port", "1e4"], ["--port", "70000"], ["--port"], ["--homes", "/tmp/x"], ["--port", "0", "--port", "0"], ["extra"]]) {
      expect(() => parseCaptureArguments(["--version", VERSION, ...argv])).toThrow(FixtureCaptureRefusal);
    }
    expect(() => parseCaptureArguments([])).toThrow("--version is required");
  });
});

describe("capture isolation", () => {
  const workspace = { root: "/w", userHome: "/w/home", opencodexHome: "/w/home/.opencodex", temporary: "/w/tmp" };

  test("the shutdown shim raises SIGTERM on request and ends the release when the script is gone", async () => {
    const root = temporaryDirectory();
    writeFileSync(join(root, "shim.mjs"), SHUTDOWN_SHIM);
    writeFileSync(join(root, "release.mjs"), 'process.on("SIGTERM", signal => { console.log("handled " + signal); process.exit(7); }); setInterval(() => {}, 1000); console.log("ready");');
    const start = async () => {
      const child = spawn(process.execPath, ["--preload", join(root, "shim.mjs"), join(root, "release.mjs")], { cwd: root, stdio: ["ignore", "pipe", "inherit", "ipc"] });
      let output = "";
      const exited = new Promise<number | null>(done => { child.once("exit", code => done(code)); });
      const closed = new Promise<void>(done => { child.once("close", () => done()); });
      await new Promise<void>(done => { child.stdout!.on("data", (data: Buffer) => { output += data.toString(); if (output.includes("ready")) done(); }); });
      return { child, exited, closed, output: () => output };
    };
    const asked = await start();
    asked.child.send(SHUTDOWN_MESSAGE);
    expect(await asked.exited).toBe(7);
    await asked.closed;
    expect(asked.output()).toContain("handled SIGTERM");

    const orphaned = await start();
    orphaned.child.disconnect();
    expect(await orphaned.exited).not.toBe(7);
    await orphaned.closed;
    expect(orphaned.output()).not.toContain("handled");
  });

  test("clean-up removes created directories and keeps what others put there", () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, "existing"));
    const created: CreatedPaths = { trees: [], parents: [] };
    makeParents(join(root, "existing", "a", "b"), created);
    makeParents(join(root, "shared", "c"), created);
    created.trees.push(join(root, "existing", "a", "b", "work"));
    mkdirSync(join(root, "existing", "a", "b", "work", "deep"), { recursive: true });
    writeFileSync(join(root, "shared", "foreign.txt"), "keep");
    removePaths(created);
    expect(readdirSync(root).sort()).toEqual(["existing", "shared"]);
    expect(readdirSync(join(root, "existing"))).toEqual([]);
    expect(readdirSync(join(root, "shared"))).toEqual(["foreign.txt"]);
  });

  // Windows ends a process on SIGTERM without running a handler; the shim test covers that case. A
  // temporary directory inside the account's home is refused by design, so nothing would start there.
  const temporaryInHome = () => isSameOrInside(realpathSync.native(tmpdir()), currentHostFacts().homes[0]!, process.platform);
  test.skipIf(process.platform !== "linux" || temporaryInHome())("SIGTERM during a capture ends its child and removes the work directory", async () => {
    const root = temporaryDirectory();
    const name = "@bitkyc08/opencodex";
    for (const directory of ["codex", "oauth"]) mkdirSync(join(root, "package", "src", directory), { recursive: true });
    writeFileSync(join(root, "package", "package.json"), JSON.stringify({ name, version: "0.0.1" }));
    // Loading this store never finishes, which holds the capture at a known step.
    writeFileSync(join(root, "package", "src", "codex", "account-store.ts"),
      'import { writeFileSync } from "node:fs"; writeFileSync(process.env.TMPDIR + "/held", String(process.pid)); setInterval(() => {}, 1000); await new Promise(() => {}); export const saveCodexAccountCredential = () => {};');
    writeFileSync(join(root, "package", "src", "oauth", "store.ts"), "export const saveCredential = async () => {};");
    const tarball = join(root, "fake.tgz");
    expect(Bun.spawnSync(["tar", "-czf", tarball, "-C", root, "package"]).exitCode).toBe(0);
    const integrity = "sha512-" + createHash("sha512").update(readFileSync(tarball)).digest("base64");
    const tempRoot = join(root, "temp");
    const args = { version: "0.0.1", tempHome: true, tempRoot, port: 0, out: join(root, "out"), tarball, replace: false, keepWork: false };
    const releases = { "0.0.1": { version: "0.0.1", bun: Bun.version, source: { package: name, integrity, gitTag: "v0.0.1", gitCommit: "" } } };
    writeFileSync(join(root, "run.ts"),
      `import { captureFixtureHome } from ${JSON.stringify(repoPath("scripts", "capture-fixture-home.ts"))}; await captureFixtureHome(${JSON.stringify(args)}, undefined, ${JSON.stringify(releases)});`);
    // The test runner's own HOME contains the temporary directory, which the guard refuses.
    const env = { ...process.env, HOME: join(root, "user"), USERPROFILE: join(root, "user") };
    const child = spawn(process.execPath, [join(root, "run.ts")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr!.on("data", (data: Buffer) => { errors += data.toString(); });
    const closed = new Promise<number | null>(done => { child.once("close", code => done(code)); });
    let held: number | undefined;
    for (let attempt = 0; attempt < 400 && held === undefined && child.exitCode === null; attempt += 1) {
      const work = existsSync(tempRoot) ? readdirSync(tempRoot)[0] : undefined;
      const marker = work === undefined ? undefined : join(tempRoot, work, "tmp", "held");
      if (marker !== undefined && existsSync(marker)) held = Number(readFileSync(marker, "utf8")) || undefined;
      if (held === undefined) await Bun.sleep(50);
    }
    const reached = held !== undefined;
    child.kill("SIGTERM");
    expect({ reached, errors }).toEqual({ reached: true, errors: "" });
    expect(await closed).toBe(143);
    expect(errors).toContain("Interrupted. No fixture was written.");
    expect(existsSync(tempRoot)).toBe(false);
    expect(existsSync(args.out)).toBe(false);
    let alive = true;
    for (let attempt = 0; attempt < 100 && alive; attempt += 1) {
      try {
        // A minimal container init may not reap the orphan; a zombie has ended.
        alive = !/\) Z /.test(readFileSync(`/proc/${held!}/stat`, "utf8"));
      } catch {
        alive = false;
      }
      if (alive) await Bun.sleep(20);
    }
    expect(alive).toBe(false);
  });

  test("the release inherits no variable of the caller", () => {
    const host = posixHost({ env: { PATH: "/home/someone/bin", OPENAI_API_KEY: "caller-value", OPENCODEX_HOME: "/live", SystemRoot: "C:\\Windows" } });
    const env = releaseEnvironment(workspace, 4321, host);
    expect(Object.values(env).filter(value => value.includes("caller-value") || value.includes("/live"))).toEqual([]);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.OPENCODEX_HOME).toBe(workspace.opencodexHome);
    expect(env.OCX_TEST_HOME_GUARD).toBe("1");
    expect(env.OCX_REAL_HOME).toBe("/home/someone");
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) expect(env[name]).toBe("http://127.0.0.1:4321");
    const windows = releaseEnvironment(workspace, 4321, { ...host, platform: "win32" });
    expect(windows.PATH).toContain("System32");
    expect(windows.PATH).not.toContain("/home/someone/bin");
  });

  test("a path of a real account is found without knowing the capturing machine", () => {
    const root = temporaryDirectory();
    const found = (text: string, userHome = "/tmp/ocx-fixture-home-x/home") => {
      writeFileSync(join(root, "file"), text);
      return findUserPaths(root, userHome).length > 0;
    };
    // Joined from parts, because the repository's privacy scan would take the literal for a real home.
    const macHome = ["", "Users", "dev", "Library", "x"].join("/");
    for (const text of [
      "PATH=/home/dev/.nvm/versions/node/v22/bin:/usr/bin", JSON.stringify({ node: macHome }), '"C:\\\\Users\\\\dev\\\\AppData"', "C:\\Users\\dev\\x",
      "/opt/.volta/bin/node", "/srv/fnm/node", "/root/.config", "/tmp/ocx-fixture-home-x/home:/home/dev/bin",
      "HOME=/root", '{"HOME":"/root"}', "PATH=/root:/bin", "/srv/.bun/bin/bun", JSON.stringify(JSON.stringify({ node: "C:\\Users\\dev\\x" })),
    ]) expect({ text, found: found(text) }).toEqual({ text, found: true });
    for (const text of ["/tmp/ocx-fixture-home-x/home/.codex", "/tmp/ocx-fixture-home-x/bun", "/usr/bin:/bin", "https://example.com/root", "at home / away", "/data/release/node_modules/bun/bin/bun", "/rootless/x"]) {
      expect({ text, found: found(text) }).toEqual({ text, found: false });
    }
    // The release stores some paths as JSON inside JSON, and Windows ignores the case of a path.
    const windowsHome = "D:\\work\\home";
    for (const path of [`${windowsHome}\\.codex`, `${windowsHome.toLowerCase()}\\.codex`, "D:/work/home/.codex"]) {
      const once = JSON.stringify({ path });
      for (const text of [path, once, JSON.stringify({ once })]) {
        expect({ text, found: found(text, windowsHome) }).toEqual({ text, found: false });
      }
    }
  });

  test("the leak check reads binary files and reports no values", () => {
    const root = temporaryDirectory();
    const address = ["someone", "real-domain.dev"].join("@");
    writeFileSync(join(root, "state.sqlite"), Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from(address), Buffer.from([0])]));
    writeFileSync(join(root, "state.json"), JSON.stringify({ path: "C:\\Users\\Someone\\x" }));
    expect(findFixtureLeaks(root, ["c:\\users\\someone"])).toEqual(["state.json: names this machine or its real home", "state.sqlite: email"]);
  });

  test("the leak check finds a real home in nested JSON and with letters outside ASCII", () => {
    for (const home of ["C:\\Users\\Someone", "D:\\Profile\\J\u00fcrgen", "/srv/people/J\u00fcrgen"]) {
      const root = temporaryDirectory();
      const once = JSON.stringify({ path: home });
      writeFileSync(join(root, "plain"), home);
      writeFileSync(join(root, "once"), once);
      writeFileSync(join(root, "twice"), JSON.stringify({ once }));
      expect(findFixtureLeaks(root, [home])).toEqual(["once", "plain", "twice"].map(file => `${file}: names this machine or its real home`));
    }
  });

  test("machine identity is replaced in every file without moving a byte", () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, "interrupted"));
    mkdirSync(join(root, "clean"));
    const boot = "12345678-1234-4abc-8def-1234567890ab";
    const host = "ab".repeat(16);
    const namespace = "cd".repeat(16);
    writeFileSync(join(root, "interrupted", "runtime-port.json"), JSON.stringify({ startTime: `linux:${boot}:42`, ownerScope: { host, pidNamespace: namespace } }));
    const binary = Buffer.concat([Buffer.from([0, 200, 255]), Buffer.from(host), Buffer.from([254])]);
    writeFileSync(join(root, "clean", "state.sqlite"), binary);
    const file = (device: string, inode: string) => `["/x/auth.json:${device}:${inode}:1292:1798374481144850198:1798374481144850198"]`;
    writeFileSync(join(root, "clean", "local-credentials.json"), file("65056", "9955"));
    expect(neutralizeHostIdentity(root)).toEqual({
      fields: ["local-credentials.json#coverage.vector", ...["host", "pidNamespace"].map(name => `runtime-port.json#ownerScope.${name}`), "runtime-port.json#startTime"],
      originals: [`linux:${boot}:42`, boot, host, namespace, ":65056:9955:1292:1798374481144850198:1798374481144850198"],
    });
    expect(readFileSync(join(root, "clean", "local-credentials.json"), "utf8")).toBe(file("11111", "1111"));
    expect(readFileSync(join(root, "interrupted", "runtime-port.json"), "utf8")).toContain("linux:00000000-0000-4000-8000-000000000000:11");
    const after = readFileSync(join(root, "clean", "state.sqlite"));
    expect(after.byteLength).toBe(binary.byteLength);
    expect([after[1], after[2], after.at(-1)]).toEqual([200, 255, 254]);
    expect(findFixtureLeaks(root, [boot, host, namespace])).toEqual([]);
    // The initial PID namespace is the same everywhere, and it changes how a build reads the record.
    writeFileSync(join(root, "interrupted", "runtime-port.json"), JSON.stringify({ ownerScope: { host, pidNamespace: INIT_PID_NAMESPACE_SCOPE } }));
    expect(neutralizeHostIdentity(root).fields).not.toContain("runtime-port.json#ownerScope.pidNamespace");
    expect(readFileSync(join(root, "interrupted", "runtime-port.json"), "utf8")).toContain(INIT_PID_NAMESPACE_SCOPE);
    writeFileSync(join(root, "interrupted", "runtime-port.json"), "{}");
    expect(() => neutralizeHostIdentity(root)).toThrow("no owner identity");
  });
});
