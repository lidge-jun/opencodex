/**
 * docker/state.ts decides, before the server of a container starts, whether the image may use the state volume
 * and saves the state an earlier image left. N-1, N and N+1 below are images as update-safety names them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSnapshots, prepareState, removeSnapshot, restoreSavedState, verifySnapshot, type ContainerImage, type PreparedState } from "../../docker/state";
import { acquireHomeLease } from "../../src/runtime/home-lease";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { stateManifestPath, writeStateManifest } from "../../src/state/manifest";
import { restoreState } from "../../src/update/state-restore.mjs";
import { createStateSnapshot, markStateSnapshotSwapped, readSnapshotManifest, settleActivationSnapshot } from "../../src/update/state-snapshot.mjs";
import { watchdogMs } from "../helpers/ci-watchdog";
import { CONFIG, fileHashes, imageId, recordFormats, SECRET_FILES, writeFile } from "../helpers/container-state";
import { restoreReleaseHome } from "../helpers/release-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath, repoPath } from "../helpers/repo-root";

const LINK = { linkId: "lnk_0123456789abcdef", alias: "before", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 };

let root = "";
let home = "";
let codexHome = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-container-state-"));
  home = join(root, "ocx-state");
  codexHome = join(root, "codex-state");
  for (const directory of [home, codexHome]) mkdirSync(directory, { mode: 0o700 });
});
afterEach(() => removeTreeWithRetry(root));

const reads = (formats: Record<string, number> = {}): ContainerImage["reads"] =>
  Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, [store.oldestReadable, formats[store.id] ?? store.format]]));
const image = (digit: string, version = "2.100.0", formats?: Record<string, number>): ContainerImage =>
  ({ id: imageId(digit), version, reads: reads(formats) });

/** Prepare and give the volume back at once, like a container that stops again. */
let running = "";
function prepare(target: ContainerImage): PreparedState {
  const state = prepareState({ home, codexHome }, target);
  state.ownership.release();
  running = target.id;
  return state;
}
/** Prepare, and let the server of the image record its formats as every start does: while it owns the volume. */
function serve(digit: string, version = "2.100.0", formats?: Record<string, number>): PreparedState {
  const target = image(digit, version, formats);
  const state = prepareState({ home, codexHome }, target);
  try { recordFormats(home, version, formats); } finally { state.ownership.release(); }
  running = target.id;
  return state;
}
/** The restore of the guide, run with the image that used the volume last unless another one is given. */
const restore = (name?: string, id = running) => restoreSavedState({ home, codexHome }, { id }, name);
const backups = (): string[] => existsSync(join(home, "backups")) ? readdirSync(join(home, "backups")).sort() : [];
const readJson = (path: string) => JSON.parse(readFileSync(join(home, path), "utf8"));
const record = () => readJson("container-image.json");

/** The volume as the image N-1 left it. */
function seedHome(version = "2.99.0"): void {
  writeFile(join(home, "config.json"), CONFIG);
  for (const [path, content] of Object.entries(SECRET_FILES)) writeFile(join(home, path), content);
  writeFile(join(home, "usage.jsonl"), "{\"request\":1}\n");
  recordFormats(home, version);
}

/** Another process on the same volume. */
const script = (body: string) => Bun.spawn([process.execPath, "-e", body], {
  cwd: repoPath(), stdout: "pipe", stderr: "inherit",
  env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: codexHome, NODE_ENV: "production" },
});
async function line(child: ReturnType<typeof script>): Promise<string> {
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim();
}

