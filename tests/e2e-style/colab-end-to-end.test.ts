/**
 * What a coding agent meets with Google Colab, through a real proxy, two real `ocx colab mcp` processes
 * and the real commands. Only Google is pretended (`colab-world.ts`). The steps build on each other.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ColabMcpSession } from "../helpers/colab-route-stand-in";
import { ColabWorld } from "../helpers/colab-world";
import { MARKER } from "../helpers/google-colab-fixture";
import { htmlPage } from "../helpers/google-colab-server";
import { COLD_SPAWN_BUDGET_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

type Fields = Record<string, unknown>;
const callLimit = { ms: 5 * 60_000, answer: () => htmlPage(502) };
let world: ColabWorld;
let agent: ColabMcpSession;
let other: ColabMcpSession;

/** One tool call of an agent. */
const ask = async (name: string, args: Fields = {}, who = agent): Promise<Fields> => (await who.call(name, args)).fields;
const run = (code: string, args: Fields = {}, who = agent) => ask("colab_run", { code, ...args }, who);
const runtimeOf = (fields: Fields): string => (fields.runtime as { runtime: string }).runtime;
const timesStarted = (code: string): number => world.colab.started.filter(started => started.code === code).length;

/** Do what the answer of an unfinished job says, until it is over. */
async function finish(fields: Fields): Promise<Fields> {
  let last = fields;
  while (last.status === "in_progress") last = await ask("colab_job", last.next_call_arguments as Fields);
  return last;
}

beforeAll(async () => {
  world = await ColabWorld.create();
  await world.start();
  [agent, other] = [await world.agent(), await world.agent()];
}, COLD_SPAWN_BUDGET_MS + 2 * SPAWN_BUDGET_MS);

beforeEach(() => {
  world.colab.callLimit = callLimit;
  world.colab.runsPerMinute = Infinity;
});

afterAll(async () => {
  const { output, agentOutput } = world;
  await world.dispose();
  expect(output + agentOutput).not.toContain(MARKER);
  // The user's own commands may name these, an agent's tools never do.
  for (const secret of ["123456789012", "example.com", "127.0.0.1", "other saved"]) expect(agentOutput.toLowerCase()).not.toContain(secret);
}, SPAWN_BUDGET_MS);

test("the status says what there is, before anything runs", async () => {
  expect(await ask("colab_status")).toMatchObject({
    available: true, plan: "pro", runtimes: [], jobs: [],
    hardware: [{ accelerator: "CPU", high_memory: "optional" }, { accelerator: "T4", high_memory: "never" }, { accelerator: "V6E1", high_memory: "always" }],
  });
  expect(world.colab.runtimes.size).toBe(0);
}, SPAWN_BUDGET_MS);

test("a run starts a runtime, and a second agent uses it without seeing the variables of the first", async () => {
  const first = await run("x = 41\nprint(x)");
  expect(first).toMatchObject({ status: "done", stdout: "41\n", runtime: { accelerator: "CPU", state: "ready" } });
  const second = await run("print(x)", {}, other);
  expect(second).toMatchObject({ status: "done", code_error: { name: "NameError" } });
  expect(runtimeOf(second)).toBe(runtimeOf(first));
  const again = await run("print(x)");
  expect(again).toMatchObject({ stdout: "41\n" });
  expect(again).not.toHaveProperty("runtime_changed");
  // A named session is shared on purpose.
  expect(await run("y = 7", { session: "shared" })).toMatchObject({ note: expect.stringContaining("printed nothing") });
  expect(await run("print(y)", { session: "shared" }, other)).toMatchObject({ stdout: "7\n" });
  expect(world.colab.runtimes.size).toBe(1);
}, SPAWN_BUDGET_MS);

test("a run longer than one call goes on and is continued with colab_job", async () => {
  const code = "sleep(6)\nprint(x)";
  const started = await run(code);
  expect(started).toMatchObject({ status: "in_progress", phase: "running", instruction: expect.stringContaining("colab_job") });
  // Both agents see it, and each is told whose it is.
  expect((await ask("colab_status")).jobs).toContainEqual(expect.objectContaining({ job_id: started.job_id, status: "in_progress", started_by: "you" }));
  expect((await ask("colab_status", {}, other)).jobs).toContainEqual(expect.objectContaining({ job_id: started.job_id, started_by: expect.stringContaining("another agent") }));
  expect(await finish(started)).toMatchObject({ status: "done", stdout: "41\n" });
  expect(timesStarted(code)).toBe(1);
}, SPAWN_BUDGET_MS);

test("a run whose call Google cuts goes on and does not start twice", async () => {
  world.colab.callLimit = { ...callLimit, ms: 1_500 };
  const code = "sleep(5)\nprint(x)";
  const before = world.colab.executions.length;
  expect(await finish(await run(code))).toMatchObject({ status: "done", stdout: "41\n" });
  const calls = world.colab.executions.slice(before);
  expect(calls.length).toBeGreaterThan(1);
  expect(new Set(calls.map(call => call.executionId)).size).toBe(1);
  expect(timesStarted(code)).toBe(1);
  expect(world.colab.cancelled).toEqual([]);
}, SPAWN_BUDGET_MS);

