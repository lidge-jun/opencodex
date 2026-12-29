/**
 * A process killed at every step of a client change, and the restart after it.
 *
 * Each case compares the recovered state with one of exactly two: the change never happened, or it completed. The
 * second half edits the client file between the crash and the restart. Those edits must survive byte for byte.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXPORT_CLIENTS } from "../../src/clients/config-export";
import { recoverInterruptedIntegrations } from "../../src/integrations/interrupted";
import { fingerprint } from "../../src/integrations/ownership";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import {
  CRASH_CONFIG, CRASH_MODEL, CRASH_STEPS, FIRST_LANDED_STEP, olderVersion,
  type CrashOperation, type CrashStep, type IntegrationCrashChildInput,
} from "../helpers/integration-crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ocx-crash-recovery-")); });
afterEach(() => { removeTreeWithRetry(root); });

/** A person's own settings, in each client's format. */
const FOREIGN: Record<"json" | "json5" | "yaml" | "toml", string> = {
  json: '{\n  "user_note": "keep"\n}\n',
  json5: '{\n  "user_note": "keep"\n}\n',
  yaml: "user_note: keep\n",
  toml: 'user_note = "keep"\n',
};

/** One client in its own home and store. */
class Scene {
  readonly home: string;
  readonly storeRoot: string;
  readonly configPath: string;
  constructor(readonly clientId: IntegrationClientId, name: string) {
    this.home = join(root, name, "home");
    this.storeRoot = join(root, name, "store", "integrations");
    const spec = INTEGRATION_CLIENTS[clientId];
    this.configPath = spec.configPath({}, this.home);
    mkdirSync(spec.detectDir({}, this.home), { recursive: true });
    mkdirSync(dirname(this.configPath), { recursive: true });
    writeFileSync(this.configPath, FOREIGN[EXPORT_CLIENTS[clientId].format]);
  }
  get store() { return createIntegrationStateStore(this.storeRoot); }
  get input() {
    return { clientId: this.clientId, models: [CRASH_MODEL], config: CRASH_CONFIG, port: 10100, env: {}, home: this.home, store: this.store };
  }
  text(): string | null { return existsSync(this.configPath) ? readFileSync(this.configPath, "utf8") : null; }
  /** Everything a change may alter, without the paths, operation IDs and times that differ between scenes. */
  observe() {
    const status = readIntegrationState(this.input);
    const record = this.store.readRecordsStrict()[this.clientId] ?? null;
    return {
      text: this.text(), state: status.state, reason: status.reason ?? null,
      owned: record && { ...record, configPath: record.configPath === this.configPath, opId: "", appliedAt: "" },
      history: this.store.listOperations(this.clientId).map(({ kind, resultFingerprint, snapshot }) => ({ kind, resultFingerprint, snapshot: snapshot.kind })),
    };
  }
  /**
   * What nobody will need again. A change that died before it wrote anything leaves only its abandoned lock, which
   * the next writer takes over (tests/clients/integrations-writer-lock-processes.test.ts).
   */
  leftovers(step?: CrashStep): string[] {
    return [...readdirSync(dirname(this.configPath)), ...(existsSync(this.storeRoot) ? readdirSync(this.storeRoot) : [])]
      .filter(name => name.includes(".tmp") || (step !== "before-pending" && name.includes(".lock")) || name.startsWith("pending-"));
  }
  recover() { return recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: {}, home: this.home, store: this.store }); }
}

async function runChild(input: IntegrationCrashChildInput): Promise<void> {
  const child = Bun.spawn([process.execPath, helperPath("integration-crash-child.ts"), JSON.stringify(input)], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe", env: { ...process.env, OPENCODEX_HOME: join(root, "opencodex-home") },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (input.step === undefined) {
    if (code !== 0 || !(JSON.parse(stdout.trim().split("\n").at(-1)!) as { ok: boolean }).ok) throw new Error(`${stdout}${stderr}`);
  } else if (code === 0 || stdout !== "") {
    throw new Error(`the change was not interrupted at ${input.step}: ${stdout}${stderr}`);
  }
}

