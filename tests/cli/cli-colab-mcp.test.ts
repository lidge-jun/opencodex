/** The real `ocx colab mcp` over stdio, against a stand-in for the proxy's routes. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { LocalFileError } from "../../src/colab/local-files";
import { Transfers } from "../../src/colab/mcp-transfers";
import { openColabProxy } from "../../src/colab/mcp-proxy";
import { colabMcpWaitMs } from "../../src/colab/mcp-proxy";
import { ColabStandIn, jobView, runtimeView, statusView, TOKEN_MARKER, type ColabMcpSession } from "../helpers/colab-route-stand-in";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const MIB = 1024 * 1024;
let proxy: ColabStandIn;
let agent: ColabMcpSession;
const seen: string[] = [];

/** Every answer of this file goes through here: none may hold a credential or account data. */
async function call(name: string, args?: Record<string, unknown>, session = agent) {
  const result = await session.call(name, args);
  seen.push(result.text);
  return result;
}

/** If the request failed before reaching the stand-in, fail the test without waiting for its timeout. */
function waitForRequest<T>(arrived: Promise<T>, result: Promise<unknown>): Promise<T> {
  return Promise.race([arrived, result.then(() => { throw new Error("Colab tool finished before reaching the proxy"); })]);
}

beforeAll(async () => {
  proxy = new ColabStandIn();
  agent = await proxy.connect();
}, SPAWN_BUDGET_MS);

afterAll(async () => {
  await agent.client.close();
  await proxy.dispose();
  const output = [...seen, agent.stderr].join("\n");
  for (const secret of [TOKEN_MARKER, TOKEN_MARKER.replaceAll("-", "_"), "person@example.com", "123456789012", "127.0.0.1", "synthetic-publish"]) expect(output).not.toContain(secret);
}, SPAWN_BUDGET_MS);

beforeEach(() => {
  proxy.answer = () => undefined;
  proxy.requests.length = 0;
  proxy.accessChecks = 0;
  proxy.provideRevision = true;
  proxy.access = () => Response.json({ agentAccess: true });
});

describe("the tools an agent sees", () => {
  test("are the seven of the contract, described briefly and without limits of our own", async () => {
    const { tools } = await agent.client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([
      "colab_download", "colab_job", "colab_run", "colab_start_runtime", "colab_status", "colab_stop_runtime", "colab_upload",
    ]);
    const instructions = agent.client.getInstructions()!;
    for (const part of ["long tests and builds", "big data", "OCR", "transcription", "GPU", "more memory", "without asking", "Linux", "colab_job", "login data, tokens or passwords"]) {
      expect(instructions).toContain(part);
    }
    expect(instructions.length).toBeLessThan(1_500);
    for (const tool of tools) expect(tool.description!.length).toBeLessThan(500);
    // A client may show only the tools, so the one that runs code says the essentials itself.
    const run = tools.find(tool => tool.name === "colab_run")!;
    for (const part of ["GPU", "OCR", "user enables agent access", "no need to ask", "tokens"]) expect(run.description).toContain(part);
    expect(JSON.stringify(run.inputSchema)).not.toContain("enum");
    const argument = (tool: string, name: string) => (tools.find(({ name: id }) => id === tool)!.inputSchema.properties![name] as { description: string }).description;
    // Without a choice a run takes any idle runtime, and only jobs and transfers keep one.
    expect(argument("colab_run", "accelerator")).toMatch(/idle runtime.*also a GPU.*Give CPU/);
    expect(argument("colab_start_runtime", "accelerator")).toContain("Default CPU.");
    for (const tool of ["colab_run", "colab_start_runtime"]) expect(argument(tool, "idle_minutes")).toMatch(/without a job or file transfer.*colab_status does not count/);
    expect(proxy.requests).toEqual([]);
  });

  test("the wait of one call stays below the usual limit of 60 seconds unless the client allows more", () => {
    expect([undefined, "", "abc", "1", "240000", "9999999"].map(value => colabMcpWaitMs(value ?? ""))).toEqual([45_000, 45_000, 45_000, 5_000, 240_000, 240_000]);
  });
});

