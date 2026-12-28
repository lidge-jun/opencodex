/**
 * Settling an interrupted change on request: what Retry in the dashboard asks for.
 *
 * It finishes or undoes what is already on disk, and never starts a change or edits a preference of its own.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mutateAsideProfiles } from "../../src/integrations/aside-profiles";
import { clinePendingPath } from "../../src/integrations/cline-io";
import { hermesProfileStore } from "../../src/integrations/hermes-profiles";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, recoverIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import { defaultIntegrationWriterLockSeams, type IntegrationWriterLockSeams } from "../../src/integrations/writer-lock";
import { handleManagementAPI } from "../../src/server/management-api";
import { setIntegrationMutationFlightTestHooks, setIntegrationPathTestHooks } from "../../src/server/management/integration-routes";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { CRASH_CONFIG, CRASH_MODEL } from "../helpers/integration-crash-child";
import { interruptLatestChange } from "../helpers/interrupted-integration";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root: string;
let home: string;
let store: IntegrationStateStore;
let config: OcxConfig;
let saves: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-settle-"));
  home = join(root, "home");
  store = createIntegrationStateStore(join(root, "store", "integrations"));
  config = structuredClone(CRASH_CONFIG);
  saves = 0;
  setIntegrationMutationFlightTestHooks({ store });
  usePaths({});
});
afterEach(() => {
  setIntegrationMutationFlightTestHooks(null);
  setIntegrationPathTestHooks(null);
  removeTreeWithRetry(root);
});

const usePaths = (env: NodeJS.ProcessEnv) => setIntegrationPathTestHooks({ env, home });
const pendingIn = (directory: string) => readdirSync(directory).filter(name => name.includes("pending-"));
function input(clientId: IntegrationClientId, env: NodeJS.ProcessEnv = {}) {
  return { clientId, models: [CRASH_MODEL], config, port: 10100, env, home, store };
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(`http://127.0.0.1:10100${path}`);
  const response = await handleManagementAPI(new Request(url, {
    method: "POST", headers: { Host: url.host, "content-type": "application/json" }, body: JSON.stringify(body),
  }), url, config, { saveConfigPreservingClaudeCode: () => { saves += 1; }, createManagementConvergeCodex: catalogConvergenceFactory() });
  return { status: response!.status, body: await response!.json() as Record<string, unknown> };
}
const recover = (clientId: string) => post("/api/client-integrations/recover", { clientId });

const PI_BEFORE = '{\n  "user_note": "keep"\n}\n';
function installPi(): string {
  const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, PI_BEFORE);
  return path;
}

describe("an interrupted undo", () => {
  async function interruptUndo(landed: boolean): Promise<{ path: string; applied: string; undo: string }> {
    const path = installPi();
    const applied = await applyIntegrationCoordinated(input("pi"));
    if (!applied.ok) throw new Error(applied.message);
    const connected = readFileSync(path, "utf8");
    const undone = await restoreIntegrationCoordinated({ ...input("pi"), opId: applied.opId! });
    if (!undone.ok) throw new Error(undone.message);
    interruptLatestChange(store, "pi", PI_BEFORE);
    if (!landed) writeFileSync(path, connected);
    return { path, applied: applied.opId!, undo: undone.opId! };
  }

  test("keeps the operation it was undoing, apart from its own ID", async () => {
    const { applied, undo } = await interruptUndo(false);
    expect(readIntegrationState(input("pi"))).toMatchObject({
      unifiedState: "recovering", pendingOperation: { kind: "restore", opId: undo, restores: applied },
    });
  });

  test("that never reached the file is offered again under the original operation, which can still be undone", async () => {
    const { path, applied } = await interruptUndo(false);
    const settled = await recover("pi");
    expect(settled).toMatchObject({ status: 200, body: { ok: true, clientId: "pi", resume: { operation: "restore", opId: applied } } });
    expect({ pending: pendingIn(store.root), state: readIntegrationState(input("pi")).unifiedState }).toEqual({ pending: [], state: "on" });
    expect(await restoreIntegrationCoordinated({ ...input("pi"), opId: applied })).toMatchObject({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(PI_BEFORE);
  });

  test("that did reach the file is finished and offers nothing", async () => {
    const { path, undo } = await interruptUndo(true);
    const settled = await recover("pi");
    expect(settled).toMatchObject({ status: 200, body: { ok: true } });
    expect(settled.body).not.toHaveProperty("resume");
    expect({ text: readFileSync(path, "utf8"), newest: store.listOperations("pi")[0]?.opId, state: readIntegrationState(input("pi")).unifiedState })
      .toEqual({ text: PI_BEFORE, newest: undo, state: "off" });
  });

  test("written before the original was recorded is settled and offers nothing", async () => {
    await interruptUndo(false);
    const file = join(store.root, pendingIn(store.root)[0]!);
    const pending = JSON.parse(readFileSync(file, "utf8")) as { entry: Record<string, unknown> };
    delete pending.entry.restores;
    writeFileSync(file, JSON.stringify(pending));
    const settled = await recover("pi");
    expect(settled).toMatchObject({ status: 200, body: { ok: true } });
    expect(settled.body).not.toHaveProperty("resume");
  });
});

describe("an interrupted change of one file", () => {
  test("that was undone is offered again as the same operation", async () => {
    const path = installPi();
    expect((await applyIntegrationCoordinated(input("pi"))).ok).toBe(true);
    const connected = readFileSync(path, "utf8");
    expect((await disableIntegrationCoordinated(input("pi"))).ok).toBe(true);
    interruptLatestChange(store, "pi", readFileSync(path, "utf8"));
    writeFileSync(path, connected);
    expect(await recover("pi")).toMatchObject({ status: 200, body: { resume: { operation: "disable" } } });
  });

  test("is still offered again when the leftover backup marker cannot be removed", async () => {
    const path = installPi();
    expect((await applyIntegrationCoordinated(input("pi"))).ok).toBe(true);
    const { entry } = interruptLatestChange(store, "pi", readFileSync(path, "utf8"));
    writeFileSync(path, PI_BEFORE);
    // A directory of that name stands for any file the system will not delete now.
    const marker = join(store.root, "snapshots", "pi", `${entry.opId}.pending`);
    rmSync(marker);
    mkdirSync(join(marker, "held"), { recursive: true });
    expect(await recover("pi")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "apply" } } });
    expect({ pending: pendingIn(store.root), state: readIntegrationState(input("pi")).unifiedState }).toEqual({ pending: [], state: "off" });
  });

  test("with nothing left to settle says so and offers nothing", async () => {
    installPi();
    const settled = await recover("pi");
    expect(settled).toMatchObject({ status: 200, body: { ok: true, changed: false } });
    expect(settled.body).not.toHaveProperty("resume");
  });

  test("whose directory is missing is refused with the record to look at", async () => {
    const path = installPi();
    expect((await applyIntegrationCoordinated(input("pi"))).ok).toBe(true);
    interruptLatestChange(store, "pi", readFileSync(path, "utf8"));
    renameSync(dirname(path), join(root, "away"));
    const refused = await recover("pi");
    expect(refused).toMatchObject({ status: 409, body: { code: "integration_unsafe", residual: true } });
    expect(refused.body.message).toContain(pendingIn(store.root)[0]!);
    expect(refused.body.message).toContain(dirname(path));
  });

  test("names a client, and Aside only by its profile", async () => {
    expect(await recover("nobody")).toMatchObject({ status: 400, body: { code: "invalid_integration_client" } });
    expect(await recover("aside")).toMatchObject({ status: 400, body: { code: "invalid_aside_profile_path" } });
  });
});

describe("an interrupted Cline pair", () => {
  const BEFORE = '{"version":1,"providers":{}}\n';
  /** Killed between the two files: the settings are new, the catalog was never written, and no rollback ran. */
  async function interruptCline(env: NodeJS.ProcessEnv): Promise<{ settings: string; marker: string }> {
    const settings = INTEGRATION_CLIENTS.cline.configPath(env, home);
    const catalog = join(dirname(settings), "models.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, BEFORE);
    const io = store.io();
    let killed = false;
    const refused = await applyIntegrationCoordinated({ ...input("cline", env), io: {
      ...io,
      writeText: (path, text, expected) => {
        if (killed || path === catalog) { killed = true; throw new Error("killed"); }
        io.writeText(path, text, expected);
      },
    } });
    expect(refused).toMatchObject({ ok: false, residual: true });
    expect(readFileSync(settings, "utf8")).not.toBe(BEFORE);
    return { settings, marker: clinePendingPath(store, settings) };
  }
  function installCline(env: NodeJS.ProcessEnv): string {
    const settings = INTEGRATION_CLIENTS.cline.configPath(env, home);
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, BEFORE);
    return settings;
  }

  test("is settled although its preview is refused, and can be planned right after", async () => {
    const { settings, marker } = await interruptCline({});
    expect(readIntegrationState(input("cline"))).toMatchObject({ unifiedState: "recovering", safetyState: "unsafe" });
    expect(await recover("cline")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "apply" } } });
    expect({ settings: readFileSync(settings, "utf8"), marker: existsSync(marker), state: readIntegrationState(input("cline")).unifiedState })
      .toEqual({ settings: BEFORE, marker: false, state: "off" });
    expect((await applyIntegrationCoordinated(input("cline"))).ok).toBe(true);
  });

  test("of an earlier directory is settled there, and the current directory is left alone", async () => {
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    const current = installCline({});
    expect(readIntegrationState(input("cline")).unifiedState).toBe("recovering");
    const settled = await recover("cline");
    expect(settled).toMatchObject({ status: 200, body: { ok: true } });
    // The change was to a file Cline no longer reads, so there is nothing to offer again.
    expect(settled.body).not.toHaveProperty("resume");
    expect({ earlier: readFileSync(earlier.settings, "utf8"), marker: existsSync(earlier.marker), current: readFileSync(current, "utf8") })
      .toEqual({ earlier: BEFORE, marker: false, current: BEFORE });
    expect(readIntegrationState(input("cline")).unifiedState).toBe("off");
  });

  test("of an earlier directory does not redirect the next change away from the current one", async () => {
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    const current = installCline({});
    expect(await applyIntegrationCoordinated(input("cline"))).toMatchObject({ ok: true, changed: true });
    expect({ earlier: readFileSync(earlier.settings, "utf8"), marker: existsSync(earlier.marker), owned: store.readRecordsStrict().cline?.configPath })
      .toEqual({ earlier: BEFORE, marker: false, owned: current });
    expect(readFileSync(current, "utf8")).toContain("opencodex");
  });

  test("is settled in every directory that holds one, not only the first", async () => {
    const one = await interruptCline({});
    // Written by a version that looked only at its own directory, so the first pair was still unfinished.
    const kept = readFileSync(one.marker, "utf8");
    const mixed = readFileSync(one.settings, "utf8");
    expect(await recover("cline")).toMatchObject({ status: 200 });
    const two = await interruptCline({ CLINE_DIR: join(root, "two") });
    writeFileSync(one.marker, kept);
    writeFileSync(one.settings, mixed);
    // Only the pair in the directory Cline uses now can be offered again, wherever it comes in the list.
    expect(await recover("cline")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "apply" } } });
    expect([one, two].map(({ settings, marker }) => ({ settings: readFileSync(settings, "utf8"), marker: existsSync(marker) })))
      .toEqual([{ settings: BEFORE, marker: false }, { settings: BEFORE, marker: false }]);
  });

  test("is undone without touching the ownership of another directory", async () => {
    const owned = installCline({});
    expect((await applyIntegrationCoordinated(input("cline"))).ok).toBe(true);
    const record = store.readRecordsStrict().cline;
    const env = { CLINE_DIR: join(root, "later-cline") };
    const { settings, marker } = await interruptCline(env);
    usePaths(env);
    expect(await recover("cline")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "apply" } } });
    expect({ settings: readFileSync(settings, "utf8"), marker: existsSync(marker), record: store.readRecordsStrict().cline })
      .toEqual({ settings: BEFORE, marker: false, record });
    expect(record?.configPath).toBe(owned);
  });

  test("of an undo that gives ownership back to another directory is settled like any other", async () => {
    const env = { CLINE_DIR: join(root, "other-cline") };
    const current = installCline({});
    const applied = await applyIntegrationCoordinated(input("cline"));
    if (!applied.ok) throw new Error(applied.message);
    const connected = readFileSync(current, "utf8");
    installCline(env);
    expect((await applyIntegrationCoordinated(input("cline", env))).ok).toBe(true);
    const other = store.readRecordsStrict().cline!;
    // Undone while the other directory owns the integration, so this undo keeps that owner to give it back.
    const undone = await restoreIntegrationCoordinated({ ...input("cline"), opId: applied.opId! });
    if (!undone.ok) throw new Error(undone.message);
    expect(store.findOperation(undone.opId!)?.priorRecord?.configPath).toBe(other.configPath);
    const before = store.readRecordsStrict().cline ?? null;

    const io = store.io();
    let killed = false;
    const interrupted = await restoreIntegrationCoordinated({ ...input("cline"), opId: undone.opId!, io: {
      ...io,
      appendJournal: () => { killed = true; throw new Error("killed"); },
      writeText: (path, text, expected) => { if (killed) throw new Error("killed"); io.writeText(path, text, expected); },
    } });
    expect(interrupted).toMatchObject({ ok: false, residual: true });
    expect(store.readRecordsStrict().cline?.configPath).toBe(other.configPath);
    expect(readFileSync(current, "utf8")).toBe(connected);

    expect(readIntegrationState(input("cline"))).toMatchObject({ unifiedState: "recovering", pendingOperation: { kind: "restore", restores: undone.opId } });
    expect(await recover("cline")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "restore", opId: undone.opId } } });
    expect({ current: readFileSync(current, "utf8"), record: store.readRecordsStrict().cline ?? null, marker: existsSync(clinePendingPath(store, current)) })
      .toEqual({ current: BEFORE, record: before, marker: false });
    expect(await restoreIntegrationCoordinated({ ...input("cline"), opId: undone.opId! })).toMatchObject({ ok: true });
    expect(store.readRecordsStrict().cline?.configPath).toBe(other.configPath);
  });

  test.skipIf(process.platform === "win32")("is offered again when Cline names the same directory through a link, and only then", async () => {
    const real = join(root, "real-cline");
    const link = join(root, "linked-cline");
    const { settings } = await interruptCline({ CLINE_DIR: real });
    symlinkSync(real, link);
    usePaths({ CLINE_DIR: link });
    expect(await recover("cline")).toMatchObject({ status: 200, body: { ok: true, resume: { operation: "apply" } } });
    expect(readFileSync(settings, "utf8")).toBe(BEFORE);
    expect((await applyIntegrationCoordinated(input("cline", { CLINE_DIR: link }))).ok).toBe(true);
  });

  test("that somebody edited since is refused, named, and left as it is", async () => {
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    const foreign = '{"version":1,"providers":{"mine":{"changed":true}}}';
    writeFileSync(earlier.settings, foreign);
    installCline({});
    const refused = await recover("cline");
    expect(refused).toMatchObject({ status: 409, body: { code: "integration_unsafe", residual: true, snapshotPath: earlier.marker } });
    expect({ settings: readFileSync(earlier.settings, "utf8"), marker: existsSync(earlier.marker) }).toEqual({ settings: foreign, marker: true });
  });

  test("whose record of an earlier directory is damaged stops the next change and names the record", async () => {
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    const mixed = readFileSync(earlier.settings, "utf8");
    writeFileSync(earlier.marker, "{");
    const current = installCline({});
    const refused = await applyIntegrationCoordinated(input("cline"));
    expect(refused).toMatchObject({ ok: false, reason: "unsafe", residual: true, snapshotPath: earlier.marker });
    expect(await recover("cline")).toMatchObject({ status: 409, body: { code: "integration_unsafe", snapshotPath: earlier.marker } });
    expect({ current: readFileSync(current, "utf8"), earlier: readFileSync(earlier.settings, "utf8"), marker: readFileSync(earlier.marker, "utf8") })
      .toEqual({ current: BEFORE, earlier: mixed, marker: "{" });
  });

  test("of a directory that is missing stops the next change until it is back or its record is deleted", async () => {
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    const away = join(root, "away");
    renameSync(join(root, "earlier-cline"), away);
    const current = installCline({});
    const refused = await applyIntegrationCoordinated(input("cline"));
    expect(refused).toMatchObject({ ok: false, reason: "unsafe", residual: true, snapshotPath: earlier.marker });
    if (refused.ok) throw new Error("not refused");
    expect(refused.message).toContain(dirname(earlier.settings));
    expect({ current: readFileSync(current, "utf8"), owned: store.readRecordsStrict().cline, marker: existsSync(earlier.marker) })
      .toEqual({ current: BEFORE, owned: undefined, marker: true });
    renameSync(away, join(root, "earlier-cline"));
    expect((await applyIntegrationCoordinated(input("cline"))).ok).toBe(true);
    expect({ earlier: readFileSync(earlier.settings, "utf8"), owned: store.readRecordsStrict().cline?.configPath }).toEqual({ earlier: BEFORE, owned: current });
  });

  test.each(["damaged", "missing"])("whose record is stranded (%s) is named by an undo as well, also while the current directory is missing", async how => {
    installCline({});
    const applied = await applyIntegrationCoordinated(input("cline"));
    if (!applied.ok) throw new Error(applied.message);
    const earlier = await interruptCline({ CLINE_DIR: join(root, "earlier-cline") });
    if (how === "damaged") writeFileSync(earlier.marker, "{");
    else renameSync(join(root, "earlier-cline"), join(root, "away"));
    const undo = () => restoreIntegrationCoordinated({ ...input("cline"), opId: applied.opId! });
    expect(await undo()).toMatchObject({ ok: false, reason: "unsafe", snapshotPath: earlier.marker });
    renameSync(join(home, ".cline"), join(root, "current-away"));
    expect(await undo()).toMatchObject({ ok: false, reason: "unsafe", snapshotPath: earlier.marker });
    expect(existsSync(join(home, ".cline"))).toBe(false);
  });

  test("is locked in one order, whichever of two directories a process uses now and however it names them", async () => {
    const [a, b] = [join(root, "a"), join(root, "b")];
    for (const directory of [a, b]) installCline({ CLINE_DIR: directory });
    const linked = process.platform !== "win32";
    // Sorted by name, the links are in the opposite order of the directories they lead to.
    const [toA, toB] = linked ? [join(root, "z-to-a"), join(root, "y-to-b")] : [a, b];
    if (linked) { symlinkSync(a, toA); symlinkSync(b, toB); }
    const orders: string[][] = [];
    for (const [now, earlier] of [[a, b], [b, a], [toA, toB], [toB, toA]] as const) {
      await interruptCline({ CLINE_DIR: earlier });
      const locks: string[] = [];
      const lockSeams: IntegrationWriterLockSeams = {
        ...defaultIntegrationWriterLockSeams,
        writeFile: async (path, payload, options) => {
          locks.push(realpathSync(dirname(path)));
          await defaultIntegrationWriterLockSeams.writeFile(path, payload, options);
        },
      };
      expect(await recoverIntegrationCoordinated(input("cline", { CLINE_DIR: now }), { lockSeams })).toBeNull();
      orders.push(locks);
    }
    expect(orders[0]).toHaveLength(2);
    for (const order of orders) expect(order).toEqual(orders[0]!);
  });

  test("does not lend its operation to another client", async () => {
    await interruptCline({});
    installPi();
    expect(readIntegrationState(input("pi"))).not.toHaveProperty("pendingOperation");
  });
});

