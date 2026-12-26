import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { chooseModel, localProxy, modelFile, savedModel, validSelector } from "./skydive-model";
import { askSkydive } from "./skydive-ask";

export const SKYDIVE_USAGE = "ocx chatgpt skydive (--model <id> | --follow-model) --cert <pem> --key <pem> --token-file <path> [--port <port>] [--worker-dir <absolute-path>] [--control]";
const paths = new Set(["/realtime/sd", "/realtime/sd/v1/connect", "/v1/connect"]);
const MAX_OFFER = 10 * 1024 * 1024;

export function parseSkydiveArgs(args: string[]) {
  const values = new Map<string, string>();
  const keys = new Set(["--model", "--cert", "--key", "--token-file", "--port", "--worker-dir"]);
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (values.has(key)) return null;
    if (key === "--control" || key === "--follow-model") {
      values.set(key, "true");
      continue;
    }
    const value = args[++i];
    if (!keys.has(key) || !value?.trim() || value.startsWith("-") || /[\0\r\n]/.test(value)) return null;
    values.set(key, value);
  }
  const model = values.get("--model");
  const cert = values.get("--cert");
  const key = values.get("--key");
  const tokenFile = values.get("--token-file");
  const workerDir = values.get("--worker-dir") ?? join(import.meta.dir, "../../native/skydive");
  const port = values.get("--port") ?? "10101";
  const follow = values.has("--follow-model");
  if ((follow ? model !== undefined : !validSelector(model)) || !cert || !key || !tokenFile || !isAbsolute(workerDir)
    || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return null;
  return { model, follow, cert, key, tokenFile, port: Number(port), workerDir, control: values.has("--control") };
}

// Only the JSON offer crosses into the private media worker. In particular no
// client auth, cookies, routing headers or query parameters reach the proxy.
export function skydiveHandler(token: string, socket: string) {
  if (!/^[a-zA-Z0-9]{32,256}$/.test(token)) throw new Error("Invalid engine token");
  const expected = Buffer.from("Bearer " + token);
  return async (req: Request): Promise<Response> => {
    if (!paths.has(new URL(req.url).pathname)) return new Response(null, { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const supplied = Buffer.from(req.headers.get("authorization") ?? "");
    if (req.headers.has("origin") || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return new Response(null, { status: 401 });
    }
    if (req.headers.has("content-encoding") || req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return new Response(null, { status: 415 });
    }
    try {
      // Load the relay only for offers so CLI discovery stays lightweight.
      const { readBodyCapped } = await import("../server/live");
      const body = await readBodyCapped(req.body, MAX_OFFER, () => "Skydive offer too large", req.signal);
      if (body instanceof Response) return new Response(null, { status: 413 });
      const answer = await fetch("http://localhost/v1/connect", {
        unix: socket, method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        body, signal: AbortSignal.any([req.signal, AbortSignal.timeout(18_000)]),
      } as RequestInit);
      if (answer.status !== 200) {
        await answer.body?.cancel();
        return new Response(null, { status: [400, 409, 413, 415].includes(answer.status) ? answer.status : 502 });
      }
      return Response.json(await answer.json(), { headers: { "cache-control": "no-store" } });
    } catch {
      return new Response(null, { status: 502 });
    }
  };
}

type Options = NonNullable<ReturnType<typeof parseSkydiveArgs>>;

export async function serveSkydive(options: Options, proxy: { port: number; pid: number }, stop: AbortSignal,
  ready: (port: number) => void) {
  const { model, workerDir, port, control } = options;
  if (options.follow && !savedModel()) {
    console.error("First run ocx chatgpt skydive set <id>.");
    return 1;
  }
  const python = join(workerDir, ".venv/bin/python");
  const script = join(workerDir, "engine.py");
  if (!existsSync(python) || !existsSync(script) || !existsSync(join(workerDir, "protocol.py"))) {
    console.error("Skydive media worker missing. Install native/skydive/requirements.txt in its .venv or specify --worker-dir.");
    return 1;
  }
  // Keep the Unix path short enough for Darwin even with a long user TMPDIR.
  const dir = mkdtempSync("/tmp/ocx-sd-");
  const socket = join(dir, "media.sock");
  let child: Bun.Subprocess | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let notify!: () => void;
  const stopped = new Promise<void>(resolve => { notify = resolve; });
  stop.addEventListener("abort", notify, { once: true });
  try {
    const handler = skydiveHandler(readFileSync(options.tokenFile, "utf8").trim(), socket);
    const tls = { cert: readFileSync(options.cert), key: readFileSync(options.key) };
    if (stop.aborted) return 0;
    child = Bun.spawn([python, "-B", "-E", "-s", script, "--socket", socket,
      ...(options.follow ? ["--model-file", modelFile()] : ["--model", model!]), "--proxy-port", String(proxy.port), "--proxy-pid", String(proxy.pid),
      ...(control ? ["--control"] : [])], {
      cwd: workerDir, stdin: "pipe", stdout: "ignore", stderr: "ignore",
      env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
    });
    const deadline = Date.now() + 30_000;
    while (!existsSync(socket)) {
      if (stop.aborted) return 0;
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
        console.error("Skydive media worker did not start. Check its Python environment.");
        return 1;
      }
      await Bun.sleep(50);
    }
    server = Bun.serve({ hostname: "127.0.0.1", port, tls, maxRequestBodySize: MAX_OFFER,
      idleTimeout: 25, fetch: handler, error: () => new Response(null, { status: 502 }) });
    ready(server.port!);
    await Promise.race([stopped, child.exited]);
    if (stop.aborted) return 0;
    console.error("Skydive media worker exited. Listener stopped.");
    return 1;
  } finally {
    stop.removeEventListener("abort", notify);
    await server?.stop(true);
    if (child) {
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(2000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runSkydive(args: string[], platform: NodeJS.Platform = process.platform): Promise<number> {
  try {
    if (args[0] === "ask") return await askSkydive(args.slice(1), platform);
    if (args[0] === "list" || args[0] === "set") {
      if (args[0] === "list" ? args.length !== 1 : args.length !== 2 || !validSelector(args[1])) {
        console.error("Usage: ocx chatgpt skydive list | set <id>");
        return 64;
      }
      const proxy = await localProxy();
      if (!proxy) { console.error("Skydive requires a running OpenCodex IPv4 loopback proxy."); return 1; }
      return await chooseModel(proxy.port, args[1]);
    }
  } catch {
    console.error("Skydive command failed. Check local proxy access, worker installation and file permissions.");
    return 1;
  }
  const options = parseSkydiveArgs(args);
  if (!options) {
    console.error(SKYDIVE_USAGE);
    return 64;
  }
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    const live = await localProxy();
    if (!live || live.port === options.port) {
      console.error("Skydive requires a running OpenCodex IPv4 loopback proxy on a different port.");
      return 1;
    }
    return await serveSkydive(options, live, stop.signal, port => {
      console.log(`OpenCodex Skydive listener ready at https://localhost:${port}/realtime/sd`);
      console.log("Requires a compatible external engine setting. No app has been reconfigured. Ctrl-C stops the listener.");
      console.log(options.follow ? "Following the saved Skydive model for each request." : `Pinned model: ${options.model}`);
      if (options.control) console.log("Control enabled. The peer may receive a move or left click per request.");
    });
  } catch {
    console.error("Skydive startup failed. Check the local certificate, key, dedicated token file and port.");
    return 1;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}