describe("colab_status", () => {
  test("gives plan, hardware, cost, runtimes and jobs, and nothing about the account", async () => {
    const { fields, isError } = await call("colab_status");
    expect(isError).toBe(false);
    expect(fields).toMatchObject({
      available: true, plan: "pro",
      hardware: [{ accelerator: "CPU", type: "CPU", high_memory: "optional" }, { accelerator: "T4", type: "GPU", high_memory: "never" }],
      runtimes: [{ runtime: "ocx-one", accelerator: "T4", state: "ready", idle_minutes: 30, running_jobs: 1, sessions: ["main"] }],
      jobs: [{ job_id: "job-1", status: "in_progress", started_by: expect.stringContaining("another agent"), phase: "running", runtime: "ocx-one" }],
      other_runtimes: 2,
    });
    expect(fields.cost).toContain("CPU is cheapest");
  });

  test("knows the agent's own jobs also when the call that started one was ended, and names no other account", async () => {
    const arrived = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    proxy.answer = async request => {
      if (request.path === "/api/colab/run") {
        arrived.resolve(request.json!.client as string);
        await release.promise;
        return Response.json(jobView());
      }
      const client = await arrived.promise;
      const job = (jobId: string, by: string | null) => ({ ...jobView({ jobId, status: "in_progress" }), client: by });
      return Response.json(statusView({
        jobs: [job("mine", client), job("other", "somebody-else"), job("unknown", null)],
        cleanupIncomplete: true,
        savedAccountRuntimes: [{ ...runtimeView({ id: "ocx-saved" }), account: "person@example.com" }],
      }));
    };
    const giveUp = new AbortController();
    const waiting = agent.call("colab_run", { code: "train()" }, giveUp.signal).catch(() => "given up");
    let client: string;
    try {
      client = await waitForRequest(arrived.promise, waiting);
      giveUp.abort();
      expect(await waiting).toBe("given up");
    } finally {
      release.resolve();
    }
    const { fields, text } = await call("colab_status");
    expect((fields.jobs as { job_id: string; started_by: string }[]).map(job => [job.job_id, job.started_by === "you"])).toEqual([["mine", true], ["other", false], ["unknown", false]]);
    expect(text).not.toContain(client);
    expect(text).not.toMatch(/ocx-saved|cleanupIncomplete|Manage sessions/);
    expect(fields).not.toHaveProperty("cleanupIncomplete");
  });

  test("says why it cannot be used and what the user can do", async () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ agentAccess: false }, "agent_access_off", "ocx colab agents on"],
      [{ signIn: { state: "signed_out", email: null } }, "signed_out", "ocx login google-colab"],
      [{ signIn: { state: "signed_out", email: null }, client: { source: "none", projectNumber: null } }, "client_missing", "ocx colab setup"],
      [{ agentAccess: null, problem: { code: "settings_damaged", message: "colab.json is damaged." } }, "settings_damaged", "damaged"],
    ];
    for (const [change, code, text] of cases) {
      proxy.answer = () => Response.json(statusView(change));
      const { fields } = await call("colab_status");
      expect(fields).toMatchObject({ available: false, code });
      expect(fields.message).toContain(text);
      expect(fields).not.toHaveProperty("hardware");
    }
  });
});