test("a run over Google's limit per minute says so and starts later by itself", async () => {
  world.colab.runsPerMinute = 1;
  await run("print(x)");
  const code = "z = 1\nprint(z)";
  const waiting = await run(code);
  expect(waiting).toMatchObject({ status: "in_progress", phase: "waiting_for_quota", instruction: expect.stringContaining("Do not send it again") });
  expect(timesStarted(code)).toBe(0);
  world.colab.runsPerMinute = Infinity;
  expect(await finish(waiting)).toMatchObject({ status: "done", stdout: "1\n" });
  expect(timesStarted(code)).toBe(1);
}, SPAWN_BUDGET_MS);

test("a file of several parts goes up and comes back unchanged", async () => {
  const [{ runtime }] = (await ask("colab_status")).runtimes as [{ runtime: string }];
  const content = Buffer.alloc(16 * 1024 * 1024 + 5, "0123456789abcdef-");
  writeFileSync(join(world.project, "data.bin"), content);
  expect(await finish(await ask("colab_upload", { path: "data.bin", remote_path: "in/", runtime }))).toMatchObject({ status: "done", remote_path: "/content/in/data.bin", bytes: content.length });
  expect(await finish(await ask("colab_download", { remote_path: "in/data.bin", path: "back.bin", runtime }))).toMatchObject({ status: "done", bytes: content.length });
  expect(readFileSync(join(world.project, "back.bin")).equals(content)).toBe(true);
  expect(await ask("colab_download", { remote_path: "missing.txt", path: ".", runtime })).toMatchObject({ status: "error", code: "file_not_found" });
}, SPAWN_BUDGET_MS);

test("a cancelled run is stopped at Google, and its session stays", async () => {
  const started = await run("sleep(20)");
  expect(await ask("colab_job", { job_id: started.job_id, action: "cancel" })).toMatchObject({ status: "cancelled" });
  expect(world.colab.cancelled.map(call => call.code)).toEqual(["sleep(20)"]);
  expect(await run("print(x)")).toMatchObject({ stdout: "41\n" });
}, SPAWN_BUDGET_MS);

test("an agent stops one runtime, and the user sees and stops the rest", async () => {
  const [{ runtime }] = (await ask("colab_status")).runtimes as [{ runtime: string }];
  const gpu = runtimeOf(await ask("colab_start_runtime", { accelerator: "T4" }));
  expect(await ask("colab_stop_runtime", { runtime })).toMatchObject({ status: "done", stopped: true });
  expect([...world.colab.runtimes.keys()]).toEqual([gpu]);
  expect(await run("print(x)", { runtime })).toMatchObject({ status: "error", code: "runtime_not_found" });

  expect((await world.ocx("colab", "status")).text).toContain(`${gpu} (T4, idle)`);
  expect(await world.ocx("colab", "stop")).toEqual({ code: 0, text: `Stopped ${gpu}.\n` });
  expect(world.colab.runtimes.size).toBe(0);
}, 2 * SPAWN_BUDGET_MS);

test("turned off for agents, nothing starts, and stopping still works", async () => {
  const fresh = await run("x = 1");
  // The variables and files of the runtime that was stopped are not on the new one.
  expect(fresh.runtime_changed).toContain("not here");
  const runtime = runtimeOf(fresh);
  expect((await world.ocx("colab", "agents", "off")).code).toBe(0);
  expect(await ask("colab_status")).toMatchObject({ available: false, code: "agent_access_off", message: expect.stringContaining("Only the user") });
  expect(await run("print(x)")).toMatchObject({ status: "error", code: "agent_access_off" });
  expect(await ask("colab_stop_runtime", { runtime })).toMatchObject({ stopped: true });
  expect((await world.ocx("colab", "agents", "on")).code).toBe(0);
  expect(await ask("colab_status")).toMatchObject({ available: true, runtimes: [] });
}, 2 * SPAWN_BUDGET_MS);

test("signing out while code runs stops its runtime and ends the job", async () => {
  const started = await run("sleep(60)");
  expect(await world.ocx("logout", "google-colab")).toEqual({ code: 0, text: "Logged out of google-colab.\n" });
  expect(world.colab.runtimes.size).toBe(0);
  expect(await finish(started)).toMatchObject({ status: "failed", message: expect.stringContaining("stopped") });
  expect(await ask("colab_status")).toMatchObject({ available: false, code: "signed_out" });
  expect(await run("print(x)")).toMatchObject({ status: "error", code: "not_signed_in" });
}, 2 * SPAWN_BUDGET_MS);

test("a stopping proxy gives its runtimes back, and the next start those of one that died", async () => {
  await world.google.signIn();
  const started = await run("sleep(60)");
  expect(started.status).toBe("in_progress");
  expect(await world.stop()).toBe(0);
  expect(world.colab.runtimes.size).toBe(0);
  expect(await ask("colab_status")).toMatchObject({ status: "error", code: "proxy_not_running" });

  await world.start();
  expect(await ask("colab_job", started.next_call_arguments as Fields)).toMatchObject({ status: "error", code: "job_not_found", message: expect.stringContaining("restarts") });
  const left = runtimeOf(await ask("colab_start_runtime"));
  await world.kill();
  expect([...world.colab.runtimes.keys()]).toEqual([left]);
  await world.start();
  for (const end = Date.now() + SPAWN_BUDGET_MS; world.colab.runtimes.size > 0 && Date.now() < end;) await Bun.sleep(100);
  expect(world.colab.runtimes.size).toBe(0);
  expect(await ask("colab_status")).toMatchObject({ available: true, runtimes: [] });
}, 4 * SPAWN_BUDGET_MS);