/** Bring a scene to the state "operation" starts from, and return the operation an undo needs. */
async function prepare(scene: Scene, operation: CrashOperation): Promise<string | undefined> {
  if (operation === "apply") return undefined;
  if (operation === "overwrite") {
    const applied = await applyIntegrationCoordinated({ ...scene.input, port: 10_999 });
    if (!applied.ok) throw new Error(applied.message);
    // Ownership is gone, so the block reads as somebody else's.
    scene.store.dropRecord(scene.clientId);
    return undefined;
  }
  const models = operation === "refresh" ? [{ ...CRASH_MODEL, id: "gpt-5.4", namespaced: "openai/gpt-5.4" }] : [CRASH_MODEL];
  const applied = await applyIntegrationCoordinated({ ...scene.input, models });
  if (!applied.ok) throw new Error(applied.message);
  return applied.opId;
}

async function crash(scene: Scene, operation: CrashOperation, step?: CrashStep, opId?: string): Promise<void> {
  await runChild({
    clientId: scene.clientId, operation, home: scene.home, storeRoot: scene.storeRoot,
    ...(step === undefined ? {} : { step }), ...(opId === undefined ? {} : { opId }),
  });
}

/** Kill one process at each step, restart, and require one of the two legal results. */
async function killAtEveryStep(clientId: IntegrationClientId, operation: CrashOperation): Promise<void> {
  const complete = new Scene(clientId, "complete");
  const completeOpId = await prepare(complete, operation);
  const untouched = complete.observe();
  const history = complete.store.listOperations(clientId).length;
  await crash(complete, operation, undefined, completeOpId);
  const completed = complete.observe();
  expect(completed.text).not.toBe(untouched.text);
  expect(completed.history).toHaveLength(history + 1);

  await Promise.all(CRASH_STEPS.map(async (step, index) => {
    const scene = new Scene(clientId, step);
    await crash(scene, operation, step, await prepare(scene, operation));
    const landed = index >= FIRST_LANDED_STEP;
    const where = `${clientId} ${operation} killed at ${step}`;
    // The crash itself never leaves half a client file.
    expect({ where, text: scene.text() }).toEqual({ where, text: landed ? completed.text : untouched.text });
    expect({ where, unsettled: await scene.recover() }).toEqual({ where, unsettled: [] });
    expect({ where, ...scene.observe() }).toEqual({ where, ...(landed ? completed : untouched) });
    expect({ where, leftovers: scene.leftovers(step) }).toEqual({ where, leftovers: [] });
    if (!landed) {
      // The same change goes through now, and leaves no trace of the first attempt.
      const input: IntegrationCrashChildInput = { clientId, operation, home: scene.home, storeRoot: scene.storeRoot };
      const [latest] = scene.store.listOperations(clientId);
      await runChild(operation === "restore" ? { ...input, opId: latest!.opId } : input);
      expect({ where, ...scene.observe(), leftovers: scene.leftovers() }).toEqual({ where, ...completed, leftovers: [] });
      return;
    }
    // The recovered history row still leads back to the exact bytes from before the change.
    const { opId } = scene.store.listOperations(clientId)[0]!;
    const undone = await restoreIntegrationCoordinated({ ...scene.input, opId });
    expect({ where, ok: undone.ok, text: scene.text() }).toEqual({ where, ok: true, text: untouched.text });
  }));
}