describe("running code", () => {
  test("passes the agent's choices on and continues an unfinished job", async () => {
    writeFileSync(join(proxy.project, "train.py"), "\uFEFFprint('größe')\n");
    proxy.answer = request => request.path === "/api/colab/run" ? Response.json(jobView({ status: "in_progress", phase: "starting_runtime", elapsedMs: 45_000, stdout: "epoch 1" })) : undefined;
    const started = await call("colab_run", {
      code_file: "train.py", accelerator: "A100", high_memory: true, idle_minutes: 720, session: "train", job_minutes: 600, release_after: true,
    });
    const [request] = proxy.requests;
    expect(request!.json).toMatchObject({
      code: "print('größe')\n", accelerator: "A100", highMemory: true, idleMinutes: 720, session: "train", jobMinutes: 600, releaseAfter: true,
    });
    expect(request!.json).not.toHaveProperty("runtime");
    expect(request!.json!.waitMs as number).toBeGreaterThan(30_000);
    expect(request!.json!.waitMs as number).toBeLessThanOrEqual(45_000);
    expect(started.fields).toMatchObject({ status: "in_progress", job_id: "job-1", phase: "starting_runtime", stdout: "epoch 1", next_call_arguments: { job_id: "job-1", after_elapsed_ms: 45_000 } });
    expect(started.fields.instruction).toContain("colab_job");

    // What only the user can put right is named, and the code is not sent again because of it.
    proxy.answer = () => Response.json(jobView({ status: "in_progress", phase: "reattaching", failure: { code: "sign_in_again", message: "Sign in again." } }));
    const blocked = await call("colab_job", { job_id: "job-1" });
    expect(blocked).toMatchObject({ isError: false, fields: { status: "in_progress", code: "sign_in_again", message: "Sign in again.", instruction: expect.stringMatching(/until the user has put this right.*do not send it again/) } });
    proxy.requests.length = 1;

    proxy.answer = () => Response.json(jobView({
      stdout: "done", result: "42", executionError: { name: "ValueError", message: "bad", traceback: "Traceback" },
      shortened: [{ field: "stdout", omittedBytes: 10 }], releasedRuntime: true,
    }));
    const finished = await call("colab_job", started.fields.next_call_arguments as Record<string, unknown>);
    expect(proxy.requests[1]).toMatchObject({ method: "POST", path: "/api/colab/jobs/job-1", json: { action: "wait" } });
    // The agent's own code raised: that is a result, not a failed tool.
    expect(finished).toMatchObject({ isError: false, fields: { status: "done", stdout: "done", result: "42", code_error: { name: "ValueError" }, shortened: [{ field: "stdout", omitted_bytes: 10 }], runtime_stopped: true } });
    expect(finished.fields.shortened_note).toContain("colab_download");
    expect(finished.fields).not.toHaveProperty("incomplete_note");

    proxy.answer = () => Response.json(jobView({ stdout: "", mayBeIncomplete: true, releasedRuntime: false, keptRuntime: true }));
    const { fields } = await call("colab_job", { job_id: "job-1" });
    expect(fields).toMatchObject({ status: "done", incomplete_note: expect.stringMatching(/may be missing.*has ended/), runtime_stopped: false, runtime_note: expect.stringContaining("Another agent has used") });
    expect(fields).not.toHaveProperty("note");

    // Of code that may still run nothing says that it has ended.
    proxy.answer = () => Response.json(jobView({ status: "cancelled", stdout: "epoch 1", mayBeIncomplete: true, failure: { code: "still_running", message: "It may still be running." } }));
    const cancelled = (await call("colab_job", { job_id: "job-1", action: "cancel" })).fields;
    expect(cancelled).toMatchObject({ status: "cancelled", code: "still_running", stdout: "epoch 1", incomplete_note: expect.stringContaining("may be missing") });
    expect(cancelled.incomplete_note).not.toContain("has ended");
  });

  test("keeps one client id for the process and tells failures apart", async () => {
    await call("colab_run", { code: "1" });
    await call("colab_run", { code: "2" });
    const ids = proxy.requests.map(request => request.json!.client);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);

    for (const args of [{}, { code: "1", code_file: "x.py" }]) expect((await call("colab_run", args)).fields.code).toBe("invalid_arguments");
    proxy.answer = () => Response.json(jobView({ status: "failed", failure: { code: "no_capacity", message: "No A100 is free now." } }));
    expect(await call("colab_run", { code: "1" })).toMatchObject({ isError: true, fields: { status: "failed", code: "no_capacity", message: "No A100 is free now." } });
    proxy.answer = () => Response.json({ error: "Enable the API.", code: "api_not_enabled", enableUrl: "https://console.developers.google.com/x?project=123456789012" }, { status: 403 });
    // Without the number of the user's project, which the end of this file looks for.
    expect(await call("colab_start_runtime", { accelerator: "T4" })).toMatchObject({
      isError: true, fields: { code: "api_not_enabled", enable_url: "https://console.developers.google.com/x", enable_note: expect.stringContaining("ocx colab status") },
    });
    proxy.answer = () => Response.json(statusView({ problem: { code: "api_not_enabled", message: "Enable the API.", enableUrl: "https://console.cloud.google.com/y?project=123456789012" } }));
    expect((await call("colab_status")).fields.problem).toMatchObject({ enable_url: "https://console.cloud.google.com/y" });
    proxy.answer = () => Response.json({ error: "Enable the API.", code: "api_not_enabled", enableUrl: "https://attacker.invalid/x" }, { status: 403 });
    expect((await call("colab_start_runtime")).fields).not.toHaveProperty("enable_url");
    proxy.answer = () => new Response("not found", { status: 404 });
    expect((await call("colab_start_runtime")).fields.code).toBe("proxy_too_old");
  });

  test("a receipt after access was withdrawn is neither an empty success nor a request to poll again", async () => {
    for (const status of ["done", "in_progress"] as const) {
      proxy.answer = () => Response.json(jobView({
        status, outputWithheld: true, stdout: TOKEN_MARKER, result: TOKEN_MARKER,
      }));
      const { fields } = await call("colab_job", { job_id: "job-1", action: "cancel" });
      expect(fields).toEqual({
        status, job_id: "job-1", elapsed_ms: expect.any(Number), output_withheld: true,
        note: expect.stringContaining("Do not run the code again"),
      });
    }
  });

  test("a withheld logout receipt explains the stop without forwarding job contents", async () => {
    proxy.answer = () => Response.json(jobView({
      status: "failed", outputWithheld: true, stdout: TOKEN_MARKER, session: TOKEN_MARKER,
      failure: { code: "not_signed_in", message: TOKEN_MARKER, enableUrl: TOKEN_MARKER },
    }));
    const { fields, text } = await call("colab_job", { job_id: "job-1" });
    expect(fields).toMatchObject({ status: "failed", output_withheld: true, code: "not_signed_in",
      message: expect.stringContaining("stopped"), note: expect.stringContaining("Do not run the code again") });
    expect(text).not.toContain(TOKEN_MARKER);
  });

  test("a client that gives up cancels nothing; the agent can", async () => {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    proxy.answer = async request => {
      if (request.path !== "/api/colab/run") return Response.json(jobView({ status: "cancelled" }));
      arrived.resolve();
      await release.promise;
      return Response.json(jobView());
    };
    const giveUp = new AbortController();
    const waiting = agent.call("colab_run", { code: "while True: pass" }, giveUp.signal).catch(() => "given up");
    await waitForRequest(arrived.promise, waiting);
    giveUp.abort();
    expect(await waiting).toBe("given up");
    release.resolve();
    // This call is answered after the cancellation was handled.
    expect((await call("colab_job", { job_id: "job-1", action: "cancel" })).fields.status).toBe("cancelled");
    expect(proxy.requests.map(request => [request.path, request.json!.action])).toEqual([["/api/colab/run", undefined], ["/api/colab/jobs/job-1", "cancel"]]);
  });

  test("a machine prepared for the next run is announced, and a run that lands elsewhere says so", async () => {
    const on = (id: string, { json }: { json?: Record<string, unknown> }) => jobView({ client: String(json!.client), runtime: runtimeView({ id }) });
    proxy.answer = request => Response.json(request.path === "/api/colab/runtimes" ? { ...on("ocx-gpu", request), kind: "start" } : on("ocx-cpu", request));
    await call("colab_run", { code: "check()", runtime: "ocx-cpu" });
    expect((await call("colab_start_runtime", { accelerator: "T4" })).fields.next).toContain("colab_run uses this runtime");
    expect((await call("colab_run", { code: "train()" })).fields.runtime_changed).toContain("not here");
    // The run before was on the same runtime, and a named one is no surprise.
    expect((await call("colab_run", { code: "train()" })).fields).not.toHaveProperty("runtime_changed");
    proxy.answer = request => request.path.endsWith("/files") ? undefined : Response.json(on("ocx-cpu", request));
    writeFileSync(join(proxy.project, "data.txt"), "x");
    await call("colab_upload", { path: "data.txt", runtime: "ocx-gpu" });
    expect((await call("colab_run", { code: "train()" })).fields.runtime_changed).toContain("not here");
    // The proxy can prefer the prepared runtime only when it knows who prepared it.
    const client = proxy.requests[0]!.json!.client;
    expect(proxy.requests.map(({ json, query }) => json?.client ?? query.client)).toEqual(proxy.requests.map(() => client));
  });

  test("a lost job body is uncertain, and following the job restores the runtime change warning", async () => {
    let client = "";
    const on = (id: string, jobId = "job-1") => Response.json(jobView({ jobId, client, runtime: runtimeView({ id }) }));
    proxy.answer = request => { client = String(request.json!.client); return on("ocx-first"); };
    await call("colab_run", { code: "prepare()" });
    proxy.answer = () => new Response('{"jobId":"job-2","stdout":"' + TOKEN_MARKER);
    const lost = await call("colab_run", { code: "one_time_work()" });
    expect(lost).toMatchObject({ isError: true, fields: { code: "no_answer", message: expect.stringContaining("look in colab_status") } });
    expect(proxy.requests.filter(r => r.json?.code === "one_time_work()")).toHaveLength(1);
    proxy.answer = () => on("ocx-second", "job-2");
    expect((await call("colab_job", { job_id: "job-2" })).fields.runtime).toMatchObject({ runtime: "ocx-second" });
    proxy.answer = () => on("ocx-first");
    expect((await call("colab_run", { code: "next()" })).fields.runtime_changed).toContain("not here");
    proxy.answer = () => Response.json({});
    expect((await call("colab_start_runtime")).fields.code).toBe("no_answer");
  });

  test("same-millisecond starts preserve a newer runtime across late polls and proxy upgrades", async () => {
    const session = await proxy.connect();
    let startedAt = Date.now();
    let client = "";
    const view = (jobId: string, id: string, startOrder?: number) => Response.json({
      ...jobView({ jobId, client, startedAt, runtime: runtimeView({ id }) }), startOrder,
    });
    try {
      const run = async (jobId: string, id: string, order?: number, start = false) => {
        proxy.answer = req => { client = String(req.json?.client); return view(jobId, id, order); };
        const result = start ? await call("colab_start_runtime", {}, session) : await call("colab_run", { code: "1" }, session);
        expect(result.fields.job_id).toBe(jobId);
        expect(result.fields).not.toHaveProperty("startOrder");
        return result.fields;
      };
      for (const [first, second] of [[1, 2], [undefined, undefined], [undefined, 2], [1, undefined]] as const) {
        for (const start of [false, true]) {
          ++startedAt;
          await run("one", "ocx-one", first);
          const next = await run("two", "ocx-two", second, start);
          if (!start) expect(next).toHaveProperty("runtime_changed");
          proxy.answer = () => view("one", "ocx-one", first);
          expect((await call("colab_job", { job_id: "one" }, session)).fields.job_id).toBe("one");
          expect(await run("three", "ocx-two", 3)).not.toHaveProperty("runtime_changed");
        }
      }
      // A poll can also recover a newer, lost answer when the proxy knows the order.
      ++startedAt;
      await run("seen", "ocx-one", 1);
      proxy.answer = () => view("recovered", "ocx-two", 2);
      await call("colab_job", { job_id: "recovered" }, session);
      expect(await run("after", "ocx-two", 3)).not.toHaveProperty("runtime_changed");
      // No startOrder on a legacy proxy: a late direct answer is not a new call.
      ++startedAt;
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      proxy.answer = async () => { arrived.resolve(); await release.promise; return view("early", "ocx-one"); };
      const early = call("colab_run", { code: "2" }, session);
      await waitForRequest(arrived.promise, early);
      try {
        await run("late", "ocx-two");
      } finally {
        release.resolve();
      }
      expect((await early).fields.job_id).toBe("early");
      expect(await run("next", "ocx-two")).not.toHaveProperty("runtime_changed");
    } finally {
      await session.client.close();
    }
  }, SPAWN_BUDGET_MS);

  test("recovering a lost job does not displace a pending upload", async () => {
    const session = await proxy.connect({ roots: [proxy.project] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    session.client.setRequestHandler(ListRootsRequestSchema, async () => {
      entered.resolve();
      await release.promise;
      return { roots: [{ uri: pathToFileURL(proxy.project).href }] };
    });
    const startedAt = Date.now();
    let client = "";
    try {
      proxy.answer = req => { client = String(req.json?.client); return new Response("{"); };
      expect((await call("colab_run", { code: "1" }, session)).fields.code).toBe("no_answer");
      writeFileSync(join(proxy.project, "pending.txt"), "x");
      const upload = call("colab_upload", { path: "pending.txt", runtime: "ocx-two" }, session);
      await waitForRequest(entered.promise, upload);
      proxy.answer = () => Response.json(jobView({ client, jobId: "lost", startedAt, runtime: runtimeView({ id: "ocx-one" }) }));
      expect((await call("colab_job", { job_id: "lost" }, session)).fields.job_id).toBe("lost");
      proxy.answer = () => undefined;
      release.resolve();
      expect((await upload).fields.status).toBe("done");
      proxy.answer = () => Response.json(jobView({ client, runtime: runtimeView({ id: "ocx-two" }) }));
      const after = await call("colab_run", { code: "2" }, session);
      expect(after.fields.status).toBe("done");
      expect(after.fields).not.toHaveProperty("runtime_changed");
    } finally {
      release.resolve();
      await session.client.close();
    }
  }, SPAWN_BUDGET_MS);

  test("the runtime used last is that of the job that began last, whichever answer names it", async () => {
    const session = await proxy.connect();
    const invoke = (name: string, args: Record<string, unknown>) => call(name, args, session);
    try {
      let client = "";
      let clock = Date.now() - 60_000;
      const jobs = new Map<string, { began: number; runtime: string | null; by?: string }>();
      const on = (jobId: string) => {
        const { began, runtime, by = client } = jobs.get(jobId)!;
        return Response.json(jobView({ jobId, client: by, startedAt: began, runtime: runtime === null ? null : runtimeView({ id: runtime }) }));
      };
      const send = async (jobId: string, runtime: string | null, answer: () => Response | Promise<Response> = () => on(jobId)) => {
        proxy.answer = request => {
          client = String(request.json!.client);
          jobs.set(jobId, { began: ++clock, runtime });
          return answer();
        };
        return (await invoke("colab_run", { code: "train()" })).fields;
      };
      const lose = async (jobId: string, runtime: string) => {
        expect((await send(jobId, runtime, () => new Response("{"))).code).toBe("no_answer");
      };
      const look = async (jobId: string) => {
        proxy.answer = () => on(jobId);
        expect((await invoke("colab_job", { job_id: jobId })).fields.job_id).toBe(jobId);
      };
      /** Runs on `runtime` and says whether that is announced as another one than the last. */
      const changed = async (runtime: string) => "runtime_changed" in await send(`next-${++clock}`, runtime);

      // An older job, and one of another agent.
      await send("a", "ocx-one");
      await send("b", "ocx-two");
      jobs.set("foreign", { began: ++clock, runtime: "ocx-one", by: "somebody-else" });
      await look("a");
      await look("foreign");
      expect(await changed("ocx-two")).toBe(false);

      // Two lost answers, found again in either order.
      for (const order of [["c", "d"], ["d", "c"]]) {
        await lose("c", "ocx-one");
        await lose("d", "ocx-two");
        for (const jobId of order) await look(jobId);
        expect(await changed("ocx-two")).toBe(false);
      }

      // A lost one that is watched on after later runs, one of them lost as well.
      await lose("e", "ocx-one");
      await send("f", "ocx-two");
      await look("e");
      await lose("g", "ocx-two");
      await look("e");
      expect(await changed("ocx-two")).toBe(false);

      // A later run whose machine is gone names none, and the lost one before it still counts.
      await send("earlier", "ocx-one");
      await lose("h", "ocx-two");
      await send("gone", null);
      await look("h");
      expect(await changed("ocx-two")).toBe(false);

      // The earlier of two runs answers after the later one.
      const release = Promise.withResolvers<void>();
      const arrived = Promise.withResolvers<void>();
      const early = send("i", "ocx-one", async () => { arrived.resolve(); await release.promise; return on("i"); });
      await arrived.promise;
      await send("j", "ocx-two");
      release.resolve();
      await early;
      expect(await changed("ocx-two")).toBe(false);

      // An upload is later than every job before it.
      writeFileSync(join(proxy.project, "data.txt"), "x");
      proxy.answer = () => undefined;
      expect(clock).toBeLessThan(Date.now());
      expect((await invoke("colab_upload", { path: "data.txt", runtime: "ocx-one" })).fields.status).toBe("done");
      await look("j");
      clock = Date.now();
      expect(await changed("ocx-one")).toBe(false);
    } finally {
      await session.client.close();
      seen.push(session.stderr);
    }
  }, SPAWN_BUDGET_MS);

  test("a connection that breaks after the code was sent does not invite to send it again", async () => {
    const codeOf = async (baseUrl: string, method: "POST" | "GET") => {
      const send = await openColabProxy({ baseUrl });
      return send("/api/colab/run", { method, timeoutMs: 5_000, ...(method === "POST" ? { json: { code: "train()" } } : {}) }).then(() => "answered", (error: Error & { code: string }) => `${error.code}: ${error.message}`);
    };
    const breaking = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket) { socket.end(); } } });
    try {
      const address = `http://127.0.0.1:${breaking.port}`;
      expect(await codeOf(address, "POST")).toMatch(/^no_answer: .*look in colab_status before you send it again/);
      expect(await codeOf(address, "GET")).toStartWith("proxy_unreachable: ");
    } finally { breaking.stop(true); }
    // Nobody listens there, so nothing was sent.
    expect(await codeOf("http://127.0.0.1:1", "POST")).toStartWith("proxy_unreachable: ");
  });

  test("stops a runtime by its name", async () => {
    expect((await call("colab_stop_runtime", { runtime: "ocx-one" })).fields).toEqual({ status: "done", runtime: "ocx-one", stopped: true });
    expect(proxy.requests).toMatchObject([{ method: "DELETE", path: "/api/colab/agent/runtimes/ocx-one" }]);
    proxy.answer = () => Response.json({ stopped: true, cleanupIncomplete: true });
    expect((await call("colab_stop_runtime", { runtime: "ocx-two" })).fields).toMatchObject({
      stopped: true, cleanup_incomplete: true, note: expect.stringContaining("local record"),
    });
    proxy.answer = () => Response.json({ ok: true });
    expect((await call("colab_stop_runtime", { runtime: "ocx-three" })).fields).toMatchObject({ code: "no_answer" });
    expect(proxy.requests.map(request => request.method)).toEqual(["DELETE", "DELETE", "DELETE"]);
  });
});

