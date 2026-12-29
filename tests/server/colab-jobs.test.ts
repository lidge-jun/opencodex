/** Running code: how it is followed, that it runs once, and what stops it. All of it on a fake clock. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getAccountSet, listAccounts, replaceProviderAccountSet, saveAccountCredential } from "../../src/oauth/store";
import { getColabPlan } from "../../src/colab/google-api";
import { updateColabSettings } from "../../src/colab/state";
import { settle, ColabHarness, MINUTE, type FakeColab } from "../helpers/google-colab-server";
import { googleError, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

const SECOND = 1_000;
let colab: FakeColab;
let ocx: ColabHarness;

beforeEach(async () => { ocx = await ColabHarness.create(); colab = ocx.colab; });
afterEach(async () => { await ocx.dispose(); });

for (const stage of ["expired", "refused"]) {
  test(`a caller can leave while its ${stage} token is renewed, without a late send`, async () => {
    const { id, credential } = listAccounts("google-colab")[0]!;
    if (stage === "expired") await saveAccountCredential("google-colab", id, { ...credential, expires: 1 });
    else colab.onRest = () => googleError(401, {});
    const renewal = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    ocx.google.token = () => { started.resolve(); return renewal.promise; };
    const caller = new AbortController();
    const result = getColabPlan(id, caller.signal).catch((error: unknown) => error);
    await started.promise;
    caller.abort();
    await settle();
    const beforeRenewal = await Promise.race([result, Promise.resolve("still waiting")]);
    renewal.resolve(tokenAnswer("one"));
    await settle();
    expect(beforeRenewal).toMatchObject({ code: "unreachable" });
    expect(colab.requests.filter(request => request === "GET subscription")).toHaveLength(stage === "expired" ? 0 : 1);
  });
}

test("runtime creation reserves the last job slot until it succeeds or fails", async () => {
  const { jobs } = ocx.service;
  const runtime = await ocx.ready();
  colab.python = () => endless();
  const request = { client: "a", code: "slow", releaseAfter: false };
  await Promise.all(Array.from({ length: 63 }, () => jobs.run({ ...request, runtime })));
  colab.onRest = (_method, path) => path === "runtimespecs" ? googleError(403, {}) : undefined;
  const start = { client: "a", idleMinutes: 30 };
  for (const pending of [() => jobs.start(start), () => jobs.run(request)]) {
    const refused = pending().catch((error: unknown) => error);
    await expect(jobs.run({ ...request, runtime })).rejects.toMatchObject({ code: "limit_reached" });
    expect(await refused).toMatchObject({ code: "permission_denied" });
  }
  await jobs.run({ ...request, runtime });
  expect(jobs.views(null)).toHaveLength(64);
  expect(colab.creations).toHaveLength(1);
});

/** Code that ends when the test says so. It prints "start" first. */
function untilTold(): { finish: (outcome?: Record<string, unknown>) => void } {
  const control = { finish: (_outcome?: Record<string, unknown>): void => {} };
  colab.python = (_code, _variables, { print }) => {
    print("start\n");
    return new Promise(resolve => { control.finish = (outcome = {}) => resolve(outcome); });
  };
  return control;
}
const endless = () => new Promise<never>(() => {});
const interrupts = () => colab.fileRequests.filter(request => request.url.endsWith("/interrupt")).length;
/** The runtime's address answers nothing, as when the network is gone. */
const unreachable = (): void => {
  colab.onSocket = () => false;
  colab.onFile = () => { throw new Error(`socket ${MARKER}`); };
};
/** Nothing answers, Google neither. */
const offline = (): void => {
  unreachable();
  colab.onRest = () => { throw new Error(`socket ${MARKER}`); };
};
const reachable = (): void => {
  colab.onSocket = () => true;
  colab.onFile = colab.onRest = undefined;
};

