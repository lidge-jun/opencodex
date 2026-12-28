/**
 * An interrupted restore must stay visible until every store is back, and running it again must give the
 * same result. The units that resume one before a start (U-07a, U-07b, U-08b) build on exactly this.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createNpmStateSnapshot, interruptedRestoreRefusal, restoreNpmState } from "../../src/update/npm-state-snapshot.mjs";
import { inspectStateRestore, restoreState } from "../../src/update/state-restore.mjs";
import { createStateSnapshot } from "../../src/update/state-snapshot.mjs";
import { bootRestoreProbe } from "../../src/update/transactional-install.mjs";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../src/update/pre-contract-stores.mjs";
import { repoPath } from "../helpers/repo-root";

// On Windows every round starts several ACL tools.
setDefaultTimeout(300_000);

let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-restore-resume-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const LINK = "lnk_0123456789abcdef";
const readerContract = { version: "1.0.0", reads: { ...PRE_CONTRACT_READS, config: [1, 2] } };
const manifest = (configFormat: number) => ({
  schema: 1, homeId: "home-id-1", writtenBy: { version: "2.0.0", engine: "ts" },
  stores: { ...Object.fromEntries(Object.entries(PRE_CONTRACT_HOME).map(([id, row]) => [id, { format: row.format, minReader: row.format, kind: row.kind === "derived" ? "derived" : "credential", rollback: row.kind === "derived" ? "rebuild" : "never" }])),
    config: { format: configFormat, minReader: configFormat, kind: "authoritative", rollback: "keep" } },
});

/** A home that a new version changed: config in a newer format, linked state rewritten, one file added. */
function changedHome(name: string, packageDir?: string, changed = true) {
  const base = join(root, name), home = join(base, "ocx"), codexHome = join(base, "codex");
  for (const dir of [join(home, "child"), join(home, "link"), codexHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const put = (file: string, value: unknown) => writeFileSync(join(home, file), JSON.stringify(value) + "\n", { mode: 0o600 });
  const config = (note: string, key: string) => put("config.json", { note, defaultProvider: "mine", providers: { mine: { adapter: "openai", baseUrl: "https://a.example", apiKey: key } }, apiKeys: [{ id: key, key }] });
  const state = (note: string) => put("child/state.json", { linkId: LINK, tokenFingerprint: createHash("sha256").update("key").digest("hex"), note });
  const link = (alias: string) => put("link/client-link.json", { linkId: LINK, alias, hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
  writeFileSync(join(home, "child/link-key"), "key\n", { mode: 0o600 });
  config("before", "old"); state("before"); link("before"); put("state-manifest.json", manifest(2));
  const roots = { "codex-home": codexHome, "user-home": base };
  const snapshot = packageDir ? createNpmStateSnapshot({ home, roots, packageDir, readerVersion: "1.0.0" })
    : createStateSnapshot({ home, roots, readerContract, attemptId: "resume-0001" });
  if (changed) {
    config("after", "rotated"); state("after"); link("after"); put("state-manifest.json", manifest(3));
    put("child/codex-routing.json", { addedBy: "the new version" });
  }
  return { home, roots, snapshotDir: snapshot.path };
}
type Home = ReturnType<typeof changedHome>;

const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
const files = ["config.json", "state-manifest.json", "child/state.json", "child/codex-routing.json", "link/client-link.json"];
const published = ({ home }: Home) => Object.fromEntries(files.map(file => [file, read(join(home, file))]));
const preserved = ({ snapshotDir }: Home) => Object.fromEntries(files.map(file => [file, read(join(snapshotDir, "live/opencodex-home", file))]));

const restoreScript = (options: Home) => "import { restoreState } from " + JSON.stringify(pathToFileURL(repoPath("src/update/state-restore.mjs")).href) + ";"
  + "const result = restoreState(" + JSON.stringify(options) + "); if (!result.ok) { console.error(result.error); process.exit(3); }";

/** Run a script in plain Node and end that process without cleanup right before its nth rename. */
function runKilledAt(script: string, rename: number) {
  const preload = join(root, "kill.cjs");
  writeFileSync(preload, "const fs = require('node:fs'), real = fs.renameSync; let calls = 0;"
    + "fs.renameSync = (...args) => { if (++calls === Number(process.env.KILL_AT)) process.kill(process.pid, 'SIGKILL'); return real(...args); };"
    + "require('node:module').syncBuiltinESMExports();");
  return spawnSync("node", ["--require", preload, "--input-type=module", "-e", script],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, KILL_AT: String(rename) } });
}
const restoreKilledAt = (options: Home, rename: number) => runKilledAt(restoreScript(options), rename);

test("a restore killed before any of its writes is reported and can be finished", () => {
  const reference = changedHome("reference"), before = published(reference);
  expect(inspectStateRestore(reference.snapshotDir)).toEqual({ attemptId: "resume-0001", state: "not-started" });
  expect(restoreState(reference).ok).toBe(true);
  expect(inspectStateRestore(reference.snapshotDir)).toEqual({ attemptId: "resume-0001", state: "restored" });
  const expected = published(reference);
  expect(JSON.parse(expected["config.json"]!)).toMatchObject({ note: "before", apiKeys: [{ id: "rotated", key: "rotated" }] });
  expect(expected["child/codex-routing.json"]).toBeNull();
  expect(preserved(reference)).toEqual(before);

  let mixed = 0;
  for (let rename = 1; ; rename++) {
    const home = changedHome("round-" + rename);
    const run = restoreKilledAt(home, rename);
    if (run.status === 0) {
      // Every write of an uninterrupted restore was hit once.
      expect(rename).toBeGreaterThan(10);
      expect(published(home)).toEqual(expected);
      break;
    }
    expect(run.status, run.stderr).not.toBe(3);
    // The first rename publishes the fence itself: until then nothing has changed.
    const state = inspectStateRestore(home.snapshotDir).state;
    expect(state, "rename " + rename).toBe(rename === 1 ? "not-started" : "interrupted");
    if (rename === 1) expect(published(home)).toEqual(before);
    const now = published(home);
    if (files.some(file => now[file] === expected[file]) && files.some(file => now[file] !== expected[file])) mixed++;
    expect(restoreState(home), "rename " + rename).toMatchObject({ ok: true });
    expect(published(home), "rename " + rename).toEqual(expected);
    expect(preserved(home), "rename " + rename).toEqual(before);
    expect(inspectStateRestore(home.snapshotDir).state).toBe("restored");
    rmSync(join(root, "round-" + rename), { recursive: true });
  }
  // Some rounds really stopped between two stores.
  expect(mixed).toBeGreaterThan(2);
});

test.each(["the new version is still installed", "no package is installed"])("a restore depends on nothing but the snapshot when %s", installed => {
  const packageDir = join(root, "package");
  const install = (version: string, configReads: number[]) => {
    mkdirSync(packageDir, { recursive: true });
    const reads = { ...PRE_CONTRACT_READS, config: configReads };
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(packageDir, "update-contract.json"), JSON.stringify({ schema: 1, version, buildSha: "a".repeat(40), engines: ["ts"], reads,
      writes: Object.fromEntries(Object.entries(reads).map(([id, range]) => [id, (range as number[])[1]])), rollbackFloor: null }));
  };
  const reference = changedHome("reference");
  expect(restoreState(reference).ok).toBe(true);
  install("1.0.0", [1, 2]);
  const home = changedHome("live", packageDir);
  // The new version reads config format 3. Judged by its contract, the changed config would be left in place.
  if (installed.startsWith("no")) rmSync(packageDir, { recursive: true });
  else install("2.0.0", [1, 3]);
  expect(restoreKilledAt(home, 8).status).not.toBe(0);
  expect(inspectStateRestore(home.snapshotDir).state).toBe("interrupted");
  expect(restoreState(home).ok).toBe(true);
  expect(published(home)).toEqual(published(reference));
});

test("a rollback killed during the state restore never puts the previous package back", () => {
  const scope = join(root, "scope"), packageDir = join(scope, "opencodex"), container = join(scope, ".ocx-backup-1"), backup = join(container, "opencodex");
  for (const [dir, version] of [[packageDir, "2.0.0"], [backup, "1.0.0"]] as const) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "opencodex", version }));
    writeFileSync(join(dir, "bin", "ocx.mjs"), "");
  }
  writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0" }));
  const home = changedHome("rollback"), url = (file: string) => JSON.stringify(pathToFileURL(repoPath("src/update/" + file)).href);
  const script = "import { rollbackUnhealthyUpdate } from " + url("update-rollback.mjs") + "; import { restoreState } from " + url("state-restore.mjs") + ";"
    + "const result = rollbackUnhealthyUpdate({ ...(" + JSON.stringify({ packageDir, backup, previousVersion: "1.0.0" }) + "), mayReplacePackage: () => true,"
    + "deps: { restoreState: () => restoreState(" + JSON.stringify(home) + ") } }); if (!result.ok) { console.error(JSON.stringify(result)); process.exit(3); }";
  const installed = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  const killed = runKilledAt(script, 8);
  expect(killed.status, killed.stderr).not.toBe(0);
  expect(killed.status, killed.stderr).not.toBe(3);
  expect(installed()).toBe("2.0.0");
  expect(existsSync(backup)).toBe(true);
  expect(interruptedRestoreRefusal(["start"], home.home)).toContain("Nothing was started");
  // Without the kill the same rollback finishes both steps.
  const finished = runKilledAt(script, 1_000);
  expect(finished.status, finished.stderr).toBe(0);
  expect(installed()).toBe("1.0.0");
  expect(interruptedRestoreRefusal(["start"], home.home)).toBeNull();
});

