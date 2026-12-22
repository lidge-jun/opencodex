/**
 * Stops or fails compressing and restoring at every single file operation, one after the other, while other
 * programs keep appending. Afterwards the rows are compared with a list that the test keeps itself.
 *
 * What can happen at an operation:
 * - "fail": it does nothing and reports an error.
 * - "late": it is carried out and then reports an error, like a flush that the disk does not confirm.
 * - "kill": it and everything after it never happens, as when the process ends.
 * - "short": a write stores half of its bytes and reports an error in the same call.
 * - "full": the disk is full from here on. The next write stores half of its bytes and says so, and every write
 *   after it fails. The other programs cannot write either until the run has ended.
 * - "almost full": the same, but there is still room for one single byte.
 * - "twice": as "kill", and the run that continues afterwards is stopped as well, each time elsewhere.
 *
 * The one documented limit is left out: a program that opened the file before the wait and writes to it
 * between the last size check and the deletion.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const real = { ...nodeFs };
const realFfi = { ...(await import("bun:ffi")) };

const MODES = ["kill", "fail", "late", "short", "full", "almost full", "twice"] as const;
type Mode = typeof MODES[number];
class Stopped extends Error {}
/** Called before each operation. Throws for "fail" and "kill"; true asks for an error afterwards. */
let before: ((operation: string, target: string) => boolean) | null = null;
/** Called after each operation that was carried out. */
let after: (() => void) | null = null;
/** While this file runs, a flush of macOS only counts as an operation. */
let running = false;
let shortWrite = false;
/** Bytes that still fit once the disk is full. Null while it is not, "cut" until the write that fills it. */
let room: number | "cut" | null = null;

function writeToFullDisk(fd: number, data: string | Uint8Array, offset = 0, length?: number, position: number | null = null): number {
  const bytes = typeof data === "string" ? Buffer.from(data) : data.subarray(offset, length === undefined ? undefined : offset + length);
  if (room === "cut" && bytes.length > 1) {
    room = almostFull ? 1 : 0;
    return real.writeSync(fd, bytes, 0, bytes.length >> 1, position);
  }
  if (typeof room === "number" && bytes.length > room) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  if (typeof room === "number") room -= bytes.length;
  return real.writeSync(fd, bytes, 0, bytes.length, position);
}
let almostFull = false;

const ERROR = (operation: string): Error => Object.assign(new Error("injected " + operation), { code: "EIO" });
function guarded<T extends unknown[], R>(operation: string, work: (...args: T) => R): (...args: T) => R {
  return (...args) => {
    if (!before) return work(...args);
    // A process that ends closes its files as well.
    if (operation === "closeSync") return work(...args);
    const late = before(operation, String(args[0]));
    if (late && shortWrite && args[1] instanceof Uint8Array) {
      const bytes = args[1].subarray(Number(args[2] ?? 0));
      real.writeSync(args[0] as number, bytes.subarray(0, bytes.length >> 1), 0, bytes.length >> 1, args[4] as number | null);
      throw ERROR(operation);
    }
    const result = operation === "writeSync" && room !== null ? writeToFullDisk(...(args as unknown as Parameters<typeof writeToFullDisk>)) as R : work(...args);
    after?.();
    if (late) {
      // Nobody gets this handle, and on Windows an open file blocks the next run.
      if (operation === "openSync") real.closeSync(result as number);
      throw ERROR(operation);
    }
    return result;
  };
}

const OPERATIONS = [
  "openSync", "closeSync", "readSync", "writeSync", "fstatSync", "statSync", "existsSync", "readdirSync", "readFileSync",
  "linkSync", "unlinkSync", "renameSync", "mkdirSync", "rmdirSync", "statfsSync", "fsyncSync", "ftruncateSync",
] as const;

let compaction: typeof import("../../src/usage/ledger-compaction");
let files: typeof import("../../src/usage/ledger-file");
let layouts: typeof import("../../src/usage/ledger-layout");