describe("an answer", () => {
  test("a paused session never submits its queued code", async () => {
    const code = untilTold();
    const first = await ocx.job("run", { session: "shared" });
    const queued = await ocx.job("run", { session: "shared", runtime: first.runtime!.id, code: "never()" });
    expect(queued.phase).toBe("waiting_for_session");
    updateColabSettings({ agentAccess: false });
    code.finish();
    await settle();
    expect(colab.started).toHaveLength(1);
    updateColabSettings({ agentAccess: true });
    expect(await ocx.follow(first.jobId)).toMatchObject({ status: "done" });
    expect(await ocx.follow(queued.jobId)).toMatchObject({ status: "failed", failure: { code: "agent_access_off" } });
  });

  test("a pause during kernel negotiation blocks the first code frame", async () => {
    const first = await ocx.job("run");
    colab.kernel.onMessage = type => {
      if (type === "history_request") updateColabSettings({ agentAccess: false });
      return true;
    };
    const job = await ocx.call<{ jobId: string }>("POST", "/api/colab/run", {
      runtime: first.runtime!.id, client: "client-a", code: "never()", waitMs: 0,
    });
    await settle();
    expect(colab.started).toHaveLength(1);
    updateColabSettings({ agentAccess: true });
    expect(await ocx.follow(job.body.jobId)).toMatchObject({ status: "failed", failure: { code: "agent_access_off" } });
  });

  test("a replacement registration during kernel history blocks the first code frame", async () => {
    const first = await ocx.job("run");
    const gate = Promise.withResolvers<void>();
    let history = 0;
    colab.kernel.deliver = async () => gate.promise;
    colab.kernel.onMessage = type => {
      if (type === "history_request") history++;
      return true;
    };
    const blocked = await ocx.job("run", { runtime: first.runtime!.id, code: "never()" });
    const job = ocx.service.jobs.get(blocked.jobId);
    try {
      expect(history).toBe(1);
      const snapshot = getAccountSet("google-colab")!;
      await replaceProviderAccountSet("google-colab", snapshot);
      expect(getAccountSet("google-colab")!.accounts[0]!.loginOnlyRegistrationId)
        .not.toBe(snapshot.accounts[0]!.loginOnlyRegistrationId);
    } finally { gate.resolve(); }
    await job.settled;
    expect(job.outcome).toMatchObject({ status: "failed", failure: { code: "runtime_not_found" } });
    expect(colab.started.map(item => item.code)).toEqual(["1+1"]);
  });

  test("revoking access during a wait also hides the finished output from a later cancel", async () => {
    const code = untilTold();
    const { jobId } = await ocx.job("run", { session: "private-session" });
    const waiting = ocx.follow(jobId, { waitMs: MINUTE });
    await settle();
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    code.finish({ stderr: "private error", result: "private result" });
    const receipt = { jobId, kind: "run", status: "done", client: null, runtime: null, elapsedMs: expect.any(Number), outputWithheld: true };
    expect(await waiting).toEqual(receipt);
    expect(await ocx.follow(jobId, { action: "cancel" })).toEqual(receipt);
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: true });
    expect(await ocx.follow(jobId)).toMatchObject({ stdout: "start\n", result: "private result", session: "private-session" });
    expect(colab.started).toHaveLength(1);
  });

  test("an emergency cancellation stops the code without returning its output", async () => {
    untilTold();
    const { jobId } = await ocx.job("run");
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    expect(await ocx.follow(jobId, { action: "cancel", waitMs: MINUTE })).toEqual({
      jobId, kind: "run", status: "cancelled", client: null, runtime: null, elapsedMs: expect.any(Number), outputWithheld: true,
    });
    expect(interrupts()).toBe(1);
  });

  test("revoking access during cancellation preserves only the warning that code may still run", async () => {
    untilTold();
    const { jobId } = await ocx.job("run");
    unreachable();
    const cancelling = ocx.follow(jobId, { action: "cancel", waitMs: MINUTE });
    await settle();
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    await colab.clock.advance(20 * SECOND);
    expect(await cancelling).toEqual({
      jobId, kind: "run", status: "cancelled", client: null, runtime: null, elapsedMs: expect.any(Number), outputWithheld: true,
      failure: { code: "still_running", message: expect.stringContaining("may still be running") },
    });
  });

  test("jobs admitted within one clock tick keep their order when observed in reverse", async () => {
    const first = await ocx.job("run");
    const second = await ocx.job("run");
    expect(second.startedAt).toBeDefined();
    expect(second.startedAt).toBe(first.startedAt);
    expect(second.startOrder!).toBeGreaterThan(first.startOrder!);
    expect((await ocx.follow(second.jobId)).startOrder).toBe(second.startOrder);
    expect((await ocx.follow(first.jobId)).startOrder).toBe(first.startOrder);
    await colab.clock.advance(1);
    const later = await ocx.job("run");
    expect(later.startedAt!).toBeGreaterThan(second.startedAt!);
    expect(later.startOrder).toBe(1);
  });

  test("comes back with the output, and the caller need not wait for it", async () => {
    let finish = (): void => {};
    colab.python = async code => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { stdout: `ran ${code}\n`, stderr: "careful\n", result: "2" };
    };
    const job = await ocx.job("run", { code: "print(1)" });
    expect(job).toMatchObject({ kind: "run", status: "in_progress", phase: "running", runtime: { variant: "CPU", state: "ready", runningJobs: 1, idleReleaseAt: null } });
    expect(job.stdout).toBeUndefined();

    // A poll that waits ends with the job, not with its own time.
    const polled = ocx.follow(job.jobId, { waitMs: 30_000 });
    await settle();
    finish();
    const done = await polled;
    expect(done).toMatchObject({ status: "done", stdout: "ran print(1)\n", stderr: "careful\n", result: "2", runtime: { runningJobs: 0 } });
    expect(done).not.toHaveProperty("mayBeIncomplete");
    // The status names the job, but repeats no output.
    const { jobs } = (await ocx.call<{ jobs: Record<string, unknown>[] }>("GET", "/api/colab")).body;
    expect(jobs).toEqual([expect.objectContaining({ jobId: job.jobId, status: "done" })]);
    expect(jobs[0]).not.toHaveProperty("stdout");
    await ocx.follow(job.jobId);
    expect(colab.started).toHaveLength(1);
  });

  test("names the client that asked for it, also in the status and after the client left", async () => {
    await ocx.job("run", { client: "agent-one" });
    await ocx.job("runtimes", { client: "agent-two" });
    await ocx.job("runtimes");
    const { jobs } = (await ocx.call<{ jobs: { client: string | null }[] }>("GET", "/api/colab")).body;
    expect(jobs.map(job => job.client)).toEqual(["agent-one", "agent-two", null]);
  });

  test("of code that raised an error is a finished job", async () => {
    colab.python = () => ({ executionError: { name: "NameError", value: "name 'x' is not defined", traceback: ["\u001b[31mline 1\u001b[0m", "NameError"] } });
    expect(await ocx.job("run")).toMatchObject({
      status: "done", executionError: { name: "NameError", message: "name 'x' is not defined", traceback: "line 1\nNameError" },
    });
  });

  test("reads like a terminal, however the text is cut into messages", async () => {
    colab.python = (_code, _variables, { print, tell }) => {
      for (const piece of ["\u001b[3", "2mok\u001b[0", "m\r", "\n\r\n"]) print(piece);
      tell("display_data", { data: { "text/plain": "a table", "text/html": MARKER } });
      print("start\n 1%", "stderr");
      for (const piece of ["\r 50", "%", "\r100%", "\nend\r"]) print(piece, "stderr");
    };
    expect(await ocx.job("run")).toMatchObject({ stdout: "ok\n\na table\n", stderr: "start\n100%\nend" });
  });

  test("keeps its beginning and its end, and says how much is missing", async () => {
    colab.python = (_code, _variables, { print }) => {
      print("first é");
      for (let piece = 0; piece < 3_000; piece += 1) print("é".repeat(100) + (piece % 10 ? "" : "\n"));
      print("é last");
      return { stderr: "e".repeat(1024 * 1024) };
    };
    const job = await ocx.job("run");
    expect(job.stdout).toStartWith("first é");
    expect(job.stdout).toEndWith("é last");
    expect(job.stdout).not.toContain("\uFFFD");
    expect(Buffer.byteLength(job.stdout!) + Buffer.byteLength(job.stderr!)).toBeLessThan(60_000);
    const printed = Buffer.byteLength("first é") + 3_000 * 200 + 300 + Buffer.byteLength("é last");
    const note = /\n\[\.\.\. (\d+) bytes left out here \.\.\.\]\n/.exec(job.stdout!)!;
    const omittedBytes = printed - Buffer.byteLength(job.stdout!) + Buffer.byteLength(note[0]);
    expect(Number(note[1])).toBe(omittedBytes);
    expect(job.shortened).toEqual([{ field: "stdout", omittedBytes }, { field: "stderr", omittedBytes: expect.any(Number) }]);
  });

  test("a progress bar does not push out the log around it", async () => {
    colab.python = (_code, _variables, { print }) => {
      print("epoch 1 begins\n", "stderr");
      // One bar below another, as nested loops draw them.
      print("\router", "stderr");
      for (let step = 0; step < 20_000; step += 1) print(`\n\rinner ${step} ${"#".repeat(50)}\u001b[A`, "stderr");
      print("\n\nloss 0.1\n", "stderr");
    };
    expect(await ocx.job("run")).toMatchObject({ stderr: `epoch 1 begins\nouter\ninner 19999 ${"#".repeat(50)}\nloss 0.1\n` });
  });
});

