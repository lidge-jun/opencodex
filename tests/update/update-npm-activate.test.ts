/** U-09a: a package prepared for one installation and one target is never activated for another. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activatePreparedNpmUpdate, type ActivateNpmUpdateOptions } from "../../src/update/npm-activate.mjs";
import { discardPreparedNpmUpdate, prepareNpmUpdate, type PreparedNpmUpdate, type PrepareNpmUpdateOptions } from "../../src/update/npm-prepare.mjs";
import { replaceLivePackage, updateFixture, versionOf, type UpdateFixture } from "../helpers/npm-prepare-fixture";

let fixture: UpdateFixture;
let events: string[];
beforeEach(() => { fixture = updateFixture(); events = []; });
afterEach(() => { fixture.cleanup(); });

async function prepare(overrides: Partial<PrepareNpmUpdateOptions> = {}): Promise<PreparedNpmUpdate> {
  const result = await prepareNpmUpdate(fixture.options(overrides));
  if (!result.ok) throw new Error(result.error);
  // From here on every download shows up between the stops and resumes.
  fixture.npm.after = (_args, step) => { if (step.name === "install") events.push("download"); };
  return result.prepared;
}

/** The two renames the transaction makes, with the live tree kept beside the package. */
const swapInto = (packageDir: string): ActivateNpmUpdateOptions<{ ok: boolean }>["swap"] => handoff => {
  events.push("swap " + handoff.version);
  if (!handoff.stillCurrent()) return { ok: false };
  renameSync(packageDir, packageDir + ".old");
  renameSync(handoff.stagedPackage, packageDir);
  return { ok: true };
};

function activate(prepared: PreparedNpmUpdate, overrides: Partial<ActivateNpmUpdateOptions<{ ok: boolean }>> = {}) {
  return activatePreparedNpmUpdate({
    prepared,
    stopRuntime: () => { events.push("stop"); return { ok: true, stopped: true }; },
    resumeRuntime: () => { events.push("resume"); return { ok: true }; },
    swap: swapInto(fixture.packageDir),
    ...overrides,
  });
}

