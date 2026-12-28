/** Runtimes: how one is created, who looks after it, and that none is left behind. All on a fake clock. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as store from "../../src/oauth/store";
import * as ledger from "../../src/colab/ledger";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ColabStatus } from "../../src/colab/status";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { ColabSettingsError, getColabStatePath, readColabState, updateColabSettings } from "../../src/colab/state";
import { changeLedger } from "../../src/colab/ledger";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { getAccountSet, getCredential, saveAccountCredential } from "../../src/oauth/store";
import { runOptionalShutdownHooks, resetOptionalShutdownHooksForTests } from "../../src/lib/optional-shutdown-hooks";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import type { OcxConfig } from "../../src/types";
import { currentColabAccount } from "../../src/colab/google-api";
import { cleanUpColabRuntimes, colabService, setColabServiceForTests } from "../../src/colab/service";
import { creationRefusal, settle, ColabHarness, MINUTE, type FakeColab } from "../helpers/google-colab-server";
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

describe("creating a runtime", () => {
  test("malformed or duplicate retired rows cannot be overwritten", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const saved = readFileSync(path, "utf8");
    const data = JSON.parse(saved);
    try {
      for (const unconfirmed of [null, [false], [{ ...data.runtimes[0], stopWanted: true, retired: true }]]) {
        const malformed = JSON.stringify({ ...data, unconfirmed });
        writeFileSync(path, malformed);
        await expect(changeLedger(() => [])).rejects.toMatchObject({ code: "ledger_damaged" });
        expect(readFileSync(path, "utf8")).toBe(malformed);
      }
    } finally { writeFileSync(path, saved); }
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
  });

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
    for (const part of ["no such machine is free", "too many runtimes", "many were started within a short time", "units are used up"]) expect(job.failure!.message).toContain(part);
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
      : (polls += 1) < 30 ? Response.json({ name: path }) : polls < 33 ? googleError(429, { status: "RESOURCE_EXHAUSTED" }) : Response.json({ name: path, done: true });
    const slow = await ocx.job("runtimes");
    await colab.clock.advance(6 * MINUTE);
    expect(await ocx.follow(slow.jobId)).toMatchObject({ status: "done" });
    expect(deletions()).toEqual([]);
  });

  test("a creation that ended at the limit made nothing, and is given up as soon as one that was refused", async () => {
    colab.onCreate = () => Response.json({ name: "operations/create-1" });
    colab.onRest = (_method, path) => path === "operations/create-1" ? failedOperation({ code: 8 }) : undefined;
    const job = await ocx.job("runtimes");
    await colab.clock.advance(3 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "quota" } });
    // The pause grows although Google accepts every request at first.
    expect(colab.creations.length).toBeLessThan(10);
    expect([deletions(), ocx.ledger.runtimes]).toEqual([[], []]);
  });

  test("one that Google never finishes is given up, and deleted should it appear after all", async () => {
    neverFinished();
    const job = await ocx.job("runtimes");
    await colab.clock.advance(14 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", phase: "starting_runtime" });
    await colab.clock.advance(2 * MINUTE);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", failure: { code: "unavailable", message: expect.stringContaining("within 15 minutes") } });
    const polls = colab.requests.filter(request => request.includes("operations/")).length;
    expect(polls).toBeLessThan(70);
    colab.addRuntime(job.runtime!.id);
    await colab.clock.advance(MINUTE);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    await colab.clock.advance(60 * MINUTE);
    expect(colab.requests.filter(request => request.includes("operations/")).length).toBe(polls);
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
  });

  test("cancelling the start gives the runtime back as soon as Google has made it", async () => {
    colab.onCreate = () => Response.json({ name: "operations/slow" });
    colab.onRest = (_method, path) => path.startsWith("operations/") ? Response.json({ name: path }) : undefined;
    const job = await ocx.job("run");
    expect(await ocx.follow(job.jobId, { action: "cancel", waitMs: 1_000 })).toMatchObject({ status: "cancelled", runtime: { state: "stopping" } });
    colab.addRuntime(job.runtime!.id);
    await colab.clock.advance(20 * SECOND);
    expect([ocx.ledger.runtimes, [...colab.runtimes]]).toEqual([[], []]);
    expect(colab.started).toEqual([]);
  });
});

describe("choosing a runtime", () => {
  test("an idle one that fits is used again, a busy one only when it is named", async () => {
    colab.python = code => code === "slow" ? endless() : {};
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

  const put = (id: string, client: string, part = 1, last = 1) =>
    ocx.raw("PUT", `/api/colab/runtimes/${id}/files?path=data&part=${part}&last=${last}&upload=one&client=${client}`, { bytes: Buffer.from("x") });

  test("a run that ends its runtime takes none that somebody else uses", async () => {
    const kept = await ocx.ready({ client: "client-a", accelerator: "T4", idleMinutes: 720 });
    expect((await put(kept, "client-a", 1, 0)).status).toBe(200);
    expect(await ocx.job("run", { client: "client-b", releaseAfter: true })).toMatchObject({ status: "done", releasedRuntime: true });
    expect([...colab.runtimes.keys()]).toEqual([kept]);
    expect((await put(kept, "client-a", 2, 1)).status).toBe(200);
    // Code that ends nothing may share it. From then on client-a's one-off code goes elsewhere too.
    expect((await ocx.job("run", { client: "client-b" })).runtime!.id).toBe(kept);
    expect(await ocx.job("run", { client: "client-a", releaseAfter: true })).toMatchObject({ status: "done", releasedRuntime: true });
    expect([...colab.runtimes.keys()]).toEqual([kept]);
    expect((await status()).runtimes).toEqual([expect.objectContaining({ id: kept, idleMinutes: 720 })]);
    // One that somebody started without saying who is somebody else's.
    await ocx.call("DELETE", `/api/colab/runtimes/${kept}`);
    const unknown = await ocx.ready();
    await ocx.job("run", { releaseAfter: true });
    expect([...colab.runtimes.keys()]).toEqual([unknown]);
  });

  test("a runtime that others began to use while a one-off run went on is left to its idle time", async () => {
    let finish = (): void => {};
    colab.python = code => code === "one-off" ? new Promise(resolve => { finish = resolve; }) : {};
    const oneOff = async (body: Record<string, unknown> = {}) => {
      const job = await ocx.job("run", { client: "client-a", code: "one-off", releaseAfter: true, ...body });
      const id = job.runtime!.id;
      expect((await put(id, "client-b", 1, 0)).status).toBe(200);
      finish();
      await settle();
      return { id, end: await ocx.follow(job.jobId) };
    };
    const { id, end } = await oneOff();
    expect(end).toMatchObject({ status: "done", releasedRuntime: false, keptRuntime: true, runtime: { id, state: "ready" } });
    expect((await put(id, "client-b", 2, 1)).status).toBe(200);
    expect(await ocx.job("run", { client: "client-b", runtime: id })).toMatchObject({ status: "done" });
    await colab.clock.advance(31 * MINUTE);
    expect(colab.runtimes.size).toBe(0);

    // The wish to end it also gives way when it waited for another job of the same client.
    const first = await ocx.job("run", { client: "client-a", code: "one-off", releaseAfter: true });
    const shared = first.runtime!.id;
    const finishFirst = finish;
    const second = await ocx.job("run", { client: "client-a", code: "one-off", session: "beside", runtime: shared });
    finishFirst();
    await settle();
    expect(await ocx.follow(first.jobId)).toMatchObject({ releasedRuntime: false, runtime: { id: shared } });
    await put(shared, "client-b");
    finish();
    await settle();
    expect(await ocx.follow(second.jobId)).toMatchObject({ status: "done", runtime: { id: shared, state: "ready" } });

    // One that is gone by then was not kept.
    const last = await ocx.job("run", { client: "client-a", code: "one-off", releaseAfter: true, accelerator: "T4" });
    await put(last.runtime!.id, "client-b");
    await ocx.call("DELETE", `/api/colab/runtimes/${last.runtime!.id}`);
    expect(await ocx.follow(last.jobId)).toEqual(expect.not.objectContaining({ keptRuntime: true }));

    // Naming the runtime says that this very one shall go.
    expect((await oneOff({ runtime: shared })).end).toMatchObject({ status: "done", releasedRuntime: true, runtime: null });
  });

  test("the idle time is set as asked, except that of a runtime others use too and that was not named", async () => {
    const idle = async (body: Record<string, unknown>) => (await ocx.job("run", { client: "client-a", ...body })).runtime;
    const id = await ocx.ready({ client: "client-a", accelerator: "T4", idleMinutes: 720 });
    expect(await idle({ idleMinutes: 5 })).toMatchObject({ id, idleMinutes: 5 });
    await put(id, "client-a");
    // Somebody else's code moves nobody's own code away from the prepared runtime.
    expect((await ocx.job("run", { client: "client-b" })).runtime!.id).toBe(id);
    expect(await idle({ idleMinutes: 60 })).toMatchObject({ id, idleMinutes: 60 });
    expect(await idle({ idleMinutes: 5 })).toMatchObject({ id, idleMinutes: 60 });
    expect(await idle({ idleMinutes: 5, runtime: id })).toMatchObject({ id, idleMinutes: 5 });
    expect(await idle({ idleMinutes: 5, accelerator: "CPU" })).toMatchObject({ accelerator: null, idleMinutes: 5 });
    expect(colab.creations).toHaveLength(2);
  });

  test("code goes to the runtime its client prepared last, else to that of its last run", async () => {
    const where = async (body: Record<string, unknown> = {}) => (await ocx.job("run", body)).runtime!.id;
    const cpu = await where();
    const gpu = await ocx.ready({ client: "client-a", accelerator: "T4" });
    expect(await where()).toBe(gpu);
    // Another client's use changes nothing, and neither does reading a result.
    expect(await where({ client: "client-b", runtime: cpu })).toBe(cpu);
    colab.runtimes.get(cpu)!.files.set("/content/a", Buffer.from("a"));
    expect((await ocx.raw("GET", `/api/colab/runtimes/${cpu}/files?path=a&offset=0&length=9&client=client-a`)).status).toBe(200);
    expect(await where()).toBe(gpu);
    expect((await ocx.raw("PUT", `/api/colab/runtimes/${cpu}/files?path=b&part=1&last=1&client=client-a`, { bytes: Buffer.from("b") })).status).toBe(200);
    expect(await where()).toBe(cpu);
    // A session with a name is found again wherever it is.
    expect(await where({ runtime: gpu, session: "data" })).toBe(gpu);
    expect(await where({ runtime: cpu })).toBe(cpu);
    expect(await where({ session: "data" })).toBe(gpu);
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
  test.each(["upload", "download"] as const)("a live %s suspends the idle deadline until completion", async kind => {
    const id = await ocx.ready({ idleMinutes: 1 });
    await ocx.service.runtimes.transfer(id, { client: null, kind }, async () => {
      await colab.clock.advance(2 * MINUTE);
      expect((await status()).runtimes[0]).toMatchObject({ id, idleReleaseAt: null });
      expect(deletions()).toHaveLength(0);
    });
    const [view] = (await status()).runtimes;
    expect(Date.parse(view!.idleReleaseAt!) - colab.clock.now()).toBe(MINUTE);
  });

  test("happens after the idle time, counted from the end of the last job or call", async () => {
    let finish = (): void => {};
    colab.python = () => new Promise(resolve => { finish = resolve; });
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
    colab.python = code => code === "long" ? new Promise(resolve => { finish = resolve; }) : {};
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
    colab.python = endless;
    const job = await ocx.job("run");
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    expect(await ocx.call("DELETE", `/api/colab/runtimes/${job.runtime!.id}`)).toEqual({ status: 200, body: { ok: true, stopped: true } });
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: true });
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "failed", runtime: null, failure: { code: "runtime_not_found" } });
    // The deletion stops the code, so nothing else is sent.
    expect(colab.fileRequests.filter(request => request.url.endsWith("/interrupt"))).toEqual([]);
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

  test("runtime duration is bounded if settings break before the first maintenance pass", async () => {
    expect((await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimeMinutes: 1 } })).status).toBe(200);
    const id = await ocx.ready({ idleMinutes: 720 });
    writeFileSync(getColabStatePath(), "{");
    await colab.clock.advance(2 * MINUTE);
    expect(deletions()).toEqual([`DELETE runtimes/${id}`]);
    expect(colab.runtimes.size).toBe(0);
    expect(ocx.ledger.runtimes).toEqual([]);
  });

  test("goes on while colab.json is damaged, with the limits as they were", async () => {
    await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimeMinutes: 60 } });
    const idle = await ocx.ready({ idleMinutes: 5 });
    const kept = await ocx.ready({ idleMinutes: 720 });
    await colab.clock.advance(MINUTE);
    writeFileSync(getColabStatePath(), "{\"version\": 1,}");
    // The user can see and stop them all the same.
    expect(await status()).toMatchObject({ problem: { code: "settings_damaged" }, runtimes: [{ id: idle }, { id: kept }] });
    await colab.clock.advance(6 * MINUTE);
    expect([...colab.runtimes.keys()]).toEqual([kept]);
    await colab.clock.advance(60 * MINUTE);
    expect(colab.runtimes.size).toBe(0);
    expect(ocx.logs.match(/colab\.json/g)).toHaveLength(1);
  });

  test.each([
    ["damaged", () => writeFileSync(getColabStatePath(), "{\"version\": 1,}")],
    ["moved away, as the advice for a damaged one says", () => rmSync(join(ocx.google.home, "colab.json"))],
  ])("goes on when a sign-in has to be renewed while colab.json is %s", async (_name, damage) => {
    const [idle, stopped] = [await ocx.ready({ accelerator: "T4" }), await ocx.ready({ idleMinutes: 720 })];
    damage();
    const active = getAccountSet("google-colab")!.activeAccountId;
    await saveAccountCredential("google-colab", active, { ...getCredential("google-colab")!, expires: Date.now() - 1 });
    await colab.clock.advance(31 * MINUTE);
    expect(deletions()).toEqual([`DELETE runtimes/${idle}`]);
    expect(await ocx.call("DELETE", `/api/colab/runtimes/${stopped}`)).toMatchObject({ status: 200 });
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("a safe integer outside the Date range is a damaged ledger, not a projection error", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const saved = readFileSync(path, "utf8");
    const ledger = JSON.parse(saved);
    ledger.runtimes[0].createdAt = Number.MAX_SAFE_INTEGER;
    writeFileSync(path, JSON.stringify(ledger));
    expect(await status()).toMatchObject({ problem: { code: "ledger_damaged" }, runtimes: [{ id }] });
    writeFileSync(path, saved);
    expect((await status()).runtimes[0]?.id).toBe(id);
  });

  test("goes on while the ledger is damaged", async () => {
    const [idle, stopped] = [await ocx.ready({ idleMinutes: 5 }), await ocx.ready()];
    writeFileSync(colabLedgerPath(), "{");
    expect(await status()).toMatchObject({ problem: { code: "ledger_damaged" }, runtimes: [{ id: idle }, { id: stopped }] });
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${stopped}`)).status).toBe(200);
    // Whether there is one of this name nobody can say.
    expect(await ocx.call("DELETE", "/api/colab/runtimes/ocx-0123456789ab")).toMatchObject({ status: 409, body: { code: "ledger_damaged" } });
    await colab.clock.advance(6 * MINUTE);
    expect(colab.runtimes.size).toBe(0);
    expect(ocx.logs.match(/colab-runtimes\.json/g)).toHaveLength(1);
    rmSync(colabLedgerPath(ocx.google.home));
  });

  test.each(["maintenance", "cancellation"])("lost ledger and a late create after %s retain cleanup ownership", async entry => {
    neverFinished();
    const { runtimes } = ocx.service;
    const pending = await runtimes.start({}, 30);
    await settle();
    expect(colab.creations).toHaveLength(1);
    rmSync(colabLedgerPath());
    if (entry === "cancellation") {
      expect(await runtimes.jobEnded(pending, "waiting", "always")).toBe(false);
    } else {
      await colab.clock.advance(15 * SECOND);
    }
    expect(runtimes.view(pending)).toMatchObject({ state: "stopping" });
    expect(ocx.ledger.runtimes).toEqual([expect.objectContaining({ id: pending.id, confirmed: false, stopWanted: true })]);
    colab.addRuntime(pending.id);
    await colab.clock.advance(15 * SECOND);
    expect(colab.creations).toHaveLength(1);
    expect(deletions()).toHaveLength(2);
    expect([runtimes.view(pending), colab.runtimes.size, ocx.ledger.runtimes]).toEqual([null, 0, []]);
  });

  test("an absent create without its ledger settles at twenty minutes", async () => {
    neverFinished();
    const { runtimes } = ocx.service;
    const pending = await runtimes.start({}, 30);
    await settle();
    rmSync(colabLedgerPath());
    await colab.clock.advance(20 * MINUTE - SECOND);
    expect(runtimes.view(pending)).toMatchObject({ state: "stopping" });
    await colab.clock.advance(SECOND);
    expect([runtimes.view(pending), ocx.ledger.runtimes]).toEqual([null, []]);
  });

  test("cleanup cannot erase a replacement row arriving during a delete", async () => {
    const id = await ocx.ready();
    const answer = Promise.withResolvers<Response>();
    const entered = Promise.withResolvers<void>();
    colab.onRest = method => { if (method === "DELETE") { entered.resolve(); return answer.promise; } };
    const stop = ocx.call("DELETE", `/api/colab/runtimes/${id}`);
    try {
      await entered.promise;
      await changeLedger(rows => rows.map(row => ({ ...row, owner: { pid: 2 } })));
    } finally { answer.resolve(new Response(null, { status: 204 })); }
    await stop;
    expect(ocx.ledger.runtimes).toEqual([expect.objectContaining({ id, owner: { pid: 2 } })]);
    expect(deletions()).toHaveLength(1);
    colab.onRest = undefined;
  });

  test("a missing ledger does not free an owned slot before maintenance", async () => {
    const id = await ocx.ready();
    const { runtimes } = ocx.service;
    updateColabSettings({ limits: { maxRuntimes: 1 } });
    rmSync(colabLedgerPath());
    await expect(runtimes.start({}, 30)).rejects.toMatchObject({ code: "limit_reached" });
    expect(colab.creations).toHaveLength(1);
    await runtimes.lookOnce();
    expect(ocx.ledger.runtimes.map(row => row.id)).toEqual([id]);
    updateColabSettings({ limits: { maxRuntimes: 2 } });
    await ocx.ready();
    expect(colab.creations).toHaveLength(2);
    await expect(runtimes.start({}, 30)).rejects.toMatchObject({ code: "limit_reached" });
  });

  test("a pending create counts against the cap after ledger loss", async () => {
    updateColabSettings({ limits: { maxRuntimes: 1 } });
    const { runtimes, pending, finish } = await delayedCreation();
    rmSync(colabLedgerPath());
    try {
      await expect(runtimes.start({}, 30)).rejects.toMatchObject({ code: "limit_reached" });
      expect(colab.creations).toHaveLength(1);
    } finally { finish(); }
    await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
  });

  test("a standalone stop reports confirmed deletion and retries only local cleanup", async () => {
    updateColabSettings({ limits: { maxRuntimes: 1 } });
    const id = await ocx.ready();
    const failure = spyOn(ledger, "dropLedgerRow").mockRejectedValue(new ColabSettingsError("ledger_not_saved"));
    try {
      const stop = await ocx.call("DELETE", `/api/colab/runtimes/${id}`);
      expect(stop).toEqual({ status: 200, body: { ok: true, stopped: true, cleanupIncomplete: true } });
      expect(colab.runtimes.has(id)).toBe(false);
      await ocx.service.runtimes.lookOnce();
      expect(await status()).toMatchObject({ cleanupIncomplete: true, localCleanupOnly: true, runtimes: [] });
      await ocx.ready();
      expect(ocx.ledger.runtimes).toHaveLength(2);
    } finally { failure.mockRestore(); }
    await ocx.service.runtimes.lookOnce();
    expect(ocx.ledger.runtimes).toHaveLength(1);
    expect(ocx.ledger.runtimes[0]!.id).not.toBe(id);
    expect((await status()).cleanupIncomplete).toBeUndefined();
    expect(deletions()).toHaveLength(1);
  });

  test("a confirmed retired stop never retries Google or masks a replacement row", async () => {
    const id = await ocx.ready();
    ocx.restart({ ownerGone: () => false });
    await changeLedger(rows => rows.map(row => ({ ...row, stopWanted: true, retired: true })));
    const failure = spyOn(ledger, "dropLedgerRow").mockRejectedValue(new ColabSettingsError("ledger_not_saved"));
    try {
      const stop = await ocx.call("DELETE", `/api/colab/runtimes/${id}`);
      expect(stop).toMatchObject({ status: 200, body: { stopped: true, cleanupIncomplete: true } });
      expect((await status()).retiredRuntimes ?? []).toEqual([]);
      await changeLedger(rows => rows.map(row => ({ ...row, owner: { pid: 42 } })));
    } finally { failure.mockRestore(); }
    await ocx.service.runtimes.lookOnce();
    expect(ledger.readLedger()).toEqual([expect.objectContaining({ id, owner: { pid: 42 } })]);
    expect((await status()).retiredRuntimes).toMatchObject([{ id }]);
    updateColabSettings({ limits: { maxRuntimes: 1 } });
    await expect(ocx.service.runtimes.start({}, 30)).rejects.toMatchObject({ code: "limit_reached" });
    expect(deletions()).toHaveLength(1);
  });

  test("a runtime whose row went with a damaged ledger gets it back while it runs", async () => {
    const id = await ocx.ready({ idleMinutes: 5 });
    rmSync(colabLedgerPath(ocx.google.home));
    await colab.clock.advance(20 * SECOND);
    expect(ocx.ledger.runtimes).toEqual([expect.objectContaining({ id, confirmed: true })]);
    await colab.clock.advance(6 * MINUTE);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test.each([false, true])("a lost ledger during creation still requires cleanup, reauthenticated=%s", async reauth => {
    const { pending, finish } = await delayedCreation();
    const before = getAccountSet("google-colab")!.accounts[0]!;
    if (reauth) {
      await ocx.google.signIn();
      const after = getAccountSet("google-colab")!.accounts[0]!;
      expect(after.loginId).not.toBe(before.loginId);
      expect(after.loginOnlyRegistrationId).toBe(before.loginOnlyRegistrationId);
    }
    rmSync(colabLedgerPath());
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 503 }) : undefined;
    finish();
    await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    await settle();
    expect(deletions()).toHaveLength(1);
    expect(ocx.ledger.runtimes).toEqual([]);
    colab.onRest = undefined;
    await colab.clock.advance(MINUTE);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("a deletion that Google refuses is tried less and less often, and not for ever", async () => {
    const id = await ocx.ready({ idleMinutes: 1 });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    await colab.clock.advance(3 * 60 * MINUTE);
    const before = deletions().length;
    expect(before).toBeGreaterThan(20);
    expect(before).toBeLessThan(70);
    // The user's own attempt is made at once.
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(403);
    expect(deletions()).toHaveLength(before + 1);
    await colab.clock.jump(6 * 24 * 60 * MINUTE);
    expect((await status()).runtimes).toEqual([expect.objectContaining({ id, state: "stopping" })]);
    // After a week the stop retires from automatic retries but remains unconfirmed.
    await colab.clock.jump(24 * 60 * MINUTE);
    expect([(await status()).runtimes, ocx.ledger.runtimes]).toEqual([[], []]);
    expect((await status()).cleanupIncomplete).toBe(true);
    const all = deletions().length;
    await colab.clock.advance(60 * MINUTE);
    expect(deletions()).toHaveLength(all);
    expect(await status()).toMatchObject({ runtimes: [], retiredRuntimes: [{ id, sessions: [] }] });
    expect(await (await ocx.raw("GET", "/api/colab")).text()).not.toContain(id);
    expect((await ocx.raw("DELETE", `/api/colab/agent/runtimes/${id}`)).status).toBe(404);
    expect(deletions()).toHaveLength(all);
    updateColabSettings({ limits: { maxRuntimes: 1 } });
    await expect(ocx.service.runtimes.start({}, 30)).rejects.toMatchObject({ code: "limit_reached" });
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).retiredRuntimes ?? []).toEqual([]);
    expect(await ocx.ready()).not.toBe(id);
  });

  test("a new sign-in ends the pause after refused deletions, also one through another process", async () => {
    await ocx.ready({ idleMinutes: 1 });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    await colab.clock.advance(2 * 60 * MINUTE);
    colab.onRest = undefined;
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    await ocx.google.signIn();
    expect(colab.runtimes.size).toBe(1);
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, proxy.runtimes.views()]).toEqual([0, []]);
  });

  test("a stopping proxy asks again as long as it has time, and names what is left", async () => {
    neverFinished();
    const { runtimes } = ocx.service;
    const { id } = await runtimes.start({}, 30);
    const over = runtimes.shutdown(Date.now() + 7_000);
    await settle();
    expect(deletions()).toHaveLength(1);
    colab.addRuntime(id);
    await colab.clock.advance(2 * SECOND);
    await over;
    expect([colab.runtimes.size, ocx.ledger.runtimes, ocx.logs]).toEqual([0, [], ""]);

    ocx.restart();
    colab.onCreate = undefined;
    let refusals = 0;
    colab.onRest = method => method === "DELETE" && (refusals += 1) < 3 ? new Response(null, { status: 503 }) : undefined;
    await ocx.ready();
    const second = ocx.service.runtimes.shutdown(Date.now() + 7_000);
    await colab.clock.advance(5 * SECOND);
    await second;
    expect([colab.runtimes.size, refusals]).toEqual([0, 3]);

    ocx.restart();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 503 }) : undefined;
    const left = await ocx.ready();
    const third = ocx.service.runtimes.shutdown(Date.now() + 7_000);
    await colab.clock.advance(8 * SECOND);
    await third;
    expect(ocx.logs).toContain(left);
  });

  test.each(["pending", "confirmed", "replaced"])("shutdown after admission never submits a create and preserves unrelated rows (%s)", async mode => {
    const { runtimes } = ocx.service;
    const admit = store.withLoginOnlyAdmission;
    const gate = spyOn(store, "withLoginOnlyAdmission").mockImplementationOnce(async (provider, register) => {
      await admit(provider, register);
      expect(ocx.ledger.runtimes).toHaveLength(1);
      await runtimes.shutdown(Date.now() + 2_000);
      if (mode !== "pending") await changeLedger(rows => rows.map(row =>
        mode === "confirmed" ? { ...row, confirmed: true } : { ...row, createdAt: row.createdAt + 1 }));
    });
    try {
      await expect(runtimes.start({}, 30)).rejects.toMatchObject({ code: "shutting_down" });
      expect(gate).toHaveBeenCalledTimes(1);
      expect([colab.creations, deletions()]).toEqual([[], []]);
      expect(ocx.ledger.runtimes).toHaveLength(mode === "pending" ? 0 : 1);
    } finally {
      gate.mockRestore();
    }
  });

  test("a failed first cleanup keeps a completed sign-in and retries without logging error text", async () => {
    const { runtimes } = ocx.service;
    const cleanup = spyOn(runtimes, "lookOnce").mockRejectedValueOnce(new Error(MARKER));
    try {
      await ocx.google.signInAs("other");
      expect(getAccountSet("google-colab")?.accounts).toHaveLength(2);
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(ocx.logs).toContain("Looking after the runtimes failed");
      expect(ocx.logs).not.toContain(MARKER);
      await colab.clock.advance(20 * SECOND);
      expect(cleanup).toHaveBeenCalledTimes(2);
    } finally {
      cleanup.mockRestore();
    }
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

describe("what the user decides", () => {
  test("limits are off at first, hold when set, and can be removed", async () => {
    expect((await status()).limits).toEqual({});
    expect(await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimes: 1, maxRuntimeMinutes: 90 } }))
      .toEqual({ status: 200, body: { ok: true, agentAccess: true, limits: { maxRuntimes: 1, maxRuntimeMinutes: 90 } } });
    colab.python = code => code === "slow" ? endless() : {};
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

  test("damaged settings allow cancellation without exposing a finished traceback", async () => {
    colab.python = () => ({ executionError: { name: "NameError", value: "private value", traceback: ["private line"] } });
    const done = await ocx.job("run");
    expect(done.executionError?.message).toBe("private value");
    writeFileSync(getColabStatePath(), "{");
    expect(await ocx.follow(done.jobId, { action: "cancel" })).toEqual({
      jobId: done.jobId, kind: "run", status: "done", client: null, runtime: null, elapsedMs: expect.any(Number), outputWithheld: true,
    });
  });

  test("the agent can stop an active-account runtime even after access is disabled", async () => {
    const id = await ocx.ready();
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    expect(await ocx.call("DELETE", `/api/colab/agent/runtimes/${id}`)).toEqual({ status: 200, body: { ok: true, stopped: true } });
    expect(deletions()).toEqual([`DELETE runtimes/${id}`]);
    expect(ocx.ledger.runtimes).toEqual([]);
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
    colab.python = endless;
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
    expect(await signedOut).toMatchObject({ status: 200, body: { success: true, cleanupIncomplete: true, warning: expect.stringContaining(id) } });
    expect(getCredential("google-colab")).toBeNull();
    expect(await status()).toMatchObject({ signIn: { state: "signed_out" }, cleanupIncomplete: true, runtimes: [{ id, state: "stopping" }] });
    colab.onRest = undefined;
    await ocx.google.signIn();
    await status();
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(await status()).not.toHaveProperty("cleanupIncomplete");
  });

  test("ocx logout gives back the runtimes of a proxy as well", async () => {
    const id = await ocx.ready();
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await handleLogoutCommand(["google-colab"], noProxy)).toBe(6);
    expect(ocx.logs).toContain(`Logged out of google-colab.\nGoogle did not confirm that ${id} stopped.`);
    colab.onRest = undefined;
    // Signing in to the same account again is the next chance.
    ocx.restart();
    await ocx.google.signIn();
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    await colab.clock.advance(20 * SECOND);
    expect(proxy.runtimes.views()).toEqual([]);
  });

  test("ocx logout lets the running proxy do it", async () => {
    const id = await ocx.ready();
    const requests: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
      // Simulate the authorized user. The CLI account suite exercises the actual bound logout proof.
      return ocx.raw(init.method!, new URL(url).pathname + new URL(url).search, { principal: "gui-session" });
    }) as unknown as typeof fetch;
    const deps = { baseUrl: "http://127.0.0.1:1", fetchImpl, agentDriven: () => false };
    expect(await handleLogoutCommand(["google-colab"], deps)).toBe(6);
    expect(requests).toEqual(["POST /api/oauth/logout"]);
    expect(getCredential("google-colab")).toBeNull();
    expect(ocx.logs).toContain(`Logged out of google-colab.\nGoogle did not confirm that ${id} stopped.`);
    // Without an account there is nothing to ask for.
    expect(await handleLogoutCommand(["google-colab"], deps)).toBe(4);
    expect(requests).toHaveLength(1);
  });

  test("a second proxy cannot admit a runtime while logout releases the first one", async () => {
    await ocx.ready();
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") { entered.resolve(); await release.promise; }
      return answer(url, init);
    };
    const logout = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    try {
      await entered.promise;
      await expect(proxy.runtimes.start({}, 30)).rejects.toMatchObject({ code: "settings_busy" });
    } finally {
      release.resolve();
      expect((await logout).status).toBe(200);
    }
    expect(colab.creations).toHaveLength(1);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(getCredential("google-colab")).toBeNull();
  });

  test("a create retry in another proxy stays stopped throughout logout", async () => {
    colab.onCreate = (_id, attempt) => attempt === 1 ? googleError(429, { status: "RESOURCE_EXHAUSTED" }) : undefined;
    const proxy = ocx.service;
    const pending = await proxy.runtimes.start({}, 30);
    await settle();
    expect(colab.creations).toHaveLength(1);
    ocx.restart({ ownerGone: () => false });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") { entered.resolve(); await release.promise; }
      return answer(url, init);
    };
    const logout = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    try {
      await entered.promise;
      // The first retry is due after six seconds. The logout deadline is fifteen.
      await colab.clock.advance(9 * SECOND);
      expect(colab.creations).toHaveLength(1);
      await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    } finally {
      release.resolve();
      await colab.clock.advance(20 * SECOND);
      expect((await logout).status).toBe(200);
    }
    expect(ocx.ledger.runtimes).toEqual([]);
  });

  test("a delayed create acknowledgement cannot restore a row another proxy removed at logout", async () => {
    const { runtimes, pending, finish } = await delayedCreation();
    ocx.restart({ ownerGone: () => false });
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toEqual({ status: 200, body: { success: true } });
    expect([getCredential("google-colab"), colab.runtimes.size, ocx.ledger.runtimes]).toEqual([null, 0, []]);
    finish();
    await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    expect(runtimes.view(pending)).toBeNull();
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(deletions()).toHaveLength(1);
  });

  test("a pause during hardware lookup blocks reservation and submission", async () => {
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (String(url).includes("runtimespecs")) updateColabSettings({ agentAccess: false });
      return response;
    };
    try {
      await expect(ocx.service.runtimes.start({}, 30)).rejects.toMatchObject({ code: "agent_access_off" });
      expect([colab.creations, deletions(), ocx.ledger.runtimes]).toEqual([[], [], []]);
    } finally { ocx.google.intercept = answer; }
  });

  test.each(["reserved", "refresh", "uncertain"])("a pause before runtime submission preserves earlier uncertainty (%s)", async stage => {
    const admit = store.withLoginOnlyAdmission;
    const gate = spyOn(store, "withLoginOnlyAdmission").mockImplementationOnce(async (provider, register) => {
      await admit(provider, register);
      if (stage === "reserved") updateColabSettings({ agentAccess: false });
    });
    if (stage === "refresh") {
      colab.onCreate = (_id, attempt) => attempt === 1 ? googleError(401, {}) : undefined;
      ocx.google.token = () => { updateColabSettings({ agentAccess: false }); return Promise.resolve(tokenAnswer("one")); };
    }
    if (stage === "uncertain") colab.onCreate = (id, attempt) => {
      if (attempt !== 1) return;
      colab.addRuntime(id);
      throw new Error("lost acknowledgement");
    };
    try {
      const start = await ocx.service.runtimes.start({}, 30);
      await settle();
      if (stage === "uncertain") {
        updateColabSettings({ agentAccess: false });
        await colab.clock.advance(9 * SECOND);
      }
      await expect(start.ready).rejects.toMatchObject({ code: "agent_access_off" });
      expect(colab.creations).toHaveLength(stage === "reserved" ? 0 : 1);
      expect(deletions()).toHaveLength(stage === "uncertain" ? 1 : 0);
      expect(ocx.ledger.runtimes).toEqual([]);
    } finally { gate.mockRestore(); }
  });

  test("a start waiting for specs cannot use a replacement login after sign-out", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (String(url).includes("runtimespecs")) { entered.resolve(); await release.promise; }
      return response;
    };
    const pending = ocx.service.runtimes.start({}, 30);
    try {
      await entered.promise;
      expect((await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).status).toBe(200);
      await ocx.google.signIn();
    } finally { release.resolve(); }
    await expect(pending).rejects.toMatchObject({ code: "account_changed" });
    expect(colab.creations).toHaveLength(0);
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(await ocx.ready()).toMatch(/^ocx-/);
  });

  test("a late ledger row from a legacy writer during removal is named", async () => {
    const proxy = ocx.service;
    const { runtimes } = ocx.restart();
    let late = "";
    const { value, left } = await runtimes.endAccount(currentColabAccount()!, async () => { late = (await proxy.runtimes.start({}, 30)).id; return "gone"; });
    expect([value, left]).toEqual(["gone", [late]]);
  });

  for (const broken of ["before", "after"]) {
    test(`a ledger unreadable only ${broken} credential removal still counts as incomplete cleanup`, async () => {
      const path = colabLedgerPath();
      if (broken === "before") writeFileSync(path, "{");
      try {
        const result = await ocx.service.runtimes.endAccount(currentColabAccount()!, async () => {
          if (broken === "before") rmSync(path);
          else writeFileSync(path, "{");
          return "removed";
        });
        expect(result).toEqual({ value: "removed", left: [], complete: false });
      } finally {
        if (broken === "after") rmSync(path);
      }
    });
  }

  test("with a damaged ledger gives back what this process knows, and says that there may be more", async () => {
    await ocx.ready();
    writeFileSync(colabLedgerPath(), "{");
    const { status: code, body } = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    expect([code, colab.runtimes.size]).toEqual([200, 0]);
    expect(body).toEqual({ success: true, removed: true, cleanupIncomplete: true, warning: expect.stringContaining("could not read its list of Colab runtimes") });
    rmSync(colabLedgerPath(ocx.google.home));
    expect(getCredential("google-colab")).toBeNull();
  });

  async function confirmedStopAfterLogin(markerFails: boolean) {
    const id = await ocx.ready();
    const account = getAccountSet("google-colab")!.activeAccountId;
    const credential = getCredential("google-colab")!;
    const path = colabLedgerPath();
    const answer = ocx.google.intercept!;
    let stopped = false;
    const marker = markerFails ? spyOn(ledger, "changeLedger").mockRejectedValueOnce(new ColabSettingsError("ledger_not_saved")) : undefined;
    const failure = spyOn(ledger, "dropLedgerRow").mockRejectedValue(new ColabSettingsError("ledger_not_saved"));
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (init.method === "DELETE") {
        stopped = !colab.runtimes.has(id);
        await saveAccountCredential("google-colab", account, { ...credential }, { rotateLoginId: true });
      }
      return response;
    };
    try {
      const conflict = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
      expect(stopped).toBe(true);
      expect(deletions()).toHaveLength(1);
      expect(readFileSync(path, "utf8")).toContain(id);
      expect(conflict).toMatchObject({ status: 409, body: {
        code: "login_changed", cleanup: { stopped: 1, unconfirmed: 0, ledgerComplete: false },
      } });
      expect(getCredential("google-colab")).not.toBeNull();
      if (markerFails) expect(ocx.ledger.runtimes[0]).not.toHaveProperty("stopWanted");
      await ocx.service.runtimes.lookOnce();
      expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [] });
    } finally {
      failure.mockRestore();
      marker?.mockRestore();
      ocx.google.intercept = answer;
    }
    await ocx.service.runtimes.lookOnce();
    expect(ocx.ledger.runtimes).toEqual([]);
    expect((await status()).cleanupIncomplete).toBeUndefined();
    await colab.clock.advance(MINUTE + SECOND);
    expect(deletions()).toHaveLength(1);
  }

  test("a confirmed stop with two failed ledger writes is hidden until local cleanup", () => confirmedStopAfterLogin(true));
  test("a confirmed stop survives a failed ledger write during a login conflict", () => confirmedStopAfterLogin(false));

  test("a login conflict reports an unconfirmed stop even if the ledger update failed", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const credential = getCredential("google-colab")!;
    const account = getAccountSet("google-colab")!.activeAccountId;
    const entry = readFileSync(path);
    writeFileSync(path, "{");
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method !== "DELETE") return answer(url, init);
      await saveAccountCredential("google-colab", account, { ...credential }, { rotateLoginId: true });
      return new Response(null, { status: 403 });
    };
    try {
      const conflict = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
      expect(conflict).toMatchObject({ status: 409, body: {
        code: "login_changed", cleanup: { stopped: 0, unconfirmed: 1, ledgerComplete: false },
        error: expect.stringContaining("Manage sessions"),
      } });
      expect(JSON.stringify(conflict)).not.toContain(id);
      expect(getCredential("google-colab")).not.toBeNull();
      expect(colab.runtimes.has(id)).toBe(true);
    } finally {
      writeFileSync(path, entry);
      ocx.google.intercept = answer;
    }
    expect((await status()).cleanupIncomplete).toBe(true);
    ocx.restart();
    expect((await status()).cleanupIncomplete).toBe(true);
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("a surviving unmarked row warns after a failed stop and a fresh registration", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const saved = readFileSync(path, "utf8");
    await ocx.google.signInAs("one");
    expect((await status()).cleanupIncomplete).toBeUndefined();
    writeFileSync(path, "{");
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toMatchObject({
      status: 200, body: { cleanupIncomplete: true },
    });
    ocx.restart();
    expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [] });
    writeFileSync(path, saved);
    await ocx.google.signInAs("one");
    expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [{ id }] });
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("a legacy ledger cannot confirm the registration of a restored runtime", async () => {
    const id = await ocx.ready();
    await changeLedger(rows => rows.map(({ registrationTag: _tag, ...row }) => row));
    ocx.restart();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect((await status()).cleanupIncomplete).toBe(true);
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("retiring an unresolved runtime keeps the warning and an explicit stop target", async () => {
    const id = await ocx.ready();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect((await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).status).toBe(200);
    // Discard the removal response. A new process has only the saved logins and ledger.
    colab.onRest = undefined;
    ocx.restart();
    ocx.google.calls.length = 0;
    expect(await status()).toMatchObject({ signIn: { state: "signed_out" }, cleanupIncomplete: true });
    expect(ocx.google.calls).toHaveLength(0);
    await ocx.google.signInAs("two");
    ocx.google.calls.length = 0;
    const other = await status();
    expect(other).toMatchObject({ cleanupIncomplete: true, runtimes: [], savedAccountRuntimes: [] });
    expect(JSON.stringify(other)).not.toContain(id);
    await colab.clock.advance(10 * MINUTE);
    expect(ocx.google.calls.filter(call => call.url.includes(id))).toEqual([]);
    // Age ends automatic retries. It is not a receipt from Google.
    expect(ocx.ledger.runtimes).toHaveLength(1);
    await colab.clock.advance(8 * 24 * 60 * MINUTE);
    await ocx.ready();
    await colab.clock.advance(MINUTE);
    expect(ocx.ledger.runtimes.map(row => row.id)).not.toContain(id);
    ocx.restart();
    expect((await status()).cleanupIncomplete).toBe(true);
    expect(JSON.stringify(await status())).not.toContain(id);
    expect(ocx.google.calls.filter(call => call.url.includes(id))).toEqual([]);
    await ocx.google.signInAs("one");
    expect(await status()).toMatchObject({ retiredRuntimes: [{ id }] });
    expect(await (await ocx.raw("GET", "/api/colab")).text()).not.toContain(id);
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });
});