test.skipIf(process.platform === "win32")("a folder that a restore creates again is durable in its parent as well", () => {
  const home = changedHome("directories");
  rmSync(join(home.home, "link"), { recursive: true });
  const preload = join(root, "trace.cjs"), log = join(root, "trace.log");
  writeFileSync(preload, "const fs = require('node:fs'), open = fs.openSync, sync = fs.fsyncSync, paths = new Map();"
    + "fs.openSync = (path, ...rest) => { const fd = open(path, ...rest); paths.set(fd, String(path)); return fd; };"
    + "fs.fsyncSync = fd => { fs.appendFileSync(" + JSON.stringify(log) + ", paths.get(fd) + ' ' + fs.existsSync(" + JSON.stringify(join(home.home, "link")) + ") + '\\n'); return sync(fd); };"
    + "require('node:module').syncBuiltinESMExports();");
  const run = spawnSync("node", ["--require", preload, "--input-type=module", "-e", restoreScript(home)], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  const lines = readFileSync(log, "utf8").split("\n");
  // The home itself is synced after "link" exists and before the file in it is written.
  const parent = lines.indexOf(home.home + " true"), file = lines.findIndex(line => line.startsWith(join(home.home, "link/client-link.json")));
  expect(parent).toBeGreaterThan(-1);
  expect(file).toBeGreaterThan(parent);
});

test("a failed write leaves the restore interrupted, and a repeated restore changes nothing", () => {
  const home = changedHome("failed");
  // The receipt cannot be replaced by a directory of the same name, so the first store is published and then the restore stops.
  const receipt = join(home.snapshotDir, "update-snapshot-receipt.json");
  mkdirSync(join(receipt, "blocker"), { recursive: true });
  expect(restoreState(home).ok).toBe(false);
  expect(inspectStateRestore(home.snapshotDir).state).toBe("interrupted");
  rmSync(receipt, { recursive: true });
  expect(restoreState(home).ok).toBe(true);
  const done = published(home);
  expect(restoreState(home)).toMatchObject({ ok: true, changed: 0 });
  expect(published(home)).toEqual(done);
  expect(readdirSync(join(home.home, "backups"))).toEqual(["update-resume-0001"]);
});

test.each([
  ["the state index of the new version is damaged", (home: Home) => join(home.home, "state-manifest.json")],
  ["the snapshot is damaged", (home: Home) => join(home.snapshotDir, "update-snapshot-manifest.json")],
] as [string, (home: Home) => string][])("a restore that is refused because %s changes nothing and still blocks a start", (_name, file) => {
  const home = changedHome("refused"), path = file(home), intact = readFileSync(path, "utf8");
  writeFileSync(path, "damaged");
  const before = published(home);
  expect(restoreNpmState({ snapshot: { path: home.snapshotDir }, home: home.home, roots: home.roots })).toMatchObject({ ok: false });
  expect(published(home)).toEqual(before);
  expect(JSON.parse(readFileSync(join(home.snapshotDir, "update-snapshot-fence.json"), "utf8"))).toMatchObject({ attemptId: "resume-0001", state: "failed" });
  expect(interruptedRestoreRefusal(["start"], home.home)).toContain(home.snapshotDir);
  // Once the cause is gone, the same restore finishes.
  writeFileSync(path, intact);
  expect(restoreState(home)).toMatchObject({ ok: true });
  expect(interruptedRestoreRefusal(["start"], home.home)).toBeNull();
});

test.each([
  ["reads its snapshot", (home: Home) => join(home.snapshotDir, "update-snapshot-manifest.json")],
  ["checks the state of the new version", (home: Home) => join(home.home, "state-manifest.json")],
] as [string, (home: Home) => string][])("a restore that is killed while it %s blocks a start", (_name, file) => {
  const home = changedHome("checks");
  const preload = join(root, "kill-check.cjs");
  writeFileSync(preload, "const fs = require('node:fs'), real = fs.readFileSync;"
    + "fs.readFileSync = (path, ...rest) => { if (path === " + JSON.stringify(file(home)) + ") process.kill(process.pid, 'SIGKILL'); return real(path, ...rest); };"
    + "require('node:module').syncBuiltinESMExports();");
  const before = published(home);
  const run = spawnSync("node", ["--require", preload, "--input-type=module", "-e", restoreScript(home)], { encoding: "utf8", windowsHide: true });
  expect(run.status, run.stderr).not.toBe(0);
  expect(run.status, run.stderr).not.toBe(3);
  expect(published(home)).toEqual(before);
  expect(interruptedRestoreRefusal(["start"], home.home)).toContain(home.snapshotDir);
});

/** A swap to a version whose tree broke, with the previous package in its backup. */
function brokenSwap(home: Home) {
  const scope = join(root, "broken"), packageDir = join(scope, "opencodex"), container = join(scope, ".ocx-backup-2026-12-28T00-00-00-000Z"), backup = join(container, "opencodex");
  for (const [dir, version] of [[packageDir, "2.0.0"], [backup, "1.0.0"]] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "opencodex", version }));
  }
  writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0", snapshot: home.snapshotDir }));
  return { packageDir, backup, version: () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version };
}