describe("files", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const leftovers = (folder: string) => readdirSync(folder).filter(name => name.includes("ocx-colab"));

  test("a connected client checks access before touching local inputs or preparing a download", async () => {
    const parent = join(proxy.project, "paused-download");
    const download = { runtime: "ocx-one", path: "paused-download/out", remote_path: "out" };
    const result = await call("colab_run", { code: "1" });
    expect(result.fields.status).toBe("done");
    expect(proxy.accessChecks).toBe(0);
    proxy.requests.length = 0;
    proxy.access = () => Response.json({ code: "agent_access_off", error: "Paused" }, { status: 403 });
    expect((await call("colab_download", download)).fields.code).toBe("agent_access_off");
    expect(existsSync(parent)).toBe(false);
    expect((await call("colab_upload", { path: "missing", runtime: "ocx-one" })).fields.code).toBe("agent_access_off");
    expect((await call("colab_run", { code_file: "missing.py" })).fields.code).toBe("agent_access_off");
    expect(proxy.accessChecks).toBe(3);
    expect(proxy.requests).toEqual([]);
    // A missing decision, including on an older proxy, is never permission to write.
    proxy.access = () => Response.json({});
    expect((await call("colab_download", download)).fields.code).toBe("access_unverified");
    proxy.access = () => Response.json(statusView({ agentAccess: false }));
    expect((await call("colab_download", download)).fields.code).toBe("agent_access_off");
    expect(existsSync(parent)).toBe(false);
    expect(proxy.requests).toEqual([]);
    proxy.access = () => Response.json(statusView());
    expect((await call("colab_upload", { path: "missing", runtime: "ocx-one" })).fields.code).toBe("file_not_found");
    expect(proxy.accessChecks).toBe(6);
  });

  test("a cancelled download keeps the warning about a failed exclusive copy", async () => {
    const transfers = new Transfers();
    const copying = Promise.withResolvers<void>();
    const id = await transfers.start("download", "ocx-one", async (_, signal) => {
      const cancelled = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      copying.resolve();
      await cancelled.promise;
      throw new LocalFileError("file_not_saved", "An incomplete file may remain.");
    }, async () => {});
    await copying.promise;
    transfers.cancel(id);
    expect(await transfers.wait(id, 2_000)).toMatchObject({ status: "cancelled", note: "An incomplete file may remain." });
  });

  test("a file larger than one part goes up and comes back in parts of at most 16 MiB", async () => {
    const content = new Uint8Array(33 * MIB + 5);
    for (let at = 0; at < content.byteLength; at += 4_096) content[at] = at / 4_096;
    writeFileSync(join(proxy.project, "data.bin"), content);
    const up = await call("colab_upload", { path: "data.bin", runtime: "ocx-one", remote_path: "in/" });
    expect(up.fields).toMatchObject({ status: "done", remote_path: "/content/in/data.bin", bytes: content.byteLength });
    expect(proxy.requests.map(({ query, bytes }) => [query.path, query.part, query.last, bytes])).toEqual([
      ["in/data.bin", "1", "0", 16 * MIB], ["in/data.bin", "2", "0", 16 * MIB], ["in/data.bin", "3", "1", MIB + 5],
    ]);
    const uploads = proxy.requests.map(({ query }) => query.upload);
    expect(uploads).toEqual(Array(3).fill(expect.stringMatching(/^[0-9a-f-]{36}$/)));
    expect(new Set(uploads).size).toBe(1);
    expect(proxy.requests.map(request => request.continuation)).toEqual([undefined, "upload-1", "upload-2"]);
    expect(JSON.stringify(up.fields)).not.toContain("upload-1");

    const down = await call("colab_download", { remote_path: "in/data.bin", path: "out/copy.bin", runtime: "ocx-one" });
    expect(down.fields).toMatchObject({ status: "done", path: join(proxy.project, "out", "copy.bin"), bytes: content.byteLength });
    expect(hash(readFileSync(join(proxy.project, "out", "copy.bin")))).toBe(hash(content));
    expect(proxy.requests.slice(3).map(({ query }) => [query.offset, query.length])).toEqual([0, 16 * MIB, 32 * MIB].map(offset => [String(offset), String(16 * MIB)]));
    expect(proxy.requests.slice(3).map(request => request.continuation)).toEqual([undefined, "download-0", `download-${16 * MIB}`]);
    expect(JSON.stringify(down.fields)).not.toContain("download-0");
    expect(leftovers(join(proxy.project, "out"))).toEqual([]);
    expect(proxy.accessChecks).toBe(3); // Prepare each transfer and publish the download, independent of part count.
  }, SPAWN_BUDGET_MS);

  test("an existing file is kept unless overwrite is set, and an empty file is one empty part", async () => {
    writeFileSync(join(proxy.project, "empty.txt"), "");
    await call("colab_upload", { path: "empty.txt", runtime: "ocx-one" });
    await call("colab_upload", { path: "empty.txt", runtime: "ocx-one" });
    expect(proxy.requests).toMatchObject(Array(2).fill({ query: { path: "empty.txt", part: "1", last: "1" }, bytes: 0 }));
    // Each upload has an ID of its own, so that two of the same file never share one on the runtime.
    expect(new Set(proxy.requests.map(({ query }) => query.upload)).size).toBe(2);
    writeFileSync(join(proxy.project, "kept.txt"), "mine");
    const refused = await call("colab_download", { remote_path: "empty.txt", path: "kept.txt", runtime: "ocx-one" });
    expect(refused).toMatchObject({ isError: true, fields: { code: "file_exists" } });
    expect(proxy.requests).toHaveLength(2);
    expect(readFileSync(join(proxy.project, "kept.txt"), "utf8")).toBe("mine");
    expect((await call("colab_download", { remote_path: "empty.txt", path: "kept.txt", runtime: "ocx-one", overwrite: true })).fields.status).toBe("done");
    expect(readFileSync(join(proxy.project, "kept.txt"), "utf8")).toBe("");
  });

  test.each(["direct", "verified", "missing decision", "proxy refusal"])("download rechecks access at publication (%s)", async mode => {
    const verify = mode === "verified";
    const path = "publish-" + mode.replaceAll(" ", "-") + ".txt";
    const destination = join(proxy.project, path);
    const overwrite = mode !== "direct";
    if (overwrite) writeFileSync(destination, "mine");
    proxy.answer = request => {
      if (verify && request.query.verification !== "check") {
        return new Response("new", { status: 202, headers: { "x-colab-file-size": "3", "x-ocx-colab-verify": "only-proof" } });
      }
      proxy.access = () => mode === "proxy refusal"
        ? Response.json({ code: "agent_access_off", error: "Paused" }, { status: 403 })
        : Response.json(mode === "missing decision" ? {} : { agentAccess: false });
      return verify ? new Response(" true", { headers: { "x-ocx-colab-verified": "v1" } })
        : new Response("new", { headers: { "x-colab-file-size": "3" } });
    };
    const result = await call("colab_download", { remote_path: "file", path, runtime: "ocx-one", overwrite });
    expect(result).toMatchObject({ isError: true, fields: { code: mode === "missing decision" ? "access_unverified" : "agent_access_off" } });
    expect(proxy.accessChecks).toBe(2);
    expect(proxy.requests).toHaveLength(verify ? 2 : 1);
    if (overwrite) expect(readFileSync(destination, "utf8")).toBe("mine");
    else expect(existsSync(destination)).toBe(false);
    expect(leftovers(proxy.project)).toEqual([]);
  });

  test.each(["prepare", "publish"])("a missing settings revision blocks download at %s", async phase => {
    proxy.provideRevision = phase !== "prepare";
    proxy.answer = () => {
      proxy.provideRevision = false;
      return new Response("new", { headers: { "x-colab-file-size": "3" } });
    };
    const result = await call("colab_download", { remote_path: "unbound", path: "unbound.txt", runtime: "ocx-one" });
    expect(result.fields.code).toBe("access_unverified");
    expect(result.fields.message).toContain("update");
    expect(proxy.accessChecks).toBe(phase === "prepare" ? 1 : 2);
    expect(proxy.requests).toHaveLength(phase === "prepare" ? 0 : 1);
    expect(existsSync(join(proxy.project, "unbound.txt"))).toBe(false);
    expect(leftovers(proxy.project)).toEqual([]);
  });

  test("a pending download needs a complete positive verification before replacing a file", async () => {
    const path = join(proxy.project, "check.txt");
    writeFileSync(path, "previous");
    for (const proof of [" false", " tru", " true!", "  true"]) {
      proxy.answer = request => {
        if (request.query.verification === "check") {
          expect(request.continuation).toBe("check-only");
          expect(request.query.offset).toBe("3");
          expect(readFileSync(path, "utf8")).toBe("previous");
          return new Response(proof, { headers: { "x-ocx-colab-verified": "v1" } });
        }
        expect(request.query.verification).toBe("defer");
        return new Response("new", { status: 202, headers: { "x-colab-file-size": "3", "x-ocx-colab-verify": "check-only" } });
      };
      const answer = await call("colab_download", { remote_path: "x", path: "check.txt", runtime: "ocx-one", overwrite: true });
      const success = proof === "  true";
      expect(answer.fields.status).toBe(success ? "done" : "error");
      expect(answer.text).not.toContain("check-only");
      expect(readFileSync(path, "utf8")).toBe(success ? "new" : "previous");
      expect(leftovers(proxy.project)).toEqual([]);
    }
  });

  test("a download that breaks off leaves no file and does not touch the old one", async () => {
    writeFileSync(join(proxy.project, "result.csv"), "old");
    let part = 0;
    proxy.answer = request => {
      if (request.method !== "GET") return undefined;
      part += 1;
      return part === 1 ? new Response(new Uint8Array(100), { headers: { "x-colab-file-size": "300" } })
        : Response.json({ error: "The runtime did not answer.", code: "transfer_failed" }, { status: 502 });
    };
    const broken = await call("colab_download", { remote_path: "result.csv", path: "result.csv", runtime: "ocx-one", overwrite: true });
    expect(broken).toMatchObject({ isError: true, fields: { code: "transfer_failed" } });
    expect(readFileSync(join(proxy.project, "result.csv"), "utf8")).toBe("old");
    expect(leftovers(proxy.project)).toEqual([]);
  });

  test("nothing outside the project folder is read or written, also not through a link", async () => {
    const outside = join(proxy.home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "private.txt"), "private");
    symlinkSync(outside, join(proxy.project, "link"), "junction");
    for (const path of [join(outside, "private.txt"), "../outside/private.txt", "link/private.txt", join(proxy.openCodexHome, "admin-api-token")]) {
      expect((await call("colab_upload", { path, runtime: "ocx-one" })).fields.code).toBe("path_not_allowed");
      expect((await call("colab_run", { code_file: path })).fields.code).toBe("path_not_allowed");
      expect((await call("colab_download", { remote_path: "x", path, runtime: "ocx-one", overwrite: true })).fields.code).toBe("path_not_allowed");
    }
    expect((await call("colab_download", { remote_path: "x", path: "link/new.txt", runtime: "ocx-one" })).fields.code).toBe("path_not_allowed");
    expect(existsSync(join(outside, "new.txt"))).toBe(false);
    expect(proxy.requests).toEqual([]);
  });
});