beforeAll(async () => {
  const wrapped = { ...real, ...Object.fromEntries(OPERATIONS.map(name => [name, guarded(name, real[name] as (...args: unknown[]) => unknown)])) };
  mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
  // The full flush of macOS and the move of Windows are system calls. The flush itself is left out here: it
  // takes most of the time and cannot be observed without cutting the power.
  mock.module("bun:ffi", () => ({
    ...realFfi,
    dlopen: (...args: Parameters<typeof realFfi.dlopen>) => {
      if (!running) return realFfi.dlopen(...args);
      if (process.platform === "darwin") {
        const flush = guarded("flush", () => 0);
        return { symbols: { fcntl: () => flush(), __error: () => null }, close() {} };
      }
      const library = realFfi.dlopen(...args);
      return { symbols: Object.fromEntries(Object.entries(library.symbols).map(([name, call]) => [name, guarded(name, call as (...args: unknown[]) => unknown)])), close: () => library.close() };
    },
  }));
  compaction = await import("../../src/usage/ledger-compaction");
  files = await import("../../src/usage/ledger-file");
  layouts = await import("../../src/usage/ledger-layout");
  running = true;
});
afterAll(() => {
  running = false;
  before = null;
  mock.module("node:fs", () => ({ ...real, default: real }));
  mock.module("bun:ffi", () => realFfi);
});

const HOUR = 60 * 60_000;
const later = (): number => Date.now() + 2 * HOUR;

/** One home, its other programs, and the list of every row they were told is written. */
class World {
  readonly home = real.mkdtempSync(join(tmpdir(), "ocx-ledger-faults-"));
  readonly ledger = join(this.home, "usage.jsonl");
  readonly written: string[] = [];
  /** A program that opened usage.jsonl before it got another name and still writes to it. */
  private held: number | null = null;
  private next = 0;

  row(): string {
    return JSON.stringify({ requestId: "r" + this.next++, timestamp: 1, note: "x".repeat(this.next % 40) }) + "\n";
  }
  append(count = 1): void {
    for (; count > 0; count -= 1) {
      const row = this.row();
      real.appendFileSync(this.ledger, row);
      this.written.push(row.trim());
    }
  }
  hold(): void { this.held = real.openSync(this.ledger, "a"); }
  appendHeld(): void {
    if (this.held === null) return;
    // Already deleted, and the last look at it is over: see the limit at the top of this file.
    const folder = layouts.usageSegmentsDir(this.ledger);
    const names = real.existsSync(folder) ? real.readdirSync(folder).map(name => join(folder, name)) : [];
    if (![this.ledger, ...names].some(path => this.holds(path))) return;
    const row = this.row();
    real.writeSync(this.held, row);
    this.written.push(row.trim());
  }
  letGo(): void {
    if (this.held !== null) real.closeSync(this.held);
    this.held = null;
  }
  /** Whether the file that the program holds is on its way out: its rows are stored, and readers ignore it. */
  heldIsOutgoing(): boolean {
    const folder = layouts.usageSegmentsDir(this.ledger);
    if (this.held === null || !real.existsSync(folder)) return false;
    return real.readdirSync(folder).some(name => name.endsWith(".retired") && this.holds(join(folder, name))) && !this.holds(this.ledger);
  }
  /** Whether the program holds this very file. */
  holds(path: string): boolean {
    if (this.held === null) return false;
    const file = real.statSync(path, { bigint: true, throwIfNoEntry: false });
    return file !== undefined && file.ino === real.fstatSync(this.held, { bigint: true }).ino;
  }
  seen(): string[] {
    const file = files.openUsageLedger(this.ledger);
    try {
      return files.readUsageLedgerToEnd(file).toString("utf8").split("\n").filter(line => line.trim() !== "");
    } finally { file.close(); }
  }
  compact(now = later): Promise<unknown> {
    return compaction.compactUsageLedger({ ledgerPath: this.ledger, rotate: true, rotateBytes: 1000, partBytes: 1500, settleMs: 0, now });
  }
  restore(): Promise<unknown> {
    return compaction.restoreUsageLedger({ ledgerPath: this.ledger, settleMs: 0, now: later });
  }
  remove(): void {
    this.letGo();
    real.rmSync(this.home, { recursive: true, force: true });
  }
}

/** Windows does not replace a file that a program has open, so there the program ends right before that. */
const WINDOWS = process.platform === "win32";
interface Scenario {
  restores: boolean;
  /** Three more rows arrive right after the file got its outgoing name, when only the last step still sees them. */
  burst?: boolean;
  prepare(world: World): Promise<void>;
  run(world: World): Promise<unknown>;
}

const scenarios: Record<string, Scenario> = {
  "compressing a plain ledger": {
    restores: false,
    async prepare(world) { world.append(60); world.hold(); },
    run: world => world.compact(Date.now),
  },
  "compressing it and deleting the plain file": {
    restores: false,
    async prepare(world) { world.append(60); world.hold(); },
    run: world => world.compact(),
  },
  "deleting a plain file that got late rows": {
    restores: false,
    async prepare(world) { world.append(60); world.hold(); await world.compact(Date.now); world.appendHeld(); world.append(2); },
    run: world => world.compact(),
  },
  "restoring parts and a current file": {
    restores: true,
    async prepare(world) { world.append(60); await world.compact(); world.append(5); world.hold(); },
    run: world => world.restore(),
  },
  "restoring while no usage.jsonl exists": {
    restores: true,
    async prepare(world) { world.append(60); world.hold(); await world.compact(Date.now); },
    run: world => world.restore(),
  },
  "restoring parts, a renamed file with late rows and a current file": {
    restores: true,
    async prepare(world) {
      world.append(60); await world.compact(); world.append(60); world.hold(); await world.compact(Date.now); world.appendHeld(); world.append(3);
    },
    run: world => world.restore(),
  },
};

