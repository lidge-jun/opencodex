/**
 * An interrupted restore must stay visible until every store is back, and running it again must give the
 * same result. The units that resume one before a start (U-07a, U-07b, U-08b) build on exactly this.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { registerLegacyBackup } from "../../src/update/legacy-promotion.mjs";
import { createNpmStateSnapshot, interruptedRestoreRefusal, interruptedSnapshot, markStateSnapshotSwapped } from "../../src/update/npm-state-snapshot.mjs";
import { inspectStateRestore, restoreState } from "../../src/update/state-restore.mjs";
import { createStateSnapshot } from "../../src/update/state-snapshot.mjs";
import { bootRestoreProbe } from "../../src/update/transactional-install.mjs";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../src/update/pre-contract-stores.mjs";
import { repoPath } from "../helpers/repo-root";
import { linkUpdateSource } from "../helpers/update-runtime-tree";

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
  config("before", "old"); state("before"); link("before"); put("child/last-catalog.json", { note: "before" }); put("state-manifest.json", manifest(2));
  const roots = { "codex-home": codexHome, "user-home": base };
  const snapshot = packageDir ? createNpmStateSnapshot({ home, roots, packageDir, readerVersion: "1.0.0" })
    : createStateSnapshot({ home, roots, readerContract, attemptId: "resume-0001" });
  if (changed) {
    config("after", "rotated"); state("after"); link("after"); put("state-manifest.json", manifest(3));
    put("child/codex-routing.json", { addedBy: "the new version" });
    rmSync(join(home, "child/last-catalog.json"));
  }
  return { home, roots, snapshotDir: snapshot.path };
}
type Home = ReturnType<typeof changedHome>;

const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
const files = ["config.json", "state-manifest.json", "child/state.json", "child/codex-routing.json", "child/last-catalog.json", "link/client-link.json"];
const published = ({ home }: Home) => Object.fromEntries(files.map(file => [file, read(join(home, file))]));
const preserved = ({ snapshotDir }: Home) => Object.fromEntries(files.map(file => [file, read(join(snapshotDir, "live/opencodex-home", file))]));

/**
 * Either set of files, rebuilt in a copy of an interrupted home. The troubleshooting page asks nobody to do this, but the
 * snapshot has to hold enough for it wherever the restore stopped.
 */
