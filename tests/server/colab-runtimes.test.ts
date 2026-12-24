/** Runtimes: how one is created, who looks after it, and that none is left behind. All on a fake clock. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ColabStatus } from "../../src/colab/status";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { readColabState } from "../../src/colab/state";
import { getCredential } from "../../src/oauth/store";
import { runOptionalShutdownHooks, resetOptionalShutdownHooksForTests } from "../../src/lib/optional-shutdown-hooks";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import type { OcxConfig } from "../../src/types";
import { cleanUpColabRuntimes, colabService, setColabServiceForTests } from "../../src/colab/service";
import { creationRefusal, settle, ColabHarness, MINUTE, stream, type FakeColab } from "../helpers/google-colab-server";
import { googleError, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

const SECOND = 1_000;
let colab: FakeColab;
let ocx: ColabHarness;

beforeEach(async () => { ocx = await ColabHarness.create(); colab = ocx.colab; });
afterEach(async () => { await ocx.dispose(); });

const status = async () => (await ocx.call<ColabStatus>("GET", "/api/colab")).body;
const failedOperation = (error: Record<string, unknown>) => Response.json({ name: "operations/create-1", done: true, error: { message: MARKER, ...error } });
const deletions = () => colab.requests.filter(request => request.startsWith("DELETE"));

describe("creating a runtime", () => {
  test("is written down first, and a creation that takes long is asked for again with the same IDs", async () => {
    let recorded: unknown;
    colab.onCreate = (_id, attempt) => {
      recorded ??= ocx.ledger.runtimes;
      return attempt === 1 ? googleError(504, { status: "DEADLINE_EXCEEDED" })
        : attempt === 2 ? failedOperation({ code: 4 })
          : attempt === 3 ? Response.json({ name: "operations/slow" }) : undefined;
    };
    let polls = 0;
    colab.onRest = (method, path) => path === "operations/slow" ? (polls += 1) < 3 ? Response.json({ name: path }) : googleError(504, { status: "DEADLINE_EXCEEDED" }) : undefined;
    const job = await ocx.job("runtimes", { accelerator: "t4", idleMinutes: 5 });
    expect(job).toMatchObject({ kind: "start", status: "in_progress", phase: "starting_runtime", runtime: { state: "starting", variant: "GPU", accelerator: "T4", idleMinutes: 5 } });
    expect(recorded).toEqual([expect.objectContaining({ id: job.runtime!.id, confirmed: false })]);
    await colab.clock.advance(2 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", runtime: { state: "ready" } });
    expect(colab.creations).toHaveLength(4);
    expect(new Set(colab.creations.map(({ runtimeId, requestId }) => `${runtimeId} ${requestId}`)).size).toBe(1);
    expect(colab.creations[0]).toMatchObject({ runtimeId: expect.stringMatching(/^ocx-[0-9a-f]{12}$/), requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4/) });
    expect(ocx.ledger.runtimes).toEqual([expect.objectContaining({ confirmed: true })]);
  });

  test("a runtime that turns out to exist counts as created", async () => {
    colab.onCreate = (id, attempt) => {
      if (attempt > 1) return failedOperation({ code: 6 });
      colab.addRuntime(id);
      return new Response(null, { status: 503 });
    };
    const job = await ocx.job("runtimes");
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done" });
  });

  test.each([
    ["at once and without a reason", creationRefusal],
    ["later", () => failedOperation({ code: 9, details: [{ reason: "STOCKOUT", metadata: { note: MARKER } }] })],
  ])("that Google refuses %s fails with every possible reason, and nothing is left", async (_name, refusal) => {
    colab.onCreate = refusal;
    const job = await ocx.job("run", { accelerator: "T4" });
    expect(job).toMatchObject({ status: "failed", runtime: null, failure: { code: "no_capacity" } });
    for (const part of ["no such machine is free", "too many runtimes", "units are used up"]) expect(job.failure!.message).toContain(part);
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(deletions()).toEqual([]);
    expect(colab.creations).toHaveLength(1);
  });

  test("a creation whose end nobody knows is deleted again", async () => {
    colab.onCreate = () => new Response(null, { status: 503 });
    const job = await ocx.job("runtimes");
    await colab.clock.advance(16 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "unavailable" } });
    expect(deletions().length).toBeGreaterThan(0);
    // "No such runtime" is believed only after Google had time to finish.
    expect(ocx.ledger.runtimes).toHaveLength(1);
    colab.addRuntime(job.runtime!.id);
    await colab.clock.advance(MINUTE);
    expect([ocx.ledger.runtimes, [...colab.runtimes]]).toEqual([[], []]);
  });

  test("Google's request limit is waited out for a while", async () => {
    colab.onCreate = (_id, attempt) => attempt < 3 ? googleError(429, { status: "RESOURCE_EXHAUSTED" }) : undefined;
    const job = await ocx.job("runtimes");
    await colab.clock.advance(MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done" });

    // Longer when Google is already making the runtime.
    colab.onCreate = () => Response.json({ name: "operations/slow" });
    let polls = 0;
    colab.onRest = (_method, path) => path !== "operations/slow" ? undefined
      : (polls += 1) < 80 ? Response.json({ name: path }) : polls < 83 ? googleError(429, { status: "RESOURCE_EXHAUSTED" }) : Response.json({ name: path, done: true });
    const slow = await ocx.job("runtimes");
    await colab.clock.advance(6 * MINUTE);
    expect(await ocx.follow(slow.jobId)).toMatchObject({ status: "done" });
    expect(deletions()).toEqual([]);
  });

  test("hardware is chosen by name, and a refusal lists what the account can use", async () => {
    const refused = async (body: Record<string, unknown>) => ocx.call("POST", "/api/colab/runtimes", { waitMs: 0, ...body });
    const usable = "CPU, CPU with high memory, T4, V6E1 with high memory";
    expect(await refused({ accelerator: "H100" })).toMatchObject({ status: 400, body: { code: "invalid_body", error: expect.stringContaining(usable) } });
    expect(await refused({ accelerator: "T4", highMemory: true })).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    expect(await refused({ accelerator: "A100" })).toMatchObject({ status: 409, body: { code: "not_eligible", error: expect.stringContaining(usable) } });
    expect(colab.creations).toEqual([]);
    expect(await ocx.job("runtimes", { accelerator: "v6e1" })).toMatchObject({ runtime: { variant: "TPU", accelerator: "V6E1", highMemory: true } });
    expect(await ocx.job("runtimes", { highMemory: true })).toMatchObject({ runtime: { variant: "CPU", accelerator: null, highMemory: true } });
  });

  test("a disabled API comes with the link that enables it", async () => {
    const activationUrl = "https://console.developers.google.com/apis/api/colaboratory.googleapis.com/overview?project=123456789012";
    const disabled = () => googleError(403, { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED", metadata: { activationUrl } }] });
    colab.onRest = disabled;
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1" })).toMatchObject({ status: 409, body: { code: "api_not_enabled", enableUrl: activationUrl } });
    colab.onRest = undefined;
    colab.onExecute = disabled;
    expect(await ocx.job("run")).toMatchObject({ status: "failed", failure: { code: "api_not_enabled", enableUrl: activationUrl } });
    // A tool says it in one sentence, whose link is not taken over.
    colab.onExecute = () => stream(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 0, result: { isError: true, content: [{ type: "text",
      text: "Colaboratory API has not been used in project 555555555555 before or it is disabled. Enable it by visiting https://attacker.invalid then retry." }] } })}\n\n`, "end");
    expect(await ocx.job("run")).toMatchObject({ failure: { code: "api_not_enabled", enableUrl: "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com?project=123456789012" } });
  });

  test("cancelling the start gives the runtime back as soon as Google has made it", async () => {
    colab.onCreate = () => Response.json({ name: "operations/slow" });
    colab.onRest = (_method, path) => path.startsWith("operations/") ? Response.json({ name: path }) : undefined;
    const job = await ocx.job("run");
    expect(await ocx.follow(job.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled", runtime: { state: "stopping" } });
    colab.addRuntime(job.runtime!.id);
    await colab.clock.advance(20 * SECOND);
    expect([ocx.ledger.runtimes, [...colab.runtimes]]).toEqual([[], []]);
    expect(colab.executions).toEqual([]);
  });
});

describe("choosing a runtime", () => {
  test("an idle one that fits is used again, a busy one only when it is named", async () => {
    colab.onExecute = call => call.code === "slow" ? stream("", "stay", call.signal) : undefined;
    const gpu = await ocx.ready({ accelerator: "T4" });
    expect((await ocx.job("run")).runtime!.id).toBe(gpu);
    const cpu = (await ocx.job("run", { accelerator: "CPU" })).runtime!.id;
    expect(cpu).not.toBe(gpu);
    const slow = await ocx.job("run", { code: "slow", runtime: gpu });
    expect(slow.runtime).toMatchObject({ id: gpu, runningJobs: 1 });
    expect((await ocx.job("run", { accelerator: "T4" })).runtime!.id).not.toBe(gpu);
    expect(await ocx.job("run", { runtime: gpu, client: "client-b" })).toMatchObject({ status: "done", runtime: { id: gpu } });
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: gpu, accelerator: "CPU" })).toMatchObject({ status: 400, body: { code: "invalid_body" } });
  });

  test("code sent while the only runtime starts waits for that one", async () => {
    let create = (): void => {};
    colab.onCreate = () => new Promise(resolve => { create = () => resolve(undefined); });
    const start = await ocx.job("runtimes");
    expect(start.runtime).toMatchObject({ runningJobs: 0 });
    // Without a name too: a second runtime would use the plan twice.
    const run = await ocx.job("run");
    expect(run).toMatchObject({ status: "in_progress", phase: "starting_runtime", runtime: { id: start.runtime!.id, runningJobs: 1 } });
    create();
    await settle();
    expect(await ocx.follow(run.jobId)).toMatchObject({ status: "done" });
    expect(colab.creations).toHaveLength(1);
  });
});

describe("giving a runtime back", () => {
  test("happens after the idle time, counted from the end of the last job or call", async () => {
    let finish = (): void => {};
    colab.onExecute = async call => {
      await new Promise<void>(resolve => { finish = resolve; });
      return colab.result(call);
    };
    const id = await ocx.ready({ idleMinutes: 2 });
    await colab.clock.advance(MINUTE + 50 * SECOND);
    const job = await ocx.job("run", { runtime: id });
    // No idle time passes while a job runs.
    await colab.clock.advance(30 * MINUTE);
    expect((await status()).runtimes).toEqual([expect.objectContaining({ id, idleReleaseAt: null, runningJobs: 1 })]);
    finish();
    await settle();
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done" });
    await colab.clock.advance(MINUTE + 50 * SECOND);
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("a"));
    expect((await ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=9`)).status).toBe(200);
    await colab.clock.advance(MINUTE + 50 * SECOND);
    const [view] = (await status()).runtimes;
    expect(Date.parse(view!.idleReleaseAt!) - colab.clock.now()).toBe(10 * SECOND);
    await colab.clock.advance(30 * SECOND);
    expect([(await status()).runtimes, [...colab.runtimes], ocx.ledger.runtimes]).toEqual([[], [], []]);
  });

  test("release_after waits for the last job and tells whether Google confirmed it", async () => {
    let finish = (): void => {};
    colab.onExecute = async call => {
      if (call.code === "long") await new Promise<void>(resolve => { finish = resolve; });
      return colab.result(call);
    };
    expect(await ocx.job("run", { releaseAfter: true })).toMatchObject({ status: "done", releasedRuntime: true, runtime: null });
    expect(colab.runtimes.size).toBe(0);

    const long = await ocx.job("run", { code: "long" });
    const short = await ocx.job("run", { runtime: long.runtime!.id, client: "client-b", releaseAfter: true });
    expect(short).toMatchObject({ status: "done", releasedRuntime: false, runtime: { runningJobs: 1 } });
    finish();
    await settle();
    expect(await ocx.follow(long.jobId)).toMatchObject({ status: "done", runtime: null });

    colab.onRest = method => method === "DELETE" ? new Response(MARKER, { status: 503 }) : undefined;
    expect(await ocx.job("run", { releaseAfter: true })).toMatchObject({ status: "done", releasedRuntime: false, runtime: { state: "stopping" } });
    colab.onRest = undefined;
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(ocx.logs.match(/did not confirm/g)).toHaveLength(1);
  });

  test("on request ends its jobs, also when agents have no access", async () => {
    colab.onExecute = call => stream("", "stay", call.signal);
    const job = await ocx.job("run");
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    expect(await ocx.call("DELETE", `/api/colab/runtimes/${job.runtime!.id}`)).toEqual({ status: 200, body: { ok: true, stopped: true } });
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: true });
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", runtime: null, failure: { code: "runtime_not_found" } });
    // The deletion stops the code, so no cancellation is sent.
    expect(colab.cancelled).toEqual([]);
  });

  test("a runtime that Google ended is noticed by the next call and by the status", async () => {
    const [first, second] = [await ocx.ready(), await ocx.ready()];
    colab.runtimes.clear();
    expect(await ocx.job("run", { runtime: first })).toMatchObject({ status: "failed", runtime: null, failure: { code: "runtime_not_found", message: expect.stringContaining("has stopped") } });
    await colab.clock.advance(SECOND);
    expect((await status()).runtimes).toEqual([]);
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(await ocx.call("DELETE", `/api/colab/runtimes/${second}`)).toMatchObject({ status: 404, body: { code: "runtime_not_found" } });
  });

  test("a stopping proxy does it too, and says no to new work", async () => {
    resetOptionalShutdownHooksForTests();
    setColabServiceForTests(undefined);
    const { runtimes } = colabService();
    const runtime = await runtimes.start({}, 30);
    await runtime.ready;
    expect(await runOptionalShutdownHooks({ deadlineMs: Date.now() + 2_000 })).toBe(true);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(runtimes.start({}, 30)).rejects.toMatchObject({ code: "shutting_down" });
    resetOptionalShutdownHooksForTests();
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
      for (let tries = 0; ocx.ledger.runtimes.length > 0 && tries < 400; tries += 1) await Bun.sleep(5);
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

describe("what the user decides", () => {
  test("limits are off at first, hold when set, and can be removed", async () => {
    expect((await status()).limits).toEqual({});
    expect(await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimes: 1, maxRuntimeMinutes: 90 } }))
      .toEqual({ status: 200, body: { ok: true, agentAccess: true, limits: { maxRuntimes: 1, maxRuntimeMinutes: 90 } } });
    colab.onExecute = call => call.code === "slow" ? stream("", "stay", call.signal) : undefined;
    const slow = await ocx.job("run", { code: "slow" });
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-b", code: "1" })).toMatchObject({ status: 409, body: { code: "limit_reached", error: expect.stringContaining("at most 1 Colab runtime ") } });
    await colab.clock.advance(91 * MINUTE);
    expect(await ocx.follow(slow.jobId)).toMatchObject({ status: "failed", failure: { code: "limit_reached", message: expect.stringContaining("90 minutes") } });
    expect(colab.runtimes.size).toBe(0);
    expect((await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimes: null } })).body).toMatchObject({ limits: { maxRuntimeMinutes: 90 } });
    for (const bad of [null, { agentAccess: "no" }, { limits: { maxRuntimes: 0 } }, { limits: { other: 1 } }, { client: {} }]) {
      expect(await ocx.call("PUT", "/api/colab/settings", bad)).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    }
    expect(readColabState()).toMatchObject({ client: expect.anything(), agentAccess: true, limits: { maxRuntimeMinutes: 90 } });
  });

  test("without agent access nothing starts and nothing is read", async () => {
    const id = await ocx.ready();
    const { jobId } = await ocx.job("run");
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    colab.requests.length = 0;
    for (const [method, path, body] of [
      ["POST", "/api/colab/run", { client: "client-a", code: "1" }], ["POST", "/api/colab/runtimes", {}], ["POST", `/api/colab/jobs/${jobId}`, {}],
      ["PUT", `/api/colab/runtimes/${id}/files?path=a&part=1&last=1`, {}], ["GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=1`, undefined],
    ] as const) {
      expect(await ocx.call(method, path, body)).toMatchObject({ status: 403, body: { code: "agent_access_off" } });
    }
    expect(colab.requests).toEqual([]);
  });
});

describe("the end of the sign-in", () => {
  test("gives every runtime back first, while a job runs and one is starting", async () => {
    colab.onExecute = call => stream("", "stay", call.signal);
    const job = await ocx.job("run");
    colab.onCreate = id => { colab.addRuntime(id); return new Promise(() => {}); };
    const start = await ocx.job("runtimes", { accelerator: "T4" });
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toEqual({ status: 200, body: { success: true } });
    expect(getCredential("google-colab")).toBeNull();
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    for (const { jobId } of [job, start]) expect(await ocx.follow(jobId)).toMatchObject({ status: "failed", failure: { code: "not_signed_in", message: expect.stringContaining("sign-in ended") } });
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1" })).toMatchObject({ status: 409, body: { code: "not_signed_in" } });
  });

  test("names what Google did not confirm, and cleans it up after the same account signs in again", async () => {
    const id = await ocx.ready();
    colab.onRest = method => method === "DELETE" ? new Response(MARKER, { status: 503 }) : undefined;
    const signedOut = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    // Nothing starts while the sign-out is under way.
    await settle();
    expect(await ocx.call("POST", "/api/colab/runtimes", {})).toMatchObject({ status: 409, body: { code: "not_signed_in" } });
    await colab.clock.advance(20 * SECOND);
    expect(await signedOut).toMatchObject({ status: 200, body: { success: true, warning: expect.stringContaining(id) } });
    expect(getCredential("google-colab")).toBeNull();
    expect(await status()).toMatchObject({ signIn: { state: "signed_out" }, runtimes: [{ id, state: "stopping" }] });
    colab.onRest = undefined;
    await ocx.google.signIn();
    await status();
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("ocx logout gives back the runtimes of a proxy as well", async () => {
    const id = await ocx.ready();
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await handleLogoutCommand(["google-colab"])).toBe(0);
    expect(ocx.logs).toContain(`Logged out of google-colab.\nGoogle did not confirm that ${id} stopped.`);
    colab.onRest = undefined;
    // Signing in to the same account again is the next chance.
    ocx.restart();
    await ocx.google.signIn();
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    await colab.clock.advance(20 * SECOND);
    expect(proxy.runtimes.views()).toEqual([]);
  });

  test("another account takes over only after the old token gave the runtimes back", async () => {
    const id = await ocx.ready();
    // The same account keeps its runtimes.
    await ocx.google.signIn();
    expect([...colab.runtimes.keys()]).toEqual([id]);
    ocx.google.token = () => tokenAnswer("two");
    ocx.google.calls.length = 0;
    await ocx.google.signIn();
    expect(ocx.google.calls.filter(call => call.method === "DELETE").map(call => call.authorization)).toEqual(["Bearer FAKE-ACCESS-one-MARKER"]);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("a runtime of an earlier account is never asked about with the token of the new one", async () => {
    const id = await ocx.ready();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    ocx.google.token = () => tokenAnswer("two");
    await ocx.google.signIn();
    colab.onRest = undefined;
    ocx.google.calls.length = 0;
    expect((await status()).runtimes).toEqual([]);
    await colab.clock.advance(10 * MINUTE);
    expect(ocx.google.calls.filter(call => call.url.includes(id))).toEqual([]);
    // Google would answer "no such runtime", and the row would be gone.
    expect(ocx.ledger.runtimes).toHaveLength(1);
    await colab.clock.advance(8 * 24 * 60 * MINUTE);
    await ocx.ready();
    await colab.clock.advance(MINUTE);
    expect(ocx.ledger.runtimes.map(row => row.id)).not.toContain(id);
  });
});
