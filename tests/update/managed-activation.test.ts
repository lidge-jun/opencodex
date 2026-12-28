import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createLegacyUpdateSession } from "../../src/update/orchestrated-session.mjs";
import { openManagedActivation } from "../../src/update/managed-activation.mjs";
import { runPnpmGlobalUpdate } from "../../src/update/pnpm-global-install.mjs";
import { helperPath, repoPath, repoRoot } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { createNpmStateSnapshot, settleActivationSnapshot } from "../../src/update/npm-state-snapshot.mjs";

let fixture: TempHome;
beforeEach(() => { fixture = createTempHome("ocx-managed-"); });
afterEach(() => fixture.remove());
const journal = () => fixture.path("update/journal.json");
const read = () => JSON.parse(readFileSync(journal(), "utf8"));

test("the Bun updater refuses an unknown journal before stopping the proxy or starting the installer", () => {
  mkdirSync(fixture.codexHome);
  mkdirSync(fixture.path("update"));
  writeFileSync(fixture.path("config.json"), JSON.stringify({ port: 23456, providers: {} }));
  const unknown = '{"schema":999,"kind":"update"}\n';
  writeFileSync(journal(), unknown);
  const child = spawnSync(process.execPath, [helperPath("update-bun-ownership-child.ts"), fixture.root, "success"],
    { cwd: repoRoot(), encoding: "utf8", timeout: 15000 });
  expect(child.status, child.stdout + child.stderr).toBe(1);
  const trace = child.stdout.split("\n").find(line => line.startsWith("UPDATE_LEASE_PROBE:"));
  expect(JSON.parse(trace!.slice("UPDATE_LEASE_PROBE:".length))).toEqual([expect.objectContaining({ phase: "after", reacquired: true })]);
  expect(readFileSync(journal(), "utf8")).toBe(unknown);
  expect(existsSync(fixture.path("update/journal.lock"))).toBe(false);
}, 20000);

const name = "@bitkyc08/opencodex";
const pkg = () => fixture.path("global", "v11", "node_modules", name);
function tree(root: string, version = "1.0.0") {
  for (const path of ["src/cli", "bin", "node_modules/bun/bin", "node_modules/zod"]) mkdirSync(join(root, path), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, version, dependencies: { bun: "1", zod: "1" } }));
  writeFileSync(join(root, "src/cli/index.ts"), "export {};");
  writeFileSync(join(root, "bin/ocx.mjs"), "x".repeat(1024));
  writeFileSync(join(root, "node_modules/bun/package.json"), "{}");
  writeFileSync(join(root, "node_modules/zod/package.json"), "{}");
  const bun = join(root, "node_modules/bun/bin/bun");
  writeFileSync(bun, "");
  truncateSync(bun, 10 * 1024 * 1024);
}

function options() {
  return { home: fixture.root, packageDir: pkg(), currentVersion: "1.0.0", targetVersion: "2.0.0" };
}
const openBun = () => openManagedActivation({ ...options(), manager: "bun" });
const archive = (attempt: string) => JSON.parse(readFileSync(fixture.path("update/attempts", attempt, "journal.json"), "utf8"));
async function enter() {
  const session = createLegacyUpdateSession({ home: fixture.root });
  expect(session.start().ok).toBe(true);
  expect((await session.enterMutation()).ok).toBe(true);
  return session;
}

test("managed admission needs its own update mutex and mutating marker", () => {
  tree(pkg());
  expect(openBun).toThrow(/mutex/);
  const session = createLegacyUpdateSession({ home: fixture.root });
  expect(session.start().ok).toBe(true);
  try {
    expect(openBun).toThrow(/marker/);
    expect(existsSync(journal())).toBe(false);
  } finally { session.finishPreflight(); }
});