function settledByHand(home: Home, version: "previous" | "new") {
  const copy = join(root, "settled");
  rmSync(copy, { recursive: true, force: true });
  cpSync(home.home, copy, { recursive: true });
  const record = (name: string) => JSON.parse(read(join(home.snapshotDir, name)) ?? "{}");
  const source = join(home.snapshotDir, version === "previous" ? "files" : "live", "opencodex-home");
  if (existsSync(source)) cpSync(source, copy, { recursive: true });
  const aside: string[] = version === "new" ? record("update-snapshot-receipt.json").createdByRestore ?? []
    : record("update-snapshot-manifest.json").entries.filter((entry: { present: boolean }) => !entry.present).map((entry: { root: string; source: string }) => entry.root + "/" + entry.source);
  for (const name of aside) if (name.startsWith("opencodex-home/")) rmSync(join(copy, name.slice("opencodex-home/".length)), { force: true });
  return Object.fromEntries(files.map(file => [file, read(join(copy, file))]));
}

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
  const old = published(changedHome("old", undefined, false));
  expect(old["child/last-catalog.json"]).not.toBeNull();
  expect(before["child/last-catalog.json"]).toBeNull();
  expect(inspectStateRestore(reference.snapshotDir)).toEqual({ attemptId: "resume-0001", state: "not-started" });
  expect(restoreState(reference).ok).toBe(true);
  expect(inspectStateRestore(reference.snapshotDir)).toEqual({ attemptId: "resume-0001", state: "restored" });
  const expected = published(reference);
  expect(JSON.parse(expected["config.json"]!)).toMatchObject({ note: "before", apiKeys: [{ id: "rotated", key: "rotated" }] });
  expect(expected["child/codex-routing.json"]).toBeNull();
  expect(preserved(reference)).toEqual(before);

  let mixed = 0, withoutReceipt = 0;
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
    // The page relies on this: without a receipt the files are still the ones of the new version.
    const receipt = read(join(home.snapshotDir, "update-snapshot-receipt.json"));
    if (receipt === null) {
      expect(now, "rename " + rename).toEqual(before);
      expect(existsSync(join(home.snapshotDir, "live")), "rename " + rename).toBe(false);
      if (state === "interrupted") withoutReceipt++;
    }
    if (files.some(file => now[file] === expected[file]) && files.some(file => now[file] !== expected[file])) mixed++;
    // Wherever it stopped, a person can put either complete set of files in place.
    expect(settledByHand(home, "new"), "rename " + rename).toEqual(before);
    expect(settledByHand(home, "previous"), "rename " + rename).toEqual(old);
    expect(restoreState(home), "rename " + rename).toMatchObject({ ok: true });
    // The repeated restore still knows what the interrupted one created.
    expect(settledByHand(home, "new"), "rename " + rename).toEqual(before);
    expect(published(home), "rename " + rename).toEqual(expected);
    expect(preserved(home), "rename " + rename).toEqual(before);
    expect(inspectStateRestore(home.snapshotDir).state).toBe("restored");
    rmSync(join(root, "round-" + rename), { recursive: true });
  }
  // Some rounds really stopped between two stores.
  expect(mixed).toBeGreaterThan(2);
  expect(withoutReceipt).toBeGreaterThan(0);
});

test.each([
  ["the previous version cannot read a file that the snapshot does not hold", "N-1 cannot read", ({ home }: Home) => {
    const current = JSON.parse(readFileSync(join(home, "state-manifest.json"), "utf8"));
    current.stores["admin-api-token"].format++;
    writeFileSync(join(home, "state-manifest.json"), JSON.stringify(current));
  }],
  ["a file of the snapshot is damaged", "snapshot", ({ snapshotDir }: Home) => writeFileSync(join(snapshotDir, "files/opencodex-home/config.json"), "{}")],
] as [string, string, (home: Home) => void][])("a restore refused because %s changes nothing and leaves no receipt", (_name, reason, damage) => {
  const home = changedHome("refused");
  damage(home);
  const before = published(home);
  let error = "";
  try { error = restoreState(home).error ?? ""; } catch (thrown) { error = (thrown as Error).message; }
  expect(error).toStartWith(reason);
  expect(JSON.parse(read(join(home.snapshotDir, "update-snapshot-fence.json"))!)).toMatchObject({ state: "failed", error });
  expect(published(home)).toEqual(before);
  for (const name of ["update-snapshot-receipt.json", "live"]) expect(existsSync(join(home.snapshotDir, name))).toBe(false);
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
  const scope = join(root, "scope"), packageDir = join(scope, "opencodex");
  const tree = (dir: string, version: string) => {
    for (const name of ["bin", "node_modules/zod"]) mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "opencodex", version }));
    writeFileSync(join(dir, "bin/ocx.mjs"), "x".repeat(2048));
    writeFileSync(join(dir, "node_modules/zod/package.json"), "{}");
  };
  tree(packageDir, "1.0.0");
  const home = changedHome("rollback", undefined, false), before = published(home);
  rmSync(join(home.home, "backups"), { recursive: true });
  const active = openLauncherActivation({ home: home.home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: true });
  const { attempt, from } = active.record;
  try {
    active.beforeSpawn();
    tree(join(scope, "staged"), "2.0.0");
    const snapshot = createStateSnapshot({ home: home.home, roots: home.roots, readerContract, attemptId: attempt, activationPending: true });
    expect(active.swap({ stagedPackage: join(scope, "staged"), snapshot, beforeActivate: markStateSnapshotSwapped, mayReplacePackage: () => true }).ok).toBe(true);
    active.probation();
  } finally { active.release(); }
  writeFileSync(join(home.home, "state-manifest.json"), JSON.stringify(manifest(3)));
  writeFileSync(join(home.home, "config.json"), JSON.stringify({ note: "after", defaultProvider: "mine", providers: { mine: { adapter: "openai", baseUrl: "https://a.example", apiKey: "old" } }, apiKeys: [{ id: "old", key: "old" }] }));
  rmSync(join(packageDir, "bin/ocx.mjs"));
  // The new version is broken, so the next start rolls back.
  const script = "import { runLauncherUpdateStartup } from " + JSON.stringify(pathToFileURL(repoPath("src/update/launcher-update-flow.mjs")).href) + ";"
    + "const result = runLauncherUpdateStartup(" + JSON.stringify({ home: home.home, packageDir, roots: home.roots, argv: ["node", "ocx", "start"] }) + "); if (result.action !== 'startup') { console.error(JSON.stringify(result)); process.exit(3); }";
  const installed = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  let interrupted = 0;
  for (let rename = 1; installed() === "2.0.0"; rename++) {
    const run = runKilledAt(script, rename);
    if (run.status === 0) break;
    expect(run.status, run.stderr).not.toBe(3);
    if (interruptedSnapshot(home.home) === null) continue;
    interrupted++;
    expect(installed()).toBe("2.0.0");
    expect(existsSync(from.root)).toBe(true);
    expect(interruptedRestoreRefusal(["start"], home.home)).toContain("Nothing was started");
  }
  expect(interrupted).toBeGreaterThan(2);
  // Whatever the kills left, one more start finishes both steps.
  const finished = runKilledAt(script, 1_000);
  expect(finished.status, finished.stderr).toBe(0);
  expect(installed()).toBe("1.0.0");
  expect(JSON.parse(published(home)["config.json"]!)).toMatchObject({ note: "before" });
  expect(published(home)["child/state.json"]).toBe(before["child/state.json"]);
  expect(interruptedRestoreRefusal(["start"], home.home)).toBeNull();
}, 60_000);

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