describe("saving the state before a new image starts", () => {
  test("a new image saves it once, without logins or tokens, and a restart adds nothing", () => {
    seedHome();
    const before = fileHashes(home);
    const first = prepare(image("1"));
    expect(first).toMatchObject({ kind: "saved", previousVersion: null });
    expect(backups()).toEqual([first.snapshot!]);

    const saved = Object.keys(fileHashes(join(home, "backups", first.snapshot!)));
    expect(saved).toContain("files/opencodex-home/config.json");
    expect(saved).toContain("files/opencodex-home/state-manifest.json");
    for (const path of saved) {
      const content = readFileSync(join(home, "backups", first.snapshot!, path), "utf8");
      expect(content, path).not.toContain("secret-");
    }
    if (process.platform !== "win32") {
      expect(statSync(join(home, "backups", first.snapshot!, "files/opencodex-home/config.json")).mode & 0o777).toBe(0o600);
    }
    expect(fileHashes(home)).toMatchObject(before);
    expect(record()).toMatchObject({ schema: 1, id: imageId("1"), version: "2.100.0", snapshot: first.snapshot });

    expect(prepare(image("1"))).toMatchObject({ kind: "same-image", snapshot: first.snapshot });
    expect(prepare(image("1")).kind).toBe("same-image");
    expect(backups()).toEqual([first.snapshot!]);
  });

  test("an image rebuilt with the same version is another image", () => {
    seedHome();
    const first = serve("1");
    const second = prepare(image("2"));
    expect(second).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
    expect(second.snapshot).not.toBe(first.snapshot);
    const { reader } = readSnapshotManifest(join(home, "backups", second.snapshot!)) as { reader: unknown };
    expect(reader).toEqual({ kind: "contract", version: "2.100.0", reads: reads() });
  });

  test("an image that crashes after changing state keeps the clean copy", () => {
    seedHome();
    const { snapshot } = prepare(image("1"));
    const clean = fileHashes(join(home, "backups", snapshot!));
    for (let crash = 0; crash < 3; crash += 1) {
      writeFile(join(home, "config.json"), { ...CONFIG, connectTimeoutMs: 1_000 + crash });
      recordFormats(home, "2.100.0");
      expect(prepare(image("1")).kind).toBe("same-image");
    }
    expect(backups()).toEqual([snapshot!]);
    expect(fileHashes(join(home, "backups", snapshot!))).toEqual(clean);
  });

  test("an empty volume gets a copy too, and an earlier image that reads its formats can take it over", () => {
    const { kind, snapshot, previousVersion } = serve("1");
    expect([kind, previousVersion]).toEqual(["saved", null]);
    expect(backups()).toEqual([snapshot!]);
    expect(prepare(image("1"))).toMatchObject({ kind: "same-image", snapshot });
    writeFile(join(home, "config.json"), CONFIG);
    expect(restore()).toEqual({ snapshot: snapshot!, version: null, changed: 0 });
    expect(readJson("config.json")).toEqual(CONFIG);
  });

  test("a home without config.json and manifest is saved, and keeps the way back", () => {
    for (const recorded of [true, false]) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { mode: 0o700 });
      for (const [path, content] of Object.entries(SECRET_FILES)) writeFile(join(home, path), content);
      writeFile(join(home, "link/client-link.json"), LINK);
      if (recorded) { serve("1"); rmSync(stateManifestPath(home)); }
      const next = serve("2", "2.101.0", { "client-link-state": 2 });
      expect(next).toMatchObject({ kind: "saved", previousVersion: recorded ? "2.100.0" : null });
      writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
      expect(restore()).toMatchObject({ snapshot: next.snapshot, version: recorded ? "2.100.0" : null });
      expect(readJson("link/client-link.json")).toEqual(LINK);
      for (const [path, content] of Object.entries(SECRET_FILES)) expect(readFileSync(join(home, path), "utf8")).toBe(content);
      expect(serve("1").kind).toBe("saved");
    }
  });

  test.skipIf(process.platform === "win32")("a link without a target is refused in place of the config or the manifest, and stays", () => {
    const target = join(root, "missing/file.json");
    symlinkSync(target, join(home, "config.json"));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => prepare(image("1"))).toThrow(/could not be saved before the upgrade/);
      expect(readlinkSync(join(home, "config.json"))).toBe(target);
      expect(existsSync(stateManifestPath(home))).toBe(false);
    }
    rmSync(join(home, "config.json"));
    seedHome();
    serve("1");
    serve("2", "2.101.0");
    rmSync(stateManifestPath(home));
    symlinkSync(target, stateManifestPath(home));
    const before = fileHashes(home);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => prepare(image("3", "2.102.0"))).toThrow(WAY_OUT);
      expect(() => restore()).toThrow(WAY_OUT);
      expect(readlinkSync(stateManifestPath(home))).toBe(target);
      expect(fileHashes(home)).toEqual(before);
    }
  });

  test("the start of an image that keeps no record is noticed, also with the same version", () => {
    seedHome();
    prepare(image("1"));
    recordFormats(home, "2.100.0");
    expect(prepare(image("1")).kind).toBe("same-image");
    const withoutRecord = STATE_STORE_FORMATS.filter(store => store.id !== "container-image");
    for (const version of ["2.98.0", "2.100.0"]) {
      Bun.sleepSync(5);
      expect(writeStateManifest({ version, configDir: home, stores: withoutRecord }).kind).toBe("written");
      const { kind, snapshot } = prepare(image("1"));
      expect(kind, version).toBe("saved");
      const { reader } = readSnapshotManifest(join(home, "backups", snapshot!)) as { reader: { kind: string } };
      expect(reader.kind).toBe("pre-contract");
      expect(prepare(image("1")).kind).toBe("same-image");
      Bun.sleepSync(5);
      recordFormats(home, "2.100.0");
      expect(prepare(image("1")).kind).toBe("same-image");
    }
  });

  test("an image that failed early keeps its clean copy, whatever takes the home before it starts again", () => {
    seedHome();
    serve("1");
    const next = image("2", "2.101.0", { config: 3 });
    const first = prepare(next).snapshot!;
    // Image 2 fails after it has changed the config and before it writes a manifest.
    writeFile(join(home, "config.json"), { ...CONFIG, connectTimeoutMs: 6_000 });
    acquireHomeLease({ configDir: home, role: "cli" }).release();
    expect(() => restore("backups")).toThrow(/as "list" prints it/);
    for (let crash = 0; crash < 3; crash += 1) expect(prepare(next)).toMatchObject({ kind: "same-image", snapshot: first });
    // Another image that does start records itself, so the state is saved again.
    expect(prepare(image("1"))).toMatchObject({ kind: "saved", previousVersion: "2.101.0" });
    expect(prepare(next)).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
  });

  test.skipIf(process.platform === "win32")("a copy that cannot be recorded is removed again", () => {
    writeFile(join(home, "config.json"), CONFIG);
    // Reads as missing and cannot be written.
    symlinkSync(join(root, "missing/record.json"), join(home, "container-image.json"));
    const before = fileHashes(home);
    expect(() => prepare(image("1"))).toThrow(/could not be saved before the upgrade/);
    expect(fileHashes(home)).toEqual(before);
    expect(backups()).toEqual([]);
  });

  test("a copy is for the image that ran last, also when that image failed early", () => {
    seedHome();
    const retired = serve("1").snapshot!;
    const first = prepare(image("2", "2.101.0", { config: 3 })).snapshot!;
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    const third = prepare(image("3", "2.102.0", { config: 3 }));
    expect(third).toMatchObject({ kind: "saved", previousVersion: "2.101.0" });
    expect(backups()).toEqual([retired, first, third.snapshot!].sort());
    // Going back to image 2, which reads what it wrote, and one further to image 1.
    expect(restore()).toEqual({ snapshot: third.snapshot!, version: "2.101.0", changed: 0 });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(3);
    expect(restore(first)).toMatchObject({ snapshot: first, version: "2.100.0" });
    expect(readJson("config.json")).toEqual(CONFIG);
  });

  test("an image that keeps no record is the previous one also for a third image", () => {
    seedHome();
    prepare(image("1", "2.101.0", { config: 3 }));
    recordFormats(home, "2.101.0", {});
    Bun.sleepSync(5);
    writeStateManifest({ version: "2.101.0", configDir: home, stores: STATE_STORE_FORMATS.filter(store => store.id !== "container-image") });
    const { snapshot, previousVersion } = prepare(image("2", "2.102.0", { config: 3 }));
    expect(previousVersion).toBeNull();
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.102.0", { config: 3 });
    expect(restore()).toMatchObject({ snapshot, version: null });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
  });

  test("a damaged or later record counts as another image", () => {
    seedHome();
    for (const content of ["{", "[]", JSON.stringify({ schema: 2, id: imageId("1") })]) {
      writeFile(join(home, "container-image.json"), content);
      expect(prepare(image("1")), content).toMatchObject({ kind: "saved", previousVersion: null });
    }
    // Ranges that no image can have. Copied into a snapshot, they would break its restore.
    for (const range of [null, [1], [1, null], [2, 1], [0, 1], [1, 1.5], ["1", "2"], [1, 2, 3]]) {
      prepare(image("1"));
      writeFile(join(home, "container-image.json"), { ...record(), reads: { ...record().reads, config: range } });
      const { kind, previousVersion, snapshot } = prepare(image("2", "2.101.0", { config: 3 }));
      expect([kind, previousVersion], JSON.stringify(range)).toEqual(["saved", null]);
      expect((readSnapshotManifest(join(home, "backups", snapshot!)) as { reader: { kind: string } }).reader.kind).toBe("pre-contract");
    }
    for (const reads of [undefined, {}, []]) {
      writeFile(join(home, "container-image.json"), { ...record(), reads });
      expect(prepare(image("2", "2.101.0", { config: 3 })), JSON.stringify(reads)).toMatchObject({ kind: "saved", previousVersion: null });
    }
  });

  // Symbolic links need extra rights on Windows, and the image runs on Linux.
  test.skipIf(process.platform === "win32")("a failed copy refuses the start and changes no state", () => {
    restoreReleaseHome(fixturePath("homes", "v2.100.38", "linux-x64"), "clean", join(root, "release"));
    home = join(root, "release");
    expect(existsSync(join(home, "codex-affinity.sqlite"))).toBe(true);
    expect(existsSync(stateManifestPath(home))).toBe(false);
    mkdirSync(join(home, "link"), { recursive: true });
    symlinkSync(join(home, "config.json"), join(home, "link/client-link.json"));
    const before = fileHashes(home);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => prepare(image("1"))).toThrow(/could not be saved before the upgrade: .*not a regular file/);
      expect(fileHashes(home)).toEqual(before);
      expect(backups()).toEqual([]);
    }
    rmSync(join(home, "link/client-link.json"));
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test.skipIf(process.platform === "win32")("a failed copy removes no earlier snapshot, not even a retired one", () => {
    seedHome();
    // Two retired ones remain when an updater is killed before its cleanup.
    for (const attemptId of ["npm-update-0001", "npm-update-0002"]) {
      const { path } = createStateSnapshot({ home, roots: { "codex-home": codexHome }, attemptId });
      const marker = join(path, "update-snapshot-complete.json");
      writeFile(marker, { ...JSON.parse(readFileSync(marker, "utf8")), swapped: true, retired: true });
    }
    mkdirSync(join(home, "link"), { recursive: true });
    symlinkSync(join(home, "config.json"), join(home, "link/client-link.json"));
    const before = fileHashes(home);
    expect(() => prepare(image("1"))).toThrow(/could not be saved before the upgrade/);
    expect(fileHashes(home)).toEqual(before);
  });

  test("a copy that differs from the original is found", () => {
    seedHome();
    const { snapshot } = prepare(image("1"));
    expect(() => verifySnapshot(home, snapshot!)).not.toThrow();
    const copy = join(home, "backups", snapshot!, "files/opencodex-home/config.json");
    const content = readFileSync(copy, "utf8");
    writeFileSync(copy, content.replace("provider-key-before", "provider-key-beforf"));
    expect(() => verifySnapshot(home, snapshot!)).toThrow("the copy of config.json differs");
  });

  test("neither side removes the copy of the other: container start and npm update", () => {
    seedHome();
    const other = createStateSnapshot({ home, roots: { "codex-home": codexHome }, attemptId: "npm-update-running" });
    const { snapshot } = prepare(image("1"));
    expect(existsSync(other.path)).toBe(true);
    expect(backups()).toEqual([snapshot!, "update-npm-update-running"].sort());
    // An npm update removes attempts whose new version never went live. This one did.
    createStateSnapshot({ home, roots: { "codex-home": codexHome }, attemptId: "npm-update-later" });
    expect(backups()).toEqual([snapshot!, "update-npm-update-later"].sort());
  });

  test("a container upgrade keeps the copy that a rolled back npm update left", () => {
    seedHome();
    const attempt = "npm-update-rolled-back";
    const npm = createStateSnapshot({ home, roots: { "codex-home": codexHome }, attemptId: attempt, activationPending: true });
    markStateSnapshotSwapped(npm);
    settleActivationSnapshot({ home, attempt, outcome: "rolled_back" });
    const kept = fileHashes(npm.path);
    const first = serve("1").snapshot!;
    serve("2", "2.101.0");
    expect(readJson(`backups/${first}/update-snapshot-complete.json`).retired).toBe(true);
    serve("3", "2.102.0");
    expect(backups()).not.toContain(first);
    expect(fileHashes(npm.path)).toEqual(kept);
  });

  // Root ignores the permissions that stop the removal.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a removal that was cut off blocks no start", () => {
    seedHome();
    for (const stuck of ["files/opencodex-home", "."]) {
      const { snapshot } = serve("1");
      rmSync(join(home, "container-image.json"));
      const directory = join(home, "backups", snapshot!, stuck);
      chmodSync(directory, 0o500);
      try { expect(() => removeSnapshot(home, snapshot!), stuck).toThrow(); }
      finally { chmodSync(directory, 0o700); }
      expect(existsSync(join(home, "backups", snapshot!, "update-snapshot-fence.json")), stuck).toBe(true);
      expect(serve("1").kind, stuck).toBe("saved");
      rmSync(join(home, "container-image.json"));
    }
  });

  test("old copies are removed only when a later one serves their image too", () => {
    seedHome();
    const older = ["1", "2", "3"].map(digit => prepare(image(digit)).snapshot!);
    // The current one, and the last retired one.
    expect(backups()).toEqual(older.slice(1).sort());

    // Image 4 leaves a config that image 3 cannot read. The copy for image 3 has to stay from now on.
    const forImage3 = prepare(image("4", "2.101.0", { config: 3 })).snapshot!;
    recordFormats(home, "2.101.0", { config: 3 });
    const newer = ["5", "6", "7"].map(digit => prepare(image(digit, "2.101.0", { config: 3 })).snapshot!);
    expect(backups()).toEqual([forImage3, newer[1]!, newer[2]!].sort());
  });
});