test("a dead Node activation owner can be retried by Bun after the installer fence clears", async () => {
  tree(pkg());
  const moduleUrl = (file: string) => JSON.stringify(pathToFileURL(repoPath("src/update", file)).href);
  const node = spawnSync("node", ["--input-type=module", "-e", `
    import { openManagedActivation } from ${moduleUrl("managed-activation.mjs")};
    import { createLegacyUpdateSession } from ${moduleUrl("orchestrated-session.mjs")};
    const options = ${JSON.stringify(options())};
    const session = createLegacyUpdateSession({ home: options.home });
    if (!session.start().ok || !(await session.enterMutation()).ok) throw new Error("session refused");
    openManagedActivation({ ...options, manager: "bun" }).beforeSpawn();
    session.finish({ phase: "failed" });
  `], { encoding: "utf8", timeout: 10000 });
  expect(node.status, node.stderr).toBe(0);
  const interrupted = read();
  expect(interrupted.phase).toBe("pre_spawn");
  expect(existsSync(fixture.path("update/journal.lock"))).toBe(true);
  const session = await enter();
  try {
    const retry = openBun();
    expect(read().attempt).not.toBe(interrupted.attempt);
    expect(archive(interrupted.attempt).phase).toBe("recovery_required");
    retry.release();
  } finally { session.finish({ phase: "failed" }); }
}, 15000);

