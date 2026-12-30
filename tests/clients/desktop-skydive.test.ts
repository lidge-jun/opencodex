import { describe, expect, spyOn, test } from "bun:test";
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pythonForWorker, workerEnv } from "../../src/chatgpt/skydive-worker";
import { startPipeWorker } from "../../src/chatgpt/skydive-pipe";
import { tmpdir } from "node:os";
import { parseSkydiveArgs, skydiveHandler, SKYDIVE_USAGE } from "../../src/chatgpt/skydive";
import { saveModel, visionIds } from "../../src/chatgpt/skydive-model";
import { verifiedPreference, windowsPreference } from "../../src/chatgpt/skydive-windows";
import { atomicWriteFileNoFollow } from "../../src/config/atomic-write";
import { ASK_USAGE, askSkydive, collectAskReport, parseAsk, readReport, workerInput } from "../../src/chatgpt/skydive-ask";
import { skipsCodexShimAutoRestore } from "../../src/cli/preflight-exemptions";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { handleChatgptCommand } from "../../src/cli/chatgpt-command";

const args = ["--model", "other/vision", "--cert", "local.pem", "--key", "local.key", "--token-file", "file"];
const token = "a".repeat(48);

describe("OpenCodex Skydive one-shot reports", () => {
  const model = "other/vision";
  const sending = '{"status":"sending"}\n';

  test("MCP keeps the question and file contents off the worker command line", () => {
    const bytes = new Uint8Array([0, 10, 255, 32]);
    const prompt = '--screen\n"한글"';
    const input = workerInput({ bytes }, prompt);
    expect(input.args).toEqual(["--request-stdin"]);
    expect(input.stdin).toEqual(Buffer.concat([Buffer.from(JSON.stringify(prompt) + "\n"), bytes]));
  });

  test("requires a coherent report to claim delivery or that nothing was sent", () => {
    const refusal = '{"status":"not_sent","reason":"proxy_unavailable"}\n';
    expect(readReport(refusal, model)).toEqual({ status: "not_sent", model, reason: "proxy_unavailable" });
    const answered = '{"status":"answered","answer":"observed"}\n';
    for (const output of [sending + refusal, refusal + sending, answered, sending + '{"status":', sending + answered + refusal,
      '{"status":"not_sent","reason":"unexpected private detail"}\n', 'Traceback\n']) {
      expect(readReport(output, model)).toEqual({ status: "unconfirmed", model, reason: "worker_report_invalid" });
    }
    const hidden = JSON.stringify({ status: "answered", answer: "\u0000\u202e\u200d\t" });
    expect(readReport(sending + hidden, model)).toEqual({ status: "unconfirmed", model, reason: "no_usable_answer" });
  });

  test("an image stat failure produces JSON without the underlying path or exception", async () => {
    const output = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const code = await askSkydive(["--image", "example.png", "--json", "describe"], "linux", () => {
        throw new Error("synthetic private detail");
      });
      expect(code).toBe(1);
      expect(output.mock.calls).toEqual([[JSON.stringify({ status: "not_sent", reason: "image_unusable" })]]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
      error.mockRestore();
    }
  });

  test("a lost worker report waits for cleanup and keeps delivery unconfirmed", async () => {
    const { promise: exited, resolve: reap } = Promise.withResolvers<number>();
    const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
    const stdout = new ReadableStream<Uint8Array>({ start(controller) {
      controller.error(new Error("synthetic private detail"));
    } });
    let settled = false;
    const result = collectAskReport({ stdout, exited, kill() { stop(); } }, model, 5_000).then(answer => {
      settled = true;
      return answer;
    });
    await stopped;
    expect(settled).toBe(false);
    reap(1);
    expect(await result).toEqual({ status: "unconfirmed", model, reason: "worker_report_lost" });
  });

  test("cancellation racing a timed-out worker sends only one stop signal", async () => {
    const cancel = new AbortController();
    const { promise: exited, resolve: reap } = Promise.withResolvers<number>();
    const { promise: stopped, resolve: stop } = Promise.withResolvers<void>();
    const stdout = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(sending));
      controller.close();
    } });
    const signals: string[] = [];
    const result = collectAskReport({ stdout, exited, kill(signal) { signals.push(signal); stop(); } }, model, 0, cancel.signal);
    await stopped;
    cancel.abort();
    reap(1);
    expect(await result).toEqual({ status: "unconfirmed", model, reason: "timeout" });
    expect(signals).toEqual(["SIGKILL"]);
  });

  test("an old worker that rejects the CLI switch reports a startup failure", async () => {
    const stdout = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    const result = await collectAskReport({ stdout, exited: Promise.resolve(2), kill() { throw new Error("already exited"); } }, model, 5_000);
    expect(result).toEqual({ status: "not_sent", model, reason: "worker_failed" });
  });
});