describe("a broken connection", () => {
  test("does not stop the code, and the rest of its output is fetched", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    colab.kernel.drop({ lost: 1 });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching" });
    code.finish({ stdout: "lost\n", stderr: "held back\n", result: "4" });
    await colab.clock.advance(SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\n", stderr: "held back\n", result: "4", mayBeIncomplete: true });
    expect([colab.started.length, interrupts()]).toEqual([1, 0]);
    // The server knows by this ID whose output it holds back.
    const ids = ocx.google.sockets.map(({ url }) => url.searchParams.get("session_id"));
    expect([ids.length, new Set(ids).size]).toEqual([2, 1]);
  });

  test("while the code goes on is followed again", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    colab.kernel.drop();
    await colab.clock.advance(SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "running" });
    await colab.clock.advance(90 * MINUTE);
    expect(ocx.google.sockets).toHaveLength(2);
    code.finish({ stdout: "end\n" });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\nend\n", mayBeIncomplete: true });
    expect(colab.started).toHaveLength(1);
  });

  test("that nobody reports is noticed, and the end is found although it was lost", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    await colab.clock.advance(10 * MINUTE);
    expect(ocx.google.sockets).toHaveLength(1);
    colab.kernel.drop({ silent: true });
    code.finish({ stdout: "nobody hears this\n" });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress" });
    await colab.clock.advance(90 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\n", mayBeIncomplete: true });
    expect(colab.started).toHaveLength(1);
  });

  test("lasts as long as the network is gone, with few attempts", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    unreachable();
    colab.kernel.drop();
    const requests = colab.fileRequests.length;
    code.finish({ stdout: "end\n" });
    await colab.clock.advance(5 * 60 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching" });
    expect(colab.fileRequests.length - requests).toBeLessThan(320);
    reachable();
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\nend\n" });
    expect(colab.started).toHaveLength(1);
  });

  test("ends the job when Google has ended the runtime", async () => {
    untilTold();
    const job = await ocx.job("run");
    colab.runtimes.clear();
    colab.kernel.end();
    await colab.clock.advance(5 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", runtime: null, failure: { code: "runtime_not_found", message: expect.stringContaining("has stopped") } });
  });

  test.each([
    ["an answer that breaks off", () => new Response(`{"name":"${MARKER}`)],
    ["a wrong 'not found'", () => googleError(404, { status: "NOT_FOUND" })],
    ["a refusal", () => googleError(403, { status: "PERMISSION_DENIED" })],
  ])("does not end the job when Google gives %s for the new address", async (_name, unusable) => {
    const code = untilTold();
    const job = await ocx.job("run", { releaseAfter: true });
    let asked = 0;
    colab.onRest = (method, path) => method === "GET" && path === `runtimes/${job.runtime!.id}` && (asked += 1) === 1 ? unusable() : undefined;
    // Only after a new socket was refused is Google asked again.
    colab.onSocket = () => false;
    colab.kernel.drop();
    await colab.clock.advance(3 * SECOND);
    expect(asked).toBeGreaterThan(0);
    colab.onSocket = () => true;
    await colab.clock.advance(10 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "running", runtime: { state: "ready" } });
    code.finish({ stdout: "end\n" });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\nend\n", releasedRuntime: true });
    expect(colab.started).toHaveLength(1);
  });

  test("outlasts a sign-in that has ended, until the user signs in again", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    const [{ id, credential }] = listAccounts("google-colab") as [ReturnType<typeof listAccounts>[number]];
    await saveAccountCredential("google-colab", id, { ...credential, expires: 1 });
    ocx.google.token = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    colab.onSocket = () => false;
    colab.kernel.drop();
    // Advancing the fake clock doesn't finish the credential store's real I/O.
    // Observe the first failed reconnect before measuring time spent signed out.
    await colab.clock.advance(3 * SECOND);
    const deadline = performance.now() + 2_000;
    let first = await ocx.follow(job.jobId);
    while (first.status === "in_progress" && !first.failure && performance.now() < deadline) {
      await Bun.sleep(5);
      first = await ocx.follow(job.jobId);
    }
    expect(first.failure?.code).toBe("sign_in_again");
    await colab.clock.advance(20 * MINUTE);
    // Only the user can end that, so the answer says what to do.
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching", failure: { code: "sign_in_again" } });
    ocx.google.token = () => tokenAnswer("one");
    await ocx.google.signIn();
    colab.onSocket = () => true;
    await colab.clock.advance(2 * MINUTE);
    const resumed = await ocx.follow(job.jobId);
    expect(resumed.phase).toBe("running");
    expect(resumed).not.toHaveProperty("failure");
    code.finish({ stdout: "end\n" });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\nend\n" });
    expect(colab.started).toHaveLength(1);
  });

  test("before the code was sent is tried for 10 minutes, and then the job says that nothing ran", async () => {
    const id = await ocx.ready();
    unreachable();
    const job = await ocx.job("run", { runtime: id });
    await colab.clock.advance(9 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress" });
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "unreachable", message: expect.stringContaining("was not run") } });
    expect(colab.started).toEqual([]);
  });
});