describe("activation", () => {
  test("an unchanged preparation stops once, swaps and leaves no stage", async () => {
    const prepared = await prepare();
    let from: unknown, to: unknown, attempt: unknown;
    const result = await activate(prepared, { swap: handoff => {
      ({ from, to, attempt } = handoff);
      return swapInto(fixture.packageDir)(handoff) as { ok: boolean };
    } });
    expect(result).toMatchObject({ ok: true, runtime: "stopped", reprepared: 0, version: "2.0.0", swap: { ok: true } });
    expect(events).toEqual(["stop", "swap 2.0.0"]);
    expect(versionOf(fixture.packageDir)).toBe("2.0.0");
    expect(versionOf(fixture.packageDir + ".old")).toBe("1.0.0");
    expect(fixture.stages()).toEqual([]);
    // The two identities the activation journal records. The target keeps its own through the rename.
    expect(from).toEqual(prepared.live);
    expect(to).toEqual({ root: fixture.packageDir, version: "2.0.0", identity: prepared.staged.identity });
    expect(attempt).toBe(prepared.attempt);
  });

  test("a preparation is used once, and only one made here is accepted", async () => {
    const prepared = await prepare();
    await expect(activate({ ...prepared })).rejects.toThrow("not an open preparation");
    expect((await activate(prepared)).ok).toBe(true);
    await expect(activate(prepared)).rejects.toThrow("not an open preparation");
    expect(events).toEqual(["stop", "swap 2.0.0"]);
  });

  type Drift = [name: string, change: (prepared: PreparedNpmUpdate) => void, version: string, overrides?: Partial<ActivateNpmUpdateOptions<{ ok: boolean }>>];
  const anywhere: Drift[] = [
    ["the live version", () => replaceLivePackage(fixture.packageDir, "1.5.0"), "2.0.0"],
    ["the live folder, at the same version", () => replaceLivePackage(fixture.packageDir, "1.0.0"), "2.0.0"],
    ["a file of the stage", prepared => appendFileSync(join(prepared.stagedPackage, "bin", "ocx.mjs"), "// changed\n"), "2.0.0"],
    ["the staged Bun", prepared => rmSync(join(prepared.stagedPackage, "node_modules", "bun"), { recursive: true }), "2.0.0"],
  ];
  const beforeStop: Drift[] = [
    ...anywhere,
    ["the published version", () => { fixture.npm.published = "2.1.0"; }, "2.1.0"],
    ["the requested version", () => {}, "3.0.0", { request: { version: "3.0.0" } }],
  ];

  test.each(beforeStop)("a change of %s before the stop prepares again while the proxy runs", async (_name, change, version, overrides) => {
    const prepared = await prepare();
    change(prepared);
    const result = await activate(prepared, overrides);
    expect(result).toMatchObject({ ok: true, reprepared: 1, version });
    expect(events).toEqual(["download", "stop", "swap " + version]);
    expect(existsSync(prepared.stageRoot)).toBe(false);
    expect(versionOf(fixture.packageDir)).toBe(version);
  });

  test.each(anywhere)("a change of %s while the registry is asked does not cost an outage", async (_name, change, version) => {
    const prepared = await prepare();
    let asked = 0;
    fixture.npm.before = (_args, step) => { if (step.name === "resolve" && (asked += 1) === 1) change(prepared); return undefined; };
    expect(await activate(prepared)).toMatchObject({ ok: true, reprepared: 1 });
    expect(events).toEqual(["download", "stop", "swap " + version]);
  });

  test("new bytes under the same version are another target", async () => {
    const prepared = await prepare();
    fixture.npm.integrity = "sha512-" + Buffer.alloc(64, 1).toString("base64");
    // The registry now names bytes that its own tarball does not have, so nothing may be activated.
    expect(await activate(prepared)).toMatchObject({ ok: false, reason: "integrity-mismatch", runtime: "untouched" });
    expect(events).toEqual(["download"]);
    expect(fixture.stages()).toEqual([]);
  });

  test.each(anywhere)("a change of %s during the stop resumes the proxy before downloading again", async (_name, change, version) => {
    const prepared = await prepare();
    let stops = 0;
    const result = await activate(prepared, { stopRuntime: () => {
      events.push("stop");
      if ((stops += 1) === 1) change(prepared);
      return { ok: true, stopped: true };
    } });
    expect(result).toMatchObject({ ok: true, reprepared: 1, runtime: "stopped" });
    expect(events).toEqual(["stop", "resume", "download", "stop", "swap " + version]);
    expect(versionOf(fixture.packageDir)).toBe(version);
    expect(fixture.stages()).toEqual([]);
  });

  test("a tag that moves during the stop does not cost a second outage", async () => {
    const prepared = await prepare();
    const result = await activate(prepared, { stopRuntime: () => {
      events.push("stop");
      fixture.npm.published = "2.1.0";
      return { ok: true, stopped: true };
    } });
    expect(result).toMatchObject({ ok: true, version: "2.0.0", reprepared: 0 });
    expect(events).toEqual(["stop", "swap 2.0.0"]);
    // One question for the preparation and one right before the stop, none while the proxy is down.
    expect(fixture.npm.count("resolve")).toBe(2);
  });

  test("nothing is resumed when nothing was running", async () => {
    const prepared = await prepare();
    let stops = 0;
    const result = await activate(prepared, { stopRuntime: () => {
      if ((stops += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0");
      return { ok: true, stopped: false };
    } });
    expect(result).toMatchObject({ ok: true, runtime: "not-running" });
    expect(events).toEqual(["download", "swap 2.0.0"]);
  });

  test("without a proxy to resume, what the stop did is undone before the download", async () => {
    const prepared = await prepare();
    let stops = 0;
    const result = await activate(prepared, {
      stopRuntime: () => {
        events.push("stop");
        if ((stops += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0");
        return { ok: true, stopped: false };
      },
      standDown: () => { events.push("stand down"); },
    });
    expect(result).toMatchObject({ ok: true, runtime: "not-running", reprepared: 1 });
    expect(events).toEqual(["stop", "stand down", "download", "stop", "swap 2.0.0"]);
  });

  test.each([
    ["no proxy ran and closing it throws", false, { standDown: () => { events.push("stand down"); throw new Error("disk error"); } }, "stand down", "not-running"],
    ["no proxy ran", false, { standDown: () => { events.push("stand down"); return { blocked: "disk error" }; } }, "stand down", "not-running"],
    ["the proxy serves again", true, { resumeRuntime: () => { events.push("resume"); return { ok: true, blocked: "disk error" }; } }, "resume", "resumed"],
  ] as [string, boolean, Partial<ActivateNpmUpdateOptions<{ ok: boolean }>>, string, string][])("an attempt that cannot be closed ends the update without a download when %s", async (_name, stopped, hooks, event, runtime) => {
    const prepared = await prepare();
    const result = await activate(prepared, { stopRuntime: () => { events.push("stop"); replaceLivePackage(fixture.packageDir, "1.5.0"); return { ok: true, stopped }; }, ...hooks });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "attempt-not-closed", runtime, live: "untouched", reprepared: 0, error: expect.stringContaining("disk error") });
    expect(events).toEqual(["stop", event]);
    expect(fixture.stages()).toEqual([]);
  });

  test("a stopped proxy is resumed, and nothing else is undone", async () => {
    const prepared = await prepare();
    let stops = 0;
    await activate(prepared, {
      stopRuntime: () => { if ((stops += 1) === 1) replaceLivePackage(fixture.packageDir, "1.5.0"); return { ok: true, stopped: true }; },
      standDown: () => { events.push("stand down"); },
    });
    expect(events).toEqual(["resume", "download", "swap 2.0.0"]);
  });
});

describe("activation gives up", () => {
  test.each([0, 1, 3])("after %i new preparations when the target keeps moving", async maxReprepares => {
    const prepared = await prepare();
    let next = 0;
    fixture.npm.before = (_args, step) => { if (step.name === "resolve") fixture.npm.published = "2.0." + (next += 1); return undefined; };
    const result = await activate(prepared, { maxReprepares });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "target-changed", runtime: "untouched", live: "untouched", reprepared: maxReprepares });
    expect(events).toEqual(Array(maxReprepares).fill("download"));
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("with the proxy running again when every stop finds another live package", async () => {
    const prepared = await prepare();
    let patch = 0;
    const result = await activate(prepared, { maxReprepares: 1, stopRuntime: () => {
      events.push("stop");
      replaceLivePackage(fixture.packageDir, "1.0." + (patch += 1));
      return { ok: true, stopped: true };
    } });
    expect(result).toMatchObject({ ok: false, phase: "stale", reason: "live-changed", runtime: "resumed", reprepared: 1 });
    expect(events).toEqual(["stop", "resume", "download", "stop", "resume"]);
    expect(fixture.stages()).toEqual([]);
  });

  test.each([-1, 1.5, 11, Number.NaN])("a cap of %p is refused", async maxReprepares => {
    const prepared = await prepare();
    await expect(activate(prepared, { maxReprepares })).rejects.toThrow(RangeError);
    discardPreparedNpmUpdate(prepared);
  });

  test("before the stop when the registry cannot confirm the target", async () => {
    const prepared = await prepare();
    fixture.npm.before = () => ({ status: 1 });
    expect(await activate(prepared)).toMatchObject({ ok: false, reason: "registry-unavailable", runtime: "untouched" });
    expect(events).toEqual([]);
    expect(fixture.stages()).toEqual([]);
  });

  test("when the new preparation fails, with the old stage gone", async () => {
    const prepared = await prepare();
    fixture.npm.published = "2.1.0";
    fixture.npm.before = (_args, step) => step.name === "install" ? { status: 1, processTreeExited: true } : undefined;
    expect(await activate(prepared)).toMatchObject({ ok: false, reason: "install-failed", runtime: "untouched", reprepared: 1 });
    expect(events).toEqual([]);
    expect(fixture.stages()).toEqual([]);
  });

  test("when the caller refuses the moved target", async () => {
    const seen: string[] = [];
    const prepared = await prepare({ checkTarget: ({ version }) => { seen.push(version); return version === "0.9.0" ? "older" : undefined; } });
    fixture.npm.published = "0.9.0";
    expect(await activate(prepared)).toMatchObject({ ok: false, reason: "target-refused", runtime: "untouched" });
    expect(seen).toEqual(["2.0.0", "0.9.0"]);
  });

  test("when someone installed the target meanwhile", async () => {
    const prepared = await prepare();
    replaceLivePackage(fixture.packageDir, "2.0.0");
    expect(await activate(prepared)).toMatchObject({ ok: false, reason: "already-installed", runtime: "untouched" });
    expect(events).toEqual([]);
  });

  test("and resumes when the home became unreadable for the target during the stop", async () => {
    const prepared = await prepare();
    const result = await activate(prepared, { stopRuntime: () => {
      events.push("stop");
      writeFileSync(join(fixture.stateHome, "state-manifest.json"), "damaged");
      return { ok: true, stopped: true };
    } });
    expect(result).toMatchObject({ ok: false, reason: "state-incompatible", runtime: "resumed", reprepared: 0 });
    expect(events).toEqual(["stop", "resume"]);
  });

  test("without touching anything when the drain is put off, before or after a new preparation", async () => {
    const deferred = { ok: false, stopped: false, deferred: true };
    const first = await prepare();
    expect(await activate(first, { stopRuntime: () => deferred })).toMatchObject({
      ok: false, phase: "stop", reason: "stop-deferred", runtime: "untouched", live: "untouched", reprepared: 0, stop: deferred,
    });
    const second = await prepare();
    const result = await activate(second, { stopRuntime: ({ stops }) => {
      if (stops > 0) return deferred;
      replaceLivePackage(fixture.packageDir, "1.5.0");
      return { ok: true, stopped: true };
    } });
    expect(result).toMatchObject({ ok: false, reason: "stop-deferred", runtime: "resumed", live: "untouched", reprepared: 1 });
    expect(versionOf(fixture.packageDir)).toBe("1.5.0");
    expect(fixture.stages()).toEqual([]);
    // A proxy that is down was not put off, whatever the hook calls it.
    expect(await activate(await prepare(), { stopRuntime: () => ({ ok: false, stopped: true, deferred: true }) }))
      .toMatchObject({ reason: "stop-failed", runtime: "stopped" });
  });

  test.each([
    ["refuses", () => ({ ok: false, stopped: false, error: "busy" }), "untouched"],
    ["fails after stopping", () => ({ ok: false, stopped: true }), "stopped"],
    ["throws", () => { throw new Error("lost"); }, "unknown"],
  ] as const)("when the stop %s", async (_name, stopRuntime, runtime) => {
    const prepared = await prepare();
    expect(await activate(prepared, { stopRuntime })).toMatchObject({ ok: false, phase: "stop", runtime, live: "untouched" });
    expect(events).toEqual([]);
    expect(versionOf(fixture.packageDir)).toBe("1.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test.each([
    ["is not confirmed", () => ({ ok: false, error: "no health answer" }), "unknown"],
    ["throws", () => { throw new Error("lost"); }, "unknown"],
    ["is confirmed down", () => ({ ok: false, stopped: true }), "stopped"],
  ] as const)("without a second download when the resumed proxy %s", async (_name, resume, runtime) => {
    const prepared = await prepare();
    const result = await activate(prepared, {
      stopRuntime: () => { events.push("stop"); replaceLivePackage(fixture.packageDir, "1.5.0"); return { ok: true, stopped: true }; },
      resumeRuntime: () => { events.push("resume"); return resume(); },
    });
    expect(result).toMatchObject({ ok: false, phase: "resume", runtime, live: "untouched" });
    expect(events).toEqual(["stop", "resume"]);
  });
});

test("every stage that had to stay is named, also after a successful update", async () => {
  // Windows refuses to rename a folder with a running executable in it.
  const busy = { rename: () => { throw Object.assign(new Error("in use"), { code: "EXDEV" }); } };
  const succeeded = await prepare({ deps: busy, log: () => { throw new Error("the terminal is gone"); } });
  fixture.npm.published = "2.1.0";
  const done = await activate(succeeded);
  expect(done).toMatchObject({ ok: true, version: "2.1.0", reprepared: 1 });
  expect(done.stagesRetained).toHaveLength(2);
  expect(done.stagesRetained).toContain(succeeded.stageRoot);
});

describe("the swap", () => {
  test("can see a change that lands after the last check", async () => {
    const prepared = await prepare();
    const result = await activate(prepared, { swap: handoff => {
      expect(handoff.stillCurrent()).toBe(true);
      replaceLivePackage(fixture.packageDir, "1.5.0");
      return { ok: handoff.stillCurrent() };
    } });
    expect(result).toMatchObject({ ok: false, phase: "swap", runtime: "stopped", live: "unknown", swap: { ok: false } });
    expect(versionOf(fixture.packageDir)).toBe("1.5.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("keeps the stage when its outcome is unknown", async () => {
    const thrown = await prepare();
    const lost = await activate(thrown, { swap: () => { throw new Error("lost"); } });
    expect(lost).toMatchObject({ ok: false, phase: "swap", live: "unknown", stagesRetained: [thrown.stageRoot] });
    const doubled = await prepare();
    const fault = await activate(doubled, { swap: () => ({ ok: false, phase: "double-fault" }) });
    expect(fault).toMatchObject({ ok: false, phase: "swap", stagesRetained: [doubled.stageRoot] });
    expect(fixture.stages()).toHaveLength(2);
  });
});