describe("OpenCodex Skydive listener", () => {
  test("requires explicit routing, defaults to no control and rejects ambiguous options before discovery", async () => {
    expect(CAPABILITIES.find(c => c.command.join(" ") === "chatgpt skydive")?.usage).toBe(SKYDIVE_USAGE);
    expect(parseSkydiveArgs(args)).toMatchObject({ port: 10101, control: false, model: "other/vision" });
    expect(parseSkydiveArgs([...args, "--control"])?.control).toBe(true);
    for (const invalid of [[], args.slice(2), [...args, "--model", "bad"], [...args, "--port", "0"],
      [...args, "--worker-dir", "relative"], [...args, "--port", "65536"], [...args, "--unknown"]]) {
      expect(parseSkydiveArgs(invalid)).toBeNull();
    }
    expect(await handleChatgptCommand(["skydive"], "darwin")).toBe(64);
    expect(await handleChatgptCommand(["skydive"], "win32")).toBe(64);
    expect(await handleChatgptCommand(["skydive", "ask"], "win32")).toBe(64);
    expect(await handleChatgptCommand(["skydive", "set"], "win32")).toBe(64);
    expect(await handleChatgptCommand(["skydive", ...args], "freebsd")).toBe(1);
  });

  test("selection follows the public vision capabilities and never a client hint", () => {
    const supported = { id: "public-name", native_id: "other/native", capabilities: { input_modalities: ["image"] } };
    expect(visionIds({ data: [
      supported, supported, null, { id: "unknown" },
      { id: "provider/vision", capabilities: { supports_vision: true } },
      { id: "text", capabilities: { input_modalities: ["text"] } },
      { id: "disabled", capabilities: { input_modalities: ["image"], supports_vision: false } },
      { ...supported, id: "bad\nname" },
    ] })).toEqual(["provider/vision", "public-name"]);
    expect(visionIds({ data: null })).toEqual([]);
    expect(parseSkydiveArgs(["--follow-model", ...args.slice(2)])?.follow).toBe(true);
    expect(parseSkydiveArgs([...args, "--follow-model"])).toBeNull();
    expect(skipsCodexShimAutoRestore("chatgpt", ["chatgpt", "skydive", "set"])).toBe(true);
  });

  test("one-shot requests require an explicit image source, and cannot enable control", async () => {
    expect(CAPABILITIES.find(c => c.command.join(" ") === "chatgpt skydive ask")?.usage).toBe(ASK_USAGE);
    expect(parseAsk(["--image", "a.png", "describe"])).toMatchObject({ screen: false, prompt: "describe" });
    for (const invalid of [["question"], ["--image", "a.png"], ["--image", "a.png", "--screen", "question"],
      ["--screen", "--control", "question"], ["--screen", "--screen", "question"]]) {
      expect(parseAsk(invalid)).toBeNull();
    }
    expect(await handleChatgptCommand(["skydive", "ask", "--screen", "question"], "linux")).toBe(1);
    expect(await handleChatgptCommand(["skydive", "set"], "linux")).toBe(64);
    expect(await handleChatgptCommand(["skydive", "list", "--extra"], "darwin")).toBe(64);
  });

  test("rejects wrong paths, browser origins and unauthorized offers before worker contact", async () => {
    expect(() => skydiveHandler("short", "unused")).toThrow();
    const handle = skydiveHandler(token, "unused");
    const url = "https://localhost/v1/connect";
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    expect((await handle(new Request(url + "/extra"))).status).toBe(404);
    expect((await handle(new Request(url))).status).toBe(405);
    for (const h of [{}, { authorization: "Bearer " + "b".repeat(48) }, { ...headers, origin: "https://example.invalid" }]) {
      expect((await handle(new Request(url, { method: "POST", headers: h }))).status).toBe(401);
    }
    expect((await handle(new Request(url, { method: "POST", headers: { ...headers, "content-encoding": "gzip" } }))).status).toBe(415);
  });

  test("Windows Python is project-local and receives no ambient credentials", () => {
    expect(pythonForWorker("worker root", "win32")).toBe(join("worker root", ".venv", "Scripts", "python.exe"));
    expect(pythonForWorker("worker root", "linux")).toBe(join("worker root", ".venv", "bin", "python"));
    const env = workerEnv(tmpdir());
    expect(Object.keys(env).every(k => ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME"].includes(k))).toBe(true);
    if (process.platform === "win32") {
      expect(env.PATH).toBe(join(process.env.SystemRoot!, "System32"));
      expect(env.TEMP).toBe(tmpdir());
    }
  });

  test("pipe relay receives only the authenticated body and no headers, query or cookies", async () => {
    let calls = 0;
    const handle = skydiveHandler(token, async (body, signal) => {
      calls++;
      expect(signal.aborted).toBe(false);
      expect(new TextDecoder().decode(body)).toBe('{"test":1}');
      return Response.json({ session: { id: "ok" } }, { headers: { "set-cookie": "private" } });
    });
    const url = "https://localhost/realtime/sd?dropped";
    const post = { method: "POST", body: '{"test":1}' };
    const headers = { authorization: "Bearer " + token, "content-type": "application/json", cookie: "private" };
    expect((await handle(new Request(url, post))).status).toBe(401);
    expect((await handle(new Request(url, { ...post, headers: { ...headers, origin: "http://localhost" } }))).status).toBe(401);
    expect(calls).toBe(0);
    const answer = await handle(new Request(url, { ...post, headers }));
    expect(answer.status).toBe(200);
    expect(answer.headers.has("set-cookie")).toBe(false);
    expect(calls).toBe(1);
  });

  test("the preference payload requires a complete private owner and DACL receipt", () => {
    const acl = "U|S-1-5-21-7|S-1-5-21-7|False\nE|0|S-1-5-21-7|4100|1\nA|0|0|0|2032127|S-1-5-21-7|False\nEND\n";
    const plain = '{"model":"demo/eyes"}';
    const body = Buffer.from(plain).toString("base64") + "\n";
    const read = (msg: string) => verifiedPreference(msg, "preference");
    expect(read((acl + body).replaceAll("\n", "\r\n"))).toBe(plain);
    expect(read(acl.replace("4100", "4") + body)).toBeUndefined();
    expect(read(acl.replace("E|0|S-1-5-21-7", "E|0|S-1-5-21-8") + body)).toBeUndefined();
    expect(read(acl + body + body)).toBeUndefined();
    expect(read(acl + "!!!\n")).toBeUndefined();
    expect(read(acl + Buffer.alloc(4097).toString("base64") + "\n")).toBeUndefined();
  });

  test.skipIf(process.platform !== "win32")("only a private, single-link Windows preference is usable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-sd-preference-"));
    try {
      const file = join(dir, "model.json");
      const plain = '{"model":"demo/vision"}';
      writeFileSync(file, plain);
      expect(await windowsPreference(file)).toBeUndefined();
      atomicWriteFileNoFollow(file, plain);
      expect(await windowsPreference(file)).toBe(plain);
      linkSync(file, join(dir, "alias.json"));
      expect(await windowsPreference(file)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, 25000);

  test("a failed preference check leaves the previous model published", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-sd-switch-"));
    const file = join(dir, "model.json");
    const current = () => JSON.parse(readFileSync(file, "utf8")).model;
    try {
      saveModel(file, "old");
      const drafts: string[] = [];
      expect(() => saveModel(file, "new", temp => {
        drafts.push(current(), JSON.parse(readFileSync(temp, "utf8")).model);
        return undefined;
      })).toThrow("Cannot verify");
      expect(drafts).toEqual(["old", "new"]);
      expect(current()).toBe("old");
      expect(readdirSync(dir)).toEqual(["model.json"]);
      saveModel(file, "new");
      expect(current()).toBe("new");
      if (process.platform === "win32") expect(await windowsPreference(file)).toBe('{"model":"new"}\n');
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, 30000);

  test("a correction cancels its superseded selection without replying with the old model", async () => {
    const checks: AbortSignal[] = [];
    const worker = startPipeWorker(process.execPath, ["--no-env-file", "-e", `
      console.log("ready");
      for await (const line of console) {
        const msg = JSON.parse(line);
        if (msg.offer) {
          console.log(JSON.stringify({select:1}));
          console.log(JSON.stringify({select:2}));
        } else {
          console.log(JSON.stringify({status:msg.selection === 2 && msg.model === "new" ? 400 : 409}));
        }
      }
    `, "--", "--follow-parent"], tmpdir(), tmpdir(), async signal => {
      checks.push(signal!);
      if (checks.length > 1) return "new";
      return await new Promise<string>(resolve => {
        signal!.addEventListener("abort", () => resolve("old"), { once: true });
      });
    });
    try {
      expect(await worker.startup).toBe(true);
      const reply = await worker.relay(new ArrayBuffer(1), AbortSignal.timeout(5000));
      expect(reply.status).toBe(400);
      expect(checks.map(check => check.aborted)).toEqual([true, false]);
    } finally {
      await worker.close();
    }
  }, 15000);

  test("a pending preference lookup allows signaling and is aborted during shutdown", async () => {
    let started!: () => void;
    const lookup = new Promise<void>(resolve => { started = resolve; });
    let aborted = false;
    const worker = startPipeWorker(process.execPath, ["--no-env-file", "-e",
      'console.log("ready");console.log(JSON.stringify({select:1}));process.stdin.on("data",()=>console.log(JSON.stringify({status:400})))',
      "--", "--follow-parent"], tmpdir(), tmpdir(), signal => new Promise(resolve => {
        signal!.addEventListener("abort", () => { aborted = true; resolve(undefined); }, { once: true });
        started();
      }));
    try {
      expect(await worker.startup).toBe(true);
      await lookup;
      expect((await worker.relay(new ArrayBuffer(1), new AbortController().signal)).status).toBe(400);
      expect(aborted).toBe(false);
    } finally {
      await worker.close();
    }
    expect(aborted).toBe(true);
  }, 10000);

  test("private worker rejects bad readiness and shuts down by EOF", async () => {
    const worker = startPipeWorker(process.execPath, ["--no-env-file", "-e",
      'console.log("invalid"); process.stdin.resume()'], tmpdir(), tmpdir());
    try {
      expect(await worker.startup).toBe(false);
      expect(worker.isAlive()).toBe(false);
    } finally {
      await worker.close();
    }
  }, 10000);

  test("a disconnected client drains its reply without stopping the listener", async () => {
    const worker = startPipeWorker(process.execPath, ["--no-env-file", "-e",
      'let n=0;console.log("ready");process.stdin.on("data",()=>console.log(JSON.stringify({status:n++ ? 400 : 409})))'], tmpdir(), tmpdir());
    try {
      expect(await worker.startup).toBe(true);
      const stop = new AbortController();
      const first = worker.relay(new ArrayBuffer(2), stop.signal);
      expect((await worker.relay(new ArrayBuffer(1), stop.signal)).status).toBe(409);
      stop.abort();
      expect((await first).status).toBe(502);
      expect(worker.isAlive()).toBe(true);
      const deadline = Date.now() + 2500;
      let status = 409;
      while (status === 409 && Date.now() < deadline) {
        await Bun.sleep(10);
        status = (await worker.relay(new ArrayBuffer(1), new AbortController().signal)).status;
      }
      expect(status).toBe(400);
    } finally {
      await worker.close();
    }
  }, 10000);

  test("cancels a streamed offer as soon as it exceeds 10 MiB", async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(new Uint8Array(10 * 1024 * 1024));
        else if (pulls === 2) controller.enqueue(new Uint8Array(1));
        else controller.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const result = await skydiveHandler(token, "unused")(new Request("https://localhost/v1/connect", {
      method: "POST", body, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }));
    expect(result.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
  });

  test.skipIf(process.platform === "win32")("confines offers to the private socket and strips ambient headers", async () => {
    const dir = mkdtempSync("/tmp/ocx-sd-test-");
    const socket = join(dir, "media.sock");
    const seen: string[] = [];
    const media = Bun.serve({ unix: socket, async fetch(req) {
      seen.push(new URL(req.url).pathname + new URL(req.url).search, await req.text());
      for (const header of ["authorization", "cookie", "x-api-key"]) if (req.headers.has(header)) seen.push(header);
      return Response.json({ session: { id: "test" } }, { headers: { "set-cookie": "ignored" } });
    } });
    try {
      const handle = skydiveHandler(token, socket);
      for (const path of ["/v1/connect", "/realtime/sd", "/realtime/sd/v1/connect"]) {
        const result = await handle(new Request("https://localhost" + path + "?ignored=true", {
          method: "POST", body: "{}", headers: { authorization: "Bearer " + token,
            "content-type": "application/json", cookie: "ignore", "x-api-key": "ignore" },
        }));
        expect(result.status).toBe(200);
        expect(result.headers.has("set-cookie")).toBe(false);
        expect(await result.json()).toEqual({ session: { id: "test" } });
        expect(seen.splice(0)).toEqual(["/v1/connect", "{}"]);
      }
      const boundary = " ".repeat(10 * 1024 * 1024 - 2) + "{}";
      const accepted = await handle(new Request("https://localhost/v1/connect", {
        method: "POST", body: boundary, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      }));
      expect(accepted.status).toBe(200);
      expect(seen[1] === boundary).toBe(true);
    } finally {
      await media.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
