/** A restore that was stopped at any file operation and then lost its manifest. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { compaction, hook, layouts, real, scenarios, Stopped, World } from "../helpers/usage-ledger-faults";

const WINDOWS = process.platform === "win32";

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
        hook.before = operation => {
          if (dead) throw new Stopped();
          if (WINDOWS && restores && operation === "linkSync" && world.holds(world.ledger)) world.letGo();
          if (Math.abs(index - position) <= 1 && operation !== "unlinkSync") { world.append(); world.appendHeld(); }
          if (index++ < position) return false;
          reached = dead = true;
          throw new Stopped();
        };
        try { await run(world); } catch { /* stopped */ } finally { hook.before = null; }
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
        hook.before = null;
        world.remove();
      }
    }
    expect(problems).toEqual([]);
    expect(position).toBeGreaterThan(40);
    // Some states cannot be told apart without the manifest, but most of them can.
    expect(refused).toBeLessThan(position);
  }, 600_000);
});