describe("one owner of the volume", () => {
  test("a volume that another server uses is refused, and a failed preparation gives it back", async () => {
    seedHome();
    const other = script(`
      const { acquireSpendLedgerOwner } = await import("./src/lib/spend-ledger-owner.ts");
      acquireSpendLedgerOwner(process.env.OPENCODEX_HOME);
      console.log("held"); setInterval(() => {}, 1000);
    `);
    try {
      expect(await line(other)).toBe("held");
      const before = fileHashes(home);
      // An image from before the home lease holds only the spend-ledger lock.
      expect(() => prepare(image("1"))).toThrow(/already owns this spend ledger/);
      expect(() => restore()).toThrow(/already owns this spend ledger/);
      expect(fileHashes(home)).toEqual(before);
    } finally { other.kill("SIGKILL"); await other.exited; }
    expect(prepare(image("1")).kind).toBe("saved");
  }, watchdogMs(30_000));

  test("state that another image wrote while this one waited for the lock is checked again", async () => {
    seedHome();
    prepare(image("1"));
    const other = script(`
      const { acquireHomeLease } = await import("./src/runtime/home-lease.ts");
      const { recordFormats } = await import("./tests/helpers/container-state.ts");
      const lease = acquireHomeLease({ configDir: process.env.OPENCODEX_HOME, role: "cli" });
      console.log("held");
      await Bun.sleep(700);
      recordFormats(process.env.OPENCODEX_HOME, "2.101.0", { config: 3 });
      lease.release();
    `);
    expect(await line(other)).toBe("held");
    expect(() => prepare(image("1"))).toThrow(/config is format 3 here, and version 2.100.0 reads formats 1 to 2/);
    expect(await other.exited).toBe(0);
  }, watchdogMs(30_000));

  test("the server takes the locks over, opens its stores and gives them back when it stops", async () => {
    seedHome();
    const run = script(`
      const { prepareState, stateHomes } = await import("./docker/state.ts");
      const { handOverServerOwnership } = await import("./src/server/index/spend-ledger-lifecycle.ts");
      const { existsSync } = await import("node:fs");
      const image = ${JSON.stringify(image("1"))};
      const { ownership } = prepareState(stateHomes(), image);
      handOverServerOwnership(ownership);
      const affinity = process.env.OPENCODEX_HOME + "/codex-affinity.sqlite";
      const early = existsSync(affinity);
      const { startServer } = await import("./src/server/index.ts");
      const opened = existsSync(affinity);
      const probe = () => Bun.spawnSync([process.execPath, "-e", 'const { prepareState, stateHomes } = await import("./docker/state.ts"); prepareState(stateHomes(), ' + JSON.stringify(image) + ').ownership.release();']).exitCode;
      const waiting = probe();
      const server = startServer(0);
      const serving = probe();
      await server.stop(true);
      const stopped = probe();
      console.log(JSON.stringify({ early, opened, waiting, serving, stopped }));
      process.exit(0);
    `);
    const output = await new Response(run.stdout as ReadableStream).text();
    expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual({ early: false, opened: true, waiting: 1, serving: 1, stopped: 0 });
  }, watchdogMs(60_000));
});

