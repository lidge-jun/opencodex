import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as store from "../../src/oauth/store";
import * as ledger from "../../src/colab/ledger";
import { readFileSync, writeFileSync } from "node:fs";
import { type ColabStatus } from "../../src/colab/status";
import { getColabStatePath } from "../../src/colab/state";
import { changeLedger } from "../../src/colab/ledger";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { saveAccountCredential, listAccounts } from "../../src/oauth/store";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import { type OcxConfig } from "../../src/types";
import { cleanUpColabRuntimes } from "../../src/colab/service";
import { settle, ColabHarness, MINUTE, type FakeColab } from "../helpers/google-colab-server";
import { googleError, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

const SECOND = 1_000;
let colab: FakeColab;
let ocx: ColabHarness;

beforeEach(async () => { ocx = await ColabHarness.create(); colab = ocx.colab; });
afterEach(async () => { await ocx.dispose(); });

const status = async () => (await ocx.call<ColabStatus>("GET", "/api/colab")).body;
const failedOperation = (error: Record<string, unknown>) => Response.json({ name: "operations/create-1", done: true, error: { message: MARKER, ...error } });
const endless = () => new Promise<never>(() => {});
const deletions = () => colab.requests.filter(request => request.startsWith("DELETE"));
/** Google takes the creation and answers every question about it that it is not finished. */
const neverFinished = (answer: (method: string, path: string) => Response | undefined = () => undefined) => {
  colab.onCreate = () => Response.json({ name: "operations/slow" });
  colab.onRest = (method, path) => path === "operations/slow" ? Response.json({ name: path }) : answer(method, path);
};
const noProxy = { findLiveProxy: async () => null, agentDriven: () => false };

/** Google has created the runtime, but the proxy has not received the acknowledgement. */
async function delayedCreation() {
  const reply = Promise.withResolvers<Response>();
  colab.onCreate = id => { colab.addRuntime(id); return reply.promise; };
  const runtimes = ocx.service.runtimes;
  const pending = await runtimes.start({}, 30);
  await settle();
  expect(colab.runtimes.has(pending.id)).toBe(true);
  return { runtimes, pending, finish: () => reply.resolve(Response.json({ name: "operations/create-1", done: true })) };
}

/** Code that ends when the test says so. It prints "start" first. */
function untilTold(): { finish: (outcome?: Record<string, unknown>) => void } {
  const control = { finish: (_outcome?: Record<string, unknown>): void => {} };
  colab.python = (_code, _variables, { print }) => {
    print("start\n");
    return new Promise(resolve => { control.finish = (outcome = {}) => resolve(outcome); });
  };
  return control;
}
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
      await settle();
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

describe("runtimes nobody looks after", () => {
  test("a crash before Google's answer is cleaned up by the next start", async () => {
    // Google makes the runtime, but the process dies before it hears of it.
    colab.onCreate = id => { colab.addRuntime(id); return new Promise(() => {}); };
    await ocx.job("runtimes");
    expect(ocx.ledger.runtimes).toEqual([expect.objectContaining({ confirmed: false })]);
    ocx.restart();
    const server = acquireServerBackgroundLifecycle(() => {}, { port: 0, defaultProvider: "openai", providers: {} } as unknown as OcxConfig);
    try {
      // The feature is imported on the way, which takes no fake time.
      const deadline = performance.now() + 2_000;
      while (ocx.ledger.runtimes.length > 0 && performance.now() < deadline) await settle();
      expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    } finally {
      await server.release();
    }
  });

  test("the next start goes on trying while Google cannot be reached or has not finished", async () => {
    let id = "";
    colab.onCreate = created => { id = created; return new Promise(() => {}); };
    await ocx.job("runtimes");
    ocx.restart();
    colab.onRest = () => new Response(null, { status: 503 });
    await cleanUpColabRuntimes();
    colab.onRest = undefined;
    await colab.clock.advance(20 * SECOND);
    expect(ocx.ledger.runtimes).toHaveLength(1);
    colab.addRuntime(id);
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("are cleaned up although a file was damaged at the start", async () => {
    await ocx.ready();
    const [settings, ledger] = [readFileSync(getColabStatePath()), readFileSync(colabLedgerPath())];
    ocx.restart();
    writeFileSync(colabLedgerPath(), "{");
    await cleanUpColabRuntimes();
    expect(colab.runtimes.size).toBe(1);
    writeFileSync(colabLedgerPath(), ledger);
    // Without the settings only the sign-in cannot be renewed, and it need not be yet.
    writeFileSync(getColabStatePath(), "{");
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    writeFileSync(getColabStatePath(), settings);
  });

  test("two proxies share the ledger without taking each other's runtimes", async () => {
    const first = ocx.service;
    const [a, b] = [await ocx.ready(), await ocx.ready()];
    ocx.restart({ ownerGone: () => false });
    await cleanUpColabRuntimes();
    await colab.clock.advance(10 * MINUTE);
    expect([...colab.runtimes.keys()].sort()).toEqual([a, b].sort());
    expect((await status())).toMatchObject({ otherRuntimes: 0, runtimes: [{ id: a, state: "unknown" }, { id: b, state: "unknown" }] });
    // It neither borrows one nor uses one by name, because the other proxy would not see the job.
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: a })).toMatchObject({ status: 409, body: { code: "runtime_busy" } });
    expect([a, b]).not.toContain((await ocx.job("run")).runtime!.id);
    // Stopping works from either side, and the owner notices.
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${a}`)).status).toBe(200);
    await colab.clock.advance(20 * SECOND);
    expect(() => first.runtimes.find(a)).toThrow("runs no Colab runtime of this name");
    expect(first.runtimes.find(b).state).toBe("ready");
    // Once the first proxy is gone, its runtime is cleaned up.
    ocx.restart({ ownerGone: owner => owner.pid === 1 });
    await cleanUpColabRuntimes();
    expect(colab.runtimes.has(b)).toBe(false);
  });

  test("one that another proxy is still starting is stopped by that one when it is ready", async () => {
    neverFinished();
    const start = await ocx.job("runtimes", { idleMinutes: 720 });
    const id = start.runtime!.id;
    const waiting = await ocx.job("run", { runtime: id });
    const first = ocx.service;
    ocx.restart({ ownerGone: () => false });
    expect(await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).toMatchObject({ status: 409, body: { code: "runtime_busy", error: expect.stringContaining("stops it as soon as") } });
    // Google finishes before the first proxy has looked at the ledger.
    colab.addRuntime(id);
    colab.onRest = (_method, path) => path === "operations/slow" ? Response.json({ name: path, done: true }) : undefined;
    await colab.clock.advance(3 * SECOND);
    expect(first.jobs.get(waiting.jobId).outcome).toMatchObject({ status: "failed", failure: { code: "runtime_not_found" } });
    expect(colab.started).toHaveLength(0);
    expect([colab.runtimes.size, ocx.ledger.runtimes, first.runtimes.views()]).toEqual([0, [], []]);
  });

  test("a delayed acknowledgement cannot confirm or stop another owner's runtime", async () => {
    const { runtimes, pending, finish } = await delayedCreation();
    await changeLedger(rows => rows.map(row => ({ ...row, owner: { pid: 2 } })));
    const replacement = ocx.ledger.runtimes;
    finish();
    await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    expect(runtimes.view(pending)).toBeNull();
    await runtimes.jobEnded(pending, "waiting", "always");
    expect([ocx.ledger.runtimes, deletions()]).toEqual([replacement, []]);
  });

  test("the user's own runtimes are counted and nothing else", async () => {
    colab.addRuntime("my-notebook");
    // Not in this ledger, so it may belong to OpenCodex on another machine.
    colab.addRuntime("ocx-0123456789ab");
    const id = await ocx.ready();
    const shown = await status();
    expect(shown).toMatchObject({ otherRuntimes: 2, runtimes: [{ id }], problem: null });
    expect(JSON.stringify(shown)).not.toMatch(/my-notebook|0123456789ab/);
    for (const other of ["my-notebook", "ocx-0123456789ab"]) {
      expect(await ocx.call("DELETE", `/api/colab/runtimes/${other}`)).toMatchObject({ status: 404, body: { code: "runtime_not_found" } });
      expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: other })).toMatchObject({ status: 404 });
      expect((await ocx.raw("GET", `/api/colab/runtimes/${other}/files?path=a&offset=0&length=9`)).status).toBe(404);
    }
    ocx.restart();
    await cleanUpColabRuntimes();
    await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    expect([...colab.runtimes.keys()]).toEqual(["my-notebook", "ocx-0123456789ab"]);
    expect(deletions()).toEqual([`DELETE runtimes/${id}`]);
  });
});