describe("a connection that breaks around the sending", () => {
  /** The next code meets a break. `arrives`: the kernel takes it all the same, but nothing about it gets through. */
  const breakAtNextCode = (arrives: boolean): void => {
    const { kernel } = colab;
    kernel.onMessage = type => {
      if (type !== "execute_request") return true;
      kernel.onMessage = () => true;
      kernel.drop({ lost: 100 });
      return arrives;
    };
  };

  test("lost replies with an advanced history end the job without resending its code", async () => {
    expect(await ocx.job("run")).toMatchObject({ status: "done" });
    breakAtNextCode(true);
    const job = await ocx.job("run");
    expect(job).toMatchObject({ status: "in_progress" });
    await colab.clock.advance(2 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "", mayBeIncomplete: true });
    expect(colab.started).toHaveLength(2);
  });

  test.each([false, true])("a lost request and a cell that reset its history cannot be told apart (arrived: %s)", async arrives => {
    const id = await ocx.ready();
    // Open the session with empty history, then model a cell with an observable side effect.
    colab.python = (_code, _variables, shell) => { shell.kernel.resetHistory(); };
    await ocx.job("run", { runtime: id, code: "setup()" });
    breakAtNextCode(arrives);
    const job = await ocx.job("run", { runtime: id, code: "work_once()" });
    await colab.clock.advance(2 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "run_unclear" } });
    await colab.clock.advance(10 * MINUTE);
    expect(colab.started.filter(item => item.code === "work_once()")).toHaveLength(arrives ? 1 : 0);
  });

  test("a cancel after a lost submission does not claim that it never ran", async () => {
    await ocx.job("run");
    breakAtNextCode(false);
    const job = await ocx.job("run");
    const cancelled = ocx.follow(job.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(2 * SECOND);
    expect(await cancelled).toMatchObject({ status: "failed", failure: { code: "run_unclear" } });
    expect(colab.started).toHaveLength(1);
  });

  test("a connection lost before submission can still be retried", async () => {
    await ocx.job("run");
    const { kernel } = colab;
    kernel.onMessage = type => {
      if (type !== "history_request") return true;
      kernel.onMessage = () => true;
      kernel.drop();
      return false;
    };
    const job = await ocx.job("run", { code: "work_once()" });
    await colab.clock.advance(2 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done" });
    expect(colab.started.filter(item => item.code === "work_once()")).toHaveLength(1);
  });

  test("a silent history handshake expires and gives the next job its turn", async () => {
    const ready = await ocx.job("run", { session: "same" });
    const same = { runtime: ready.runtime!.id, session: "same" };
    let held = true;
    let questions = 0;
    colab.kernel.onMessage = type => {
      if (type !== "history_request") return true;
      questions++;
      return !held;
    };
    const waiting = await ocx.job("run", { ...same, code: "never()" });
    const next = await ocx.job("run", { ...same, code: "once()" });
    await colab.clock.advance(9 * MINUTE);
    expect(await ocx.follow(waiting.jobId)).toMatchObject({ status: "in_progress" });
    expect((await ocx.follow(next.jobId)).phase).toBe("waiting_for_session");
    expect(questions).toBeGreaterThan(0);
    await colab.clock.advance(MINUTE + SECOND);
    expect(await ocx.follow(waiting.jobId)).toMatchObject({ status: "failed", failure: { code: "unreachable", message: expect.stringContaining("was not run") } });
    held = false;
    await colab.clock.advance(2 * MINUTE);
    expect((await ocx.follow(next.jobId)).status).toBe("done");
    expect(colab.started.filter(item => item.code === "never()")).toHaveLength(0);
    expect(colab.started.filter(item => item.code === "once()")).toHaveLength(1);
  });

  test("the handshake timer cannot stop code after submission", async () => {
    const held = untilTold();
    const job = await ocx.job("run");
    await colab.clock.advance(12 * MINUTE);
    expect((await ocx.follow(job.jobId)).status).toBe("in_progress");
    held.finish();
    await settle();
    expect((await ocx.follow(job.jobId)).status).toBe("done");
    expect([colab.started.length, interrupts()]).toEqual([1, 0]);
  });

  test("a handshake that never gets through is given up after 10 minutes before any submission", async () => {
    await ocx.job("run");
    const { kernel } = colab;
    kernel.onMessage = type => {
      if (type === "history_request") kernel.drop();
      return type !== "history_request";
    };
    const job = await ocx.job("run");
    await colab.clock.advance(9 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress" });
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "unreachable", message: expect.stringContaining("was not run") } });
    expect(colab.started).toHaveLength(1);
  });

  test("long code on a slow line is no broken connection", async () => {
    await ocx.job("run");
    const { acceptSocket } = ocx.google;
    // It takes 75 seconds, and everything after it waits behind it, also the answer to a ping.
    ocx.google.acceptSocket = request => client => {
      const server = acceptSocket(request)!(client);
      let [waiting, open, turn] = [0, true, Promise.resolve()];
      return {
        message: text => {
          waiting += 1;
          turn = turn.then(() => colab.clock.sleep(text.length > 10_000 ? 75 * SECOND : 0)).then(() => {
            waiting -= 1;
            if (open) server.message(text);
          });
        },
        closed: () => { open = false; server.closed(); },
        get alive() { return waiting === 0 && server.alive; },
      };
    };
    const job = await ocx.job("run", { code: `# ${"한".repeat(999_000)}` });
    await colab.clock.advance(80 * SECOND);
    const done = await ocx.follow(job.jobId);
    expect([done.status, done.mayBeIncomplete, colab.started.length, ocx.google.sockets.length]).toEqual(["done", undefined, 2, 2]);
  });

  test("when the kernel cannot say whether it arrived, it is not sent again and the job says so", async () => {
    await ocx.job("run");
    colab.kernel.forgetful = true;
    expect(await ocx.job("run")).toMatchObject({ status: "done" });
    breakAtNextCode(false);
    const job = await ocx.job("run");
    await colab.clock.advance(10 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "run_unclear", message: expect.stringContaining("did not send it again") } });
    await colab.clock.advance(10 * MINUTE);
    expect(colab.started).toHaveLength(2);
  });

  test("a new process that took its place counts as an ended one", async () => {
    await ocx.job("run", { code: "first" });
    breakAtNextCode(true);
    colab.python = endless;
    const job = await ocx.job("run", { code: "second" });
    // Nothing about the new process gets through either.
    colab.kernel.die({ silent: true });
    await colab.clock.advance(2 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "session_lost" } });
    expect(colab.started.map(({ code }) => code)).toEqual(["first", "second"]);
  });
});

