/**
 * Gemini CLI keeps the connection in two files, so a process can also die between them.
 *
 * As in integration-crash-recovery.test.ts, a restart may find the change complete or absent and nothing in between.
 * What a person changed in the meantime stays, and nothing of theirs is claimed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverInterruptedIntegrations } from "../../src/integrations/interrupted";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, recoverIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import { CRASH_CONFIG, CRASH_STEPS, type CrashOperation, type CrashStep, type IntegrationCrashChildInput } from "../helpers/integration-crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ocx-gemini-crash-")); });
afterEach(() => { removeTreeWithRetry(root); });

type Files = { env: string | null; settings: string | null };
const THEIRS: Files = { env: "# mine\nGOOGLE_CLOUD_PROJECT=p\n", settings: '{\n  // mine\n  "ui": { "theme": "GitHub" }\n}\n' };
const URL_LINE = "GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:10100\n";
const LINES = `${URL_LINE}GEMINI_API_KEY=opencodex-loopback\n`;
const API_KEY_MODE = '{\n  "security": {\n    "auth": {\n      "selectedType": "gemini-api-key"\n    }\n  }\n}\n';

class Scene {
  readonly home: string;
  readonly storeRoot: string;
  readonly dir: string;
  constructor(name: string, files: Files = THEIRS) {
    this.home = join(root, name, "home");
    this.storeRoot = join(root, name, "store", "integrations");
    this.dir = join(this.home, ".gemini");
    mkdirSync(join(this.dir, "tmp"), { recursive: true });
    this.write(files);
  }
  get store() { return createIntegrationStateStore(this.storeRoot); }
  /** An organisation's settings are looked up in here, never on this machine. */
  get env() { return { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(this.home, "system", "settings.json") }; }
  get input() {
    return { clientId: "gemini-cli" as const, models: [], config: CRASH_CONFIG, port: 10100, env: this.env, home: this.home, store: this.store };
  }
  write({ env, settings }: Partial<Files>): void {
    if (typeof env === "string") writeFileSync(join(this.dir, ".env"), env);
    if (typeof settings === "string") writeFileSync(join(this.dir, "settings.json"), settings);
  }
  files(): Files {
    const read = (name: string) => existsSync(join(this.dir, name)) ? readFileSync(join(this.dir, name), "utf8") : null;
    return { env: read(".env"), settings: read("settings.json") };
  }
  owned(): string[] { return (this.store.readRecordsStrict()["gemini-cli"]?.fragmentPaths ?? []).map(path => path.at(-1)!); }
  observe() {
    return { files: this.files(), state: readIntegrationState(this.input).unifiedState, owned: this.owned(), history: this.store.listOperations("gemini-cli").map(({ kind }) => kind) };
  }
  leftovers(): string[] {
    return [...readdirSync(this.dir), ...(existsSync(this.storeRoot) ? readdirSync(this.storeRoot) : [])]
      .filter(name => name.endsWith(".tmp") || name.startsWith("pending-"));
  }
  recover(store = this.store) { return recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: this.env, home: this.home, store }); }
  async run(
    operation: CrashOperation, step?: CrashStep, file?: number, opId?: string, confirmDrift = false, failing?: IntegrationCrashChildInput["failing"],
  ): Promise<void> {
    const input: IntegrationCrashChildInput = {
      clientId: "gemini-cli", operation, home: this.home, storeRoot: this.storeRoot, env: this.env, confirmDrift,
      ...(step === undefined ? {} : { step }), ...(file === undefined ? {} : { file }), ...(opId === undefined ? {} : { opId }),
      ...(failing === undefined ? {} : { failing }),
    };
    const child = Bun.spawn([process.execPath, helperPath("integration-crash-child.ts"), JSON.stringify(input)], {
      cwd: repoRoot(), stdout: "pipe", stderr: "pipe", env: { ...process.env, OPENCODEX_HOME: join(root, "opencodex-home") },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (step === undefined ? !stdout.includes('"ok":true') : code === 0 || stdout !== "") throw new Error(`${step}: ${stdout}${stderr}`);
  }
}

const connect = async (scene: Scene, port = 10100): Promise<string> => {
  const applied = await applyIntegrationCoordinated({ ...scene.input, port });
  if (!applied.ok) throw new Error(applied.message);
  return applied.opId!;
};
const prepare = async (scene: Scene, operation: CrashOperation): Promise<string | undefined> =>
  operation === "apply" || operation === "overwrite" ? undefined : connect(scene, operation === "refresh" ? 10_999 : 10100);

describe("a process killed inside a change to both files", () => {
  for (const theirs of [THEIRS, { env: null, settings: null }]) {
    for (const operation of ["apply", "disable", "restore", "refresh", "overwrite"] as const) {
      test(`${operation} ${theirs.env === null ? "without files before" : "beside the user's settings"}: complete or absent at every step`, async () => {
        const signIn = '{"security":{"auth":{"selectedType":"oauth-personal"}}}';
        const start = operation === "overwrite" ? { ...theirs, settings: signIn } : theirs;
        const complete = new Scene("complete", start);
        const opId = await prepare(complete, operation);
        const untouched = complete.observe();
        await complete.run(operation, undefined, undefined, opId);
        const completed = complete.observe();
        expect(completed.files).not.toEqual(untouched.files);
        // Only the endpoint moves with the port.
        const fileCount = operation === "refresh" ? 1 : 2;

        // Removing a file has no temporary file to die beside.
        const removes = theirs.env === null && (operation === "disable" || operation === "restore");
        const points = Array.from({ length: fileCount }, (_, index) => index + 1).flatMap(file => CRASH_STEPS
          .filter(step => step !== "before-pending" && (file === 1 || CRASH_STEPS.indexOf(step) >= 2 && CRASH_STEPS.indexOf(step) <= 4))
          .filter(step => !(removes && step.includes("temp-file")))
          .map(step => ({ step, file })));
        await Promise.all(points.map(async ({ step, file }) => {
          const where = `${operation} killed at ${step} of file ${file}`;
          const scene = new Scene(`${step}-${file}`, start);
          await scene.run(operation, step, file, await prepare(scene, operation));
          expect({ where, unsettled: await scene.recover() }).toEqual({ where, unsettled: [] });
          const landed = CRASH_STEPS.indexOf(step) > CRASH_STEPS.indexOf("client-file-replaced") || (step === "client-file-replaced" && file === fileCount);
          expect({ where, ...scene.observe(), leftovers: scene.leftovers() }).toEqual({ where, ...(landed ? completed : untouched), leftovers: [] });
          if (!landed) return;
          const undone = await restoreIntegrationCoordinated({ ...scene.input, opId: scene.store.listOperations("gemini-cli")[0]!.opId });
          expect({ where, ok: undone.ok, files: scene.files() }).toEqual({ where, ok: true, files: untouched.files });
        }));
      }, SPAWN_BUDGET_MS);
    }
  }
});

/** The step after the client files that fails, so that the files are put back. */
const failures = ["ownership-written", "row-written"] as const;

describe("files edited between the crash and the restart", () => {
  const withoutRow = (scene: Scene) => ({ ...scene.store, appendJournal: () => { throw new Error("killed"); } });
  const GOOGLE = '{"security":{"auth":{"selectedType":"oauth-personal"}}}';

  for (const theirs of [THEIRS, { env: null, settings: null }]) {
    test(`killed while the files are put back ${theirs.env === null ? "without files before" : "beside the user's settings"}: the change is undone`, async () => {
      for (const operation of ["apply", "disable", "restore", "overwrite"] as const) {
        await Promise.all(failures.flatMap(failing => [3, 4].map(async file => {
          const where = `${operation}, ${failing} failed, killed after write ${file}`;
          const scene = new Scene(`${operation}-${failing}-${file}`, operation === "overwrite" ? { ...theirs, settings: GOOGLE } : theirs);
          const opId = await prepare(scene, operation);
          const untouched = scene.observe();
          await scene.run(operation, "client-file-replaced", file, opId, false, failing);
          expect({ where, env: scene.files().env }).toEqual({ where, env: untouched.files.env });
          expect({ where, same: scene.files().settings === untouched.files.settings }).toEqual({ where, same: file === 4 });
          expect({ where, unsettled: await scene.recover() }).toEqual({ where, unsettled: [] });
          expect({ where, ...scene.observe(), leftovers: scene.leftovers() }).toEqual({ where, ...untouched, leftovers: [] });
        })));
      }
    }, SPAWN_BUDGET_MS * 2);
  }

  test("killed while the files are put back, then edited: neither edit is lost", async () => {
    for (const failing of failures) {
      const scene = new Scene(`edited-${failing}`);
      await scene.run("apply", "client-file-replaced", 3, undefined, false, failing);
      const env = `${THEIRS.env}MORE=1\n`;
      scene.write({ env });
      // Saved at the last moment, after recovery has read both files.
      const mine = '{"mine":true}';
      const io = scene.store.io();
      let edited = false;
      const refused = await recoverIntegrationCoordinated({ ...scene.input, io: { ...io, writeText: (path, text, expected) => {
        scene.write({ settings: mine });
        edited = true;
        io.writeText(path, text, expected);
      } } });
      expect({ failing, edited, residual: refused?.residual, message: refused?.message })
        .toEqual({ failing, edited: true, residual: true, message: expect.stringContaining("settings.json changed meanwhile") });
      expect(scene.files()).toEqual({ env, settings: mine });
      expect({ failing, unsettled: await scene.recover() }).toEqual({ failing, unsettled: [] });
      expect({ failing, ...scene.observe() }).toEqual({ failing, files: { env, settings: mine }, state: "off", owned: [], history: [] });
    }
  }, SPAWN_BUDGET_MS);

  test("a recovery that dies between the ownership it narrowed and the row still adds the row", async () => {
    const scene = new Scene("narrowed");
    await scene.run("apply", "client-file-replaced", 1);
    scene.write({ settings: '{"security":{"auth":{"selectedType":"gemini-api-key"}},"mine":true}' });
    expect(await scene.recover(withoutRow(scene))).toHaveLength(1);
    const owned = ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"];
    expect(scene.observe()).toMatchObject({ state: "recovering", owned, history: [] });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ state: "on", owned, history: ["apply"] });
    expect(scene.leftovers()).toEqual([]);
    const [{ opId }] = scene.store.listOperations("gemini-cli") as [{ opId: string }];
    expect((await restoreIntegrationCoordinated({ ...scene.input, opId, confirmDrift: true })).ok).toBe(true);
    expect(scene.files()).toEqual(THEIRS);
  }, SPAWN_BUDGET_MS);

  test("a recovery that gave up every value and died there claims none of them the next time", async () => {
    const scene = new Scene("nothing-left");
    const applied = await connect(scene);
    const mine = { env: "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=mine\n", settings: API_KEY_MODE };
    scene.write(mine);
    await scene.run("restore", "pending-written", 1, applied, true);
    // The restore never started. In the edited settings nothing tells who wrote the mode, or that the rest is not the restored text.
    const files = { ...mine, settings: API_KEY_MODE.replace("{\n", '{\n  "later": 1,\n') };
    scene.write(files);
    const store = scene.store;
    expect(await scene.recover({ ...store, dropRecord: clientId => { store.dropRecord(clientId); throw new Error("killed"); } })).toHaveLength(1);
    expect(scene.observe()).toMatchObject({ state: "recovering", owned: [] });
    expect(await scene.recover()).toEqual([]);
    expect({ ...scene.observe(), leftovers: scene.leftovers() }).toMatchObject({ files, owned: [], history: ["restore", "apply"], leftovers: [] });
  }, SPAWN_BUDGET_MS);

  test("both files put back by hand after the ownership was written: the change is undone", async () => {
    const scene = new Scene("both-by-hand");
    await scene.run("apply", "ownership-written");
    const files = { env: "MINE=1\n", settings: '{"mine":1}' };
    scene.write(files);
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toEqual({ files, state: "off", owned: [], history: [] });
  }, SPAWN_BUDGET_MS);

  test("files edited after the ownership was written: only the values of the edited file can be given up", async () => {
    const ENV = ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"];
    const apiKeyMode = '{"security":{"auth":{"selectedType":"gemini-api-key"}},"mine":true}';
    const beside = THEIRS.env + LINES + "MORE=1\n";
    const endpoint = THEIRS.env + LINES.replace("http://127.0.0.1:10100", "https://mine");
    for (const [name, edit, owned, left] of [
      ["settings", { settings: apiKeyMode }, ENV, { env: THEIRS.env, settings: apiKeyMode }],
      ["beside", { env: beside }, [...ENV, "selectedType"], { ...THEIRS, env: THEIRS.env + "MORE=1\n" }],
      ["endpoint", { env: endpoint }, ["GEMINI_API_KEY", "selectedType"], { ...THEIRS, env: endpoint.replace("GEMINI_API_KEY=opencodex-loopback\n", "") }],
    ] as const) {
      const scene = new Scene("recorded-" + name);
      await scene.run("apply", "ownership-written");
      scene.write(edit);
      expect({ name, unsettled: await scene.recover() }).toEqual({ name, unsettled: [] });
      expect({ name, ...scene.observe() }).toMatchObject({ name, owned, history: ["apply"] });
      expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
      expect({ name, files: scene.files() }).toEqual({ name, files: left });
    }
  }, SPAWN_BUDGET_MS);

  test("settings.json broken after the ownership was written: the lines in .env stay ours to remove", async () => {
    for (const settings of ["{ broken", '{"mine":1,']) {
      const scene = new Scene("recorded-broken-" + settings.length);
      await scene.run("apply", "ownership-written");
      const { env } = scene.files();
      scene.write({ settings });
      expect(await scene.recover()).toEqual([]);
      expect(scene.observe()).toMatchObject({ files: { env, settings }, owned: ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"], history: ["apply"] });
      expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(false);
      const repaired = '{"mine":1,"security":{"auth":{"selectedType":"gemini-api-key"}}}';
      scene.write({ settings: repaired });
      expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
      expect(scene.files()).toEqual({ env: THEIRS.env, settings: repaired });
    }
  }, SPAWN_BUDGET_MS);

  test("an endpoint edited after the ownership was written keeps the way back to the old sign-in mode", async () => {
    const before = { env: "GOOGLE_GEMINI_BASE_URL=https://old\n", settings: GOOGLE };
    const scene = new Scene("endpoint-by-hand", before);
    await scene.run("overwrite", "ownership-written");
    scene.write({ env: "GOOGLE_GEMINI_BASE_URL=https://mine\n" });
    expect(await scene.recover()).toEqual([]);
    const [row] = scene.store.listOperations("gemini-cli");
    expect(row).toMatchObject({ kind: "overwrite" });
    expect((await restoreIntegrationCoordinated({ ...scene.input, opId: row!.opId, confirmDrift: true })).ok).toBe(true);
    expect(scene.files()).toEqual(before);
  }, SPAWN_BUDGET_MS);

  test("settings.json edited after only .env was written: .env goes back and the edit stays", async () => {
    const scene = new Scene("settings-edited");
    await scene.run("apply", "client-file-replaced", 1);
    expect(scene.files()).toEqual({ ...THEIRS, env: THEIRS.env + LINES });
    scene.write({ settings: '{"ui":{"theme":"Dark"}}' });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toEqual({ files: { ...THEIRS, settings: '{"ui":{"theme":"Dark"}}' }, state: "off", owned: [], history: [] });
  }, SPAWN_BUDGET_MS);

  test(".env edited after only it was written: recovery waits, and names only the lines this change added", async () => {
    // The key is theirs and was never part of the change.
    const scene = new Scene("env-edited", { ...THEIRS, env: "GEMINI_API_KEY=their-key\n" });
    await scene.run("apply", "client-file-replaced", 1);
    const edited = `GEMINI_API_KEY=their-key\n${URL_LINE}# note\n`;
    scene.write({ env: edited });
    const [unsettled] = await scene.recover();
    expect(JSON.stringify(unsettled)).toContain("GOOGLE_GEMINI_BASE_URL");
    expect(JSON.stringify(unsettled)).not.toContain("GEMINI_API_KEY");
    expect(scene.observe()).toMatchObject({ files: { ...THEIRS, env: edited }, state: "recovering", owned: [] });
    // Connecting or disconnecting does not decide it either.
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(false);
    expect(scene.files().env).toBe(edited);
    // What the message asks for.
    scene.write({ env: "GEMINI_API_KEY=their-key\n# note\n" });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toEqual({ files: { ...THEIRS, env: "GEMINI_API_KEY=their-key\n# note\n" }, state: "off", owned: [], history: [] });
    expect(scene.leftovers()).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("a sign-in mode written by hand after the crash is never claimed", async () => {
    const scene = new Scene("mode-by-hand");
    await scene.run("apply", "client-file-replaced", 1);
    const settings = '{"security":{"auth":{"selectedType":"gemini-api-key"}},"mine":true}';
    scene.write({ settings });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ state: "on", owned: ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"], history: ["apply"] });
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
    expect(scene.files()).toEqual({ env: THEIRS.env, settings });
  }, SPAWN_BUDGET_MS);

  test("both files edited after the endpoint and a hand-written mode: nothing is claimed until the lines are gone", async () => {
    const scene = new Scene("both-edited");
    await scene.run("apply", "client-file-replaced", 1);
    const files = { env: `${THEIRS.env}${LINES}MORE=1\n`, settings: '{"security":{"auth":{"selectedType":"gemini-api-key"}},"mine":true}' };
    scene.write(files);
    expect(await scene.recover()).toHaveLength(1);
    expect(scene.observe()).toMatchObject({ files, state: "recovering", owned: [] });
    scene.write({ env: `${THEIRS.env}MORE=1\n` });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ files: { env: `${THEIRS.env}MORE=1\n`, settings: files.settings }, state: "off", owned: [] });
  }, SPAWN_BUDGET_MS);

  test("edits beside our values after both files were written: the endpoint stays ours to remove", async () => {
    const scene = new Scene("landed");
    await scene.run("apply", "client-file-replaced", 2);
    const { env, settings } = scene.files();
    scene.write({ env: `${env}MORE=1\n` });
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ files: { settings }, state: "on", owned: ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY", "selectedType"] });
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
    expect(scene.files()).toEqual({ ...THEIRS, env: `${THEIRS.env}MORE=1\n` });
  }, SPAWN_BUDGET_MS);

  test("a disconnect that only gave up the ownership is finished, whatever the files hold by then", async () => {
    for (const step of ["pending-written", "ownership-written", "half-row"] as const) {
      const scene = new Scene(step, { env: null, settings: null });
      await connect(scene);
      scene.write({ env: "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=mine\n", settings: '{"security":{"auth":{"selectedType":"oauth-personal"}}}' });
      await scene.run("disable", step);
      const env = "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=mine\nMORE=1\n";
      scene.write({ env });
      expect({ step, unsettled: await scene.recover() }).toEqual({ step, unsettled: [] });
      expect({ step, env: scene.files().env, owned: scene.owned(), history: scene.observe().history }).toEqual({ step, env, owned: [], history: ["disable", "apply"] });
      expect(scene.leftovers()).toEqual([]);
    }
  }, SPAWN_BUDGET_MS);
});

describe("a restore of files that nothing of ours describes", () => {
  test("settings that are not JSON come back, and a crash after both files is settled", async () => {
    for (const [file, landed] of [[1, false], [2, true]] as const) {
      const scene = new Scene(`broken-${file}`);
      const applied = await connect(scene);
      const broken = { env: THEIRS.env + LINES, settings: "{ broken" };
      scene.write(broken);
      const undone = await restoreIntegrationCoordinated({ ...scene.input, opId: applied, confirmDrift: true });
      expect(undone.ok).toBe(true);
      expect(scene.files()).toEqual(THEIRS);
      await scene.run("restore", "client-file-replaced", file, undone.ok ? undone.opId : "");
      expect({ file, unsettled: await scene.recover(), leftovers: scene.leftovers() }).toEqual({ file, unsettled: [], leftovers: [] });
      expect({ file, ...scene.observe() }).toMatchObject({
        file, files: landed ? broken : THEIRS, history: landed ? ["restore", "restore", "apply"] : ["restore", "apply"],
        owned: landed ? ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY", "selectedType"] : [],
      });
    }
  }, SPAWN_BUDGET_MS);

  /** Connected and disconnected, so neither side of the restore has an owner. Then both files are edited. */
  const EDITED: Files = { env: "MINE=2\n", settings: '{"mine":2}' };
  const unowned = async (name: string): Promise<Scene> => {
    const scene = new Scene(name);
    const applied = await connect(scene);
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
    scene.write(EDITED);
    await scene.run("restore", "client-file-replaced", 1, applied, true);
    expect(scene.files()).toEqual({ ...EDITED, env: THEIRS.env });
    return scene;
  };

  test("a restore that reached one file only is taken back, not recorded as done", async () => {
    const scene = await unowned("half-restore");
    expect(await scene.recover()).toEqual([]);
    expect(scene.observe()).toMatchObject({ files: EDITED, owned: [], history: ["disable", "apply"] });
    expect(scene.leftovers()).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("a roll back that stopped before settings.json, which was edited since, keeps the backup", async () => {
    const noOwner = async (scene: Scene): Promise<string> => {
      const applied = await connect(scene);
      expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
      scene.write(EDITED);
      return applied;
    };
    // The restored sign-in mode is a managed value here, and still nothing can put the edited file back.
    const overwritten = async (scene: Scene): Promise<string> => {
      await scene.run("overwrite");
      return scene.store.listOperations("gemini-cli")[0]!.opId;
    };
    const signIn = '{"security":{"auth":{"selectedType":"oauth-personal"}}}';
    for (const [owner, start, arrange, failing] of failures.flatMap(failing => [
      ["none", THEIRS, noOwner, failing] as const, ["one", { ...THEIRS, settings: signIn }, overwritten, failing] as const,
    ])) {
      const name = "owner-" + owner + "-" + failing;
      const scene = new Scene(name, start);
      const target = await arrange(scene);
      const { files: before, owned, history } = scene.observe();
      await scene.run("restore", "client-file-replaced", 3, target, true, failing);
      expect({ name, files: scene.files() }).toEqual({ name, files: { env: before.env, settings: start.settings } });
      const settings = start.settings!.replace("{", '{"later":1,');
      scene.write({ settings });
      expect({ name, unsettled: await scene.recover(), leftovers: scene.leftovers() }).toEqual({ name, unsettled: [], leftovers: [] });
      expect({ name, ...scene.observe() }).toMatchObject({ name, files: { env: before.env, settings }, history: ["restore", ...history] });
      // Once the restore had given the ownership up, nothing is claimed again. The undo below brings it back.
      expect({ name, owned: scene.owned() }).toEqual({ name, owned: failing === "row-written" ? [] : owned.filter(path => path !== "selectedType") });
      const [{ opId }] = scene.store.listOperations("gemini-cli") as [{ opId: string }];
      expect((await restoreIntegrationCoordinated({ ...scene.input, opId, confirmDrift: true })).ok).toBe(true);
      expect({ name, files: scene.files(), owned: scene.owned() }).toEqual({ name, files: before, owned });
    }
  }, SPAWN_BUDGET_MS);

  test("a restore whose sign-in mode was edited beside other restored settings keeps the backup", async () => {
    // Connected, and both files edited since. The undo of the connection takes those edits out again.
    const mode = (selectedType: string) => JSON.stringify({ ui: { theme: "GitHub" }, security: { auth: { selectedType } } });
    for (const [name, stop] of [["one-file", 1], ["both-files", 2]] as const) {
      // Another mode, and the one the connection had, which looks like a restore that never came this far.
      for (const selectedType of ["vertex-ai", "gemini-api-key"]) {
        const where = name + "-" + selectedType;
        const scene = new Scene(where);
        const applied = await connect(scene);
        const before = { env: scene.files().env + "ONLY_IN_THE_BACKUP=1\n", settings: scene.files().settings!.replace("{", '{"onlyInTheBackup":1,') };
        scene.write(before);
        const owned = scene.owned();
        await scene.run("restore", "client-file-replaced", stop, applied, true);
        scene.write({ settings: mode(selectedType) });
        expect({ where, unsettled: await scene.recover(), leftovers: scene.leftovers() }).toEqual({ where, unsettled: [], leftovers: [] });
        expect({ where, ...scene.observe() }).toMatchObject({ where, files: { ...before, settings: mode(selectedType) }, history: ["restore", "apply"] });
        const [{ opId }] = scene.store.listOperations("gemini-cli") as [{ opId: string }];
        expect((await restoreIntegrationCoordinated({ ...scene.input, opId, confirmDrift: true })).ok).toBe(true);
        expect({ where, files: scene.files(), owned: scene.owned() }).toEqual({ where, files: before, owned });
      }
    }
  }, SPAWN_BUDGET_MS);

  test("with an edit nobody can attribute both files stay, and the backup can be reached", async () => {
    for (const edit of [{ settings: '{"mine":3}' }, { env: "MINE=3\n" }]) {
      const scene = await unowned(Object.keys(edit)[0]!);
      scene.write(edit);
      expect(await scene.recover()).toEqual([]);
      expect(scene.observe()).toMatchObject({ files: { ...EDITED, env: THEIRS.env, ...edit }, owned: [], history: ["restore", "disable", "apply"] });
      expect(scene.leftovers()).toEqual([]);
      const [{ opId }] = scene.store.listOperations("gemini-cli") as [{ opId: string }];
      expect((await restoreIntegrationCoordinated({ ...scene.input, opId, confirmDrift: true })).ok).toBe(true);
      expect(scene.files()).toEqual(EDITED);
    }
  }, SPAWN_BUDGET_MS);

  test("recovery never claims a value the user had changed before the interrupted restore", async () => {
    const scene = new Scene("changed-before");
    const applied = await connect(scene);
    const mine = { env: "GOOGLE_GEMINI_BASE_URL=https://mine\nGEMINI_API_KEY=opencodex-loopback\n", settings: API_KEY_MODE };
    scene.write(mine);
    await scene.run("restore", "pending-written", 1, applied, true);
    // The restore never started. The settings are edited beside the sign-in mode.
    scene.write({ settings: API_KEY_MODE.replace("{\n", '{\n  "later": 1,\n') });
    expect(await scene.recover()).toEqual([]);
    expect(scene.files().env).toBe(mine.env);
    expect(scene.owned()).not.toContain("GOOGLE_GEMINI_BASE_URL");
    expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
    expect(scene.files().env).toBe("GOOGLE_GEMINI_BASE_URL=https://mine\n");
  }, SPAWN_BUDGET_MS);
});

describe("the size of both files together", () => {
  // Every one of these characters is six bytes in the journal's text and seven in the pending file.
  const comment = (length: number) => "\u0001".repeat(length);
  const files = (length: number): Files => ({ env: `#${comment(length)}\nMINE=1\n`, settings: `{ /*${comment(length)}*/ }\n` });
  const LIMIT = 4 * 1024 * 1024;

  test("the largest files a change accepts can be recovered", async () => {
    const start = files(Math.floor((LIMIT - 1_000) / 12));
    for (const [step, landed] of [["pending-written", false], ["ownership-written", true]] as const) {
      const scene = new Scene(step, start);
      await scene.run("apply", step);
      expect({ step, unsettled: await scene.recover(), leftovers: scene.leftovers() }).toEqual({ step, unsettled: [], leftovers: [] });
      expect(scene.owned()).toHaveLength(landed ? 3 : 0);
      if (landed) expect((await disableIntegrationCoordinated(scene.input)).ok).toBe(true);
      expect(Bun.deepEquals(scene.files(), start)).toBe(true);
    }
  }, SPAWN_BUDGET_MS);

  test("files that are too large, or would become it, are refused and nothing stays pending", async () => {
    // The first pair cannot be read. The second one has no room for our three values.
    for (const length of [Math.ceil(LIMIT / 12), Math.floor((LIMIT - 60) / 12)]) {
      const start = files(length);
      const scene = new Scene(String(length), start);
      const refused = await applyIntegrationCoordinated(scene.input);
      expect(refused.ok).toBe(false);
      expect(refused.ok ? null : refused.residual).toBeUndefined();
      expect(Bun.deepEquals(scene.files(), start)).toBe(true);
      expect({ owned: scene.owned(), pending: scene.leftovers() }).toEqual({ owned: [], pending: [] });
    }
  }, SPAWN_BUDGET_MS);
});