test("a named Hermes profile is settled in its own store, and the default profile's is left alone", async () => {
  const profileHome = join(INTEGRATION_CLIENTS.hermes.detectDir({}, home), "profiles", "work");
  const configPath = join(profileHome, "config.yaml");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(configPath, "user_note: keep\n");
  const child = hermesProfileStore(store, "work");
  const applied = await applyIntegrationCoordinated({ ...input("hermes"), store: child, resolvedPaths: { configPath, detectDir: profileHome } });
  if (!applied.ok) throw new Error(applied.message);
  interruptLatestChange(child, "hermes", readFileSync(configPath, "utf8"));
  expect(await recover("hermes")).toMatchObject({ status: 200, body: { changed: false } });
  expect(pendingIn(child.root)).toHaveLength(1);
  expect(await post("/api/client-integrations/recover?client=hermes&profile=work", { clientId: "pi" })).toMatchObject({ status: 400 });
  expect(await post("/api/client-integrations/recover?client=hermes&profile=work", { clientId: "hermes" }))
    .toMatchObject({ status: 200, body: { ok: true, changed: true } });
  expect({ pending: pendingIn(child.root), owned: child.readRecordsStrict().hermes?.configPath, root: store.readRecordsStrict().hermes })
    .toEqual({ pending: [], owned: configPath, root: undefined });
});