for (const name of ["compressing it and deleting the plain file", "restoring while no usage.jsonl exists", "restoring parts, a renamed file with late rows and a current file"]) {
  scenarios[name + ", with rows after the last rename"] = { ...scenarios[name]!, burst: true };
}

/** Runs a scenario once and returns what is wrong afterwards. */
async function attempt({ prepare, run, restores, burst }: Scenario, position: number, mode: Mode, writes: boolean): Promise<{ operations: string[]; problems: string[]; hitMove: boolean }> {
  const world = new World();
  const operations: string[] = [];
  const problems: string[] = [];
  let dead = false;
  /** Whether this case hit the write that moves rows of an old file to usage.jsonl. */
  let hitMove = false;
  shortWrite = mode === "short";
  almostFull = mode === "almost full";
  try {
    await prepare(world);
    let bursts = burst ? 1 : 0;
    after = () => {
      if (bursts === 0 || room !== null || !world.heldIsOutgoing()) return;
      bursts -= 1;
      for (let count = 0; count < 3; count += 1) world.appendHeld();
    };
    before = (operation, target) => {
      if (dead) throw new Stopped();
      const index = operations.push(operation + " " + basename(target)) - 1;
      if (WINDOWS && restores && operation === "linkSync" && world.holds(world.ledger)) world.letGo();
      // Right after a write was cut off nobody else writes: a row that comes before the code can look at the
      // file continues the cut-off one, as in any file that several programs append to.
      const cutNow = index === position + 1 && hitMove && mode === "short";
      const near = writes && room === null && !cutNow && Math.abs(index - position) <= 1;
      if (near) world.append();
      // See the limit at the top of this file.
      if (operation === "unlinkSync" && target.endsWith(".retired") && world.holds(target)) world.letGo();
      if (near) world.appendHeld();
      if (index !== position) return false;
      hitMove = operation === "writeSync" && new Error().stack!.includes("moveRows");
      if (mode === "full" || mode === "almost full") {
        room = "cut";
        return false;
      }
      if (mode === "late" || (mode === "short" && operation === "writeSync")) return true;
      dead = mode === "kill" || mode === "twice";
      throw dead ? new Stopped() : ERROR(operation);
    };
    let failure: unknown;
    try { await run(world); } catch (error) { failure = error; } finally { before = null; after = null; room = null; }
    // The other programs go on.
    world.append();
    world.appendHeld();
    world.letGo();
    // What a reader gets now: every row, an error, or fewer rows while the ledger knows that some wait.
    const compare = (when: string, exact: boolean): void => {
      let seen: string[];
      try { seen = world.seen(); } catch (error) {
        if (exact) problems.push(when + ": " + String(error));
        return;
      }
      const count = new Map<string, number>();
      for (const row of seen) count.set(row, (count.get(row) ?? 0) + 1);
      const lost = world.written.filter(row => !count.has(row));
      const twice = [...count].filter(([, times]) => times > 1);
      // What a full disk cut off may stay as a line of its own, which readers skip. The row itself has to be there too.
      const cutOff = (line: string): boolean => (mode === "short" || mode === "almost full") && world.written.some(row => row.startsWith(line));
      const unknown = [...count.keys()].filter(row => !world.written.includes(row) && !cutOff(row));
      if (lost.length > 0 && (exact || compaction.waitingRowBytes(world.ledger) === 0)) problems.push(when + ": " + lost.length + " lost, for example " + lost[0]);
      if (twice.length > 0) problems.push(when + ": " + twice.length + " more than once");
      if (unknown.length > 0) problems.push(when + ": " + unknown.length + " damaged, for example " + unknown[0]);
    };
    compare("right after it", false);
    if (mode === "twice") {
      let left = position * 7 % 60;
      before = () => { if (left-- <= 0) throw new Stopped(); return false; };
      try { await (position % 2 ? world.restore() : world.compact()); } catch { /* stopped again */ } finally { before = null; }
      world.append();
      compare("after the second stop", false);
    }
    await world.compact(Date.now);
    compare("after the next pass", false);
    await world.restore();
    compare("after a restore", true);
    if (real.existsSync(layouts.usageSegmentsDir(world.ledger))) problems.push("files are left: " + real.readdirSync(layouts.usageSegmentsDir(world.ledger)).join(", "));
    if (problems.length > 0) problems.unshift(mode + " at " + position + " (" + (operations[position] ?? "none") + ")" + (failure ? ", " + String(failure) : ""));
  } catch (error) {
    problems.push(mode + " at " + position + " (" + (operations[position] ?? "none") + "): the next run failed: " + String(error));
  } finally {
    before = null;
    world.remove();
  }
  return { operations, problems, hitMove };
}

