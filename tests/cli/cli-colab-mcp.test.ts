/** The real `ocx colab mcp` over stdio, against a stand-in for the proxy's routes. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { colabMcpWaitMs } from "../../src/colab/mcp-server";
import { ColabStandIn, jobView, statusView, TOKEN_MARKER, type ColabMcpSession } from "../helpers/colab-route-stand-in";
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

beforeAll(async () => {
  proxy = new ColabStandIn();
  agent = await proxy.connect();
}, SPAWN_BUDGET_MS);

afterAll(async () => {
  await agent.client.close();
  await proxy.dispose();
  const output = [...seen, agent.stderr].join("\n");
  for (const secret of [TOKEN_MARKER, TOKEN_MARKER.replaceAll("-", "_"), "person@example.com", "123456789012", "127.0.0.1"]) expect(output).not.toContain(secret);
}, SPAWN_BUDGET_MS);

beforeEach(() => {
  proxy.answer = () => undefined;
  proxy.requests.length = 0;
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
    for (const part of ["GPU", "OCR", "no need to ask", "tokens", "several steps into one run"]) expect(run.description).toContain(part);
    expect(JSON.stringify(run.inputSchema)).not.toContain("enum");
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

    proxy.answer = () => Response.json(jobView({
      stdout: "done", result: "42", executionError: { name: "ValueError", message: "bad", traceback: "Traceback" },
      shortened: [{ field: "stdout", omittedBytes: 10 }], releasedRuntime: true,
    }));
    const finished = await call("colab_job", started.fields.next_call_arguments as Record<string, unknown>);
    expect(proxy.requests[1]).toMatchObject({ method: "POST", path: "/api/colab/jobs/job-1", json: { action: "wait" } });
    // The agent's own code raised: that is a result, not a failed tool.
    expect(finished).toMatchObject({ isError: false, fields: { status: "done", stdout: "done", result: "42", code_error: { name: "ValueError" }, shortened: [{ field: "stdout", omitted_bytes: 10 }], runtime_stopped: true } });
    expect(finished.fields.shortened_note).toContain("colab_download");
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
    proxy.answer = () => Response.json({ error: "Enable the API.", code: "api_not_enabled", enableUrl: "https://console.cloud.google.com/x" }, { status: 403 });
    expect(await call("colab_start_runtime", { accelerator: "T4" })).toMatchObject({ isError: true, fields: { code: "api_not_enabled", enable_url: "https://console.cloud.google.com/x" } });
    proxy.answer = () => Response.json({ error: "Enable the API.", code: "api_not_enabled", enableUrl: "https://attacker.invalid/x" }, { status: 403 });
    expect((await call("colab_start_runtime")).fields).not.toHaveProperty("enable_url");
    proxy.answer = () => new Response("not found", { status: 404 });
    expect((await call("colab_start_runtime")).fields.code).toBe("proxy_too_old");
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
    await arrived.promise;
    giveUp.abort();
    expect(await waiting).toBe("given up");
    release.resolve();
    // This call is answered after the cancellation was handled.
    expect((await call("colab_job", { job_id: "job-1", action: "cancel" })).fields.status).toBe("cancelled");
    expect(proxy.requests.map(request => [request.path, request.json!.action])).toEqual([["/api/colab/run", undefined], ["/api/colab/jobs/job-1", "cancel"]]);
  });

  test("stops a runtime by its name", async () => {
    expect((await call("colab_stop_runtime", { runtime: "ocx-one" })).fields).toEqual({ status: "done", runtime: "ocx-one", stopped: true });
    expect(proxy.requests).toMatchObject([{ method: "DELETE", path: "/api/colab/runtimes/ocx-one" }]);
  });
});

describe("files", () => {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const leftovers = (folder: string) => readdirSync(folder).filter(name => name.includes("ocx-colab"));

  test("a file larger than one part goes up and comes back in parts of at most 16 MiB", async () => {
    const content = new Uint8Array(33 * MIB + 5);
    for (let at = 0; at < content.byteLength; at += 4_096) content[at] = at / 4_096;
    writeFileSync(join(proxy.project, "data.bin"), content);
    const up = await call("colab_upload", { path: "data.bin", runtime: "ocx-one", remote_path: "in/" });
    expect(up.fields).toMatchObject({ status: "done", remote_path: "/content/in/data.bin", bytes: content.byteLength });
    expect(proxy.requests.map(({ query, bytes }) => [query.path, query.part, query.last, bytes])).toEqual([
      ["in/data.bin", "1", "0", 16 * MIB], ["in/data.bin", "2", "0", 16 * MIB], ["in/data.bin", "3", "1", MIB + 5],
    ]);

    const down = await call("colab_download", { remote_path: "in/data.bin", path: "out/copy.bin", runtime: "ocx-one" });
    expect(down.fields).toMatchObject({ status: "done", path: join(proxy.project, "out", "copy.bin"), bytes: content.byteLength });
    expect(hash(readFileSync(join(proxy.project, "out", "copy.bin")))).toBe(hash(content));
    expect(proxy.requests.slice(3).map(({ query }) => [query.offset, query.length])).toEqual([0, 16 * MIB, 32 * MIB].map(offset => [String(offset), String(16 * MIB)]));
    expect(leftovers(join(proxy.project, "out"))).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("an existing file is kept unless overwrite is set, and an empty file is one empty part", async () => {
    writeFileSync(join(proxy.project, "empty.txt"), "");
    await call("colab_upload", { path: "empty.txt", runtime: "ocx-one" });
    expect(proxy.requests).toMatchObject([{ query: { path: "empty.txt", part: "1", last: "1" }, bytes: 0 }]);
    writeFileSync(join(proxy.project, "kept.txt"), "mine");
    const refused = await call("colab_download", { remote_path: "empty.txt", path: "kept.txt", runtime: "ocx-one" });
    expect(refused).toMatchObject({ isError: true, fields: { code: "file_exists" } });
    expect(proxy.requests).toHaveLength(1);
    expect(readFileSync(join(proxy.project, "kept.txt"), "utf8")).toBe("mine");
    expect((await call("colab_download", { remote_path: "empty.txt", path: "kept.txt", runtime: "ocx-one", overwrite: true })).fields.status).toBe("done");
    expect(readFileSync(join(proxy.project, "kept.txt"), "utf8")).toBe("");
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