describe("an interrupted Aside profile", () => {
  const asidePath = (id: number) => join(home, ".aside", "u", String(id), "models.json");
  const profileInput = () => ({ config, models: [CRASH_MODEL], port: 10100, env: {}, home, store, persistConfig: () => {} });

  test.each([["apply", true], ["disable", false]] as const)("an interrupted %s is settled while the saved preference says the opposite", async (kind, enabled) => {
    for (const id of [0, 1]) {
      mkdirSync(dirname(asidePath(id)), { recursive: true });
      writeFileSync(asidePath(id), '{"theme":"dark","providers":{}}');
    }
    writeFileSync(join(home, ".aside", "accounts.json"), JSON.stringify({ currentAccountId: 0, accounts: [{ id: 0, name: "a" }, { id: 1, name: "b" }] }));
    config.asideProfileSync = { allProfiles: false, legacyProfileId: 0 };
    expect((await mutateAsideProfiles(profileInput(), { profileId: 1, enabled: true })).ok).toBe(true);
    if (kind === "disable") expect((await mutateAsideProfiles(profileInput(), { profileId: 1, enabled: false })).ok).toBe(true);
    const child = createIntegrationStateStore(join(store.root, "aside-profiles", "1"));
    const text = readFileSync(asidePath(1), "utf8");
    interruptLatestChange(child, "aside", text);
    config.asideProfileSync = { allProfiles: false, legacyProfileId: 0, profiles: { "1": !enabled } };
    const preference = structuredClone(config.asideProfileSync);

    const settled = await post("/api/client-integrations/aside/profiles/1/recover", {});
    expect(settled).toMatchObject({ status: 200, body: { ok: true, clientId: "aside", profileId: 1 } });
    // The preference decides what happens next, so an interrupted operation is never offered against it.
    expect(settled.body).not.toHaveProperty("resume");
    expect({ text: readFileSync(asidePath(1), "utf8"), pending: pendingIn(child.root), preference: config.asideProfileSync, saves })
      .toEqual({ text, pending: [], preference, saves: 0 });
    expect(child.readRecordsStrict().aside?.configPath).toBe(enabled ? asidePath(1) : undefined);
  });
});