const WAY_OUT = /state-manifest\.json is damaged .*Start exactly the image that ran last.*If that image refuses as well or this message comes back, restore the volume backup\. Without a backup, move state-manifest\.json out of the volume and start that image again/;

describe("state of a later image", () => {
  test("M12: an image refuses formats only a later one reads, and changes no file at all", () => {
    seedHome();
    prepare(image("1"));
    const refused = (pattern: RegExp) => {
      const before = fileHashes(root, { locks: true });
      expect(() => prepare(image("1"))).toThrow(pattern);
      expect(() => prepare(image("2"))).toThrow(pattern);
      expect(fileHashes(root, { locks: true })).toEqual(before);
    };
    recordFormats(home, "2.101.0", { auth: 2 });
    refused(/auth is format 2 here, and version 2.100.0 reads format 1/);

    rmSync(stateManifestPath(home));
    recordFormats(home, "2.101.0");
    const manifest = readJson("state-manifest.json");
    writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, "future-ledger": { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" } } });
    refused(/future-ledger is format 2 here and unknown to version 2.100.0/);

    writeFile(stateManifestPath(home), { ...manifest, schema: 2 });
    refused(/written by a newer OpenCodex \(schema 2\)/);

    // Without a manifest the config itself still says so.
    rmSync(stateManifestPath(home));
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    refused(/config.json is format 3 here/);
  });

  test("without a usable record the manifest says for which formats a copy is", () => {
    seedHome();
    serve("1");
    const formats = { config: 3, "client-link-state": 2 };
    for (const content of ["{", undefined]) {
      serve("2", "2.101.0", formats);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
      const path = join(home, "container-image.json");
      if (content) writeFile(path, content); else rmSync(path);
      const { snapshot, previousVersion } = serve("3", "2.102.0", { ...formats, config: 4 });
      expect(previousVersion).toBe("2.101.0");
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 4 });
      expect(restore()).toMatchObject({ snapshot, version: "2.101.0" });
      expect(readJson("config.json").openaiProviderTierVersion).toBe(3);
    }
    // Only the config shows the format: a start raised it and failed early, or the manifest is lost as well.
    for (const lost of [["container-image.json"], ["container-image.json", "state-manifest.json"]]) {
      serve("2", "2.101.0", formats);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 4 });
      for (const path of lost) rmSync(join(home, path));
      const { snapshot, previousVersion } = serve("4", "2.103.0", { ...formats, config: 5 });
      // Version 2.101.0 wrote the manifest, but it cannot read this config.
      expect(previousVersion, String(lost)).toBeNull();
      expect(listSnapshots(home).at(-1)).toMatch(/for an image that kept no record {2}\(default\)$/);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 5 });
      expect(restore(), String(lost)).toMatchObject({ snapshot, version: null });
      expect(readJson("config.json").openaiProviderTierVersion).toBe(4);
      expect(() => prepare(image("2", "2.101.0", formats))).toThrow(/format 4 here, and version 2\.101\.0 reads/);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    }
  });

  test("a damaged manifest stops an upgrade, and the image that ran before still starts and rebuilds it", () => {
    seedHome();
    serve("1");
    const manifest = readJson("state-manifest.json");
    const { config: _config, ...withoutConfig } = manifest.stores;
    const damaged = [
      "{", "[]", { ...manifest, homeId: "short" }, { ...manifest, stores: withoutConfig },
      { ...manifest, stores: { ...manifest.stores, "usage-ledger": "broken" } },
      // A store from after the first manifest, which both images know.
      { ...manifest, stores: { ...manifest.stores, "feature-safety": "broken" } },
      // A lock file. The restore of the npm updater skips such rows here and rejects them later.
      { ...manifest, stores: { ...manifest.stores, "container-image": { ...manifest.stores["container-image"], format: "broken" } } },
      { ...manifest, stores: { ...manifest.stores, "codex-affinity": { format: 0, minReader: 1, kind: "derived", rollback: "keep" } } },
      // Only the restore reads this field.
      { ...manifest, stores: { ...manifest.stores, "usage-ledger": { ...manifest.stores["usage-ledger"], minReader: "x" } } },
    ];
    for (const content of damaged) {
      writeFile(stateManifestPath(home), content);
      const before = fileHashes(home);
      // Its copy could not be restored once the new image has raised a format.
      expect(() => prepare(image("2", "2.101.0", { config: 3 })), JSON.stringify(content).slice(0, 40)).toThrow(WAY_OUT);
      expect(fileHashes(home)).toEqual(before);

      // The way out that the message names, up to a rollback of the upgrade.
      expect(serve("1").kind).toBe("same-image");
      expect(prepare(image("2", "2.101.0", { config: 3 }))).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
      recordFormats(home, "2.101.0", { config: 3 });
      expect(restore().version).toBe("2.100.0");
      expect(readJson("config.json")).toEqual(CONFIG);
      expect(serve("1").kind).toBe("saved");
    }
  });

  test("without a manifest the record still says for which image a copy is", () => {
    seedHome();
    serve("1");
    serve("2", "2.101.0", { config: 3 });
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    rmSync(stateManifestPath(home));
    const { previousVersion, snapshot } = prepare(image("3", "2.102.0", { config: 4 }));
    expect(previousVersion).toBe("2.101.0");
    expect(readJson(`backups/${snapshot}/files/opencodex-home/state-manifest.json`).stores.config.format).toBe(3);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 4 });
    recordFormats(home, "2.102.0", { config: 4 });
    expect(restore()).toMatchObject({ snapshot, version: "2.101.0" });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(3);
    expect(prepare(image("2", "2.101.0", { config: 3 })).kind).toBe("saved");
  });

  test("without a manifest the formats of the recorded image count", () => {
    seedHome();
    serve("1");
    serve("2", "2.101.0", { auth: 2, "feature-safety": 2 });
    rmSync(stateManifestPath(home));
    const before = fileHashes(root, { locks: true });
    expect(() => prepare(image("1"))).toThrow(/(?=.*auth is format 2 here)(?=.*feature-safety is format 2 here)/);
    expect(fileHashes(root, { locks: true })).toEqual(before);
    // The recorded image starts, and so does a later one, whose copy keeps the formats.
    expect(prepare(image("2", "2.101.0", { auth: 2, "feature-safety": 2 })).kind).toBe("same-image");
    const { snapshot } = prepare(image("3", "2.102.0", { auth: 2, "feature-safety": 2, config: 3 }));
    const { stores } = readJson(`backups/${snapshot}/files/opencodex-home/state-manifest.json`);
    expect([stores.auth.format, stores["feature-safety"].format, stores.config.format]).toEqual([2, 2, 2]);
  });

  test("a new volume whose first image failed early is open to a later image", () => {
    expect(prepare(image("1")).kind).toBe("saved");
    writeFile(join(home, "config.json"), CONFIG);
    expect(prepare(image("2", "2.101.0", { config: 3 }))).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
  });

  test("a start that was killed between the baseline manifest and the record is repeated for the same image", () => {
    seedHome();
    serve("1");
    const second = serve("2", "2.101.0", { config: 3 }).snapshot!;
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    rmSync(stateManifestPath(home));
    const third = image("3", "2.102.0", { config: 4 });
    const killed = (): void => {
      const recorded = readFileSync(join(home, "container-image.json"), "utf8");
      prepare(third);
      writeFile(join(home, "container-image.json"), recorded);
    };
    killed();
    // The image before it still has its own clean copy.
    expect(prepare(image("2", "2.101.0", { config: 3 }))).toMatchObject({ kind: "same-image", snapshot: second });
    killed();
    const { previousVersion, snapshot } = prepare(third);
    expect(previousVersion).toBe("2.101.0");
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 4 });
    recordFormats(home, "2.102.0", { config: 4 });
    expect(restore()).toMatchObject({ snapshot, version: "2.101.0" });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(3);
  });

  test("the way out of a damaged manifest works whatever else is damaged, for a start and a restore", () => {
    const formats = { config: 3 };
    const usable = () => record();
    const cases: Record<string, () => unknown> = {
      "after a rollback": () => { restore(); return usable(); },
      "damaged record": () => "{",
      "missing record": () => undefined,
      "no image id": () => ({ ...usable(), id: "2" }),
      "no reads": () => ({ ...usable(), id: null, reads: null }),
      "an empty record": () => ({ ...usable(), id: null, reads: null, snapshot: null }),
      "a readable row of a later image": () => usable(),
    };
    for (const [name, damage] of Object.entries(cases)) {
      rmSync(home, { recursive: true, force: true });
      mkdirSync(home, { mode: 0o700 });
      seedHome();
      serve("1");
      const { snapshot } = serve("2", "2.101.0", formats);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
      const content = damage();
      const manifest = readJson("state-manifest.json");
      writeFile(stateManifestPath(home), name.startsWith("a readable")
        ? { ...manifest, stores: { ...manifest.stores, "usage-ledger": "broken", auth: { ...manifest.stores.auth, format: 2 } } } : "{");
      if (content === undefined) rmSync(join(home, "container-image.json")); else writeFile(join(home, "container-image.json"), content);
      const before = fileHashes(home);
      expect(() => prepare(image("3", "2.102.0", { config: 4, auth: 2 })), name).toThrow(WAY_OUT);
      for (const requested of [undefined, snapshot!]) expect(() => restore(requested), name).toThrow(WAY_OUT);
      // First step: the image that ran last. Second step, because it refuses as well.
      expect(() => prepare(image("2", "2.101.0", formats)), name).toThrow(/is damaged|auth is format 2/);
      expect(fileHashes(home), name).toEqual(before);
      rmSync(stateManifestPath(home));
      serve("2", "2.101.0", formats);
      expect(serve("2", "2.101.0", formats).kind, name).toBe("same-image");
      expect(serve("3", "2.102.0", { config: 4, auth: 2 }), name).toMatchObject({ kind: "saved", previousVersion: "2.101.0" });
    }
  });

  test("a damaged manifest does not stop the way back to the image that ran last, which rebuilds it", () => {
    seedHome();
    serve("1");
    const manifest = readJson("state-manifest.json");
    for (const content of ["{", { ...manifest, stores: { ...manifest.stores, "feature-safety": "broken" } }]) {
      writeFile(stateManifestPath(home), content);
      const next = image("2", "2.101.0", { config: 3 });
      expect(() => prepare(next)).toThrow(WAY_OUT);
      expect(restore(undefined, next.id)).toEqual({ snapshot: null, version: "2.100.0", changed: 0 });
      expect(serve("1").kind).toBe("same-image");
      expect(readJson("state-manifest.json").homeId).toBe(manifest.homeId);
    }
  });

  test("a restore refuses a damaged manifest also when both images read every format", () => {
    seedHome();
    for (const [store, damage] of [["usage-ledger", { minReader: "x" }], ["usage-ledger", { kind: "bogus" }], ["usage-ledger", { rollback: "bogus" }],
      ["container-image", { format: "broken" }], ["home-lease", { format: 0 }], ["codex-affinity", { format: "broken", rollback: undefined }]] as const) {
      serve("1");
      const { snapshot } = serve("2", "2.101.0");
      const manifest = readJson("state-manifest.json");
      writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, [store]: { ...manifest.stores[store], ...damage } } });
      const before = fileHashes(home);
      expect(() => restore()).toThrow(WAY_OUT);
      expect(fileHashes(home)).toEqual(before);
      // The first step of the message is enough here.
      expect(serve("2", "2.101.0")).toMatchObject({ kind: "same-image", snapshot });
      expect(restore()).toMatchObject({ snapshot, changed: 0 });
    }
  });

  test("an unfinished restore that has lost its manifest names the steps by hand", () => {
    seedHome();
    serve("1");
    const { snapshot } = serve("2", "2.101.0", { config: 3 });
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    const fence = join(home, "backups", snapshot!, "update-snapshot-fence.json");
    writeFile(fence, { ...JSON.parse(readFileSync(fence, "utf8")), state: "in-progress" });
    const { stores, ...manifest } = readJson("state-manifest.json");
    const brokenLock = { ...manifest, stores: { ...stores, "container-image": { ...stores["container-image"], format: "broken" } } };
    const brokenUnknown = { ...manifest, stores: { ...stores, "future-lock": { format: 0, minReader: 1, kind: "derived", rollback: "keep" } } };
    for (const content of ["{", brokenLock, brokenUnknown, { ...manifest, stores, schema: 2 }, undefined]) {
      if (content) writeFile(stateManifestPath(home), content); else rmSync(stateManifestPath(home));
      const before = fileHashes(home);
      for (const name of [undefined, snapshot!]) expect(() => restore(name)).toThrow(new RegExp(`cannot go on\\. Restore the volume backup\\. Without a backup, [^]*backups[\\\\/]${snapshot}\n[^]*  3\\. `));
      expect(fileHashes(home)).toEqual(before);
    }
  });

  test("a restore does not call a manifest damaged that it cannot judge", () => {
    seedHome();
    serve("1");
    const { snapshot } = serve("2", "2.101.0", { config: 3 });
    const text = readFileSync(stateManifestPath(home), "utf8");
    const refused = (pattern: RegExp) => {
      for (const attempt of [() => restore(), () => restore(snapshot!), () => restore(undefined, imageId("9"))]) {
        expect(attempt).toThrow(pattern);
        expect(attempt).not.toThrow(/damaged|out of the volume/);
      }
    };
    writeFile(stateManifestPath(home), { ...JSON.parse(text), schema: 2 });
    refused(/was written by a later image \(schema 2\)\. Repeat this step with that image/);
    rmSync(stateManifestPath(home));
    mkdirSync(stateManifestPath(home));
    refused(/could not be read \(EISDIR\)\. Make it readable and repeat this step/);
    rmSync(stateManifestPath(home), { recursive: true });
    writeFile(stateManifestPath(home), text);
    expect(restore()).toMatchObject({ snapshot, version: "2.100.0" });
  });

  test("a broken row that any image may rebuild is left out of the formats of a copy", () => {
    seedHome();
    serve("1");
    serve("2", "2.101.0", { config: 3 });
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    const manifest = readJson("state-manifest.json");
    writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, "codex-affinity": { format: 0, minReader: 1, kind: "derived", rollback: "rebuild" } } });
    rmSync(join(home, "container-image.json"));
    const { snapshot } = serve("3", "2.102.0", { config: 4 });
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 4 });
    // The second time reads the record that the first one wrote.
    for (let attempt = 0; attempt < 2; attempt += 1) expect(restore()).toMatchObject({ snapshot, version: "2.101.0" });
  });

  test("a damaged row of an unknown store stops an upgrade until the manual steps are done", () => {
    seedHome();
    serve("1");
    const manifest = readJson("state-manifest.json");
    writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, "future-lock": { format: 0, minReader: 1, kind: "derived", rollback: "keep" } } });
    const next = image("2", "2.101.0", { config: 3 });
    expect(() => prepare(next)).toThrow(WAY_OUT);
    // The image that ran last keeps rows it does not know, so only the second step helps.
    expect(serve("1").kind).toBe("same-image");
    expect(() => prepare(next)).toThrow(WAY_OUT);
    rmSync(stateManifestPath(home));
    expect(serve("1").kind).toBe("same-image");
    expect(prepare(next)).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
  });

  test("the marker of a baseline manifest is not a version", () => {
    seedHome();
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    rmSync(stateManifestPath(home));
    const target = image("2", "2.101.0", { config: 3 });
    prepare(target);
    // As after a kill before the record was written.
    rmSync(join(home, "container-image.json"));
    expect(prepare(target).previousVersion).toBeNull();
    expect(listSnapshots(home).join()).not.toContain("unknown");
  });

  test("a damaged manifest whose readable row shows a newer format stops every image", () => {
    seedHome();
    prepare(image("1"));
    const manifest = readJson("state-manifest.json");
    const config = { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" };
    writeFile(stateManifestPath(home), { ...manifest, stores: { ...manifest.stores, "usage-ledger": "broken", config } });
    expect(() => prepare(image("1"))).toThrow(/config is format 3 here/);
  });
});

