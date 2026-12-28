/**
 * Gemini CLI's two files: every change, stopped at every step, with edits of every kind to the files before the restart.
 *
 * gemini-cli-crash-recovery.test.ts kills real processes and names the results. Here a stopped change is one whose IO
 * refuses everything from some step on, and the rules hold for all combinations:
 *
 * - An edit is never lost.
 * - The backup is dropped only when the old files are there, or nothing it holds is missing in them.
 * - Otherwise an undo gives both files back, or the change stays pending and nothing was touched.
 * - Nothing is claimed that the files do not hold, and our lines never stay without an owner or an undo.
 * - A recovery that is stopped itself ends like one that was not.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { flushWindowsSecretAclReapsBeforeRemoval, hardenSecretDir, setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { IntegrationIO } from "../../src/integrations/config-io";
import { parseDotenv } from "../../src/integrations/dotenv-source";
import { createIntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated, recoverIntegrationCoordinated,
  restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import { CRASH_CONFIG } from "../helpers/integration-crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Files = { env: string | null; settings: string | null };
const NAMES = ["env", "settings"] as const;
type Name = typeof NAMES[number];
const URL_KEY = "GOOGLE_GEMINI_BASE_URL";
const OURS = "http://127.0.0.1:10100";

let root: string;
let count = 0;
// Windows still protects each fixture root and runs a real two-file recovery
// for every operation. Only the repeated ACL commands for the synthetic edit
// permutations use the test seam. File, journal and recovery operations stay real.
let unexpectedTarget = false;
function useFixtureAcl() {
  const local = ([target]: string[]) => {
    try {
      if (!target || !isAbsolute(target)) throw new Error("Expected an absolute ACL target");
      const path = relative(root, realpathSync.native(target));
      if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) {
        throw new Error("Unexpected ACL request outside the recovery fixture");
      }
    } catch (error) {
      unexpectedTarget = true;
      throw error;
    }
    return { success: true, exitCode: 0, timedOut: false, stdout: "" };
  };
  setIcaclsRunnerForTests(local);
  setAsyncIcaclsRunnerForTests(async args => local(args));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-gemini-matrix-"));
  if (process.platform === "win32") {
    unexpectedTarget = false;
    root = realpathSync.native(root);
    hardenSecretDir(root, { required: true });
  }
});
afterEach(async () => {
  if (process.platform === "win32") {
    try { await flushWindowsSecretAclReapsBeforeRemoval(root); }
    finally {
      setIcaclsRunnerForTests(null);
      setAsyncIcaclsRunnerForTests(null);
    }
  }
  removeTreeWithRetry(root);
  if (unexpectedTarget) throw new Error("An ACL request escaped the recovery fixture");
});

const settingsOf = (mode: string | undefined, more: object): string =>
  JSON.stringify({ ...more, ...(mode === undefined ? {} : { security: { auth: { selectedType: mode } } }) });
/** The managed values of a file, or null when it cannot be read. */
function valuesOf(name: Name, text: string | null): (string | undefined)[] | null {
  if (name === "env") {
    const variables = parseDotenv(text ?? "");
    return [variables[URL_KEY], variables.GEMINI_API_KEY];
  }
  try { return [(JSON.parse(text ?? "{}") as { security?: { auth?: { selectedType?: string } } }).security?.auth?.selectedType]; } catch { return null; }
}

/** Where a change stops. "writes" are the ones to the two files, and "failing" starts the roll back after both. */
const STOPS = [
  { recorded: true }, { writes: 0 }, { writes: 1 }, { writes: 2 },
  { writes: 3, failing: "ownership" }, { writes: 3, failing: "row" },
] as const;
type Stop = { writes?: number; recorded?: boolean; failing?: "ownership" | "row" };