test("a receipt that cannot be read stops the restore before its first change", () => {
  const home = changedHome("receipt"), before = published(home), receipt = join(home.snapshotDir, "update-snapshot-receipt.json");
  for (const damaged of ["damaged", '{"schema":1}']) {
    writeFileSync(receipt, damaged);
    expect(restoreState(home).ok).toBe(false);
    expect(published(home)).toEqual(before);
    // It may name files that an earlier attempt created, so it is not written over.
    expect(readFileSync(receipt, "utf8")).toBe(damaged);
    expect(inspectStateRestore(home.snapshotDir).state).toBe("interrupted");
  }
  // Once the cause is gone, the restore finishes, and a repeated one changes nothing.
  rmSync(receipt);
  expect(restoreState(home).ok).toBe(true);
  const done = published(home);
  expect(restoreState(home)).toMatchObject({ ok: true, changed: 0 });
  expect(published(home)).toEqual(done);
});

// A folder without write permission stops the restore after it has published the stores before it.
test.skipIf(process.platform === "win32")("a failed write leaves the restore interrupted, and a repeated restore changes nothing", () => {
  const home = changedHome("failed"), before = published(home), blocked = join(home.home, "link");
  chmodSync(blocked, 0o500);
  try { expect(restoreState(home).ok).toBe(false); } finally { chmodSync(blocked, 0o700); }
  expect(published(home)).not.toEqual(before);
  expect(inspectStateRestore(home.snapshotDir).state).toBe("interrupted");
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
  expect(() => restoreState(home)).toThrow();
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

/** A swap to a version whose tree broke, with the previous package in its backup. The updater unpacks a version before it names that folder. */
function brokenSwap(home: Home) {
  const scope = join(root, "broken"), packageDir = join(scope, "opencodex"), container = join(scope, ".ocx-backup-" + new Date(Date.now() + 60_000).toISOString().replace(/[:.]/g, "-")), backup = join(container, "opencodex");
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
  expect(bootRestoreProbe(swap.packageDir)).toEqual({ action: "restored", from: swap.backup, replaced: expect.stringContaining(".ocx-failed-") });
  expect(swap.version()).toBe("1.0.0");
});

test("the startup repair still puts the previous package back when the new version changed nothing", () => {
  const home = changedHome("home", undefined, false), swap = brokenSwap(home);
  expect(bootRestoreProbe(swap.packageDir)).toEqual({ action: "restored", from: swap.backup, replaced: expect.stringContaining(".ocx-failed-") });
  expect(swap.version()).toBe("1.0.0");
});

/** An update by a version with state snapshots and without a journal, whose backup this version has adopted. */
function adoptedSwap(home: Home) {
  const scope = join(root, "lib/node_modules/@bitkyc08"), packageDir = join(scope, "opencodex");
  const container = join(scope, ".ocx-backup-2026-12-27T00-00-00-000Z"), kept = join(scope, ".ocx-lkg-2.100.39");
  for (const [dir, version] of [[packageDir, "2.100.40"], [join(container, "opencodex"), "2.100.39"]] as const) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version }));
    writeFileSync(join(dir, "bin/ocx.mjs"), "x".repeat(2048));
  }
  writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.100.40", snapshot: home.snapshotDir }));
  expect(registerLegacyBackup({ home: home.home, packageDir }).promoted).toBe(true);
  const start = () => runLauncherUpdateStartup({ home: home.home, packageDir, roots: home.roots, argv: ["node", "ocx", "start"], updaterIsRunning: () => "free", warn: () => {} });
  return { packageDir, kept, start, version: () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version };
}