describe("going back to the previous image", () => {

  test("M11: only what it cannot read comes back, with the current logins and the files of the new image", () => {
    seedHome();
    writeFile(join(home, "link/client-link.json"), LINK);
    serve("1");
    const { snapshot } = prepare(image("2", "2.101.0", { config: 3 }));

    // The new image migrates the config, renews a login, records usage and changes a link record.
    const migrated = { ...CONFIG, openaiProviderTierVersion: 3, connectTimeoutMs: 9_000,
      providers: { mine: { ...CONFIG.providers.mine, apiKey: "provider-key-after" } }, apiKeys: [{ id: "new", key: "client-key-after" }] };
    writeFile(join(home, "config.json"), migrated);
    writeFile(join(home, "auth.json"), { marker: "secret-auth-renewed" });
    appendFileSync(join(home, "usage.jsonl"), "{\"request\":2}\n");
    writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
    recordFormats(home, "2.101.0", { config: 3 });
    expect(() => prepare(image("1"))).toThrow(/config is format 3 here, and version 2.100.0 reads formats 1 to 2/);
    const kept = fileHashes(home);

    expect(restore()).toMatchObject({ snapshot, version: "2.100.0" });
    const config = readJson("config.json");
    expect(config.openaiProviderTierVersion).toBe(2);
    expect(config).not.toHaveProperty("connectTimeoutMs");
    expect(config.providers.mine.apiKey).toBe("provider-key-after");
    expect(config.apiKeys).toEqual([{ id: "new", key: "client-key-after" }]);
    expect(readJson(`backups/${snapshot}/live/opencodex-home/config.json`)).toEqual(migrated);
    const after = fileHashes(home);
    for (const path of ["auth.json", "codex-accounts.json", "service-api-token", "admin-api-token", "child/link-key", "usage.jsonl", "link/client-link.json"]) {
      expect(after[path], path).toBe(kept[path]!);
    }

    // A rollback that failed after this step starts over with the same command.
    const restored = fileHashes(home);
    expect(restore()).toEqual({ snapshot: snapshot!, version: "2.100.0", changed: 0 });
    expect({ ...fileHashes(home), "container-image.json": "" }).toEqual({ ...restored, "container-image.json": "" });

    expect(prepare(image("1"))).toMatchObject({ kind: "saved", previousVersion: "2.100.0" });
    expect(prepare(image("1")).kind).toBe("same-image");
    // The next upgrade saves the state again.
    expect(prepare(image("2", "2.101.0", { config: 3 })).kind).toBe("saved");
  });

  test("a config raised by a start that failed before the manifest comes back too", () => {
    seedHome();
    serve("1");
    const { snapshot } = prepare(image("2", "2.101.0", { config: 3 }));
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    expect(readJson("state-manifest.json").stores.config.format).toBe(2);
    expect(restore()).toMatchObject({ snapshot, version: "2.100.0" });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test("M10: nothing is restored when the previous image reads everything", () => {
    seedHome();
    writeFile(join(home, "link/client-link.json"), LINK);
    serve("1");
    const { snapshot } = prepare(image("2", "2.101.0"));
    writeFile(join(home, "config.json"), { ...CONFIG, connectTimeoutMs: 9_000, fieldOfTheNewImage: { kept: true } });
    writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
    const kept = fileHashes(home);
    expect(restore()).toEqual({ snapshot: snapshot!, version: "2.100.0", changed: 0 });
    expect({ ...fileHashes(home), "container-image.json": "" }).toEqual({ ...kept, "container-image.json": "" });
    expect(prepare(image("1")).kind).toBe("saved");
    expect(readJson("config.json").fieldOfTheNewImage).toEqual({ kept: true });
  });

  test("an image that did not use the volume last has nothing to restore", () => {
    seedHome();
    // Without any record, and with the copy that image 2 took for image 1.
    expect(restore(undefined, imageId("9"))).toEqual({ snapshot: null, version: null, changed: 0 });
    serve("1");
    const { snapshot } = serve("2", "2.101.0", { config: 3 });
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3, connectTimeoutMs: 9_000 });
    const before = fileHashes(home);
    expect(restore(undefined, imageId("3"))).toEqual({ snapshot: null, version: "2.101.0", changed: 0 });
    expect(fileHashes(home)).toEqual(before);
    // Not when the earlier image could not read the volume.
    const manifest = readFileSync(stateManifestPath(home), "utf8");
    recordFormats(home, "2.103.0", { auth: 2, config: 3 });
    expect(() => restore(undefined, imageId("3"))).toThrow(/auth is format 2 here, and version 2.101.0 reads format 1/);
    writeFileSync(stateManifestPath(home), manifest);
    // Image 2 itself can go back, and so can image 3 when the copy is named.
    expect(restore(snapshot!, imageId("3")).changed).toBeGreaterThan(0);
    expect(readJson("config.json")).toEqual(CONFIG);
  });

  test("a home from before the manifest can go back after its first upgrade", () => {
    seedHome();
    rmSync(stateManifestPath(home));
    const { snapshot } = prepare(image("2", "2.101.0", { config: 3 }));
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    expect(restore()).toMatchObject({ snapshot, version: null });
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
    expect(readJson("state-manifest.json").stores.config.format).toBe(2);
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test("a newer link record brings the whole group back", () => {
    seedHome();
    writeFile(join(home, "link/client-link.json"), LINK);
    serve("1");
    prepare(image("2", "2.101.0", { "client-link-state": 2 }));
    writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
    recordFormats(home, "2.101.0", { "client-link-state": 2 });
    expect(restore().changed).toBeGreaterThan(0);
    expect(readJson("link/client-link.json").alias).toBe("before");
  });

  test("a newer login store refuses the restore and leaves every file alone", () => {
    seedHome();
    serve("1");
    prepare(image("2", "2.101.0", { auth: 2, config: 3 }));
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    // With the config row raised, and after a start that failed before it raised that row.
    for (const formats of [{ auth: 2 }, { auth: 2, config: 3 }]) {
      recordFormats(home, "2.101.0", formats);
      const before = fileHashes(home);
      expect(() => restore()).toThrow(/cannot read current store auth at format 2/);
      expect(fileHashes(home)).toEqual(before);
    }
    expect(prepare(image("2", "2.101.0", { auth: 2, config: 3 })).kind).toBe("same-image");
  });

  test("a restore to another Codex home is refused and does not block the image that is running", () => {
    seedHome();
    serve("1");
    const next = image("2", "2.101.0", { config: 3 });
    prepare(next);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const before = fileHashes(home);
    expect(() => restoreSavedState({ home, codexHome: join(root, "elsewhere") }, next)).toThrow(/does not match restore root: codex-home/);
    expect(fileHashes(home)).toEqual(before);
    expect(prepare(next).kind).toBe("same-image");
    expect(restore().version).toBe("2.100.0");
  });

  test("an update record that cannot be read refuses the start before the state is saved", () => {
    seedHome();
    writeFile(join(home, "backups/update-npm-update-0001/update-snapshot-fence.json"), "{");
    const before = fileHashes(root, { locks: true });
    expect(() => prepare(image("1"))).toThrow(/unfinished state restore cannot be ruled out/);
    expect(fileHashes(root, { locks: true })).toEqual(before);
  });

  test("an interrupted restore blocks every start until it is finished", () => {
    seedHome();
    serve("1");
    const { snapshot } = prepare(image("2", "2.101.0", { config: 3 }));
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const fence = join(home, "backups", snapshot!, "update-snapshot-fence.json");
    writeFile(fence, { ...JSON.parse(readFileSync(fence, "utf8")), state: "in-progress" });
    for (const target of [image("1"), image("2", "2.101.0", { config: 3 })]) expect(() => prepare(target)).toThrow(/restore of .* did not finish/);
    restore();
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test("a damaged receipt refuses the restore before it begins, so the newer image still starts", () => {
    seedHome();
    serve("1");
    // Without anything to put back, it does not matter.
    const compatible = serve("2", "2.101.0").snapshot!;
    writeFile(join(home, "backups", compatible, "update-snapshot-receipt.json"), "{");
    expect(restore()).toEqual({ snapshot: compatible, version: "2.100.0", changed: 0 });
    serve("1");
    const { snapshot } = serve("2", "2.101.0", { config: 3 });
    const directory = join(home, "backups", snapshot!);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    for (const receipt of [{ state: "complete", createdByRestore: null }, { state: "complete" }, { createdByRestore: "config.json" }, "null", "{"]) {
      writeFile(join(directory, "update-snapshot-receipt.json"), receipt);
      const before = fileHashes(home);
      for (const name of [undefined, snapshot!]) expect(() => restore(name)).toThrow("the receipt of an earlier restore attempt is invalid");
      expect(fileHashes(home)).toEqual(before);
      expect(JSON.parse(readFileSync(join(directory, "update-snapshot-fence.json"), "utf8")).state).toBe("complete");
      expect(prepare(image("2", "2.101.0", { config: 3 }))).toMatchObject({ kind: "same-image", snapshot });
    }
  });

  test.skipIf(process.platform === "win32")("a restore by name can be repeated when only the mode of a file differs", () => {
    seedHome();
    const link = join(home, "link/client-link.json");
    writeFile(link, LINK);
    chmodSync(link, 0o644);
    serve("1");
    const formats = { "client-link-state": 2 };
    const first = serve("2", "2.101.0", formats).snapshot!;
    writeFile(link, { ...LINK, alias: "after" });
    expect(restore()).toMatchObject({ snapshot: first, version: "2.100.0" });
    const kept = join(home, "backups", first, "live/opencodex-home/link/client-link.json");
    const copy = readFileSync(kept, "utf8");
    // The newer image writes the same link again, with private permissions.
    serve("2", "2.101.0", formats);
    chmodSync(link, 0o600);
    expect(restore(first)).toMatchObject({ snapshot: first, version: "2.100.0" });
    expect(readJson("link/client-link.json")).toEqual(LINK);
    expect(statSync(link).mode & 0o777).toBe(0o644);
    expect(readFileSync(kept, "utf8")).toBe(copy);
    expect(serve("1").kind).toBe("saved");
  });

  // Root ignores the permissions that make the write fail.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a restore that failed halfway restores the remaining files when it is repeated", () => {
    seedHome();
    writeFile(join(home, "link/client-link.json"), LINK);
    serve("1");
    const formats = { config: 3, "client-link-state": 2 };
    const { snapshot } = serve("2", "2.101.0", formats);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
    // Written last, because a repeated restore reads there which stores are still in a later format.
    expect((readSnapshotManifest(join(home, "backups", snapshot!)) as { entries: { source: string }[] }).entries.at(-1)!.source).toBe("state-manifest.json");
    chmodSync(join(home, "link"), 0o500);
    try { expect(() => restore()).toThrow(`the restore of ${snapshot} did not finish`); }
    finally { chmodSync(join(home, "link"), 0o700); }
    // Some files are back and the link record is not.
    expect(readJson("config.json").openaiProviderTierVersion).toBe(2);
    expect(readJson("state-manifest.json").stores["client-link-state"].format).toBe(2);
    expect(readJson("link/client-link.json").alias).toBe("after");
    expect(() => prepare(image("1"))).toThrow(/did not finish/);
    expect(restore()).toMatchObject({ snapshot, version: "2.100.0" });
    expect(readJson("link/client-link.json")).toEqual(LINK);
    expect(readJson("state-manifest.json").stores["client-link-state"].format).toBe(1);
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test("while one restore is unfinished, only that one can go on", () => {
    seedHome();
    serve("1");
    const older = prepare(image("2", "2.101.0", { config: 3 })).snapshot!;
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    recordFormats(home, "2.101.0", { config: 3 });
    const newer = serve("3", "2.102.0", { config: 3 }).snapshot!;
    const fence = join(home, "backups", older, "update-snapshot-fence.json");
    writeFile(fence, { ...JSON.parse(readFileSync(fence, "utf8")), state: "in-progress" });
    const before = fileHashes(home);
    for (const name of [undefined, newer]) expect(() => restore(name)).toThrow(`the restore of ${older} did not finish`);
    expect(fileHashes(home)).toEqual(before);

    // A record that cannot be read may hide another one, so this one does not go on either.
    const unreadable = join(home, "backups/update-npm-update-0001");
    writeFile(join(unreadable, "update-snapshot-fence.json"), "{");
    const uncertain = fileHashes(home);
    expect(() => restore(older)).toThrow(/unfinished state restore cannot be ruled out/);
    expect(fileHashes(home)).toEqual(uncertain);
    rmSync(unreadable, { recursive: true });
    // The second time as after a kill between the finished restore and the record.
    const unrecorded = readFileSync(join(home, "container-image.json"), "utf8");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      writeFile(join(home, "container-image.json"), unrecorded);
      expect(restore(older).version).toBe("2.100.0");
      // The next rollback still goes back one image, as it would have before the interruption.
      expect(record().snapshot).toBe(newer);
    }
    expect(restore()).toEqual({ snapshot: newer, version: "2.101.0", changed: 0 });
    expect(prepare(image("1")).kind).toBe("saved");
  });

  test("an earlier snapshot can be chosen, and bad names are refused", () => {
    seedHome();
    serve("1");
    const older = prepare(image("2", "2.101.0", { config: 3 })).snapshot!;
    writeFile(join(home, "config.json"), { ...CONFIG, connectTimeoutMs: 9_000 });
    recordFormats(home, "2.101.0", { config: 3 });
    const newer = prepare(image("3", "2.102.0", { config: 3 })).snapshot!;
    const lines = listSnapshots(home);
    expect(lines.find(text => text.startsWith(older))).toContain("for version 2.100.0");
    expect(lines.find(text => text.startsWith(newer))).toMatch(/for version 2\.101\.0 {2}\(default\)$/);
    for (const name of ["../../etc", "update-../x", "backups"]) expect(() => restore(name)).toThrow(/as "list" prints it/);
    expect(restore(older).version).toBe("2.100.0");
    expect(readJson("config.json")).toEqual(CONFIG);
  });

  test("without a default, a restore by name sets none, and the rollback then goes on without a restore", () => {
    seedHome();
    serve("1");
    const next = image("2", "2.101.0", { config: 3 });
    for (const damage of [{ snapshot: null }, { reads: null, snapshot: "../elsewhere" }, "{"]) {
      const { snapshot } = prepare(next);
      writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
      recordFormats(home, "2.101.0", { config: 3 });
      writeFile(join(home, "container-image.json"), typeof damage === "string" ? damage : { ...record(), ...damage });
      expect(() => restore()).toThrow(/no snapshot of an earlier image|cannot read|reads up to format 2/);
      expect(restore(snapshot!)).toMatchObject({ snapshot, version: "2.100.0" });
      expect(record().snapshot).toBeNull();
      expect(restore()).toEqual({ snapshot: null, version: "2.100.0", changed: 0 });
      // Not when the earlier image can no longer read the volume.
      recordFormats(home, "2.101.0", { config: 3 });
      expect(() => restore()).toThrow(/config is format 3 here/);
      rmSync(stateManifestPath(home));
      recordFormats(home, "2.100.0");
      expect(serve("1").kind).toBe("saved");
    }
  });

  test("without a sound manifest the restore names the way out and changes nothing", () => {
    seedHome();
    serve("1");
    const next = image("2", "2.101.0", { config: 3 });
    const { snapshot } = prepare(next);
    writeFile(join(home, "config.json"), { ...CONFIG, openaiProviderTierVersion: 3 });
    for (const [content, problem] of [[undefined, "is missing"], ["{", "is damaged"]] as const) {
      if (content) writeFile(stateManifestPath(home), content); else rmSync(stateManifestPath(home));
      const before = fileHashes(home);
      expect(() => restore()).toThrow(new RegExp(`state-manifest.json ${problem}.*Start exactly the image that ran last`));
      expect(fileHashes(home)).toEqual(before);
      // The rebuilt manifest keeps the id of the home, or the copy would belong to another one.
      expect(serve("2", "2.101.0", { config: 3 })).toMatchObject({ kind: "same-image", snapshot });
    }
    expect(restore()).toMatchObject({ snapshot, version: "2.100.0" });
    expect(readJson("config.json")).toEqual(CONFIG);
  });

  test("a volume without a snapshot says so", () => {
    removeSnapshot(home, serve("1").snapshot!);
    writeFile(join(home, "container-image.json"), { ...record(), snapshot: null });
    expect(() => restore()).toThrow("this volume has no snapshot of an earlier image");
    expect(listSnapshots(home)).toEqual([]);
  });

  test("the npm updater still restores link records of the same format", () => {
    seedHome();
    writeFile(join(home, "link/client-link.json"), LINK);
    const saved = createStateSnapshot({ home, roots: { "codex-home": codexHome }, attemptId: "npm-update-0001" });
    writeFile(join(home, "link/client-link.json"), { ...LINK, alias: "after" });
    expect(restoreState({ home, roots: { "codex-home": codexHome }, snapshotDir: saved.path }).ok).toBe(true);
    expect(readJson("link/client-link.json").alias).toBe("before");
  });
});
