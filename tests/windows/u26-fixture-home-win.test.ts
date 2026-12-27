import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
  accountProfile, assertIsolatedOutDir, assertIsolatedWorkDir, assertNoMachineIdentity, assertSeparateFolders, assertToolOutsideRealState, assertWorkFoldersInPlace, auditFixtureFile,
  captureEnvironment, CaptureRefusal, decodeFixtureText,
  FAKE_SECRET_PREFIX, FIXTURE_CONVERSATION, listFixtureFiles, machineIdentity, machineIsolationContext, PLACEHOLDER_PROFILE, replaceEverywhere, verifyFixtureHome,
  WORK_DIR_PREFIX, type FixtureManifest, type IsolationContext,
} from "../../scripts/capture-fixture-home-win";
import { loadCodexAccountRecordSnapshot, saveCodexAccountCredential } from "../../src/codex/account-store";
import { readConfigGenerationAtPath } from "../../src/codex/generation";
import { codexConversationKeyFor } from "../../src/codex/lineage";
import {
  bindThreadAffinity, clearThreadAccountMap, getThreadAffinity, peekConversationStateIssuer,
} from "../../src/codex/routing/thread-affinity";
import { resetCodexAffinityStoreForTests } from "../../src/codex/routing/thread-affinity-store";
import { loadConfig, saveConfig } from "../../src/config";
import { readPidFileValue, readRuntimePort } from "../../src/config/process-state";
import { readServingRuntimes } from "../../src/config/serving-runtimes";
import { loadAdminTokenFromFile } from "../../src/lib/admin-secrets";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { resetSharedSpendLedgerForTest, sharedSpendLedger } from "../../src/lib/spend-reservation-ledger";
import { loadAuthStore, setAccountAlias } from "../../src/oauth/store";
import { readQuotaPoolIdentity } from "../../src/quota-pool/identity";
import { clearResponseStateMemoryForTests, expandPreviousResponseInput } from "../../src/responses/state";
import { readServiceInstallState } from "../../src/service/state";
import { windowsListenPort } from "../../src/service/windows-ops";
import { readTelemetryState } from "../../src/telemetry/state";
import type { CodexAccountCredentials } from "../../src/types";
import { appendUsageEntry, readUsageEntries } from "../../src/usage/log";
import { fixturePath, repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const FIXTURE = fixturePath("homes", "v2.100.38-win");
const FIXTURE_HOME = join(FIXTURE, "home");
const manifest = JSON.parse(readFileSync(join(FIXTURE, "manifest.json"), "utf8")) as FixtureManifest;

function fixtureText(name: string): string {
  return readFileSync(join(FIXTURE_HOME, name), "utf8");
}

function fixtureJson<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

function fixtureJsonLines<T>(name: string): T[] {
  return fixtureText(name).split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
}

function rows(path: string, query: string): Array<Record<string, unknown>> {
  const database = new Database(path, { readonly: true });
  try {
    return database.query(query).all() as Array<Record<string, unknown>>;
  } finally {
    database.close();
  }
}

/** Every value in the expected document that the actual one lacks or changed. */
function lostFields(expected: unknown, actual: unknown, trail = "$"): string[] {
  if (expected === null || typeof expected !== "object") return Object.is(expected, actual) ? [] : [trail];
  if (actual === null || typeof actual !== "object") return [trail];
  if (Array.isArray(expected) && (!Array.isArray(actual) || actual.length !== expected.length)) return [trail];
  return Object.entries(expected).flatMap(([key, value]) =>
    lostFields(value, (actual as Record<string, unknown>)[key], trail + "." + key));
}

describe("v2.100.38 Windows fixture manifest", () => {
  let copy: string;

  beforeEach(() => {
    copy = mkdtempSync(join(tmpdir(), "ocx-u26-win-manifest-"));
    cpSync(FIXTURE, copy, { recursive: true });
  });
  afterEach(() => rmSync(copy, { recursive: true, force: true }));

  function editManifest(edit: (draft: Record<string, any>) => void): string[] {
    const path = join(copy, "manifest.json");
    const draft = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
    edit(draft);
    writeFileSync(path, JSON.stringify(draft));
    return verifyFixtureHome(copy);
  }

  test("the committed fixture matches its manifest", () => {
    expect(verifyFixtureHome(FIXTURE)).toEqual([]);
    expect(manifest.package.version).toBe("2.100.38");
    expect(manifest.platform).toBe("win32");
  });

  test("a changed byte in any fixture file is reported by name", () => {
    for (const file of manifest.files) {
      const path = join(copy, "home", file.path);
      const original = readFileSync(path);
      const changed = original.length === 0 ? Buffer.from("x") : Buffer.from(original);
      if (original.length > 0) changed[changed.length - 1]! ^= 1;
      writeFileSync(path, changed);
      expect(verifyFixtureHome(copy)).toEqual(["content changed: " + file.path]);
      writeFileSync(path, original);
    }
    expect(verifyFixtureHome(copy)).toEqual([]);
  });

  test("CRLF turned into LF by a checkout is reported", () => {
    const path = join(copy, "home", "config.json");
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
    expect(verifyFixtureHome(copy)).toEqual(["content changed: config.json"]);
  });

  test("a missing file and an unlisted file are reported", () => {
    rmSync(join(copy, "home", "auth.json"));
    writeFileSync(join(copy, "home", "unlisted.json"), "{}");
    expect(verifyFixtureHome(copy)).toEqual(["not in the manifest: unlisted.json", "missing: auth.json"]);
  });

  test("another package version, name, integrity value or platform is reported", () => {
    expect(editManifest(draft => { draft.package.version = "2.100.39"; }))
      .toEqual(["package version: expected 2.100.38, found 2.100.39"]);
    expect(editManifest(draft => { draft.package.version = "2.100.38"; draft.package.name = "opencodex"; }))
      .toEqual(["package name: expected @bitkyc08/opencodex, found opencodex"]);
    expect(editManifest(draft => { draft.package.name = "@bitkyc08/opencodex"; draft.package.integrity = "sha512-other"; }))
      .toHaveLength(1);
    expect(editManifest(draft => { draft.package.integrity = manifest.package.integrity; draft.platform = "linux"; }))
      .toEqual(["platform: expected win32, found linux"]);
  });

  test("an empty file list does not pass", () => {
    expect(editManifest(draft => { draft.files = []; })).toContain("the manifest lists no files");
  });

  test("a file beside the captured home is reported, and so is a missing or changed .gitattributes", () => {
    const attributes = join(copy, ".gitattributes");
    writeFileSync(join(copy, "extra.jsonl"), "{}\n");
    mkdirSync(join(copy, "other"));
    writeFileSync(join(copy, "other", "extra.json"), "{}");
    writeFileSync(attributes, "home/** text\n");
    expect(verifyFixtureHome(copy)).toEqual([
      "not part of a fixture: extra.jsonl", "not part of a fixture: other/extra.json", "content changed: .gitattributes",
    ]);
    rmSync(attributes);
    expect(verifyFixtureHome(copy)).toContain("missing: .gitattributes");
  });

  test("missing capture metadata is reported", () => {
    const fields = Object.keys(manifest.capture);
    expect(fields).toHaveLength(10);
    for (const field of fields) {
      expect(editManifest(draft => { draft.capture = { ...manifest.capture, [field]: undefined }; })).toHaveLength(1);
    }
    expect(editManifest(draft => { delete draft.capture; })).toHaveLength(fields.length);
  });

  test("a file missing from the capture and its manifest alike is reported, for every file", () => {
    for (const { path } of manifest.files) {
      const file = join(copy, "home", path);
      const original = readFileSync(file);
      rmSync(file);
      expect(editManifest(draft => { draft.files = manifest.files.filter(entry => entry.path !== path); }))
        .toEqual(["the capture lacks " + path]);
      writeFileSync(file, original);
    }
    writeFileSync(join(copy, "home", "left-over.tmp"), "");
    const added = { path: "left-over.tmp", bytes: 0, sha256: createHash("sha256").digest("hex"), lineEndings: "none", encoding: "utf-8" };
    expect(editManifest(draft => { draft.files = [...manifest.files, added]; })).toEqual(["the capture has an unexpected left-over.tmp"]);
  });
});

describe("capture isolation guard", () => {
  const HOME = "C:\\Users\\example";
  const TEMP = HOME + "\\AppData\\Local\\Temp";
  const WORK = TEMP + "\\" + WORK_DIR_PREFIX + "a";
  const FIXTURES = "C:\\repo\\homes";

  /**
   * A made-up Windows machine. Links map a path to where it leads. Every lookup is recorded, and one inside
   * protected state fails the test, because the guard promises never to make it.
   */
  function machine(links: Record<string, string> = {}, overrides: Partial<IsolationContext> = {}) {
    const lookups: string[] = [];
    const folders = [
      "C:\\", "C:\\Users", HOME, HOME + "\\AppData", HOME + "\\AppData\\Local", TEMP, "C:\\repo", FIXTURES, "C:\\state",
      HOME + "\\.opencodex", HOME + "\\.codex",
    ];
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const context: IsolationContext = {
      homes: [HOME], stateRoots: [], tempDir: TEMP,
      list: folder => {
        lookup(folder);
        if (!folders.some(name => same(name, folder))) return null;
        const paths = [...folders.filter(name => !Object.keys(links).some(link => same(link, name))), ...Object.keys(links)];
        return paths.filter(path => path.length > 3 && same(win32.dirname(path), folder))
          .map(path => ({ name: win32.basename(path), link: path in links }));
      },
      readLink: path => {
        lookup(path);
        return links[path] ?? expect.unreachable("not a link: " + path);
      },
      ...overrides,
    };
    function lookup(path: string): void {
      lookups.push(path);
      const state = [...[".opencodex", ".codex", ".claude", ".grok"].map(name => HOME + "\\" + name), ...context.stateRoots];
      const inside = state.find(root => (path + "\\").toLowerCase().startsWith(root.toLowerCase() + "\\"));
      if (inside) expect.unreachable("the guard opened protected state: " + path);
    }
    return { context, lookups };
  }

  test("the real OpenCodex home is refused before any filesystem lookup", () => {
    for (const target of [
      HOME + "\\.opencodex", HOME + "\\.opencodex\\", HOME + "\\.OPENCODEX", "c:/users/EXAMPLE/.opencodex",
      HOME + "\\.opencodex\\" + WORK_DIR_PREFIX + "a", WORK + "\\..\\..\\..\\..\\.opencodex",
      HOME + "\\.codex\\x", HOME + "\\.claude", HOME + "\\.grok", HOME, "C:\\Users", "C:\\",
    ]) {
      const { context, lookups } = machine();
      expect(() => assertIsolatedWorkDir(target, context)).toThrow(/real user home/);
      expect(() => assertIsolatedOutDir(target, FIXTURES, context)).toThrow(/real user home/);
      expect(lookups).toEqual([]);
    }
  });

  test("a spelling Windows would rewrite is refused", () => {
    for (const target of [
      HOME + "\\.opencodex.", HOME + "\\.opencodex ", WORK + ":stream", "\\\\?\\" + HOME + "\\.opencodex",
      "\\\\server\\share\\" + WORK_DIR_PREFIX + "a", WORK_DIR_PREFIX + "a", ".",
    ]) expect(() => assertIsolatedWorkDir(target, machine().context)).toThrow(CaptureRefusal);
  });

  test("a short 8.3 name is refused without opening what it stands for", () => {
    for (const target of [HOME + "\\OPENCO~1\\" + WORK_DIR_PREFIX + "a", "C:\\Users\\EXAMPL~1\\.opencodex"]) {
      expect(() => assertIsolatedWorkDir(target, machine().context)).toThrow("short 8.3 name");
      expect(() => assertIsolatedOutDir(target, FIXTURES, machine().context)).toThrow("short 8.3 name");
    }
  });

  test("another drive is refused, because its letter can stand for any folder", () => {
    expect(() => assertIsolatedWorkDir("S:\\" + WORK_DIR_PREFIX + "a", machine().context)).toThrow("same drive as the user profile");
    const linked = machine({ [WORK]: "S:\\state" });
    expect(() => assertIsolatedWorkDir(WORK, linked.context)).toThrow("same drive as the user profile");
  });

  test("the work folder needs an explicit, prefixed, direct child of the temp folder", () => {
    expect(() => assertIsolatedWorkDir(undefined, machine().context)).toThrow("--work-dir is required");
    expect(() => assertIsolatedWorkDir("  ", machine().context)).toThrow("--work-dir is required");
    for (const target of ["C:\\" + WORK_DIR_PREFIX + "a", HOME + "\\" + WORK_DIR_PREFIX + "a", TEMP, TEMP + "\\other\\" + WORK_DIR_PREFIX + "a"]) {
      expect(() => assertIsolatedWorkDir(target, machine().context)).toThrow("directly inside the OS temp folder");
    }
    expect(() => assertIsolatedWorkDir(TEMP + "\\other", machine().context)).toThrow(WORK_DIR_PREFIX);
    expect(assertIsolatedWorkDir(WORK, machine().context)).toBe(WORK);
    expect(assertIsolatedWorkDir(WORK.toUpperCase().replace(WORK_DIR_PREFIX.toUpperCase(), WORK_DIR_PREFIX), machine().context)).toStartWith(TEMP);
  });

  test("a link into a real home is refused for both folders", () => {
    const links = {
      [WORK]: HOME + "\\.opencodex", [FIXTURES + "\\linked"]: "C:\\hop", "C:\\hop": "\\\\?\\" + HOME + "\\.opencodex\\sub",
    };
    expect(() => assertIsolatedWorkDir(WORK, machine(links).context)).toThrow(/real user home/);
    expect(() => assertIsolatedOutDir(FIXTURES + "\\linked\\v1", FIXTURES, machine(links).context)).toThrow(/real user home/);
    const loop = machine({ "C:\\a": "C:\\b", "C:\\b": "C:\\a" });
    expect(() => assertIsolatedOutDir("C:\\a\\v1", FIXTURES, loop.context)).toThrow("too many links");
  });

  test("a temp folder placed inside a real home's state is refused", () => {
    const tempDir = HOME + "\\.opencodex\\tmp";
    expect(() => assertIsolatedWorkDir(tempDir + "\\" + WORK_DIR_PREFIX + "a", machine({}, { tempDir }).context)).toThrow(/real user home/);
    expect(() => assertIsolatedWorkDir(WORK, machine({ [TEMP]: HOME + "\\.opencodex" }).context)).toThrow(/real user home/);
  });

  test("a real home whose state is behind a link is refused, even when the temp folder is where it leads", () => {
    const target = "C:\\state\\" + WORK_DIR_PREFIX + "a";
    const { context } = machine({ [HOME + "\\.opencodex"]: "C:\\state" }, { tempDir: "C:\\state" });
    expect(() => assertIsolatedWorkDir(target, context)).toThrow("keeps .opencodex behind a link");
    expect(() => assertIsolatedOutDir(target, FIXTURES, context)).toThrow("keeps .opencodex behind a link");
    const profile = machine({ [HOME]: "C:\\state" }, { tempDir: "C:\\state" });
    expect(() => assertIsolatedWorkDir(target, profile.context)).toThrow("reached through a link");
  });

  test("a custom state folder this environment uses is refused, and so is one that cannot be placed", () => {
    expect(() => assertIsolatedWorkDir(WORK, machine({}, { stateRoots: [WORK] }).context)).toThrow("overlaps a state folder");
    expect(() => assertIsolatedWorkDir(WORK, machine({}, { stateRoots: [TEMP] }).context)).toThrow("--work-dir overlaps a state folder");
    const linked = machine({ "C:\\custom": TEMP }, { stateRoots: ["C:\\custom"] });
    expect(() => assertIsolatedWorkDir(WORK, linked.context)).toThrow("reached through a link");
    for (const root of ["\\\\server\\share\\state", "S:\\state"]) {
      expect(() => assertIsolatedWorkDir(WORK, machine({}, { stateRoots: [root] }).context)).toThrow("a real user home or its state must be");
    }
    const inTemp = machine({}, { stateRoots: [TEMP + "\\sandbox"] });
    expect(assertIsolatedWorkDir(WORK, inTemp.context)).toBe(WORK);
  });

  test("a custom state folder is recognised in every spelling OpenCodex accepts", () => {
    const roots = (value: string) => machineIsolationContext({ OPENCODEX_HOME: value }).stateRoots;
    expect(roots("\\\\server\\share\\state")).toEqual(["\\\\server\\share\\state"]);
    expect(roots("\\\\?\\D:\\state")).toEqual(["D:\\state"]);
    expect(roots("\\\\?\\UNC\\server\\share\\state")).toEqual(["\\\\server\\share\\state"]);
    expect(roots(" ~\\custom ")).toEqual([win32.resolve(homedir() + "\\custom")]);
    expect(roots("state")).toEqual([win32.resolve("state")]);
  });

  test("a program kept in a real home's state is refused, and one elsewhere in the profile is not", () => {
    const inState = HOME + "\\.opencodex\\bin\\node.exe";
    expect(() => assertToolOutsideRealState("node.exe", inState, machine().context)).toThrow(/real user home/);
    const linked = machine({ "C:\\node.exe": inState }).context;
    expect(() => assertToolOutsideRealState("node.exe", "C:\\node.exe", linked)).toThrow(/real user home/);
    const above = machine({ "C:\\tools": "C:\\Users" }).context;
    expect(() => assertToolOutsideRealState("SystemRoot", "C:\\tools", above)).toThrow("is a real user home or contains one");
    const installed = HOME + "\\AppData\\Local\\node\\node.exe";
    expect(assertToolOutsideRealState("node.exe", installed, machine().context)).toBe(installed);
  });

  test.skipIf(process.platform !== "win32")("a work folder replaced by a junction stops the capture", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-u26-win-swap-"));
    try {
      const profile = join(root, "profile");
      for (const folder of [
        join(profile, ".opencodex"), join(profile, "AppData", "Local", "Temp"), join(profile, "AppData", "Roaming", "npm"), join(root, "elsewhere"),
      ]) mkdirSync(folder, { recursive: true });
      expect(() => assertWorkFoldersInPlace(root)).not.toThrow();
      for (const replaced of [join(profile, ".opencodex"), join(profile, "AppData"), profile]) {
        rmSync(replaced, { recursive: true });
        symlinkSync(join(root, "elsewhere"), replaced, "junction");
        expect(() => assertWorkFoldersInPlace(root)).toThrow("replaced by a link");
        rmSync(replaced);
        mkdirSync(join(profile, ".opencodex"), { recursive: true });
        mkdirSync(join(profile, "AppData", "Local", "Temp"), { recursive: true });
        mkdirSync(join(profile, "AppData", "Roaming", "npm"), { recursive: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the output folder must be a child of the fixture tree or the temp folder", () => {
    const { context } = machine();
    expect(assertIsolatedOutDir(FIXTURES + "\\v1", FIXTURES, context)).toBe(FIXTURES + "\\v1");
    expect(assertIsolatedOutDir(TEMP + "\\out", "D:\\repo\\homes", context)).toBe(TEMP + "\\out");
    for (const target of [FIXTURES, "C:\\repo\\src", TEMP]) {
      expect(() => assertIsolatedOutDir(target, FIXTURES, context)).toThrow("--out must be inside");
    }
  });

  test("captured processes inherit no key and no real home", () => {
    const source = {
      SystemRoot: "C:\\Windows", USERPROFILE: HOME, OPENCODEX_HOME: HOME + "\\.opencodex", APPDATA: HOME + "\\AppData\\Roaming",
      OPENAI_API_KEY: "inherited", OPENCODEX_API_AUTH_TOKEN: "inherited", NODE_OPTIONS: "inherited", OCX_SERVICE: "1",
    };
    const env = captureEnvironment(join(tmpdir(), WORK_DIR_PREFIX + "env"), "C:\\Program Files\\nodejs", source);
    expect(Object.values(env)).not.toContain("inherited");
    expect(env.OCX_SERVICE).toBeUndefined();
    for (const name of ["USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "OPENCODEX_HOME", "CODEX_HOME",
      "CLAUDE_CONFIG_DIR", "GROK_HOME", "OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR", "OCX_OWNER_REGISTRY_DIR"]) {
      expect(env[name]).toContain(WORK_DIR_PREFIX + "env");
    }
    // Telling the package where the real home is would make its own guard open that folder.
    expect(env.OCX_REAL_HOME).toBeUndefined();
    expect(Object.values(env).filter(value => value.includes(join(accountProfile(), ".")) && !value.includes(WORK_DIR_PREFIX))).toEqual([]);
  });

  test("the output folder and the work folder must not contain each other", () => {
    for (const out of [WORK, WORK + "\\out", TEMP, WORK.toUpperCase() + "\\OUT"]) {
      expect(() => assertSeparateFolders(WORK, out)).toThrow("must not contain each other");
    }
    for (const out of [WORK + "-out", TEMP + "\\out"]) expect(() => assertSeparateFolders(WORK, out)).not.toThrow();
  });

  test("the command exits non-zero without isolation and names the reason", () => {
    const realHome = join(accountProfile(), ".opencodex");
    for (const args of [[], ["--work-dir", realHome], ["--work-dir", join(tmpdir(), WORK_DIR_PREFIX + "x"), "--out", realHome], ["--nope"]]) {
      const result = Bun.spawnSync([process.execPath, repoPath("scripts", "capture-fixture-home-win.ts"), ...args], {
        env: { ...process.env }, stdout: "pipe", stderr: "pipe",
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr.toString()).toStartWith("Refused: ");
    }
  });

  test.skipIf(process.platform !== "win32")("a rewritten profile environment does not hide the real home", () => {
    const run = (command: string[]) => Bun.spawnSync(command, {
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: "C:\\made-up", HOME: "C:\\made-up", TEMP: tmpdir(), TMP: tmpdir() },
      stdout: "pipe", stderr: "pipe",
    });
    // Windows PowerShell asks the system, not the environment, so it is an independent answer.
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const expected = run([powershell, "-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('UserProfile')"]).stdout.toString().trim();
    expect(expected).not.toBe("C:\\made-up");
    const script = repoPath("scripts", "capture-fixture-home-win.ts");
    const report = "const m = await import(" + JSON.stringify(Bun.pathToFileURL(script).href) + "); console.log(JSON.stringify(m.machineIsolationContext().homes));";
    const homes = JSON.parse(run([process.execPath, "--no-env-file", "-e", report]).stdout.toString()) as string[];
    // Checked first, so the command below never runs with a guard that has lost the real home.
    expect(homes).toEqual([expected, "C:\\made-up"]);

    const target = join(expected, ".opencodex", WORK_DIR_PREFIX + "a");
    const refused = run([process.execPath, "--no-env-file", script, "--work-dir", target]);
    expect({ code: refused.exitCode, error: refused.stderr.toString().trim() })
      .toEqual({ code: 2, error: "Refused: --work-dir is inside a real user home (.opencodex)" });
  }, 60_000);

  test.skipIf(process.platform !== "win32")("a real junction into a home is refused", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-u26-win-junction-")));
    try {
      const home = join(root, "person");
      const tempDir = join(root, "temp");
      mkdirSync(join(home, ".opencodex"), { recursive: true });
      mkdirSync(tempDir);
      const context = { ...machineIsolationContext({}), homes: [home], stateRoots: [], tempDir };
      const link = join(tempDir, WORK_DIR_PREFIX + "a");
      expect(assertIsolatedWorkDir(link, context)).toBe(link);
      symlinkSync(join(home, ".opencodex"), link, "junction");
      expect(() => assertIsolatedWorkDir(link, context)).toThrow("inside a real user home (.opencodex)");
      expect(() => assertIsolatedOutDir(join(link, "v1"), FIXTURE, context)).toThrow("inside a real user home (.opencodex)");
      expect(readdirSync(join(home, ".opencodex"))).toEqual([]);

      rmSync(join(home, ".opencodex"), { recursive: true });
      mkdirSync(join(root, "state"));
      symlinkSync(join(root, "state"), join(home, ".opencodex"), "junction");
      const inState = { ...context, tempDir: join(root, "state") };
      expect(() => assertIsolatedWorkDir(join(root, "state", WORK_DIR_PREFIX + "a"), inState)).toThrow("behind a link");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("v2.100.38 Windows fixture contents", () => {
  test("no file carries a real credential, account or home path", () => {
    const files = listFixtureFiles(FIXTURE_HOME);
    expect(files.length).toBe(manifest.files.length);
    for (const path of files) expect(auditFixtureFile(path, readFileSync(join(FIXTURE_HOME, path)))).toEqual([]);
    expect(auditFixtureFile("manifest.json", readFileSync(join(FIXTURE, "manifest.json")))).toEqual([]);
    expect(existsSync(join(FIXTURE_HOME, "claude-intercept"))).toBe(false);
  });

  test("the audit finds a planted secret in the file types the repository scan skips", () => {
    const realHome = ["C:", "Users", "somebody", ".opencodex"].join("\\");
    const key = "sk-" + "a1B2".repeat(8);
    const database = new Database(":memory:");
    database.run("CREATE TABLE meta (name TEXT, value BLOB)");
    database.run("INSERT INTO meta VALUES ('secret', ?)", [Buffer.alloc(32, 0xc4)]);
    const keyed = Buffer.from(database.serialize());
    database.close();
    const plants: Array<[string, string | Buffer, string]> = [
      ["usage.jsonl", JSON.stringify({ apiKey: "live-value" }) + "\n", "credential without the fixture marker at apiKey"],
      ["config.json.old.bak", JSON.stringify({ providers: { a: { apiKey: "live-value" } } }), "credential without the fixture marker at providers.a.apiKey"],
      ["service-state.json", JSON.stringify({ opencodexHome: realHome }), "Windows home path"],
      ["opencodex-service.cmd", 'set "OPENCODEX_HOME=' + realHome + '"\r\n', "Windows home path"],
      ["opencodex-service-task.xml", Buffer.from("\uFEFF<UserId>S-1-5-21-1-2-3-1001</UserId>", "utf16le"), "Windows account SID"],
      ["codex-affinity.sqlite", keyed, "credential without the fixture marker at meta.value"],
      ["codex-affinity.sqlite-wal", Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from(" " + key + " ")]), "token-looking"],
      ["admin-api-token", "ocx_admin_" + "x".repeat(43), "secret file without the fixture marker"],
      ["thought-signature-replay.salt", Buffer.alloc(32, 0xc4), "secret file without the fixture marker"],
      ["config.json", JSON.stringify({ headers: { Authorization: "live-value" } }), "credential without the fixture marker at headers.Authorization"],
      ["opencodex-service.cmd", 'set "OPENCODEX_API_AUTH_TOKEN=live-value"\r\n', "assigned credential without the fixture marker"],
      ["opencodex-service-launcher.vbs", Buffer.from('\uFEFFPASSWORD = "live-value"\r\n', "utf16le"), "assigned credential without the fixture marker"],
      ["ocx-homes/" + "0".repeat(24) + ".json", "{}", "file name derived from another home path"],
    ];
    for (const [path, content, problem] of plants) {
      expect(auditFixtureFile(path, Buffer.from(content as string))).toContain(path + ": " + problem);
    }
  });

  test("it keeps the Windows text formats the package and an editor produce", () => {
    const formats = Object.fromEntries(manifest.files.map(file => [file.path, file.encoding + " " + file.lineEndings]));
    expect(formats).toMatchObject({
      "config.json": "utf-8 crlf",
      "opencodex-service.cmd": "utf-8 crlf",
      "opencodex-service-launcher.vbs": "utf-16le crlf",
      "opencodex-service-task.xml": "utf-16le lf",
      "usage.jsonl": "utf-8 lf",
    });
    const task = decodeFixtureText(readFileSync(join(FIXTURE_HOME, "opencodex-service-task.xml"))) ?? "";
    expect(task).toContain(PLACEHOLDER_PROFILE + "\\.opencodex\\opencodex-service-launcher.vbs");
  });

  test("a real profile path stops the capture in any spelling, wherever profiles are kept", () => {
    const identity = { profiles: ["C:\\Profiles\\ab"], names: ["WORKSTATION"] };
    const check = (content: string | Buffer) => () => assertNoMachineIdentity("file", Buffer.from(content as string), identity);
    const path = "C:\\Profiles\\ab\\nodejs";
    for (const content of [
      'set "PATH=' + path + '"', JSON.stringify({ path }), JSON.stringify(JSON.stringify({ path })), "c:/profiles/AB/nodejs",
      Buffer.from(path, "utf16le"), Buffer.concat([Buffer.from([1]), Buffer.from(path, "utf16le")]), "on workstation.",
    ]) expect(check(content)).toThrow("still names this machine or account");
    for (const content of ["C:\\Profiles\\abc", "C:\\Profiles", "D:\\Profiles\\ab", "workstations"]) expect(check(content)).not.toThrow();
  });

  test("a home path is found however many times JSON escaped it", () => {
    const real = ["C:", "Users", "somebody"].join("\\");
    let text = real + "\\.opencodex";
    for (const backslashes of [1, 2, 4, 8]) {
      expect(/C:(\\+)/.exec(text)?.[1]).toHaveLength(backslashes);
      expect(auditFixtureFile("state.txt", Buffer.from(text))).toEqual(["state.txt: Windows home path"]);
      expect(() => assertNoMachineIdentity("state.txt", Buffer.from(text), { profiles: [real], names: [] })).toThrow("still names");
      // The replacement reaches JSON inside JSON, four backslashes. Any deeper form stops the capture, as checked above.
      const replaced = replaceEverywhere(text, [{ from: real, to: PLACEHOLDER_PROFILE }]);
      expect(replaced).toBe(backslashes <= 4 ? text.replace("somebody", "example") : text);
      text = JSON.stringify({ path: text });
    }
  });

  test("an account or machine name too short to search for is refused", () => {
    expect(() => machineIdentity(["C:\\Profiles\\ab"], ["WORKSTATION"])).toThrow("too short");
    expect(() => machineIdentity(["C:\\Profiles\\person"], ["PC"])).toThrow("too short");
    expect(machineIdentity(["C:\\Profiles\\person"], ["WORKSTATION"]).names).toEqual(["WORKSTATION", "person"]);
  });
});

describe("current build reads the v2.100.38 Windows home", () => {
  let home: TempHome;

  beforeEach(() => {
    home = createTempHome("ocx-u26-win-read-");
    cpSync(FIXTURE_HOME, home.root, { recursive: true });
  });
  afterEach(async () => {
    setSystemTime();
    clearResponseStateMemoryForTests();
    await home.removeAfterBackgroundWork();
  });

  test("the CRLF config loads, and a changed save keeps every other field", () => {
    const written = fixtureJson("config.json");
    const loaded = loadConfig();
    expect(lostFields(written, loaded)).toEqual([]);
    expect(loaded.codexAccounts?.map(account => account.id)).toEqual(["fixture-codex-1", "fixture-codex-2"]);

    const changed = { subagentModels: ["fixture-chat/fixture-model"] };
    expect(written.subagentModels).not.toEqual(changed.subagentModels);
    saveConfig({ ...loaded, ...changed });
    expect(lostFields({ ...written, ...changed }, JSON.parse(readFileSync(home.path("config.json"), "utf8")))).toEqual([]);
    expect(lostFields({ ...written, ...changed }, loadConfig())).toEqual([]);
  });

  test("provider logins load, and changing one account leaves the others as they were", async () => {
    const written = fixtureJson<Record<string, { accounts: Array<{ id: string }> }>>("auth.json");
    expect(loadAuthStore() as unknown).toEqual(written);

    const target = written.xai!.accounts[0]!;
    expect(await setAccountAlias("xai", target.id, "Renamed")).toBe(true);
    const expected = structuredClone(written) as Record<string, { accounts: Array<{ id: string; alias?: string }> }>;
    expected.xai!.accounts[0]!.alias = "Renamed";
    expect(lostFields(expected, JSON.parse(readFileSync(home.path("auth.json"), "utf8")))).toEqual([]);
    expect(lostFields(expected, loadAuthStore())).toEqual([]);
  });

  test("Codex account credentials load, and a refreshed one leaves the other as it was", () => {
    const written = fixtureJson<Record<string, { generation: number; credential: CodexAccountCredentials }>>("codex-accounts.json");
    expect(Object.keys(written)).toHaveLength(2);
    expect(loadCodexAccountRecordSnapshot() as unknown).toEqual(written);

    const { generation, credential } = written["fixture-codex-1"]!;
    const refreshed = { ...credential, accessToken: FAKE_SECRET_PREFIX + "codex_access_refreshed" };
    expect(saveCodexAccountCredential("fixture-codex-1", refreshed)).toBe(generation + 1);
    const after = JSON.parse(readFileSync(home.path("codex-accounts.json"), "utf8")) as typeof written;
    expect(after["fixture-codex-1"]).toMatchObject({ generation: generation + 1, credential: refreshed });
    expect(after["fixture-codex-2"]).toEqual(written["fixture-codex-2"]!);
  });

  test("every usage row loads with its tokens, spend and route, and a new row follows them", () => {
    const written = fixtureJsonLines<unknown>("usage.jsonl");
    const entries = readUsageEntries();
    expect(written).toHaveLength(3);
    expect(lostFields(written, entries)).toEqual([]);
    expect(entries.map(entry => entry.totalTokens)).toEqual([150, 150, 150]);

    appendUsageEntry({ ...entries[0]!, requestId: "after-upgrade" });
    expect(readFileSync(home.path("usage.jsonl"), "utf8")).toStartWith(fixtureText("usage.jsonl"));
    const after = readUsageEntries();
    expect(lostFields(written, after.slice(0, 3))).toEqual([]);
    expect(after.slice(3).map(entry => entry.requestId)).toEqual(["after-upgrade"]);
  });

  test("the spend ledger replays the captured spend, and new spend adds to it", () => {
    // The rollback journal beside the empty lock database is what a killed server leaves behind.
    expect(existsSync(home.path("spend-ledger-owner.sqlite-journal"))).toBe(true);
    const before = readFileSync(home.path("spend-ledger.jsonl"), "utf8");
    const records = before.split("\n").filter(Boolean).map(line => JSON.parse(line) as { kind: string; tokens: number });
    const captured = records.filter(record => record.kind === "settle").reduce((sum, record) => sum + record.tokens, 0);
    expect(captured).toBe(150);
    const identityId = fixtureJsonLines<{ accountLogLabel: string }>("usage.jsonl")[0]!.accountLogLabel;
    const settled = (tokens: number) => ({ settled: tokens, reserved: 0, unresolved: 0 });
    const lease = acquireSpendLedgerOwner(home.root);
    try {
      const ledger = sharedSpendLedger();
      expect({ corrupt: ledger.corruptRecords, degraded: ledger.degraded }).toEqual({ corrupt: 0, degraded: false });
      expect(ledger.snapshot("pool", "fixture-chat")).toMatchObject(settled(captured));
      expect(ledger.snapshot("identity", identityId)).toMatchObject(settled(captured));

      const send = { sendId: "after-upgrade", scopes: { poolId: "fixture-chat", identityId }, inputTokens: 5, outputCeilingTokens: 5 };
      expect(ledger.reserve(send)).toMatchObject({ reserved: true });
      expect(ledger.markDispatched(send.sendId)).toBe(true);
      expect(ledger.settle(send.sendId, { inputTokens: 5, outputTokens: 2 })).toBe(true);
      resetSharedSpendLedgerForTest();
      expect(sharedSpendLedger().snapshot("pool", "fixture-chat")).toMatchObject(settled(captured + 7));
    } finally {
      lease.release();
      resetSharedSpendLedgerForTest();
    }
    expect(readFileSync(home.path("spend-ledger.jsonl"), "utf8")).toStartWith(before);
    expect(readFileSync(home.path("spend-ledger.salt"), "utf8")).toBe(fixtureText("spend-ledger.salt"));
  });

  test("Windows service state and the CRLF wrapper are read", () => {
    const written = fixtureJson("service-state.json");
    expect(readServiceInstallState() as unknown).toEqual(written);
    expect(written.opencodexHome).toBe(PLACEHOLDER_PROFILE + "\\.opencodex");
    expect(windowsListenPort()).toBe(fixtureJson<{ port: number }>("config.json").port);
  });

  test("process, identity and telemetry records are read", () => {
    const runtime = fixtureJson<{ pid: number }>("runtime-port.json");
    expect(readRuntimePort() as unknown).toEqual(runtime);
    expect(readPidFileValue()).toBe(runtime.pid);
    expect(loadAdminTokenFromFile()).toBe(fixtureText("admin-api-token").trim());
    expect(loadAdminTokenFromFile()).toStartWith("ocx_admin_" + FAKE_SECRET_PREFIX);
    const { homeId, secret } = fixtureJson<{ homeId: string; secret: string }>("quota-pool-identity.json");
    expect(readQuotaPoolIdentity()).toEqual({ homeId, secret });
    expect(lostFields(fixtureJson("telemetry-state.json"), readTelemetryState())).toEqual([]);
  });

  // The reader keeps only commands that are absolute on this platform, so elsewhere a C:\ path is dropped.
  test.skipIf(process.platform !== "win32")("the serving runtime record is read", () => {
    const { runtimes } = fixtureJson<{ runtimes: unknown[] }>("serving-runtimes.json");
    expect(runtimes).toHaveLength(1);
    expect(readServingRuntimes() as unknown).toEqual(runtimes);
  });

  test("a stored response continues at the time of the capture", () => {
    // Stored responses expire after a day, so the clock is set to when the package wrote them.
    setSystemTime(new Date(manifest.capture.capturedAt));
    clearResponseStateMemoryForTests();
    const { states } = fixtureJson<{ states: Array<[string, { items: unknown[] }]> }>("responses-state.json");
    expect(states.length).toBeGreaterThan(0);
    for (const [id, state] of states) {
      const expanded = expandPreviousResponseInput({ previous_response_id: id, input: "next" }) as { input: unknown[] };
      expect(lostFields(state.items, expanded.input.slice(0, state.items.length))).toEqual([]);
      expect(expanded.input).toHaveLength(state.items.length + 1);
    }
  });

  test("the config generation is read, and a save moves it on by one", () => {
    const path = home.path("config-mutation.sqlite");
    const captured = Number(rows(path, "SELECT value FROM config_generation")[0]!.value);
    expect(captured).toBeGreaterThan(0);
    expect(readConfigGenerationAtPath(path)).toEqual({ kind: "ready", generation: { value: captured } });
    saveConfig({ ...loadConfig(), subagentModels: ["fixture-chat/fixture-model"] });
    expect(readConfigGenerationAtPath(path)).toEqual({ kind: "ready", generation: { value: captured + 1 } });
  });

  test("captured account pins are restored, and survive a write and another restart", () => {
    // Pins expire after a day, so the clock is set to when the package wrote them.
    setSystemTime(new Date(manifest.capture.capturedAt));
    const path = home.path("codex-affinity.sqlite");
    const captured = {
      threads: rows(path, "SELECT row_key, scope, account_id, fence, created_at FROM threads"),
      issuers: rows(path, "SELECT row_key, account_id, fence FROM issuers"),
      secret: rows(path, "SELECT value FROM meta WHERE name = 'secret'"),
    };
    expect(captured.threads).toHaveLength(1);
    expect(captured.issuers).toHaveLength(1);
    const key = codexConversationKeyFor(FIXTURE_CONVERSATION.family, FIXTURE_CONVERSATION.thread);
    const pins = () => ({ thread: getThreadAffinity(key)?.accountId, issuer: peekConversationStateIssuer(key) });
    const restart = (work: () => void) => {
      const lease = acquireSpendLedgerOwner(home.root);
      try {
        codexConversationKeyFor(FIXTURE_CONVERSATION.family, FIXTURE_CONVERSATION.thread);
        work();
      } finally {
        lease.release();
        // With no owner this forgets only what the process remembers, so the next read comes from the file.
        clearThreadAccountMap();
        resetCodexAffinityStoreForTests();
        resetSharedSpendLedgerForTest();
      }
    };

    restart(() => {
      expect(pins()).toEqual({ thread: "fixture-codex-1", issuer: "fixture-codex-2" });
      bindThreadAffinity(codexConversationKeyFor("fixture-family", "after-upgrade"), "fixture-codex-2", Date.now());
    });
    expect(rows(path, "SELECT row_key, scope, account_id, fence, created_at FROM threads")).toHaveLength(2);
    expect(rows(path, "SELECT row_key, scope, account_id, fence, created_at FROM threads WHERE account_id = 'fixture-codex-1'")).toEqual(captured.threads);
    expect(rows(path, "SELECT row_key, account_id, fence FROM issuers")).toEqual(captured.issuers);
    expect(rows(path, "SELECT value FROM meta WHERE name = 'secret'")).toEqual(captured.secret);
    restart(() => expect(pins()).toEqual({ thread: "fixture-codex-1", issuer: "fixture-codex-2" }));
  });

  test("each database is intact", () => {
    const databases = manifest.files.filter(file => file.path.endsWith(".sqlite") && file.bytes > 0).map(file => file.path);
    expect(databases).toContain("codex-affinity.sqlite");
    for (const name of databases) {
      const database = new Database(home.path(name), { readwrite: true });
      try {
        expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all().length).toBeGreaterThan(0);
      } finally {
        database.close();
      }
    }
  });
});
