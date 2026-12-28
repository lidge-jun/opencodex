/** Disks that are full or have no second names, and other programs that write while late rows are moved. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CUT_OFF, ERROR, hook, layouts, real, scenarios, Stopped, World } from "../helpers/usage-ledger-faults";

const WINDOWS = process.platform === "win32";

/** What happens around the one operation that removes bytes from usage.jsonl. */
describe("a disk that fills up while late rows are moved", () => {
  /** Runs until the move is cut off and calls `at` before each operation of the repair. Returns those operations. */
  async function cutOff(world: World, at: (operation: string) => void): Promise<string[]> {
    const scenario = scenarios["compressing it and deleting the plain file, with rows after the last rename"]!;
    const repair: string[] = [];
    let moving = false;
    hook.almostFull = false;
    await scenario.prepare(world);
    let bursts = 1;
    hook.after = () => {
      if (bursts === 0 || !world.heldIsOutgoing()) return;
      bursts = 0;
      for (let count = 0; count < 3; count += 1) world.appendHeld();
    };
    hook.before = operation => {
      const stack = new Error().stack!;
      if (stack.includes("endCutOffRow")) {
        repair.push(operation);
        at(operation);
      } else if (!moving && operation === "writeSync" && stack.includes("moveRows")) {
        moving = true;
        hook.room = "cut";
      }
      return false;
    };
    try { await expect(scenario.run(world)).rejects.toThrow(); } finally { hook.before = null; hook.after = null; hook.room = null; }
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
    expect(steps).toEqual(["fstatSync", "readSync", "readSync", "writeSync", "readSync", "readSync", "openSync", "fstatSync", "ftruncateSync"]);
    // The row that was moved as a whole stays, because an index may know it. Only the started one is gone.
    expect(real.readFileSync(world.ledger, "utf8")).toBe("\n" + world.written.at(-3) + "\n");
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

/** The write that puts late rows behind whatever usage.jsonl ends with. */
describe("late rows start on a line of their own", () => {
  const scenario = scenarios["compressing it and deleting the plain file, with rows after the last rename"]!;
  /** Runs to the end and calls one function before each write that moves late rows or repairs that, in turn. */
  async function move(world: World, ...before: Array<() => void>): Promise<void> {
    await scenario.prepare(world);
    let late = 0;
    hook.after = () => {
      if (late > 0 || !world.heldIsOutgoing()) return;
      for (; late < 3; late += 1) world.appendHeld();
    };
    let writes = 0;
    hook.before = operation => {
      if (operation === "writeSync" && new Error().stack!.includes("moveRows")) before[writes++]?.();
      return false;
    };
    try { await scenario.run(world); } finally { hook.before = null; hook.after = null; hook.cutAt = null; hook.room = null; }
    world.letGo();
    expect(writes).toBeGreaterThan(0);
  }

  test("a disk that first takes a part and then nothing leaves no started row behind", async () => {
    const world = new World();
    try {
      const full = move(world, () => { hook.cutAt = 120; }, () => { hook.cutAt = 0; hook.room = 0; });
      await expect(full).rejects.toThrow();
      world.letGo();
      expect(real.readFileSync(world.ledger, "utf8").endsWith("\n")).toBe(true);
      world.append();
      await world.compact();
      expect(world.seen().toSorted()).toEqual(world.written.toSorted());
    } finally { world.remove(); }
  });

  const nothing = (): void => { hook.cutAt = 0; };
  test.each([
    ["a part of the first row, then nothing", 6, [nothing]],
    ["one row and a part, then nothing", 120, [nothing, nothing]],
    ["one row and a part, then an error, then nothing", 120, [() => { hook.room = 0; }, nothing]],
  ] as const)("a repair whose line feed is not stored takes the started row back (%s)", async (_, cut, then) => {
    const world = new World();
    try {
      await expect(move(world, () => { hook.cutAt = cut; }, ...then)).rejects.toThrow();
      world.letGo();
      expect(real.readFileSync(world.ledger, "utf8")).toMatch(/^$|\n$/);
      world.append();
      await world.compact();
      expect(world.seen().toSorted()).toEqual(world.written.toSorted());
    } finally { world.remove(); }
  });

  test.each(["an error", "nothing stored"] as const)("a row that an earlier try stored without its line feed is taken back if that cannot be added (%s)", async how => {
    const { moveRows } = await import("../../src/usage/ledger-outgoing");
    const world = new World();
    const [first, last, foreign] = [world.row(), world.row(), world.row()];
    const old = join(world.home, "old.jsonl");
    real.writeFileSync(old, first + last);
    real.writeFileSync(world.ledger, "\n" + first + last.trim());
    const fd = real.openSync(old, "r");
    try {
      hook.room = how === "an error" ? 0 : null;
      hook.before = operation => {
        if (how !== "an error" && operation === "writeSync") hook.cutAt = 0;
        return false;
      };
      try { expect(() => moveRows(fd, 0, (first + last).length, world.ledger, 0, true)).toThrow(); } finally { hook.before = null; hook.cutAt = null; hook.room = null; }
      expect(real.readFileSync(world.ledger, "utf8")).toBe("\n" + first);
      real.appendFileSync(world.ledger, foreign);
      moveRows(fd, 0, (first + last).length, world.ledger, 0, true);
      expect(world.seen()).toEqual([first, foreign, last].map(row => row.trim()));
    } finally { real.closeSync(fd); world.remove(); }
  });

  describe("usage.jsonl ends inside a row that another program is still writing", () => {
    type Room = "enough" | "one byte" | "none" | "nothing is stored";
    /** Moves the late rows once more, with so much room, and returns what usage.jsonl then holds. */
    async function moveAgain(late: string, moved: string, started: string, room: Room): Promise<{ failed: string; text: string; again: (rest: string) => string[] }> {
      const { moveRows } = await import("../../src/usage/ledger-outgoing");
      const world = new World();
      const old = join(world.home, "old.jsonl");
      real.writeFileSync(old, late);
      real.writeFileSync(world.ledger, moved + started);
      const move = (): void => {
        const fd = real.openSync(old, "r");
        try { moveRows(fd, 0, late.length, world.ledger, 0, true); } finally { real.closeSync(fd); }
      };
      let failed = "";
      hook.room = room === "none" ? 0 : null;
      hook.before = operation => {
        if (operation !== "writeSync") return false;
        if (room === "nothing is stored") hook.cutAt = 0;
        // The rows do not fit, and one line feed does.
        if (room === "one byte") { hook.room = failed === "" ? 0 : null; failed = "first write"; }
        return false;
      };
      try { move(); failed = ""; } catch (error) { failed = String(error); } finally { hook.before = null; hook.cutAt = null; hook.room = null; }
      const text = real.readFileSync(world.ledger, "utf8");
      return { failed, text, again: rest => {
        real.appendFileSync(world.ledger, rest);
        move();
        const lines = world.seen();
        world.remove();
        return lines;
      } };
    }
    const row = (id: string): string => JSON.stringify({ requestId: id, note: "a row" });
    const [late, foreign] = [row("late"), row("foreign")];
    const begin = '{"requestId":"';
    const middle = foreign.slice(0, 25);

    test("only a line feed is late, so nothing is written and nothing fails", async () => {
      for (const started of [begin, middle, foreign]) {
        const { failed, text, again } = await moveAgain("\n", "", "\n" + started, "enough");
        expect([failed, text]).toEqual(["", "\n" + started]);
        expect(again(foreign.slice(started.length) + "\n")).toEqual([foreign]);
      }
    });

    test("all late rows arrived in an earlier try, so nothing is written", async () => {
      for (const started of [begin, middle]) {
        const { failed, text, again } = await moveAgain(late + "\n", "\n" + late + "\n", started, "enough");
        expect([failed, text]).toEqual(["", "\n" + late + "\n" + started]);
        expect(again(foreign.slice(started.length) + "\n")).toEqual([late, foreign]);
      }
    });

    test.each(["none", "nothing is stored", "one byte"] as const)("no byte of it is removed, and it stays whole if nothing says that it is ours (room: %s)", async room => {
      const { failed, text, again } = await moveAgain(late + "\n", "\n", middle, room);
      expect(failed).not.toBe("");
      expect(text).toBe("\n" + middle);
      expect(again(foreign.slice(middle.length) + "\n")).toEqual([foreign, late]);
    });

    test.each(["none", "nothing is stored"] as const)("no byte is removed if it begins like the next late row (room: %s)", async room => {
      const { failed, text, again } = await moveAgain(late + "\n", "\n", begin, room);
      expect(failed).not.toBe("");
      expect(text).toBe("\n" + begin);
      expect(again(foreign.slice(begin.length) + "\n")).toEqual([foreign, late]);
    });

    test("with room for one byte, a beginning that both rows share gets a line feed: known limit", async () => {
      const { text, again } = await moveAgain(late + "\n", "\n", begin, "one byte");
      expect(text).toBe("\n" + begin + "\n");
      // The other program's row is split here. If the beginning had been ours, its next row would have been lost instead.
      expect(again(foreign.slice(begin.length) + "\n")).toEqual([begin, foreign.slice(begin.length), late]);
    });
  });

  test("no order of partial, empty and failed writes costs a row or adds one", async () => {
    const { moveRows } = await import("../../src/usage/ledger-outgoing");
    const world = new World();
    const rows = ['{"a":1}', '{"b":2}'];
    const text = rows.join("\n") + "\n";
    const other = ['{"other":1}', '{"other":2}'];
    const old = join(world.home, "old.jsonl");
    real.writeFileSync(old, text);
    const fd = real.openSync(old, "r");
    type Outcome = number | "error";
    /** One try whose writes end as given. All writes after them work. Returns whether it ran to the end. */
    const attempt = (from: number, resumed: boolean, outcomes: readonly Outcome[]): boolean => {
      let writes = 0;
      hook.before = operation => {
        hook.room = null;
        if (operation !== "writeSync") return false;
        const outcome = outcomes[writes++];
        if (outcome === "error") hook.room = 0;
        else if (outcome !== undefined) hook.cutAt = outcome;
        return false;
      };
      try { moveRows(fd, 0, text.length, world.ledger, from, resumed); return true; } catch { return false; } finally { hook.before = null; hook.cutAt = null; hook.room = null; }
    };
    const problems: string[] = [];
    const every: Outcome[] = ["error", ...Array.from({ length: text.length + 2 }, (_, count) => count)];
    const agains: Outcome[][] = [[], ["error", "error"], [0, 0], [5, 0], [rows[0]!.length + 1, "error"]];
    let cases = 0;
    try {
      for (const start of ["", '{"before":1}\n', CUT_OFF]) for (const first of every) for (const second of every) for (const third of ["error", 0, 1] as const) for (const again of agains) {
        cases += 1;
        real.writeFileSync(world.ledger, start);
        const expected = [...rows];
        const name = JSON.stringify({ start, writes: [first, second, third], again });
        /** Another program goes on. Its row is only lost behind a row that was cut off before all this. */
        const goOn = (row: string): void => {
          const now = real.readFileSync(world.ledger, "utf8");
          if (now === start && start === CUT_OFF) return;
          if (now !== "" && !now.endsWith("\n")) problems.push(name + " ends with " + now.slice(-12));
          real.appendFileSync(world.ledger, row + "\n");
          expected.push(row);
        };
        let done = attempt(start.length, false, [first, second, third]);
        goOn(other[0]!);
        if (!done) {
          done = attempt(start.length, true, again);
          goOn(other[1]!);
        }
        if (!done) attempt(start.length, true, []);
        const lines = real.readFileSync(world.ledger, "utf8").split("\n");
        for (const row of expected) if (lines.filter(line => line === row).length !== 1) problems.push(name + " has " + row + " " + lines.filter(line => line === row).length + " times");
      }
    } finally { real.closeSync(fd); world.remove(); }
    expect(problems.slice(0, 10)).toEqual([]);
    expect(cases).toBe(3 * every.length ** 2 * 3 * agains.length);
  }, 120_000);

  test("also if another program is cut off right before they are written", async () => {
    const world = new World();
    try {
      await move(world, () => real.appendFileSync(world.ledger, CUT_OFF));
      expect(world.seen()).toEqual([...world.written.slice(0, -3), CUT_OFF, ...world.written.slice(-3)]);
    } finally { world.remove(); }
  });

  test("also if the disk takes only a part of them at first, wherever that ends", async () => {
    const refused: number[] = [];
    let length = 0;
    for (let cut = 1; cut === 1 || cut < length; cut += 1) {
      const world = new World();
      try {
        await move(world, () => { hook.cutAt = cut; }).catch(error => {
          if (!String(error).includes("only a part of a late row")) throw error;
          refused.push(cut);
        });
        world.letGo();
        length = world.written.slice(-3).join("\n").length + 2;
        await world.compact();
        world.append();
        expect([cut, world.seen().filter(row => world.written.includes(row))]).toEqual([cut, world.written]);
      } finally { world.remove(); }
    }
    // A write that did not even store the first row ends the run. The next one moves the rows.
    expect(refused).toEqual(Array.from({ length: refused.length }, (_, index) => index + 1));
    expect(refused.length).toBeLessThan(length / 2);
  }, 60_000);

  test("also if another program appends between two such writes", async () => {
    const world = new World();
    try {
      const foreign = JSON.stringify({ requestId: "foreign", timestamp: 2 });
      // Enough for the first of the three rows and a part of the second one.
      await move(world, () => { hook.cutAt = 120; }, () => real.appendFileSync(world.ledger, foreign + "\n"));
      expect(world.seen().filter(row => world.written.includes(row))).toEqual(world.written);
    } finally { world.remove(); }
  });
});

test("a disk that gives no file a second name stops a restore with an explanation and changes nothing", async () => {
  for (const name of ["restoring parts and a current file", "restoring while no usage.jsonl exists"]) {
    const world = new World();
    try {
      await scenarios[name]!.prepare(world);
      world.letGo();
      hook.before = operation => {
        if (operation === "linkSync") throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
        return false;
      };
      let failure: unknown;
      try { await world.restore(); } catch (error) { failure = error; } finally { hook.before = null; }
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
    hook.before = operation => {
      if (operation === "linkSync") throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
      return false;
    };
    let failure: unknown;
    try { await world.compact(); } catch (error) { failure = error; } finally { hook.before = null; }
    expect(String(failure)).toContain("cannot give a file a second name");
    expect(real.readFileSync(world.ledger, "utf8").trim().split("\n")).toEqual(world.written);
  } finally { world.remove(); }
});