test.each([
  ["was refused before it began", () => {}],
  ["could not write its fence", (home: Home) => {
    chmodSync(home.snapshotDir, 0o500);
    try { expect(() => restoreState(home)).toThrow(/EACCES|EPERM/); } finally { chmodSync(home.snapshotDir, 0o700); }
    expect(inspectStateRestore(home.snapshotDir).state).toBe("not-started");
  }],
  ["was cut off", (home: Home) => expect(restoreKilledAt(home, 8).status).not.toBe(0)],
  ["found a damaged snapshot", (home: Home) => writeFileSync(join(home.snapshotDir, "update-snapshot-manifest.json"), "damaged")],
].filter(([name]) => process.platform !== "win32" || !String(name).includes("fence")) as [string, (home: Home) => void][])("the startup repair leaves the previous package aside after a restore that %s", (_name, attempt) => {
  const home = changedHome("home"), swap = brokenSwap(home);
  attempt(home);
  const before = published(home);
  expect(bootRestoreProbe(swap.packageDir)).toMatchObject({ action: "retained", unreadable: swap.backup, reason: expect.stringContaining("not put back") });
  expect(swap.version()).toBe("2.0.0");
  expect(published(home)).toEqual(before);
});

test.each([
  ["the state was restored", (home: Home) => { expect(restoreState(home).ok).toBe(true); }],
  ["a person moved the snapshot away", (home: Home) => renameSync(home.snapshotDir, join(root, "moved"))],
] as [string, (home: Home) => void][])("the startup repair puts the previous package back once %s", (_name, settle) => {
  const home = changedHome("home"), swap = brokenSwap(home);
  settle(home);
  expect(bootRestoreProbe(swap.packageDir)).toEqual({ action: "restored", from: swap.backup });
  expect(swap.version()).toBe("1.0.0");
});