test("an adopted backup does not return over a state that only the new version reads", () => {
  const home = changedHome("home"), swap = adoptedSwap(home), before = published(home);
  rmSync(join(swap.packageDir, "bin/ocx.mjs"));
  expect(swap.start()).toEqual({ action: "fenced", reason: "recovery-failed" });
  expect(swap.version()).toBe("2.100.40");
  expect(existsSync(swap.kept)).toBe(true);
  expect(published(home)).toEqual(before);
  // Settled by a person, as the startup repair without a journal accepts it too.
  renameSync(home.snapshotDir, join(root, "moved"));
  expect(swap.start()).toEqual({ action: "startup" });
  expect(swap.version()).toBe("2.100.39");
});

test("an adopted backup returns when the new version changed nothing", () => {
  const swap = adoptedSwap(changedHome("home", undefined, false));
  rmSync(join(swap.packageDir, "bin/ocx.mjs"));
  expect(swap.start()).toEqual({ action: "startup" });
  expect(swap.version()).toBe("2.100.39");
});

test.each(["activating", "rolling_back"])("a missing package does not bring back an adopted backup over a newer state: %s", phase => {
  const home = changedHome("home"), swap = adoptedSwap(home), path = join(home.home, "update/journal.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), phase }) + "\n", { mode: 0o600 });
  rmSync(swap.packageDir, { recursive: true });
  // The Windows wrapper gets no folder to put back either.
  expect(existsSync(join(swap.packageDir, "../.ocx-restore"))).toBe(false);
  expect(swap.start()).toEqual({ action: "fenced", reason: "recovery-failed" });
  expect(existsSync(swap.packageDir)).toBe(false);
  renameSync(home.snapshotDir, join(root, "moved"));
  expect(swap.start()).toEqual({ action: "startup" });
  expect(swap.version()).toBe("2.100.39");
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
  expect(interruptedSnapshot(home.home)).toBeNull();
});

test("discovery skips unfinished creation and returns a single interrupted restore until it finishes", () => {
  expect(interruptedSnapshot(root)).toBeNull();
  const attempt = changedHome("discover");
  const backups = join(attempt.home, "backups");
  for (const state of ["creating", "incomplete"]) {
    const dir = join(backups, "update-" + state);
    mkdirSync(dir);
    writeFileSync(join(dir, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: state, state }));
  }
  expect(interruptedSnapshot(attempt.home)).toBeNull();
  expect(restoreKilledAt(attempt, 8).status).not.toBe(0);
  expect(interruptedSnapshot(attempt.home)).toBe("backups/update-resume-0001");
  expect(restoreState(attempt).ok).toBe(true);
  expect(interruptedSnapshot(attempt.home)).toBeNull();
});