class Scene {
  readonly home = join(root, String(count += 1));
  readonly dir = join(this.home, ".gemini");
  readonly store = createIntegrationStateStore(join(this.home, "store", "integrations"));
  readonly input = {
    clientId: "gemini-cli" as const, models: [], config: CRASH_CONFIG, port: 10100, home: this.home, store: this.store,
    env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(this.home, "system", "settings.json") },
  };
  constructor() { mkdirSync(join(this.dir, "tmp"), { recursive: true }); }
  path(name: Name): string { return join(this.dir, name === "env" ? ".env" : "settings.json"); }
  read(name: Name): string | null { return existsSync(this.path(name)) ? readFileSync(this.path(name), "utf8") : null; }
  files(): Files { return { env: this.read("env"), settings: this.read("settings") }; }
  write(files: Partial<Files>): void {
    for (const name of NAMES) {
      const text = files[name];
      if (text === null) rmSync(this.path(name), { force: true });
      else if (text !== undefined) writeFileSync(this.path(name), text);
    }
  }
  owned(): string[] { return (this.store.readRecordsStrict()["gemini-cli"]?.fragmentPaths ?? []).map(path => path.at(-1)!); }
  rows() { return this.store.listOperations("gemini-cli"); }
  /** The production IO until the step, and nothing at all from then on. */
  io({ writes, recorded, failing }: Stop): IntegrationIO {
    const io = this.store.io();
    let left = writes ?? Infinity;
    let dead = false;
    const alive = (): void => { if (dead) throw new Error("killed"); };
    const written = (path: string, run: () => void): void => {
      if (left === 0) dead = true;
      alive();
      run();
      if (path.startsWith(this.dir) && (left -= 1) === 0) dead = true;
    };
    const record = (run: () => void): void => {
      alive();
      if (failing === "ownership") throw new Error("no space");
      run();
      if (recorded) dead = true;
    };
    return {
      ...io,
      // Otherwise the writer could see that nothing was written, and settle the change itself.
      readText: path => { alive(); return io.readText(path); },
      writeText: (path, text, expected) => { written(path, () => io.writeText(path, text, expected)); },
      removeFile: (path, expected) => { written(path, () => io.removeFile(path, expected)); },
      putRecord: value => { record(() => io.putRecord(value)); },
      dropRecord: value => { record(() => io.dropRecord(value)); },
      appendJournal: entry => { alive(); if (failing === "row") throw new Error("no space"); io.appendJournal(entry); },
    };
  }
}

type Change = (scene: Scene, io: IntegrationIO) => Promise<{ ok: boolean }>;
interface Operation { name: string; restores: boolean; start: Files; prepare?: (scene: Scene) => Promise<Change>; change?: Change }

async function done(result: Promise<{ ok: boolean; message?: string }>): Promise<void> {
  const outcome = await result;
  if (!outcome.ok) throw new Error(outcome.message);
}
const apply: Change = (scene, io) => applyIntegrationCoordinated({ ...scene.input, io });
const disable: Change = (scene, io) => disableIntegrationCoordinated({ ...scene.input, io });
const restoreLatest = (scene: Scene): Change => {
  const { opId } = scene.rows()[0]!;
  return (target, io) => restoreIntegrationCoordinated({ ...target.input, io, opId, confirmDrift: true });
};
const START: Files = { env: "START=1\n", settings: settingsOf(undefined, { start: 1 }) };
const GOOGLE: Files = { env: URL_KEY + "=https://old\nSTART=1\n", settings: settingsOf("oauth-personal", { start: 1 }) };
/** Something in both files that only the backup of the change has. */
const personal = (scene: Scene, settings?: string): void => {
  const files = scene.files();
  scene.write({ env: (files.env ?? "") + "ONLY_IN_BACKUP=1\n", settings: settings ?? (files.settings ?? "{}").replace("{", '{"onlyInBackup":1,').replace(",}", "}") });
};