describe.each(Object.keys(scenarios))("%s", name => {
  test.each(MODES)("%s at every file operation keeps every row exactly once", async mode => {
    const problems: string[] = [];
    let position = 0;
    let movesHit = 0;
    for (let reached = true; reached; position += 1) {
      const outcome = await attempt(scenarios[name]!, position, mode, true);
      problems.push(...outcome.problems);
      if (outcome.hitMove) movesHit += 1;
      reached = position < outcome.operations.length;
    }
    expect(problems.slice(0, 12)).toEqual([]);
    // Without this the most dangerous write could go untested without anybody noticing.
    if (scenarios[name]!.burst) expect(movesHit).toBeGreaterThan(0);
    // Windows has no flushes of folders, so there are fewer.
    expect(position).toBeGreaterThan(40);
  }, 600_000);
});

/** What happens around the one operation that removes bytes from usage.jsonl. */
describe("a disk that fills up while late rows are moved", () => {
  /** Runs until the move is cut off and calls `at` before each operation of the repair. Returns those operations. */
  async function cutOff(world: World, at: (operation: string) => void): Promise<string[]> {
    const scenario = scenarios["compressing it and deleting the plain file, with rows after the last rename"]!;
    const repair: string[] = [];
    let moving = false;
    almostFull = false;
    await scenario.prepare(world);
    let bursts = 1;
    after = () => {
      if (bursts === 0 || !world.heldIsOutgoing()) return;
      bursts = 0;
      for (let count = 0; count < 3; count += 1) world.appendHeld();
    };
    before = operation => {
      const stack = new Error().stack!;
      if (stack.includes("endCutOffRow")) {
        repair.push(operation);
        at(operation);
      } else if (!moving && operation === "writeSync" && stack.includes("moveRows")) {
        moving = true;
        room = "cut";
      }
      return false;
    };
    try { await expect(scenario.run(world)).rejects.toThrow(); } finally { before = null; after = null; room = null; }
    world.letGo();
    return repair;
  }
  const outgoing = (world: World): string => {
    const folder = layouts.usageSegmentsDir(world.ledger);
    return real.readFileSync(join(folder, real.readdirSync(folder).find(name => name.endsWith(".retired"))!), "utf8");
  };
  const everyRowOnce = async (world: World): Promise<void> => {
    await world.compact();
    expect(world.seen().filter(line => world.written.includes(line)).toSorted()).toEqual(world.written.toSorted());
  };

  test("a row that another program appends before the file is shortened stays, whenever it comes", async () => {
    const world = new World();
    const steps = await cutOff(world, () => {});
    expect(steps).toEqual(["fstatSync", "readSync", "writeSync", "readSync", "openSync", "fstatSync", "ftruncateSync"]);
    // The row that was moved as a whole stays, because an index may know it. Only the started one is gone.
    expect(real.readFileSync(world.ledger, "utf8")).toBe(world.written.at(-3) + "\n");
    await everyRowOnce(world);
    world.remove();
    for (let step = 0; step < steps.length; step += 1) {
      const other = new World();
      try {
        const foreign = JSON.stringify({ requestId: "foreign" + step, timestamp: 2 }) + "\n";
        let seen = 0;
        const done = await cutOff(other, () => { if (seen++ === step) real.appendFileSync(other.ledger, foreign); });
        const text = real.readFileSync(other.ledger, "utf8");
        // The gap between the last check and the shortening cannot be closed. All others are.
        expect([step, text.endsWith(foreign)]).toEqual([step, steps[step] !== "ftruncateSync"]);
        if (steps[step] !== "ftruncateSync") expect(done).not.toContain("ftruncateSync");
        // It continues the cut-off row either way, so no reader could have shown it.
        if (text.endsWith(foreign)) expect(text.split("\n").includes(foreign.trim())).toBe(false);
        // The late rows are still in the old file, and the next run moves them once.
        await everyRowOnce(other);
      } finally { other.remove(); }
    }
  });

  test.each(["fails", "is the last thing that happens"] as const)("if the shortening %s, the late rows are still in the old file and are moved once", async how => {
    const world = new World();
    try {
      let ended = false;
      const steps = await cutOff(world, operation => {
        if (ended) throw new Stopped();
        if (operation !== "ftruncateSync") return;
        if (how === "fails") throw ERROR(operation);
        const file = real.readFileSync(world.ledger);
        real.truncateSync(world.ledger, file.lastIndexOf(0x0a) + 1);
        ended = true;
        throw new Stopped();
      });
      expect(steps.at(-1)).toBe("ftruncateSync");
      expect(real.readFileSync(world.ledger, "utf8").endsWith("\n") || real.statSync(world.ledger).size === 0).toBe(how !== "fails");
      for (const row of world.written.slice(-3)) expect(outgoing(world)).toContain(row);
      await everyRowOnce(world);
    } finally { world.remove(); }
  });
});