test("discovery refuses two interrupted restores instead of guessing their order", () => {
  const { home, roots, snapshotDir } = changedHome("ambiguous");
  const interrupt = (path: string, attemptId: string) => writeFileSync(join(path, "update-snapshot-fence.json"),
    JSON.stringify({ schema: 1, attemptId, state: "failed" }));
  interrupt(snapshotDir, "resume-0001");
  expect(interruptedSnapshot(home)).toBe("backups/update-resume-0001");
  const second = createStateSnapshot({ home, roots, readerContract, attemptId: "resume-0002" });
  interrupt(second.path, second.attemptId);
  expect(() => interruptedSnapshot(home)).toThrow(/multiple interrupted/i);
});

test.each(["update-snapshot-manifest.json", "update-snapshot-complete.json", "update-snapshot-fence.json", "files/opencodex-home/config.json"])(
  "discovery refuses an interrupted restore missing %s", file => {
    const { home, snapshotDir } = changedHome("damaged");
    writeFileSync(join(snapshotDir, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "resume-0001", state: "in-progress" }));
    expect(interruptedSnapshot(home)).toBe("backups/update-resume-0001");
    rmSync(join(snapshotDir, file));
    expect(() => interruptedSnapshot(home)).toThrow();
  });

test("discovery rejects a creation fence that contradicts an interrupted restore receipt", () => {
  const { home, snapshotDir } = changedHome("contradiction");
  const attemptId = "resume-0001";
  writeFileSync(join(snapshotDir, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId, state: "creating" }));
  writeFileSync(join(snapshotDir, "update-snapshot-receipt.json"), JSON.stringify({ schema: 1, attemptId, state: "failed" }));
  expect(() => interruptedSnapshot(home)).toThrow(/receipt/);
});