describe("a process killed inside a client change", () => {
  for (const operation of ["apply", "refresh", "overwrite", "disable", "restore"] as const) {
    test(`${operation}: a restart finds the change complete or absent at every step`, async () => {
      await killAtEveryStep("opencode", operation);
    }, SPAWN_BUDGET_MS);
  }
  for (const clientId of ["hermes", "kimi", "openclaw", "pi"] as const) {
    test(`${clientId}: a restart finds an apply complete or absent at every step`, async () => {
      await killAtEveryStep(clientId, "apply");
    }, SPAWN_BUDGET_MS);
  }
  for (const clientId of ["hermes", "kimi", "openclaw"] as const) {
    test(`${clientId}: a restart finds a disable complete or absent at every step`, async () => {
      await killAtEveryStep(clientId, "disable");
    }, SPAWN_BUDGET_MS);
  }

  test("an undo that removes the file it once created is settled too", async () => {
    for (const step of ["pending-written", "client-file-replaced", "ownership-written", "half-row"] as const) {
      const scene = new Scene("opencode", step);
      rmSync(scene.configPath);
      const applied = await applyIntegrationCoordinated(scene.input);
      if (!applied.ok) throw new Error(applied.message);
      const text = scene.text();
      await crash(scene, "restore", step, applied.opId);
      expect(await scene.recover()).toEqual([]);
      const landed = step !== "pending-written";
      expect({ step, text: scene.text(), owned: scene.store.readRecordsStrict().opencode !== undefined })
        .toEqual({ step, text: landed ? null : text, owned: !landed });
      expect(scene.store.listOperations("opencode").map(row => row.kind)).toEqual(landed ? ["restore", "apply"] : ["apply"]);
      expect(scene.leftovers()).toEqual([]);
    }
  }, SPAWN_BUDGET_MS);

  test("the next change to the client recovers without a restart, and says what it did to a recovered state", async () => {
    const scene = new Scene("opencode", "next-change");
    const before = scene.text();
    await crash(scene, "apply", "client-file-replaced");
    expect(readIntegrationState(scene.input).state).toBe("conflict");
    const states: string[] = [];
    const disabled = await disableIntegrationCoordinated(scene.input, {
      // An operator confirms the recovered state, so recovery has to come first.
      revalidate: async frozen => { states.push(readIntegrationState(frozen).state); return null; },
    });
    expect({ ok: disabled.ok, states }).toEqual({ ok: true, states: ["current"] });
    expect(JSON.parse(scene.text()!)).toEqual(JSON.parse(before!));
    expect(scene.store.listOperations("opencode").map(row => row.kind)).toEqual(["disable", "apply"]);
    expect(scene.leftovers()).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("a change that keeps the bytes and only takes ownership is finished, because the file already holds it", async () => {
    const scene = new Scene("opencode", "same-bytes");
    expect((await applyIntegrationCoordinated(scene.input)).ok).toBe(true);
    scene.store.dropRecord("opencode");
    const text = scene.text();
    await crash(scene, "overwrite", "pending-written");
    expect(await scene.recover()).toEqual([]);
    expect(scene.text()).toBe(text);
    expect(scene.observe()).toMatchObject({ state: "current", history: [{ kind: "overwrite" }, { kind: "apply" }] });
  }, SPAWN_BUDGET_MS);

  test("recovering twice changes nothing more", async () => {
    const scene = new Scene("opencode", "twice");
    await crash(scene, "apply", "client-file-replaced");
    expect(await scene.recover()).toEqual([]);
    const settled = scene.observe();
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toEqual(settled);
  }, SPAWN_BUDGET_MS);
});

describe("a client file edited between the crash and the restart", () => {
  type Document = { user_note?: string; provider?: Record<string, { options?: Record<string, unknown> }> };
  const edit = (scene: Scene, change: (document: Document) => void): string => {
    const document = JSON.parse(scene.text() ?? "{}") as Document;
    change(document);
    // Not the way opencodex would write it, so a rewrite would show.
    const text = `${JSON.stringify(document, null, 3)}\n\n`;
    writeFileSync(scene.configPath, text);
    return text;
  };

  test("an edit beside our block survives, and the change is recorded or dropped by what the file holds", async () => {
    for (const [index, step] of CRASH_STEPS.entries()) {
      const scene = new Scene("opencode", step);
      await crash(scene, "apply", step);
      const text = edit(scene, document => { document.user_note = "edited after the crash"; });
      expect(await scene.recover()).toEqual([]);
      const landed = index >= FIRST_LANDED_STEP;
      expect({ step, text: scene.text(), owned: scene.store.readRecordsStrict().opencode !== undefined, rows: scene.store.listOperations("opencode").length })
        .toEqual({ step, text, owned: landed, rows: landed ? 1 : 0 });
      expect(scene.leftovers(step)).toEqual([]);
      if (!landed) continue;
      // The owned block can be taken out again and the edit stays.
      expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
      expect(JSON.parse(scene.text()!)).toEqual({ user_note: "edited after the crash" });
    }
  }, SPAWN_BUDGET_MS);

  test("an edit inside our block survives and stays a conflict the operator decides", async () => {
    const scene = new Scene("opencode", "inside");
    await crash(scene, "apply", "client-file-replaced");
    const text = edit(scene, document => { document.provider!.opencodex!.options = { baseURL: "http://127.0.0.1:1/mine" }; });
    expect(await scene.recover()).toEqual([]);
    expect(scene.text()).toBe(text);
    expect(scene.observe()).toMatchObject({ state: "conflict", history: [{ kind: "apply", snapshot: "stored" }] });
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(false);
    expect(scene.text()).toBe(text);
    expect((await overwriteIntegrationCoordinated(scene.input)).ok).toBe(true);
  }, SPAWN_BUDGET_MS);

  test("our block edited during a refresh keeps the earlier ownership and a reachable backup", async () => {
    const scene = new Scene("opencode", "refresh");
    await prepare(scene, "refresh");
    const owned = scene.store.readRecordsStrict().opencode;
    const before = scene.text();
    await crash(scene, "refresh", "client-file-replaced");
    const text = edit(scene, document => { document.provider!.opencodex!.options = { baseURL: "http://127.0.0.1:1/mine" }; });
    expect(await scene.recover()).toEqual([]);
    // The file proves neither outcome, so nothing is claimed.
    expect({ text: scene.text(), owned: scene.store.readRecordsStrict().opencode }).toEqual({ text, owned });
    const [row] = scene.store.listOperations("opencode");
    expect(scene.store.readSnapshot(row!)).toMatchObject({ kind: "stored", text: before });
    const refused = await restoreIntegrationCoordinated({ ...scene.input, opId: row!.opId });
    expect(refused).toMatchObject({ ok: false, reason: "drift_requires_confirm" });
    expect((await restoreIntegrationCoordinated({ ...scene.input, opId: row!.opId, confirmDrift: true })).ok).toBe(true);
    expect(scene.text()).toBe(before);
  }, SPAWN_BUDGET_MS);

  test("a client file deleted after the crash stays deleted", async () => {
    const scene = new Scene("opencode", "deleted");
    await crash(scene, "apply", "client-file-replaced");
    rmSync(scene.configPath);
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ text: null, state: "absent", owned: null });
    expect(scene.leftovers()).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("ownership a later operation wrote is kept", async () => {
    const scene = new Scene("opencode", "later");
    await crash(scene, "apply", "client-file-replaced");
    // An older opencodex version ignores the pending file and carries on.
    const text = scene.text()!;
    const later = {
      clientId: "opencode" as const, configPath: scene.configPath, fileFingerprint: fingerprint(text), blockFingerprint: "b".repeat(16),
      fragmentPaths: [["provider", "opencodex"]], appliedAt: new Date().toISOString(), opId: "later",
    };
    scene.store.putRecord(later);
    expect(await scene.recover()).toEqual([]);
    expect(scene.store.readRecordsStrict().opencode).toEqual(later);
    expect({ text: scene.text(), leftovers: scene.leftovers() }).toEqual({ text, leftovers: [] });
  }, SPAWN_BUDGET_MS);

  /*
   * An older version ignores the pending file, takes the block over and removes it. Then the user writes the very same
   * block by hand. It is theirs now: claiming it would let the next disable delete it.
   */
  for (const operation of ["apply", "refresh", "overwrite", "disable", "restore"] as const) {
    test(`${operation}: a block written by hand after an older version removed ours is never claimed`, async () => {
      for (const step of ["client-file-replaced", "ownership-written", "row-written"] as const) {
        const scene = new Scene("opencode", step);
        const applied = await prepare(scene, operation);
        const ours = scene.text()!;
        await crash(scene, operation, step, applied);
        const landed = scene.text()!;
        const older = { ...scene.input, store: olderVersion(scene.store) };
        expect((await overwriteIntegrationCoordinated({ ...older, port: 10_555 })).ok).toBe(true);
        expect((await disableIntegrationCoordinated(older)).ok).toBe(true);
        const rows = scene.store.listOperations("opencode");
        writeFileSync(scene.configPath, landed.includes("opencodex") ? landed : ours);
        const text = edit(scene, document => { document.user_note = "mine"; });
        expect(text).toContain("opencodex");
        const where = `${operation} killed at ${step}`;
        expect({ where, unsettled: await scene.recover() }).toEqual({ where, unsettled: [] });
        expect({ where, owned: scene.store.readRecordsStrict().opencode, rows: scene.store.listOperations("opencode") }).toEqual({ where, owned: undefined, rows });
        expect({ where, disabled: (await disableIntegrationCoordinated(scene.input)).ok, text: scene.text(), leftovers: scene.leftovers() })
          .toEqual({ where, disabled: false, text, leftovers: [] });
      }
    }, SPAWN_BUDGET_MS);
  }

  test("an older version that was killed too, a shortened history file or a cleanup does not bring the claim back", async () => {
    const variants = [
      ["client-file-replaced", false], ["ownership-written", false], ["half-row", false], ["shortened", false],
      ["ownership-written", true], ["shortened", true],
    ] as const;
    for (const absent of [false, true]) for (const [step, pruned] of variants) {
      const variant = `${step}${pruned ? " and pruned" : ""}${absent ? " without a file before" : ""}`;
      const scene = new Scene("opencode", variant.replaceAll(" ", "-"));
      // Some history from before, so that a shortened file is shorter than it was at the crash.
      for (const change of [applyIntegrationCoordinated, disableIntegrationCoordinated]) expect((await change(scene.input)).ok).toBe(true);
      // Without a client file the change has no backup of its own.
      if (absent) rmSync(scene.configPath);
      await crash(scene, "apply", "ownership-written");
      const landed = scene.text()!;
      if (step === "shortened") {
        writeFileSync(join(scene.storeRoot, "journal.jsonl"), "");
        expect((await disableIntegrationCoordinated({ ...scene.input, store: olderVersion(scene.store) })).ok).toBe(true);
        writeFileSync(join(scene.storeRoot, "journal.jsonl"), "");
      } else {
        await runChild({ clientId: "opencode", operation: "disable", home: scene.home, storeRoot: scene.storeRoot, step, older: true });
      }
      // What deleting a history entry runs. It takes the backups history does not list, which is what told of the disable.
      if (pruned) expect(scene.store.pruneSnapshots("opencode")).toEqual({ ok: true });
      expect(scene.text()).not.toContain("opencodex");
      const owned = scene.store.readRecordsStrict().opencode;
      writeFileSync(scene.configPath, landed);
      const text = edit(scene, document => { document.user_note = "mine"; });
      expect({ variant, unsettled: await scene.recover() }).toEqual({ variant, unsettled: [] });
      expect({ variant, text: scene.text(), owned: scene.store.readRecordsStrict().opencode }).toEqual({ variant, text, owned });
    }
  }, SPAWN_BUDGET_MS);

  test("another program's temporary file with the same name pattern is left alone", async () => {
    const scene = new Scene("opencode", "foreign-temp");
    await crash(scene, "apply", "half-temp-file");
    const [ours] = scene.leftovers().filter(name => name.endsWith(".tmp"));
    const foreign = join(dirname(scene.configPath), ours!.replace(".1.tmp", ".2.tmp"));
    writeFileSync(foreign, "not a beginning of either text");
    expect(await scene.recover()).toEqual([]);
    expect(scene.leftovers().filter(name => name.endsWith(".tmp"))).toEqual([ours!.replace(".1.tmp", ".2.tmp")]);
    expect(readFileSync(foreign, "utf8")).toBe("not a beginning of either text");
  }, SPAWN_BUDGET_MS);
});