describe("managed activation", () => {
  let session: Awaited<ReturnType<typeof enter>>;
  beforeEach(async () => {
    tree(pkg());
    session = await enter();
  });
  afterEach(() => session.finish({ phase: "failed" }));

  test("Bun publishes before launch and commits only a verified tree without state backups or LKG", () => {
    const active = openBun();
    const start = read();
    expect(start).toMatchObject({ manager: "bun", phase: "pre_snapshot", snapshotPolicy: "not-required",
      from: { root: pkg(), version: "1.0.0" }, to: { root: pkg(), version: "2.0.0" } });
    expect(start.snapshot).toBeUndefined();
    expect(openBun).toThrow(/PID/);
    active.beforeSpawn();
    expect(read().phase).toBe("pre_spawn");
    tree(pkg(), "2.0.0");
    expect(active.finishBun(0)).toBe(pkg());
    expect(read()).toMatchObject({ phase: "committed", activeRoot: pkg(), to: { version: "2.0.0", identity: expect.any(String) } });
    expect(existsSync(fixture.path("backups"))).toBe(false);
    // Nothing has served yet, so the state snapshot of a version that npm rejected earlier stays.
    const rejected = createNpmStateSnapshot({ home: options().home, roots: {}, packageDir: pkg(), readerVersion: "2.0.0", attemptId: "rollback-0001" });
    settleActivationSnapshot({ home: options().home, attempt: "rollback-0001", outcome: "rolled_back" });
    const later = openManagedActivation({ ...options(), manager: "bun", currentVersion: "2.0.0", targetVersion: "2.0.0" });
    later.beforeSpawn();
    expect(later.finishBun(0)).toBe(pkg());
    expect(existsSync(rejected.path)).toBe(true);
    expect(readdirSync(fixture.path("global/v11/node_modules/@bitkyc08"))).toEqual(["opencodex"]);
    const next = openManagedActivation({ ...options(), manager: "bun", currentVersion: "2.0.0", targetVersion: "3.0.0" });
    expect(archive(start.attempt).phase).toBe("committed");
    next.release();
  });

  test.skipIf(process.platform === "win32")("a world-writable package folder is refused before the journal opens, a group-writable one is not", () => {
    const parent = fixture.path("global/v11/node_modules/@bitkyc08");
    chmodSync(parent, 0o777);
    expect(openBun).toThrow(/writable update directory/);
    expect(existsSync(journal())).toBe(false);
    chmodSync(parent, 0o775);
    openBun().release();
  });

  test.skipIf(process.platform === "win32").each(["bin", "store", "global/v11"])("a world-writable pnpm directory is refused before the journal opens: %s", shared => {
    const globalRoot = fixture.path("global/v11"), globalBinDir = fixture.path("bin"), store = fixture.path("store");
    const packagePath = join(store, "links/opencodex/node_modules", name);
    mkdirSync(globalBinDir);
    tree(packagePath);
    const open = () => openManagedActivation({ ...options(), manager: "pnpm", packageDir: packagePath, owner: { globalRoot, globalDir: fixture.path("global"),
      globalBinDir, commandPath: join(globalBinDir, "pnpm"), packagePath, version: "1.0.0", globalStore: true, store, storePath: store, virtualStoreDir: join(store, "links") } });
    chmodSync(fixture.path(shared), 0o777);
    expect(open).toThrow(/writable update directory/);
    expect(existsSync(journal())).toBe(false);
    chmodSync(fixture.path(shared), 0o775);
    open().release();
  });

  test.skipIf(process.platform === "win32")("a linked pnpm directory is followed only from folders that nobody else can change", () => {
    const real = fixture.path("real/bin"), links = fixture.path("links"), globalBinDir = join(links, "bin");
    mkdirSync(real, { recursive: true });
    mkdirSync(links);
    symlinkSync("../hop", globalBinDir);
    symlinkSync(real, fixture.path("hop"));
    const open = () => openManagedActivation({ ...options(), manager: "pnpm", owner: { globalRoot: fixture.path("global/v11"),
      globalDir: fixture.path("global"), globalBinDir, commandPath: join(globalBinDir, "pnpm"), packagePath: pkg(), version: "1.0.0" } });
    chmodSync(links, 0o777);
    expect(open).toThrow(/writable update directory/);
    expect(existsSync(journal())).toBe(false);
    chmodSync(links, 0o755);
    open().release();
    expect(read().pnpmBin).toBe(realpathSync.native(real));
    rmSync(fixture.path("hop"));
    symlinkSync("links/bin", fixture.path("hop"));
    expect(open).toThrow();
  });

  const pnpmOwner = (packagePath: string, version = "1.0.0") => {
    mkdirSync(fixture.path("bin"), { recursive: true });
    return { globalRoot: fixture.path("global/v11"), globalDir: fixture.path("global"), globalBinDir: fixture.path("bin"),
      commandPath: fixture.path("bin/pnpm"), packagePath, version };
  };
  test("an interrupted tag update whose package pnpm already switched can be retried", () => {
    const active = openManagedActivation({ ...options(), targetVersion: "latest", manager: "pnpm", owner: pnpmOwner(pkg()) });
    active.beforeSpawn();
    active.release();
    const next = fixture.path("global/v11/next/node_modules", name);
    tree(next, "2.0.0");
    const retry = () => openManagedActivation({ ...options(), manager: "pnpm", packageDir: next, currentVersion: "2.0.0", targetVersion: "latest", owner: pnpmOwner(next, "2.0.0") });
    truncateSync(join(next, "bin/ocx.mjs"), 0);
    expect(retry).toThrow();
    tree(next, "2.0.0");
    retry().release();
    expect(read()).toMatchObject({ phase: "cancelled", from: { root: next, version: "2.0.0" } });
  });
  test.skipIf(process.platform === "win32")("a package in a custom virtual store may move to a sibling that the pinned group links to, and nowhere else", () => {
    const store = fixture.path("virtual"), link = fixture.path("global/v11/node_modules", name);
    const at = (version: string, root = store) => { const path = join(root, "opencodex@" + version, "node_modules", name); tree(path, version); return path; };
    const select = (path: string) => { rmSync(link, { recursive: true, force: true }); symlinkSync(path, link); };
    const update = (path: string, linked = path) => {
      const old = at("1.0.0");
      select(old);
      const owner = pnpmOwner(old), active = openManagedActivation({ ...options(), manager: "pnpm", packageDir: old, owner });
      active.beforeSpawn();
      select(linked);
      return () => active.finishPnpm({ ok: true, phase: "done", version: "2.0.0", path, globalDir: owner.globalDir, globalBinDir: owner.globalBinDir } as never);
    };
    expect(update(at("2.0.0"), at("1.0.0"))).toThrow(/did not verify/);
    rmSync(journal());
    expect(update(at("2.0.0", fixture.path("elsewhere")))).toThrow(/did not verify/);
    rmSync(journal());
    const next = at("2.0.0");
    expect(update(next)()).toBe(next);
    expect(read()).toMatchObject({ phase: "committed", activeRoot: next });
  });

  test("a successful exit cannot commit the wrong version or retry a damaged package", () => {
    const active = openBun();
    active.beforeSpawn();
    expect(active.finishBun(0)).toBeUndefined();
    const failed = read();
    expect(failed.phase).toBe("recovery_required");
    truncateSync(join(pkg(), "bin/ocx.mjs"), 1);
    expect(openBun).toThrow(/integrity/);
    expect(read()).toEqual(failed);
    tree(pkg());
    openBun().release();
    expect(archive(failed.attempt)).toEqual(failed);
  });

  test("an interrupted preflight is cancelled only for the same physical installation", () => {
    openBun().release();
    const before = read();
    expect(before.phase).toBe("cancelled");
    const other = fixture.path("global/v11/node_modules/@bitkyc08/other");
    tree(other);
    const open = { ...before, phase: "pre_spawn", to: { root: before.to.root } };
    writeFileSync(journal(), JSON.stringify(open));
    expect(() => openManagedActivation({ ...options(), packageDir: other, manager: "bun" })).toThrow(/another installation/);
    expect(read()).toEqual(open);
    // A finished attempt of a former installation is archived and does not block this one.
    writeFileSync(journal(), JSON.stringify(before));
    openManagedActivation({ ...options(), packageDir: other, manager: "bun" }).release();
    expect(read().to.root).toBe(other);
    expect(archive(before.attempt).phase).toBe("cancelled");
  });

  test("replacement of the original directory with a same-version tree vetoes installer launch", () => {
    const active = openBun();
    renameSync(pkg(), fixture.path("previous"));
    tree(pkg());
    expect(() => active.beforeSpawn()).toThrow(/changed/);
    active.release();
    expect(read().phase).toBe("cancelled");
  });

  test("pnpm interruption after a group switch requires integrity verification of the newly observed package", () => {
    const globalBinDir = fixture.path("bin");
    mkdirSync(globalBinDir);
    const owner = { globalRoot: fixture.path("global/v11"), globalDir: fixture.path("global"), globalBinDir,
      commandPath: join(globalBinDir, "pnpm"), packagePath: pkg(), version: "1.0.0" };
    const active = openManagedActivation({ ...options(), manager: "pnpm", owner });
    active.beforeSpawn();
    active.release();
    const before = read();
    const next = fixture.path("global/v11/next/node_modules", name);
    tree(next, "2.0.0");
    const retry = () => openManagedActivation({ ...options(), manager: "pnpm", packageDir: next, currentVersion: "2.0.0",
      targetVersion: "3.0.0", owner: { ...owner, packagePath: next, version: "2.0.0" } });
    truncateSync(join(next, "bin/ocx.mjs"), 0);
    expect(retry).toThrow(/integrity/);
    expect(read()).toMatchObject({ phase: "recovery_required", attempt: before.attempt });
    tree(next, "2.0.0");
    retry().release();
    expect(archive(before.attempt).phase).toBe("recovery_required");
  });

  test("pnpm owns the active path switch and a different global group cannot retire its journal", () => {
    const globalBinDir = fixture.path("bin");
    mkdirSync(globalBinDir);
    const owner = { globalRoot: fixture.path("global/v11"), globalDir: fixture.path("global"), globalBinDir,
      commandPath: join(globalBinDir, "pnpm"), packagePath: pkg(), version: "1.0.0" };
    const activation = openManagedActivation({ ...options(), manager: "pnpm", owner });
    expect(read().phase).toBe("pre_snapshot");
    activation.beforeSpawn();
    const next = fixture.path("global/v11/next/node_modules", name);
    let path = pkg(), version = "1.0.0";
    const result = runPnpmGlobalUpdate({ packageName: name, ...options(), tag: "latest", owner,
      runPnpm(args) {
        if (args[0] === "list") return { status: 0, stdout: JSON.stringify([{ path: owner.globalRoot, dependencies: { [name]: { path, version } } }]) };
        expect(args[0]).toBe("add");
        expect(read().phase).toBe("pre_spawn");
        path = next;
        version = "2.0.0";
        tree(path, version);
        return { status: 0 };
      },
      verifyShims: active => ({ ok: active === next }),
    });
    expect(result).toMatchObject({ ok: true, path: next });
    expect(activation.finishPnpm(result)).toBe(next);
    const committed = read();
    expect(committed).toMatchObject({ manager: "pnpm", phase: "committed", activeRoot: next, snapshotPolicy: "not-required" });
    expect(existsSync(join(pkg(), "package.json"))).toBe(true);
    const updated = { ...options(), manager: "pnpm" as const, packageDir: next, currentVersion: version, targetVersion: "3.0.0",
      owner: { ...owner, packagePath: next, version } };
    const unfinished = { ...committed, phase: "pre_spawn" };
    writeFileSync(journal(), JSON.stringify(unfinished));
    expect(() => openManagedActivation({ ...updated, owner: { ...updated.owner, globalRoot: owner.globalDir } })).toThrow(/another installation/);
    expect(read()).toEqual(unfinished);
    writeFileSync(journal(), JSON.stringify(committed));
    openManagedActivation(updated).release();
    expect(archive(committed.attempt).phase).toBe("committed");
  });
});