const OPERATIONS: Operation[] = [
  { name: "apply", restores: false, start: START, change: apply },
  { name: "overwrite", restores: false, start: GOOGLE, change: (scene, io) => overwriteIntegrationCoordinated({ ...scene.input, io }) },
  { name: "disconnect", restores: false, start: START, prepare: async scene => { await done(apply(scene, scene.store.io())); return disable; } },
  { name: "undo a connection", restores: true, start: START, prepare: async scene => {
    await done(apply(scene, scene.store.io()));
    personal(scene);
    return restoreLatest(scene);
  } },
  { name: "undo an overwrite", restores: true, start: GOOGLE, prepare: async scene => {
    await done(overwriteIntegrationCoordinated(scene.input));
    personal(scene);
    return restoreLatest(scene);
  } },
  { name: "undo a disconnect", restores: true, start: START, prepare: async scene => {
    await done(apply(scene, scene.store.io()));
    await done(disable(scene, scene.store.io()));
    personal(scene);
    return restoreLatest(scene);
  } },
  { name: "undo without an owner", restores: true, start: START, prepare: async scene => {
    await done(apply(scene, scene.store.io()));
    const undo = restoreLatest(scene);
    await done(disable(scene, scene.store.io()));
    personal(scene);
    return undo;
  } },
  { name: "undo over broken settings", restores: true, start: START, prepare: async scene => {
    await done(apply(scene, scene.store.io()));
    personal(scene, "{ broken");
    return restoreLatest(scene);
  } },
];

/** What a person does to one file. Undefined leaves it. The values come from the text before the change, from ours, or are new. */
type Edit = (name: Name, now: string | null, before: string | null) => string | undefined;
const valued = (name: Name, now: string | null, [first, key]: readonly (string | undefined)[]): string => {
  if (name === "env") {
    const rest = (now ?? "").split("\n").filter(line => line !== "" && !line.startsWith(URL_KEY) && !line.startsWith("GEMINI_API_KEY"));
    return [...rest, ...(first === undefined ? [] : [URL_KEY + "=" + first]), ...(key === undefined ? [] : ["GEMINI_API_KEY=" + key]), "EDITED=1", ""].join("\n");
  }
  let rest: object = {};
  try { rest = JSON.parse(now ?? "{}") as object; } catch { /* Written anew. */ }
  const { security: _, ...others } = rest as { security?: unknown };
  return settingsOf(first, { ...others, edited: 1 });
};
const EDITS: Record<string, Edit> = {
  none: () => undefined,
  beside: (name, now) => valuesOf(name, now) === null ? now + " " : valued(name, now, valuesOf(name, now)!),
  "own values": (name, now) => valued(name, now, name === "env" ? ["https://mine", "mine"] : ["vertex-ai"]),
  "own endpoint": (name, now) => name === "env" ? valued(name, now, ["https://mine", valuesOf(name, now)![1]]) : undefined,
  "old values": (name, now, before) => valued(name, now, valuesOf(name, before) ?? []),
  "our values": (name, now) => valued(name, now, name === "env" ? [OURS, "opencodex-loopback"] : ["gemini-api-key"]),
  "no values": (name, now) => valued(name, now, []),
  broken: name => name === "env" ? undefined : "{ broken by hand",
};
const SETTINGS_EDITS = Object.keys(EDITS).filter(name => name !== "own endpoint" && name !== "no values");
/** Two unusual edits at once add time and no new case. A person who edits both files is still covered. */
const PAIRS = Object.keys(EDITS).filter(name => !["broken", "own values", "our values"].includes(name)).flatMap(env => SETTINGS_EDITS
  .filter(settings => env === "none" || env === "beside" || ["none", "own values", "broken"].includes(settings))
  .map(settings => ({ env, settings })));