describe("a Python process that ends", () => {
  test("ends the job at once, and the next code gets a new one", async () => {
    colab.python = (code, variables, { kernel }) => {
      if (code !== "os._exit(1)") return { stdout: `${variables.get("x")}` };
      kernel.die();
      return endless();
    };
    const job = await ocx.job("run", { code: "os._exit(1)" });
    expect(job).toMatchObject({ status: "failed", failure: { code: "session_lost", message: expect.stringMatching(/memory.*not run again.*files are still there/) }, runtime: { state: "ready" } });
    expect(await ocx.job("run", { code: "x" })).toMatchObject({ status: "done", session: job.session, stdout: "undefined" });
    expect(colab.started).toHaveLength(2);
    expect(colab.kernels).toHaveLength(2);
  });

  test("is noticed although the server does not say so", async () => {
    colab.python = endless;
    const [silent, gone] = [await ocx.job("run"), await ocx.job("run", { client: "client-b" })];
    colab.kernels[0]!.die({ silent: true });
    colab.runtimes.get(gone.runtime!.id)!.sessions.delete(colab.kernels[1]!.path);
    await colab.clock.advance(3 * MINUTE);
    for (const { jobId } of [silent, gone]) expect(await ocx.follow(jobId)).toMatchObject({ status: "failed", failure: { code: "session_lost" } });
    expect(colab.started).toHaveLength(2);
  });

  test("a kernel that only looks idle goes on", async () => {
    const code = untilTold();
    const job = await ocx.job("run");
    // Some servers say so after they asked the kernel something else.
    colab.kernel.state = "idle";
    await colab.clock.advance(60 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "running" });
    code.finish({ stdout: "end\n" });
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\nend\n" });
    expect(colab.started).toHaveLength(1);
  });
});