describe("which folders count", () => {
  test("the ones the client offers, or --root instead of them, or none in the home folder", async () => {
    const other = join(proxy.home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "here.txt"), "x");
    writeFileSync(join(proxy.project, "there.txt"), "x");
    const upload = async (session: ColabMcpSession, path: string) => (await call("colab_upload", { path, runtime: "ocx-one" }, session)).fields;

    const offered = await proxy.connect({ cwd: proxy.home, roots: [other] });
    try {
      expect((await upload(offered, "here.txt")).status).toBe("done");
      expect((await upload(offered, join(proxy.project, "there.txt"))).code).toBe("path_not_allowed");
    } finally { await offered.client.close(); }

    const named = await proxy.connect({ args: ["--root", proxy.project], cwd: other, roots: [other] });
    try {
      expect((await upload(named, "there.txt")).status).toBe("done");
      expect((await upload(named, join(other, "here.txt"))).code).toBe("path_not_allowed");
    } finally { await named.client.close(); }

    const home = await proxy.connect({ cwd: proxy.home });
    try {
      const refused = await upload(home, "project/there.txt");
      expect(refused.code).toBe("path_not_allowed");
      expect(refused.message).toContain("--root");
      // Everything but local files works there.
      expect((await call("colab_run", { code: "1" }, home)).fields.status).toBe("done");
    } finally { await home.client.close(); }
  }, 3 * SPAWN_BUDGET_MS);
});
