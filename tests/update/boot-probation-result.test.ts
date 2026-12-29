import { afterEach, describe, expect, test } from "bun:test";
import { awaitVerdict, checkNewVersion } from "../../src/update/boot-probation-result.mjs";
import { ATTEMPT, healthySample, probationWorld, running } from "../helpers/boot-probation";

let world: Awaited<ReturnType<typeof probationWorld>>;
afterEach(() => { world.remove(); });

const setup = async (options: Parameters<typeof probationWorld>[0] = {}) => (world = await probationWorld(options));

describe("the first look of an update command", () => {
  /** "answers" gets the milliseconds since the start and edits what the proxy says. */
  const check = async (answers: (parts: Record<string, any>, at: number) => void = () => {}, presence = () => running() as any) => {
    let at = 0;
    const result = await checkNewVersion({
      home: world.home, record: world.world.record(), presence, now: () => at, delay: async ms => { at += ms; },
      sample: async (_home, seen) => healthySample(seen, parts => answers(parts, at)),
    });
    return { ...result, at };
  };
  const broken = (parts: Record<string, any>) => { parts.selfCheck.body.pipeline = { ok: false, code: "incomplete_stream" }; };

  test("is a success at once when conditions 1 to 7 hold", async () => {
    await setup();
    expect(await check()).toMatchObject({ result: "healthy", at: 0 });
  });

  test("gives a proxy that just started half a minute, and names what stays wrong", async () => {
    await setup();
    expect(await check((parts, at) => { if (at < 10_000) broken(parts); })).toMatchObject({ result: "healthy", at: 10_000 });
    expect(await check(broken)).toMatchObject({ result: "unhealthy", reasons: ["self_check_incomplete_stream"], at: 30_000 });
    expect(await check(parts => { parts.selfCheck.body.config = { source: "default", onDisk: "absent" }; })).toMatchObject({ result: "unhealthy", reasons: ["config_fell_back"] });
    expect(await check(parts => { Object.assign(parts, { attested: false, health: null, management: null, selfCheck: null }); }, () => ({ ...running(), kind: "gone" }) as any)).toMatchObject({ result: "unhealthy" });
  });

  test("does not call something broken that nobody can prove, and does not wait long for it", async () => {
    await setup();
    expect(await check(parts => { parts.hasToken = false; })).toMatchObject({ result: "unjudgeable", reasons: ["no_token"], at: 5_000 });
    expect(await check(undefined, () => ({ kind: "absent" }))).toMatchObject({ result: "unjudgeable", reasons: ["not_running"], at: 5_000 });
    expect(await checkNewVersion({ home: world.home, record: world.world.record(), presence: () => running() as any, delay: async () => {}, now: (at => () => at += 3_000)(0),
      sample: async () => { throw new Error("EMFILE"); } })).toMatchObject({ result: "unjudgeable", reasons: ["not_asked"] });
  });

  test("leaves a connected client and a version without the self-check to the answer on the port", async () => {
    await setup();
    const client = (parts: Record<string, any>) => { parts.health.body.role = "client"; delete parts.health.body.buildSha; Object.assign(parts, { management: null, selfCheck: null }); };
    expect(await check(client)).toMatchObject({ result: "not_judged", at: 0 });
    world.remove();
    await setup({ probation: { buildSha: undefined } });
    expect(await check(broken)).toMatchObject({ result: "not_judged", at: 0 });
  });
});

describe("the verdict that a remote update waits for", () => {
  const verdict = (result: string) => ({ probation }: any) => ({ probation: { ...probation, verdict: { result, reasons: [], warnings: [], checks: [], at: "1" } } });
  const wait = async (script: (second: number) => void, { first = "healthy", attempt = ATTEMPT }: { first?: "healthy" | "not_judged"; attempt?: string } = {}) => {
    let at = 0;
    const outcome = await awaitVerdict({
      home: world.home, packageDir: world.installRoot, attempt, deadline: 900_000, wall: () => at,
      delay: async ms => { at += ms; script(at / 1000); }, look: async () => ({ result: first, reasons: [] }),
    });
    return [outcome, at / 1000];
  };

  test("is the one in the journal, or the commit that follows it", async () => {
    await setup();
    expect(await wait(second => { if (second === 130) world.world.patch(verdict("confirmed")); })).toEqual(["confirmed", 130]);
    world.remove();
    await setup();
    expect(await wait(second => { if (second === 130) for (const phase of ["installed_pending_verification", "verified_committed", "committed"]) world.world.patch(() => ({ phase })); })).toEqual(["confirmed", 130]);
  });

  test("counts as failed only when it stands", async () => {
    await setup();
    expect(await wait(second => {
      if (second === 40) world.world.patch(verdict("failed"));
      // The proxy was only being stopped, so the controller took it back.
      if (second === 41) world.world.patch(({ probation: { verdict: _taken, ...probation } }) => ({ probation }));
      if (second === 200) world.world.patch(verdict("failed"));
    })).toEqual(["failed", 202]);
  });

  test("is missing when the watch ended without one, time is up, or another update came", async () => {
    await setup();
    expect(await wait(() => {})).toEqual(["unverified", 900]);
    expect(await wait(second => { if (second === 60) world.world.patch(({ probation }) => ({ probation: { ...probation, lastWatch: { outcome: "suspended", at: "1" } } })); })).toEqual(["unverified", 60]);
    expect(await wait(() => {}, { attempt: ATTEMPT.slice(0, -1) + "6" })).toEqual(["unverified", 0]);
    world.world.patch(({ probation: { lastWatch: _ended, ...probation } }) => ({ probation }));
    expect(await wait(second => { if (second === 5) world.world.patch(() => ({ phase: "cancelled" })); })).toEqual(["unverified", 5]);
  });

  test("is not waited for when nobody can judge the version", async () => {
    await setup();
    expect(await wait(() => {}, { first: "not_judged" })).toEqual(["not_judged", 0]);
  });
});
