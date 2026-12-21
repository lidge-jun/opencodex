import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pythonForWorker, workerEnv } from "../../src/chatgpt/skydive-worker";
import { startPipeWorker } from "../../src/chatgpt/skydive-pipe";
import { tmpdir } from "node:os";
import { parseSkydiveArgs, skydiveHandler, SKYDIVE_USAGE } from "../../src/chatgpt/skydive";
import { visionIds } from "../../src/chatgpt/skydive-model";
import { ASK_USAGE, parseAsk } from "../../src/chatgpt/skydive-ask";
import { skipsCodexShimAutoRestore } from "../../src/cli/preflight-exemptions";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { handleChatgptCommand } from "../../src/cli/chatgpt-command";

const args = ["--model", "other/vision", "--cert", "local.pem", "--key", "local.key", "--token-file", "file"];
const token = "a".repeat(48);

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
    } finally {
      await media.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