test("the startup repair still puts the previous package back when the new version changed nothing", () => {
  const home = changedHome("home", undefined, false), swap = brokenSwap(home);
  expect(bootRestoreProbe(swap.packageDir)).toEqual({ action: "restored", from: swap.backup });
  expect(swap.version()).toBe("1.0.0");
});

test("a snapshot that was copied from another home is refused, and that is recorded", () => {
  const one = changedHome("one"), other = changedHome("other");
  rmSync(one.snapshotDir, { recursive: true });
  cpSync(other.snapshotDir, one.snapshotDir, { recursive: true });
  expect(() => restoreState(one)).toThrow("another OpenCodex home");
  expect(JSON.parse(readFileSync(join(one.snapshotDir, "update-snapshot-fence.json"), "utf8"))).toMatchObject({ state: "failed" });
});

test("a call for the snapshot of another home leaves its fence alone", () => {
  const one = changedHome("one"), other = changedHome("other");
  expect(() => restoreState({ ...one, snapshotDir: other.snapshotDir })).toThrow("another OpenCodex home");
  expect(inspectStateRestore(other.snapshotDir).state).toBe("not-started");
});

test("an unfinished snapshot has no restore state", () => {
  const home = changedHome("unfinished");
  writeFileSync(join(home.snapshotDir, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "resume-0001", state: "creating" }));
  expect(() => inspectStateRestore(home.snapshotDir)).toThrow();
});