/** The manifest says whether a restore has switched files. Without it, readers must refuse or be right. */
describe.each(Object.keys(scenarios).filter(name => name.startsWith("restoring")))("%s, cut off at every operation", name => {
  test.each(["deleted", "damaged"] as const)("with a %s manifest no row is read twice and no older row is missing", async state => {
    const { prepare, run, restores } = scenarios[name]!;
    const problems: string[] = [];
    let refused = 0;
    let position = 0;
    for (let reached = true; reached; position += 1) {
      const world = new World();
      try {
        await prepare(world);
        const older = [...world.written];
        let index = 0;
        let dead = false;
        reached = false;
        before = operation => {
          if (dead) throw new Stopped();
          if (WINDOWS && restores && operation === "linkSync" && world.holds(world.ledger)) world.letGo();
          if (Math.abs(index - position) <= 1 && operation !== "unlinkSync") { world.append(); world.appendHeld(); }
          if (index++ < position) return false;
          reached = dead = true;
          throw new Stopped();
        };
        try { await run(world); } catch { /* stopped */ } finally { before = null; }
        const manifest = join(layouts.usageSegmentsDir(world.ledger), layouts.LEDGER_MANIFEST_NAME);
        if (state === "deleted") real.rmSync(manifest, { force: true });
        else if (real.existsSync(manifest)) real.writeFileSync(manifest, real.readFileSync(manifest, "utf8").replace('"start":0', '"start":1'));
        let seen: string[];
        try { seen = world.seen(); } catch { refused += 1; continue; }
        const once = new Set(seen);
        if (once.size !== seen.length) problems.push("stopped at " + position + ": " + (seen.length - once.size) + " rows twice");
        const missing = older.filter(row => !once.has(row)).length;
        if (missing > 0) problems.push("stopped at " + position + ": " + missing + " older rows missing");
        const late = world.written.filter(row => !once.has(row)).length;
        if (late > 0 && compaction.waitingRowBytes(world.ledger) === 0) problems.push("stopped at " + position + ": " + late + " late rows missing without a word");
      } finally {
        before = null;
        world.remove();
      }
    }
    expect(problems).toEqual([]);
    expect(position).toBeGreaterThan(40);
    // Some states cannot be told apart without the manifest, but most of them can.
    expect(refused).toBeLessThan(position);
  }, 600_000);
});

test("a disk that gives no file a second name stops a restore with an explanation and changes nothing", async () => {
  for (const name of ["restoring parts and a current file", "restoring while no usage.jsonl exists"]) {
    const world = new World();
    try {
      await scenarios[name]!.prepare(world);
      world.letGo();
      before = operation => {
        if (operation === "linkSync") throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
        return false;
      };
      let failure: unknown;
      try { await world.restore(); } catch (error) { failure = error; } finally { before = null; }
      // Windows only needs the second name when there is a file to replace.
      if (WINDOWS && name.endsWith("no usage.jsonl exists")) expect(failure).toBeUndefined();
      else expect(String(failure)).toContain("cannot give a file a second name");
      expect(world.seen().sort()).toEqual([...world.written].sort());
    } finally { world.remove(); }
  }
  // Compressing does not even start there, because there would be no way back.
  const world = new World();
  try {
    world.append(60);
    before = operation => {
      if (operation === "linkSync") throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
      return false;
    };
    let failure: unknown;
    try { await world.compact(); } catch (error) { failure = error; } finally { before = null; }
    expect(String(failure)).toContain("cannot give a file a second name");
    expect(real.readFileSync(world.ledger, "utf8").trim().split("\n")).toEqual(world.written);
  } finally { world.remove(); }
});