/** The real launcher in an npm layout, with a Bun that only leaves a mark and optionally a configured Desktop CLI. */
function installedLauncher(state: Home, desktop = false) {
  const packageDir = join(root, "lib/node_modules/@bitkyc08/opencodex"), called = join(root, "bun-called"), bun = join(root, "bun");
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  cpSync(repoPath("bin/ocx.mjs"), join(packageDir, "bin/ocx.mjs"));
  linkUpdateSource(packageDir);
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version: "2.0.0", type: "module" }));
  writeFileSync(bun, "#!/bin/sh\necho called >> '" + called + "'\nexit 1\n", { mode: 0o755 });
  // The launcher takes a small file for the placeholder that npm leaves without install scripts.
  truncateSync(bun, 2 * 1024 * 1024);
  const target = join(root, "desktop-cli"), ran = join(root, "desktop-ran");
  if (desktop) {
    // The first argument is the launch proof.
    writeFileSync(target, "#!/bin/sh\necho \"$2\" >> '" + ran + "'\n", { mode: 0o755 });
    const records = join(state.roots["user-home"], ".opencodex-desktop");
    mkdirSync(records, { mode: 0o700 });
    const kind = process.platform === "darwin" ? "macos-app" : "linux-deb";
    writeFileSync(join(records, "cli.json"), JSON.stringify({ version: 1, enabled: true, bundle: { platform: process.platform, kind, cliExecutable: target } }), { mode: 0o600 });
  }
  const run = (command: string[]) => spawnSync("node", [join(packageDir, "bin/ocx.mjs"), ...command], { cwd: root, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, HOME: state.roots["user-home"], OPENCODEX_HOME: state.home, CODEX_HOME: state.roots["codex-home"], OPENCODEX_BUN_PATH: bun,
      OCX_TEST_HOME_GUARD: "1", OCX_NO_DESKTOP_HANDOFF: desktop ? "0" : "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), PATH: root + ":" + (process.env.PATH ?? "") } });
  return { run, called, ran };
}

test.skipIf(process.platform === "win32").each([
  [["update", "--plan", "--json", "--version", "2.1.0"]], [["update", "--yes", "--json", "--version", "2.1.0"]], [["update"]], [["system", "codex-cli-update", "status"]],
])("the installed launcher does not run %j on half-restored files", command => {
  const state = changedHome("home");
  expect(restoreKilledAt(state, 3).status).not.toBe(0);
  const interrupted = interruptedSnapshot(state.home), before = published(state);
  expect(interrupted).not.toBeNull();
  const { run: launch, called } = installedLauncher(state), run = () => launch(command);
  const plan = command.includes("--plan");
  // With a proxy running, the restore cannot be finished either.
  writeFileSync(join(state.home, "ocx.pid"), "1");
  const refused = run();
  expect(refused.status, refused.stderr).toBe(plan ? 0 : 10);
  if (command.includes("--json")) expect(JSON.parse(refused.stdout)).toMatchObject(plan ? { canApply: false, reason: "plan-unavailable" } : { applied: false, error: "plan-unavailable" });
  else expect(refused.stderr).toContain(command[0] === "update" ? "state-restore-pending" : "has to finish first");
  expect(existsSync(called)).toBe(false);
  expect(published(state)).toEqual(before);
  expect(interruptedSnapshot(state.home)).toBe(interrupted);
  if (command.length === 1) return;
  rmSync(join(state.home, "ocx.pid"));
  run();
  // A plan and the Codex CLI update commands leave the restore to the next command that may change the home.
  const passive = plan || command[0] === "system";
  expect(interruptedSnapshot(state.home)).toBe(passive ? interrupted : null);
  expect(existsSync(called)).toBe(!passive);
});

test.skipIf(process.platform === "win32")("a command that the Desktop CLI takes over also waits for the interrupted restore", () => {
  const state = changedHome("home");
  chmodSync(state.roots["user-home"], 0o700);
  expect(restoreKilledAt(state, 3).status).not.toBe(0);
  const interrupted = interruptedSnapshot(state.home), before = published(state);
  const { run, ran, called } = installedLauncher(state, true);
  const pid = join(state.home, "ocx.pid");
  writeFileSync(pid, "1");
  for (const command of [["account", "list"], ["start"]]) {
    const refused = run(command);
    expect(refused.status, refused.stderr).toBe(10);
    expect(refused.stderr).toContain("state-restore-pending");
  }
  expect(existsSync(ran)).toBe(false);
  expect(published(state)).toEqual(before);
  // Stopping the proxy is what lets the restore finish, the version needs no home, and the status explains what is wrong.
  for (const command of [["stop"], ["--version"]]) expect(run(command).status).toBe(0);
  const status = run(["status"]);
  expect(status.status, status.stderr).toBe(0);
  expect(status.stderr).toContain("may mix settings");
  expect(readFileSync(ran, "utf8")).toBe("stop\n--version\nstatus\n");
  expect(interruptedSnapshot(state.home)).toBe(interrupted);
  rmSync(pid);
  expect(run(["account", "list"]).status).toBe(0);
  expect(readFileSync(ran, "utf8")).toBe("stop\n--version\nstatus\naccount\n");
  expect(interruptedSnapshot(state.home)).toBeNull();
  expect(existsSync(called)).toBe(false);
});