describe("the token of the runtime", () => {
  test("goes in a header, and a refused one is replaced", async () => {
    const id = await ocx.ready();
    await ocx.job("run", { runtime: id });
    const refused = colab.runtimes.get(id)!.token;
    const job = await ocx.job("run", { runtime: id });
    expect(job.status).toBe("done");
    // The token ended between two connections.
    const code = untilTold();
    const long = await ocx.job("run", { runtime: id });
    colab.runtimes.get(id)!.token = "FAKE-PROXY-replaced-MARKER";
    colab.kernel.drop();
    await colab.clock.advance(SECOND);
    code.finish();
    await settle();
    expect(await ocx.follow(long.jobId)).toMatchObject({ status: "done" });
    const { sockets } = ocx.google;
    expect(sockets.map(({ headers }) => headers.get("x-colab-runtime-proxy-token"))).toEqual([refused, refused, refused, colab.runtimes.get(id)!.token]);
    for (const { url, proxy } of sockets) expect([url.protocol, url.host, url.href.includes(MARKER), proxy]).toEqual(["wss:", `${id}.runtime.colab-fake.invalid`, false, undefined]);
  });

  test("goes through the outgoing proxy that is set, and nowhere when that cannot carry it", async () => {
    const names = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
    const before = names.map(name => [name, process.env[name]] as const);
    for (const name of names) delete process.env[name];
    try {
      const id = await ocx.ready();
      process.env.HTTPS_PROXY = "http://127.0.0.1:9";
      await ocx.job("run", { runtime: id });
      process.env.NO_PROXY = ".colab-fake.invalid";
      await ocx.job("run", { runtime: id });
      expect(ocx.google.sockets.map(({ proxy }) => proxy)).toEqual(["http://127.0.0.1:9", undefined]);
      delete process.env.NO_PROXY;
      process.env.ALL_PROXY = "socks5://127.0.0.1:9";
      expect(await ocx.job("run", { runtime: id })).toMatchObject({ status: "failed", failure: { code: "proxy_not_usable" } });
      expect(ocx.google.sockets).toHaveLength(2);
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("stopping code", () => {
  test("an agent that leaves or stops asking does not stop it", async () => {
    const code = untilTold();
    const caller = new AbortController();
    const left = ocx.raw("POST", "/api/colab/run", { json: { client: "client-a", code: "1+1", waitMs: 200_000 }, signal: caller.signal });
    await settle();
    caller.abort();
    expect(await (await left).json()).toMatchObject({ status: "in_progress" });
    code.finish();
    await settle();
    const { jobs } = (await ocx.call<{ jobs: { status: string }[] }>("GET", "/api/colab")).body;
    expect(jobs.map(job => job.status)).toEqual(["done"]);
    expect(interrupts()).toBe(0);
  });

  test("cancel interrupts exactly that code, once, and keeps the variables", async () => {
    colab.python = (code, variables) => {
      if (code === "x") return { stdout: `${variables.get("x")}` };
      variables.set("x", code);
      return endless();
    };
    const [first, second] = [await ocx.job("run", { code: "a" }), await ocx.job("run", { code: "b", client: "client-b" })];
    expect(await ocx.follow(second.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled" });
    expect(interrupts()).toBe(1);
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(first.jobId)).toMatchObject({ status: "in_progress" });
    // Cancelling again, or a job that is over, changes nothing.
    expect(await ocx.follow(second.jobId, { action: "cancel" })).toMatchObject({ status: "cancelled" });
    expect(await ocx.job("run", { code: "x", client: "client-b" })).toMatchObject({ status: "done", stdout: "b" });
    expect([interrupts(), colab.started.length]).toEqual([1, 3]);
  });

  test("code that ignores it loses its process, and the answer says so", async () => {
    colab.python = endless;
    const job = await ocx.job("run");
    colab.kernel.stubborn = true;
    const cancelled = ocx.follow(job.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(9 * SECOND);
    expect([interrupts(), colab.kernels.length]).toEqual([2, 1]);
    await colab.clock.advance(2 * SECOND);
    expect(await cancelled).toMatchObject({ status: "cancelled", failure: { code: "session_ended", message: expect.stringContaining("variables of its session are gone") } });
    colab.python = () => ({ stdout: "new" });
    expect(await ocx.job("run")).toMatchObject({ status: "done", stdout: "new", session: job.session });
    expect(colab.kernels).toHaveLength(2);
  });

  test("what the code has printed comes with every ending", async () => {
    untilTold();
    const limited = await ocx.job("run", { jobMinutes: 5 });
    await colab.clock.advance(5 * MINUTE);
    expect(await ocx.follow(limited.jobId)).toMatchObject({ status: "failed", failure: { code: "limit_reached" }, stdout: "start\n", executionError: { name: "KeyboardInterrupt" } });
    const cancelled = await ocx.job("run");
    expect(await ocx.follow(cancelled.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled", stdout: "start\n" });
    const dead = await ocx.job("run");
    colab.kernel.die();
    await settle();
    expect(await ocx.follow(dead.jobId)).toMatchObject({ status: "failed", failure: { code: "session_lost" }, stdout: "start\n" });
    const stopped = await ocx.job("run");
    await ocx.call("DELETE", `/api/colab/runtimes/${stopped.runtime!.id}`);
    expect(await ocx.follow(stopped.jobId)).toMatchObject({ status: "failed", failure: { code: "runtime_not_found" }, stdout: "start\n" });
  });

  test("when the runtime cannot be told, the cancel is answered, and the code is stopped before the next one of its session", async () => {
    colab.python = (code, variables, { print }) => {
      if (code === "x") return { stdout: `${variables.get("x")}` };
      variables.set("x", "kept");
      print("start\n");
      return endless();
    };
    const job = await ocx.job("run");
    unreachable();
    const cancelled = ocx.follow(job.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(20 * SECOND);
    expect(await cancelled).toMatchObject({ status: "cancelled", stdout: "start\n", failure: { code: "still_running", message: expect.stringContaining("may still be running") } });
    // Its own time does not count while it waits.
    const next = await ocx.job("run", { code: "x", jobMinutes: 5 });
    await colab.clock.advance(8 * MINUTE);
    expect(await ocx.follow(next.jobId)).toMatchObject({ status: "in_progress", phase: "waiting_for_session", runtime: { id: job.runtime!.id } });
    expect(colab.kernel.state).toBe("busy");
    reachable();
    const before = interrupts();
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(next.jobId)).toMatchObject({ status: "done", stdout: "kept" });
    expect([interrupts() - before, colab.started.length, colab.kernels.length]).toEqual([1, 2, 1]);
  });

  test("a slow release runs once and cannot extend the cancellation deadline", async () => {
    colab.python = () => endless();
    const job = await ocx.job("run", { releaseAfter: true });
    const answer = ocx.google.intercept!;
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE" && url.pathname.endsWith(job.runtime!.id)) {
        attempts += 1;
        await release.promise;
      }
      return answer(url, init);
    };
    unreachable();
    await ocx.follow(job.jobId, { action: "cancel" });
    await colab.clock.advance(20 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "cancelled", failure: { code: "still_running" }, releasedRuntime: false });
    expect(attempts).toBe(1);
    release.resolve();
    await settle();
    expect(colab.runtimes.size).toBe(0);
    expect(attempts).toBe(1);
  });

  test("a cancel before the code was sent waits for nobody", async () => {
    const id = await ocx.ready();
    const answer = ocx.google.intercept!;
    // Google does not say where the runtime is.
    ocx.google.intercept = (url, init) => url.pathname.endsWith(id)
      ? new Promise((_resolve, reject) => { init.signal!.addEventListener("abort", () => reject(init.signal!.reason)); })
      : answer(url, init);
    const { jobId } = await ocx.job("run", { runtime: id });
    await ocx.follow(jobId, { action: "cancel" });
    await settle();
    expect(await ocx.follow(jobId)).toEqual(expect.not.objectContaining({ failure: expect.anything() }));
    expect([(await ocx.follow(jobId)).status, colab.started.length]).toEqual(["cancelled", 0]);
  });

  test("a cancel over a connection that died without a word keeps the variables too", async () => {
    colab.python = (code, variables) => {
      if (code === "x") return { stdout: `${variables.get("x")}` };
      variables.set("x", "kept");
      return endless();
    };
    const job = await ocx.job("run");
    colab.kernel.drop({ silent: true });
    const cancelled = ocx.follow(job.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(7 * SECOND);
    expect(await cancelled).toEqual(expect.not.objectContaining({ failure: expect.anything() }));
    expect((await cancelled).status).toBe("cancelled");
    expect(await ocx.job("run", { code: "x" })).toMatchObject({ status: "done", stdout: "kept" });
    expect([interrupts(), colab.kernels.length]).toEqual([1, 1]);
  });

  test("an interruption that is still on its way does not reach the next code", async () => {
    const finish: (() => void)[] = [];
    colab.python = (_code, _variables, { print }) => {
      print("start\n");
      return new Promise(resolve => { finish.push(() => resolve({ stdout: "end\n" })); });
    };
    const first = await ocx.job("run", { code: "first" });
    const second = await ocx.job("run", { code: "second", runtime: first.runtime!.id });
    const answer = ocx.google.intercept!;
    const held = Promise.withResolvers<void>();
    ocx.google.intercept = async (url, init) => {
      if (url.pathname.endsWith("/interrupt")) {
        ocx.google.intercept = answer;
        // One that its sender takes back ends there and does not arrive.
        await Promise.race([held.promise, new Promise(resolve => init.signal!.addEventListener("abort", resolve))]);
        init.signal!.throwIfAborted();
      }
      return answer(url, init);
    };
    await ocx.follow(first.jobId, { action: "cancel" });
    await colab.clock.advance(7 * SECOND);
    expect(colab.started.map(({ code }) => code)).toEqual(["first"]);
    // Natural completion must not release the session while the interrupt is in flight.
    finish[0]!();
    await settle();
    expect(colab.started.map(({ code }) => code)).toEqual(["first"]);
    held.resolve();
    await settle();
    expect((await ocx.follow(first.jobId)).status).toBe("cancelled");
    expect(colab.started.map(({ code }) => code)).toEqual(["first", "second"]);
    finish[1]!();
    await settle();
    const done = await ocx.follow(second.jobId);
    expect([done.status, done.stdout, done.executionError]).toEqual(["done", "start\nend\n", undefined]);
  });

  test("slow interrupt replies still end stubborn code before the next job starts", async () => {
    colab.python = code => code === "first" ? endless() : { stdout: "next" };
    const first = await ocx.job("run", { code: "first" });
    const second = await ocx.job("run", { code: "second", runtime: first.runtime!.id });
    colab.kernel.stubborn = true;
    const answer = ocx.google.intercept!;
    let attempts = 0;
    ocx.google.intercept = async (url, init) => {
      if (url.pathname.endsWith("/interrupt")) {
        attempts++;
        await colab.clock.sleep(6 * SECOND, init.signal ?? undefined);
        init.signal!.throwIfAborted();
      }
      return answer(url, init);
    };
    await ocx.follow(first.jobId, { action: "cancel" });
    await colab.clock.advance(10 * SECOND);
    expect([attempts, interrupts()]).toEqual([1, 1]);
    await colab.clock.advance(11 * SECOND);
    expect(await ocx.follow(first.jobId)).toMatchObject({ failure: { code: "still_running" } });
    expect(colab.started.map(item => item.code)).toEqual(["first"]);
    await colab.clock.advance(4 * SECOND);
    expect([attempts, interrupts(), colab.kernels.length]).toEqual([2, 2, 2]);
    expect(await ocx.follow(second.jobId)).toMatchObject({ status: "done", stdout: "next" });
    expect(colab.started.map(item => item.code)).toEqual(["first", "second"]);
  });

  test("while the connection is broken it works too, without waiting for the next long pause", async () => {
    colab.python = endless;
    const job = await ocx.job("run");
    unreachable();
    colab.kernel.drop();
    await colab.clock.advance(10 * MINUTE);
    reachable();
    const cancelled = ocx.follow(job.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(2 * SECOND);
    expect(await cancelled).toEqual(expect.not.objectContaining({ failure: expect.anything() }));
    expect([(await cancelled).status, interrupts()]).toEqual(["cancelled", 1]);
  });

  test.each([
    ["the computer slept", async () => { await colab.clock.jump(8 * 60 * MINUTE); }],
    ["the network was gone", async () => {
      offline();
      await colab.clock.advance(3 * 60 * MINUTE);
      reachable();
    }],
  ])("code that ended in time is done, also when its time limit passed while %s", async (_name, outage) => {
    const code = untilTold();
    const job = await ocx.job("run", { jobMinutes: 60 });
    await colab.clock.advance(10 * MINUTE);
    colab.kernel.drop();
    code.finish({ stdout: "accuracy 0.97\n" });
    await outage();
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "start\naccuracy 0.97\n", mayBeIncomplete: true });
    expect(interrupts()).toBe(0);
  });

  test("code that still runs when the network is back after its time limit is stopped then, and a cancel meanwhile is answered", async () => {
    untilTold();
    const [job, other] = [await ocx.job("run", { jobMinutes: 5 }), await ocx.job("run", { jobMinutes: 5, client: "client-b" })];
    offline();
    for (const kernel of colab.kernels) kernel.drop();
    await colab.clock.advance(20 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching" });
    const cancelled = ocx.follow(other.jobId, { action: "cancel", waitMs: 60_000 });
    await colab.clock.advance(20 * SECOND);
    expect(await cancelled).toMatchObject({ status: "cancelled", failure: { code: "still_running" } });
    reachable();
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", stdout: "start\n", failure: { code: "limit_reached" }, executionError: { name: "KeyboardInterrupt" } });
    expect(colab.kernels.map(({ state }) => state)).toEqual(["idle", "idle"]);
  });

  test.each([
    ["its address answers nothing", unreachable],
    ["it takes no connection", () => { colab.onSocket = () => false; }],
  ])("a runtime that exists while %s is given back 10 minutes after the limit, and nobody waits for its session without end", async (_name, trouble) => {
    untilTold();
    const job = await ocx.job("run", { jobMinutes: 5, releaseAfter: true });
    trouble();
    colab.kernel.drop();
    const next = await ocx.job("run", { runtime: job.runtime!.id, code: "x" });
    await colab.clock.advance(14 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching" });
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", stdout: "start\n", failure: { code: "limit_reached", message: expect.stringMatching(/5 minutes.*may still be running/) } });
    expect(await ocx.follow(next.jobId)).toMatchObject({ status: "failed", failure: { code: "session_stuck", message: expect.stringContaining("was not run") } });
    expect([colab.runtimes.size, colab.started.length]).toEqual([0, 1]);
  });

  test("after that, code without a named runtime goes to another one, and the one that does not answer is given back", async () => {
    untilTold();
    const { runtime: dead } = await ocx.job("run", { jobMinutes: 5 });
    colab.onFile = url => {
      if (url.host.startsWith(dead!.id)) throw new Error(`socket ${MARKER}`);
      return undefined;
    };
    colab.kernel.drop();
    await colab.clock.advance(17 * MINUTE);
    colab.python = () => ({ stdout: "works" });
    for (let times = 0; times < 3; times += 1) {
      expect(await ocx.job("run", { code: "x" })).toMatchObject({ status: "done", stdout: "works" });
      await colab.clock.advance(10 * MINUTE);
    }
    expect(colab.runtimes.has(dead!.id)).toBe(false);
    expect(colab.creations).toHaveLength(2);
  });

  test("a break long ago does not delay the end of code that ignores its interruption", async () => {
    colab.python = async (_code, _variables, { print }) => {
      for (;;) {
        print("step\n");
        await colab.clock.sleep(SECOND);
      }
    };
    const job = await ocx.job("run", { jobMinutes: 10 });
    await colab.clock.advance(MINUTE);
    colab.kernel.drop();
    colab.kernel.stubborn = true;
    await colab.clock.advance(9 * MINUTE + 20 * SECOND);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "limit_reached", message: expect.stringContaining("Python process was ended") } });
  });

  test("code that ended in time is done with all its output, however long that takes to arrive after the break", async () => {
    const code = untilTold();
    const job = await ocx.job("run", { jobMinutes: 120 });
    await colab.clock.advance(60 * MINUTE);
    offline();
    colab.kernel.drop();
    code.finish({ stdout: `${"step\n".repeat(20)}accuracy 0.97\n` });
    await colab.clock.advance(70 * MINUTE);
    colab.kernel.deliver = async (held, send) => {
      for (const text of held) {
        await colab.clock.sleep(4 * SECOND);
        send(text);
      }
    };
    reachable();
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: expect.stringMatching(/accuracy 0\.97\n$/) });
    expect(interrupts()).toBe(0);
  });

  test("job_minutes stops the code, and only counts from its start", async () => {
    colab.python = endless;
    const job = await ocx.job("run", { jobMinutes: 5 });
    await colab.clock.advance(4 * MINUTE);
    expect((await ocx.follow(job.jobId)).status).toBe("in_progress");
    colab.kernel.stubborn = true;
    await colab.clock.advance(2 * MINUTE);
    const { status, failure } = await ocx.follow(job.jobId);
    expect([status, failure!.code]).toEqual(["failed", "limit_reached"]);
    expect(failure!.message).toMatch(/5 minutes.*variables of its session are gone/);
  });
});

describe("sessions", () => {
  test("each client has its own, and a named one is shared", async () => {
    const [a, again, b] = [await ocx.job("run"), await ocx.job("run"), await ocx.job("run", { client: "client-b" })];
    expect(again.session).toBe(a.session!);
    expect(b.session).not.toBe(a.session);
    expect(b.runtime!.id).toBe(a.runtime!.id);
    const shared = [await ocx.job("run", { session: "data" }), await ocx.job("run", { session: "data", client: "client-b" })];
    expect(shared.map(job => job.session)).toEqual(["data", "data"]);
    expect(shared[1]!.runtime!.sessions).toEqual([a.session!, b.session!, "data"]);
    expect(colab.kernels).toHaveLength(3);
  });

  test("calls of one session wait for each other, and cancelling a waiting one sends nothing", async () => {
    colab.python = code => code === "slow" ? endless() : {};
    const slow = await ocx.job("run", { code: "slow" });
    const runtime = slow.runtime!.id;
    const [dropped, next] = [await ocx.job("run", { code: "dropped", runtime }), await ocx.job("run", { code: "next", runtime })];
    expect([dropped.phase, next.phase]).toEqual(["waiting_for_session", "waiting_for_session"]);
    expect(await ocx.job("run", { code: "beside", runtime, client: "client-b" })).toMatchObject({ status: "done" });
    expect(await ocx.follow(dropped.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled" });
    expect(interrupts()).toBe(0);
    expect(await ocx.follow(next.jobId)).toMatchObject({ phase: "waiting_for_session" });
    await ocx.follow(slow.jobId, { action: "cancel", waitMs: 1_000 });
    await settle();
    expect(await ocx.follow(next.jobId)).toMatchObject({ status: "done" });
    expect(colab.started.map(({ code }) => code)).toEqual(["slow", "beside", "next"]);
  });

  test("one is found again although its first answer was lost, and one of the user is never used", async () => {
    const id = await ocx.ready();
    const { sessions } = colab.runtimes.get(id)!;
    await ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=1`);
    const { origin, token } = colab.runtimes.get(id)!;
    const open = (path: string) => ocx.google.answer(new URL("/api/sessions", origin), { method: "POST", headers: { "X-Colab-Runtime-Proxy-Token": token }, body: JSON.stringify({ path }) });
    await open("notebook-1");
    await open("opencodex-data");
    const [users, own] = [...sessions.values()];
    for (const session of ["notebook-1", "data"]) expect(await ocx.job("run", { session, runtime: id })).toMatchObject({ status: "done" });
    expect(colab.started.map(({ session }) => session)).toEqual(["opencodex-notebook-1", "opencodex-data"]);
    expect([sessions.get("notebook-1"), sessions.get("opencodex-data"), sessions.size]).toEqual([users!, own!, 3]);
    expect(ocx.google.sockets.some(({ url }) => url.href.includes(users!.id))).toBe(false);
  });
});

test("long code in any script is taken", async () => {
  const code = `# ${"한".repeat(999_000)}`;
  expect(await ocx.job("run", { code })).toMatchObject({ status: "done" });
  expect(colab.started[0]!.code).toBe(code);
});

test("a bad request is refused with a code before anything starts", async () => {
  for (const [body, status, code] of [
    [{ code: 1 }, 400, "invalid_body"], [{ client: "" }, 400, "invalid_body"], [{ session: "Not Valid" }, 400, "invalid_body"],
    [{ idleMinutes: 721 }, 400, "invalid_body"], [{ jobMinutes: 0 }, 400, "invalid_body"], [{ releaseAfter: "yes" }, 400, "invalid_body"],
    [{ runtime: "ocx-000000000000" }, 404, "runtime_not_found"],
  ] as const) {
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", ...body })).toMatchObject({ status, body: { code } });
  }
  expect(await ocx.call("POST", "/api/colab/jobs/0000", {})).toMatchObject({ status: 404, body: { code: "job_not_found" } });
  expect(colab.requests).toEqual([]);
});

test("finished jobs are forgotten after half an hour", async () => {
  const job = await ocx.job("run");
  await colab.clock.advance(31 * MINUTE);
  expect(await ocx.call("POST", `/api/colab/jobs/${job.jobId}`, {})).toMatchObject({ status: 404 });
});