async function check(operation: Operation, stop: Stop, edits: Record<Name, string>): Promise<string[]> {
  const interrupt = async () => {
    const scene = new Scene();
    scene.write(operation.start);
    const change = operation.change ?? await operation.prepare!(scene);
    const before = scene.files();
    const owned = scene.owned();
    const rows = scene.rows().length;
    if ((await change(scene, scene.io(stop))).ok || scene.store.listPendingOperations().length !== 1) throw new Error("the change was not stopped");
    const stopped = scene.files();
    for (const name of NAMES) scene.write({ [name]: EDITS[edits[name]]!(name, stopped[name], before[name]) });
    return { scene, before, owned, rows, stopped, edited: scene.files() };
  };
  const problems: string[] = [];
  const { scene, before, owned, rows, stopped, edited } = await interrupt();
  const recovered = await recoverIntegrationCoordinated(scene.input) === null;
  const files = scene.files();
  // A refused recovery left the ownership from before the change, and the status says that it waits.
  const claims = recovered ? scene.owned() : [];
  const row = scene.rows().length > rows;

  for (const name of NAMES) {
    if (edited[name] !== stopped[name] && files[name] !== edited[name]) problems.push("the edit to " + name + " is lost");
  }
  if (!recovered) {
    if (row || scene.store.listPendingOperations().length !== 1) problems.push("refused, but not left as it was");
  } else if (!row) {
    for (const name of NAMES) {
      const [now, was] = [valuesOf(name, files[name]), valuesOf(name, before[name])];
      const kept = !operation.restores && now !== null && was !== null && was.every((value, index) => value === undefined || value === now[index]);
      if (files[name] !== before[name] && !kept) problems.push("the backup of " + name + " is gone");
    }
  }
  const [endpoint, key] = valuesOf("env", files.env)!;
  const mode = valuesOf("settings", files.settings);
  if (claims.includes(URL_KEY) && endpoint !== OURS) problems.push("claims an endpoint that is not ours");
  if (claims.includes("GEMINI_API_KEY") && key !== "opencodex-loopback") problems.push("claims a key that is not ours");
  if (claims.includes("selectedType") && mode !== null && mode[0] !== "gemini-api-key") problems.push("claims a mode that is not ours");
  if (recovered && !row && endpoint === OURS && !claims.includes(URL_KEY) && owned.includes(URL_KEY)) problems.push("our endpoint has no owner");
  // Connected for certain, and nobody touched this file.
  if (stop.recorded && operation.name === "apply" && edits.env === "none" && !claims.includes(URL_KEY)) problems.push("the untouched endpoint has no owner");

  // The recovery is stopped after the ownership, and starts again.
  if (recovered) {
    const second = await interrupt();
    await recoverIntegrationCoordinated({ ...second.scene.input, io: second.scene.io({ recorded: true }) });
    const stuck = await recoverIntegrationCoordinated(second.scene.input) !== null;
    const again = { files: second.scene.files(), claims: second.scene.owned(), row: second.scene.rows().length > second.rows };
    if (stuck || !Bun.deepEquals(again, { files, claims, row })) problems.push("a stopped recovery ends differently: " + JSON.stringify({ stuck, straight: { files, claims, row }, again }));
  }
  if (recovered && row) {
    const undone = await restoreIntegrationCoordinated({ ...scene.input, opId: scene.rows()[0]!.opId, confirmDrift: true });
    if (!undone.ok || !Bun.deepEquals(scene.files(), before)) problems.push("the undo does not give the files back: " + undone.message);
  }
  return problems;
}

describe("Gemini CLI recovery, for every stop and kind of edit", () => {
  for (const operation of OPERATIONS) {
    test(operation.name, async () => {
      const failures: string[] = [];
      for (const stop of STOPS) {
        for (const edits of PAIRS) {
          const problems = await check(operation, stop, edits);
          // The first pair covers a recorded change, without intervening edits.
          if (process.platform === "win32" && "recorded" in stop && edits.env === "none" && edits.settings === "none") {
            await flushWindowsSecretAclReapsBeforeRemoval(root);
            useFixtureAcl();
          }
          failures.push(...problems.map(problem => JSON.stringify({ stop, ...edits }) + ": " + problem));
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);
  }
});
