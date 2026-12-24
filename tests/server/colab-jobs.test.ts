/** Running code: what is repeated, what is never repeated, and what stops it. All of it on a fake clock. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { settle, ColabHarness, htmlPage, MINUTE, stream, toolFailure, type FakeColab } from "../helpers/google-colab-server";
import { googleError, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

let colab: FakeColab;
let ocx: ColabHarness;

beforeEach(async () => { ocx = await ColabHarness.create(); colab = ocx.colab; });
afterEach(async () => { await ocx.dispose(); });

const oneExecution = () => {
  expect(new Set(colab.executions.map(call => `${call.session} ${call.executionId}`)).size).toBe(1);
  expect(colab.started).toHaveLength(1);
};

describe("an answer", () => {
  test("comes back with the output, and the caller need not wait for it", async () => {
    let finish = (): void => {};
    colab.onExecute = async call => {
      await new Promise<void>(resolve => { finish = resolve; });
      return colab.result(call, { stderr: "careful\n", result: "2" });
    };
    const job = await ocx.job("run", { code: "print(1)" });
    expect(job).toMatchObject({ kind: "run", status: "in_progress", phase: "running", runtime: { variant: "CPU", state: "ready", runningJobs: 1, idleReleaseAt: null } });
    expect(job.stdout).toBeUndefined();

    // A poll that waits ends with the job, not with its own time.
    const polled = ocx.follow(job.jobId, { waitMs: 30_000 });
    await settle();
    finish();
    expect(await polled).toMatchObject({ status: "done", stdout: "ran print(1)\n", stderr: "careful\n", result: "2", runtime: { runningJobs: 0 } });
    // The status names the job, but repeats no output.
    const { jobs } = (await ocx.call<{ jobs: Record<string, unknown>[] }>("GET", "/api/colab")).body;
    expect(jobs).toEqual([expect.objectContaining({ jobId: job.jobId, status: "done" })]);
    expect(jobs[0]).not.toHaveProperty("stdout");
    await ocx.follow(job.jobId);
    expect(colab.executions).toHaveLength(1);
  });

  test("names the client that asked for it, also in the status and after the client left", async () => {
    await ocx.job("run", { client: "agent-one" });
    await ocx.job("runtimes", { client: "agent-two" });
    await ocx.job("runtimes");
    const { jobs } = (await ocx.call<{ jobs: { client: string | null }[] }>("GET", "/api/colab")).body;
    expect(jobs.map(job => job.client)).toEqual(["agent-one", "agent-two", null]);
  });

  test("of code that raised an error is a finished job", async () => {
    colab.onExecute = call => colab.result(call, { executionError: { name: "NameError", value: "name 'x' is not defined", traceback: ["\u001b[31mline 1\u001b[0m", "NameError"] } });
    expect(await ocx.job("run")).toMatchObject({
      status: "done", executionError: { name: "NameError", message: "name 'x' is not defined", traceback: "line 1\nNameError" },
    });
  });

  test("reads like a terminal: no colours, and the last state of a progress bar", async () => {
    colab.onExecute = call => colab.result(call, { stdout: "\u001b[32mok\u001b[0m\r\n\r\n", stderr: "start\n 1%\r 50%\r100%\nend\r" });
    expect(await ocx.job("run")).toMatchObject({ stdout: "ok\n\n", stderr: "start\n100%\nend" });
  });

  test("is shortened, and says so", async () => {
    colab.onExecute = call => colab.result(call, { stdout: `first ${"é".repeat(100_000)} last`, stderr: "e".repeat(1024 * 1024), outputTruncated: true });
    const job = await ocx.job("run");
    expect(job.stdout).toStartWith("first é");
    expect(job.stdout).toEndWith("é last");
    expect(job.stdout).not.toContain("\uFFFD");
    expect(Buffer.byteLength(job.stdout!) + Buffer.byteLength(job.stderr!)).toBeLessThan(60_000);
    expect(job.shortened).toEqual([{ field: "stdout", omittedBytes: expect.any(Number) }, { field: "stderr", omittedBytes: null }]);
  });
});

describe("the same execution goes on", () => {
  test.each([
    ["after 300 s with an HTML page, as it does", { ms: 5 * MINUTE, answer: () => htmlPage(502) }, 5],
    ["after 600 s with an error, as it says it does", { ms: 10 * MINUTE, answer: () => toolFailure("DEADLINE_EXCEEDED") }, 3],
  ])("when Google cuts the call %s", async (_name, callLimit, calls) => {
    colab.callLimit = callLimit;
    colab.python = async () => {
      await colab.clock.sleep(21 * MINUTE);
      return { stdout: "finished\n" };
    };
    const job = await ocx.job("run");
    for (let minute = 1; minute < 21; minute += 1) {
      await colab.clock.advance(MINUTE);
      expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "running" });
    }
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "finished\n" });
    expect(colab.executions).toHaveLength(calls);
    oneExecution();
    expect(colab.cancelled).toEqual([]);
  });

  test.each([
    ["ends without an answer", () => stream(": keep-alive\n\n", "end")],
    ["breaks after a notification", () => stream('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\ndata: {"jsonrpc":"2.0","method":"notif', "break")],
    ["is refused by a server on the way", () => htmlPage(502)],
    ["fails at a server on the way", () => htmlPage(500)],
    ["is refused with an error of the service", () => googleError(503, { status: "UNAVAILABLE" })],
    ["reports that Google is unavailable", () => toolFailure("UNAVAILABLE")],
    ["reports it as an RPC error", () => stream(`data: {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"${MARKER}","data":{"code":4,"status":"DEADLINE_EXCEEDED"}}}\n\n`, "end")],
  ])("when the stream %s", async (_name, cut) => {
    colab.onExecute = call => call.attempt === 1 ? cut() : undefined;
    const job = await ocx.job("run");
    expect(job).toMatchObject({ status: "in_progress", phase: "reattaching" });
    await colab.clock.advance(2_000);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "ran 1+1\n" });
    expect(colab.executions).toHaveLength(2);
    oneExecution();
    expect(colab.cancelled).toEqual([]);
  });

  test("when Google never answers and the connection stays open", async () => {
    colab.onExecute = call => call.attempt === 1 ? stream("", "stay", call.signal) : undefined;
    const job = await ocx.job("run");
    await colab.clock.advance(12 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done" });
    oneExecution();
    expect(colab.cancelled).toEqual([]);
  });

  test("with a renewed token, also in the middle of a job", async () => {
    const bearers: (string | null)[] = [];
    colab.onExecute = call => {
      bearers.push(ocx.google.calls.at(-1)!.authorization);
      if (call.attempt === 1) {
        ocx.google.token = () => tokenAnswer("one", { access_token: "FAKE-ACCESS-new-MARKER" });
        return googleError(401, { status: "UNAUTHENTICATED" });
      }
      return undefined;
    };
    expect(await ocx.job("run")).toMatchObject({ status: "done" });
    expect(bearers).toEqual(["Bearer FAKE-ACCESS-one-MARKER", "Bearer FAKE-ACCESS-new-MARKER"]);
    oneExecution();
  });

  test("for half an hour while Google cannot be reached, and then the job says that the code may still run", async () => {
    colab.onExecute = () => { throw Object.assign(new TypeError(`Bearer ${MARKER}`), { code: "ECONNRESET" }); };
    const job = await ocx.job("run");
    await colab.clock.advance(29 * MINUTE);
    expect((await ocx.follow(job.jobId)).status).toBe("in_progress");
    // The pauses grow, so an outage does not flood Google.
    expect(colab.executions.length).toBeLessThan(40);
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "unreachable", message: expect.stringContaining("may still be running") } });
    oneExecution();
  });
});

describe("an execution is never repeated", () => {
  const failsOnce = async (answer: () => Response, code: string) => {
    colab.onExecute = answer;
    const job = await ocx.job("run");
    await colab.clock.advance(10 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code } });
    expect(colab.executions).toHaveLength(1);
  };

  test("once a part of the result arrived", async () => {
    await failsOnce(() => stream('event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"structuredContent":{"stdout":"half', "break"), "answer_lost");
  });

  test("once a plain answer broke off before its first byte", async () => {
    await failsOnce(() => new Response(new ReadableStream({ pull(controller) { controller.error(new Error(MARKER)); } }), { headers: { "content-type": "application/json" } }), "answer_lost");
  });

  test("once the result arrived in a form nobody understands", async () => {
    await failsOnce(() => stream('data: {"jsonrpc":"2.0","id":7,"result":{"content":"text"}}\n\n', "end"), "unexpected_response");
  });

  test("after the Python process died", async () => {
    await failsOnce(() => toolFailure("ABORTED"), "session_lost");
  });

  test("after an error that says nothing about the code", async () => {
    await failsOnce(() => toolFailure("INTERNAL"), "unavailable");
    expect((await ocx.call<{ jobs: { failure: { message: string } }[] }>("GET", "/api/colab")).body.jobs[0]!.failure.message).toContain("did not send it again");
  });
});

describe("Google's limit of a few runs per minute", () => {
  const executeCalls = () => colab.requests.filter(request => request === "execute_code").length;

  test("is waited out, and the job says so", async () => {
    colab.runsPerMinute = 3;
    for (let run = 0; run < 3; run += 1) expect(await ocx.job("run")).toMatchObject({ status: "done" });
    const job = await ocx.job("run", { code: "fourth" });
    expect(job).toMatchObject({ status: "in_progress", phase: "waiting_for_quota" });
    expect(colab.started).toHaveLength(3);
    await colab.clock.advance(40_000);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "ran fourth\n" });
    // Asked again after 5, 10 and 20 seconds. Nothing but runs is spent on the limit.
    expect(executeCalls()).toBe(7);
    expect(colab.requests.filter(request => request.includes("session"))).toEqual([]);
    expect(colab.started).toHaveLength(4);
  });

  test("shows \"running\" again once Google took the code", async () => {
    colab.runsPerMinute = 1;
    await ocx.job("run");
    colab.python = async () => { await colab.clock.sleep(MINUTE); return {}; };
    const job = await ocx.job("run");
    expect(job.phase).toBe("waiting_for_quota");
    await colab.clock.advance(80_000);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "running" });
  });

  test("can also meet the code that already runs, which is then found again", async () => {
    colab.python = async () => { await colab.clock.sleep(6 * MINUTE); return { stdout: "finished\n" }; };
    colab.onExecute = call => call.attempt === 2 ? toolFailure("RESOURCE_EXHAUSTED") : undefined;
    const job = await ocx.job("run");
    await colab.clock.advance(5 * MINUTE + 1_000);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "reattaching" });
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "finished\n" });
    oneExecution();
  });

  test("ends the job after 10 minutes, and cancelling before that sends nothing", async () => {
    colab.runsPerMinute = 0;
    const [dropped, refused] = [await ocx.job("run"), await ocx.job("run", { client: "client-b" })];
    expect(await ocx.follow(dropped.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled" });
    await colab.clock.advance(12 * MINUTE);
    const { failure, status } = await ocx.follow(refused.jobId);
    expect([status, failure!.code]).toEqual(["failed", "quota"]);
    expect(failure!.message).toContain("did not run");
    expect(failure!.message).not.toContain("123456789012");
    expect(colab.started).toEqual([]);
    expect(colab.requests).not.toContain("delete_session");
  });
});

describe("stopping code", () => {
  test("an agent that leaves or stops asking does not stop it", async () => {
    let finish = (): void => {};
    colab.onExecute = async call => {
      await new Promise<void>(resolve => { finish = resolve; });
      return colab.result(call);
    };
    const caller = new AbortController();
    const left = ocx.raw("POST", "/api/colab/run", { json: { client: "client-a", code: "1+1", waitMs: 200_000 }, signal: caller.signal });
    await settle();
    caller.abort();
    expect(await (await left).json()).toMatchObject({ status: "in_progress" });
    expect(colab.cancelled).toEqual([]);
    finish();
    await settle();
    const { jobs } = (await ocx.call<{ jobs: { status: string }[] }>("GET", "/api/colab")).body;
    expect(jobs.map(job => job.status)).toEqual(["done"]);
  });

  test("cancel tells Google about exactly that call, once", async () => {
    colab.onExecute = call => stream("", "stay", call.signal);
    const [first, second] = [await ocx.job("run", { code: "a" }), await ocx.job("run", { code: "b", client: "client-b" })];
    expect(await ocx.follow(second.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled" });
    expect(colab.cancelled.map(call => call.code)).toEqual(["b"]);
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(first.jobId)).toMatchObject({ status: "in_progress" });
    // Cancelling again, or a job that is over, changes nothing.
    expect(await ocx.follow(second.jobId, { action: "cancel" })).toMatchObject({ status: "cancelled" });
    expect(colab.executions).toHaveLength(2);
    expect(colab.requests).not.toContain("delete_session");
  });

  test("cancel closes the session when no call is open that Google could cancel", async () => {
    colab.onExecute = () => stream("", "end");
    const job = await ocx.job("run");
    expect(job).toMatchObject({ phase: "reattaching", runtime: { sessions: [job.session] } });
    expect(await ocx.follow(job.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled", runtime: { sessions: [] } });
    expect(colab.requests.at(-1)).toBe("delete_session");
    expect(colab.cancelled).toEqual([]);

    // When Google cannot be told either, the answer does not pretend that the code stopped.
    const other = await ocx.job("run");
    colab.onTool = name => name === "delete_session" ? toolFailure("UNAVAILABLE") : undefined;
    expect(await ocx.follow(other.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled", failure: { code: "unreachable", message: expect.stringContaining("may still be running") } });
  });

  test("job_minutes stops the code, and only counts from its start", async () => {
    colab.onExecute = call => stream("", "stay", call.signal);
    const job = await ocx.job("run", { jobMinutes: 5 });
    await colab.clock.advance(4 * MINUTE);
    expect((await ocx.follow(job.jobId)).status).toBe("in_progress");
    await colab.clock.advance(2 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "limit_reached", message: expect.stringContaining("5 minutes") } });
    expect(colab.cancelled).toHaveLength(1);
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
  });

  test("calls of one session wait for each other, and cancelling a waiting one sends nothing", async () => {
    colab.onExecute = call => call.code === "slow" ? stream("", "stay", call.signal) : undefined;
    const slow = await ocx.job("run", { code: "slow" });
    const runtime = slow.runtime!.id;
    const [dropped, next] = [await ocx.job("run", { code: "dropped", runtime }), await ocx.job("run", { code: "next", runtime })];
    expect([dropped.phase, next.phase]).toEqual(["waiting_for_session", "waiting_for_session"]);
    expect(await ocx.job("run", { code: "beside", runtime, client: "client-b" })).toMatchObject({ status: "done" });
    expect(await ocx.follow(dropped.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled" });
    expect(colab.cancelled).toEqual([]);
    expect(await ocx.follow(next.jobId)).toMatchObject({ phase: "waiting_for_session" });
    await ocx.follow(slow.jobId, { action: "cancel", waitMs: 1_000 });
    await settle();
    expect(await ocx.follow(next.jobId)).toMatchObject({ status: "done" });
    expect(colab.started.map(({ code }) => code)).toEqual(["slow", "beside", "next"]);
  });

  test("one that OpenCodex did not open is not used, and its name is not told", async () => {
    const id = await ocx.ready();
    colab.runtimes.get(id)!.sessions.add("notebook-1");
    expect(await ocx.job("run", { session: "notebook-1" })).toMatchObject({ status: "failed", failure: { code: "invalid_body" }, runtime: { sessions: [] } });
    expect(colab.executions).toEqual([]);
    expect(JSON.stringify((await ocx.call("GET", "/api/colab")).body.runtimes)).not.toContain("notebook-1");
    expect(await ocx.job("run", { session: "notebook-2" })).toMatchObject({ status: "done", runtime: { sessions: ["notebook-2"] } });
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
