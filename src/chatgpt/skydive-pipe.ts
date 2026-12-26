import { spawn } from "node:child_process";
import { savedModel } from "./skydive-model";
import { workerEnv } from "./skydive-worker";

export type OfferRelay = (body: ArrayBuffer, signal: AbortSignal) => Promise<Response>;

// Only the foreground Bun process listens on TCP. The Windows worker inherits
// private pipes, never the certificate, engine bearer, HTTP headers or proxy keys.
// One offer at a time. A broken exchange closes the channel instead of reusing
// an ambiguous answer for a different peer.
export function startPipeWorker(python: string, args: string[], cwd: string, temp: string,
  readModel = savedModel) {
  const child = spawn(python, args, {
    cwd, env: workerEnv(temp), windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  let ready = false;
  let closed = false;
  let lookup: AbortController | undefined;
  let queued: number | undefined;
  async function select(id: number) {
    // Only one peer and one active turn. Keep at most one check and the
    // latest correction. Never reuse one turn's destination for another.
    queued = id;
    if (lookup) {
      lookup.abort();
      return;
    }
    try {
      while (!closed && queued !== undefined) {
        const selection = queued;
        queued = undefined;
        const check = new AbortController();
        lookup = check;
        try {
          const model = await readModel(check.signal);
          if (!closed && !check.signal.aborted) child.stdin.write(JSON.stringify({ selection, model: model ?? null }) + "\n");
        } catch (error) {
          if (!check.signal.aborted) throw error;
        }
      }
    } catch { stop(); }
    finally { lookup = undefined; }
  }
  let onReady!: (ok: boolean) => void;
  let onEnd!: () => void;
  let onExit!: () => void;
  let pending: ((reply: Response) => void) | undefined;
  const startup = new Promise<boolean>(resolve => { onReady = resolve; });
  const ended = new Promise<void>(resolve => { onEnd = resolve; });
  const exited = new Promise<void>(resolve => { onExit = resolve; });
  const timeout = setTimeout(() => stop(), 30_000);
  function stop() {
    if (closed) return;
    closed = true;
    lookup?.abort();
    clearTimeout(timeout);
    onReady(false);
    pending?.(new Response(null, { status: 502 }));
    onEnd();
    child.stdin.end();
  }
  child.on("error", stop);
  child.once("exit", () => { stop(); onExit(); });
  child.once("close", () => { stop(); onExit(); });
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stdout.once("end", stop);
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (closed) return;
    buffer += chunk;
    if (buffer.length > 1024 * 1024) return stop();
    let pos;
    while (!closed && (pos = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, pos);
      buffer = buffer.slice(pos + 1);
      if (!ready) {
        if (line !== "ready") return stop();
        ready = true;
        clearTimeout(timeout);
        onReady(true);
        continue;
      }
      try {
        const msg = JSON.parse(line);
        if (Number.isSafeInteger(msg.select) && args.includes("--follow-parent")) {
          // The peer cannot provide a path. Only the CLI reads the Windows ACL.
          void select(msg.select);
        } else if (pending && msg.status === 200 && msg.answer?.transport?.type === "webrtc") {
          pending(Response.json(msg.answer));
        } else if (pending && [400, 409, 413].includes(msg.status)) {
          pending(new Response(null, { status: msg.status }));
        } else stop();
      } catch { stop(); }
    }
  });
  const relay: OfferRelay = async (body, signal) => {
    if (!ready || closed || signal.aborted) return new Response(null, { status: 502 });
    if (pending) return new Response(null, { status: 409 });
    return new Promise<Response>(resolve => {
      // A disconnected second client must not kill the active peer. Keep
      // this slot until its reply has been drained, even if nobody is waiting.
      const abandon = () => resolve(new Response(null, { status: 502 }));
      const drain = setTimeout(stop, 20_000);
      pending = reply => {
        clearTimeout(drain);
        signal.removeEventListener("abort", abandon);
        pending = undefined;
        resolve(reply);
      };
      signal.addEventListener("abort", abandon, { once: true });
      // Base64 prevents a multiline or malformed offer from injecting a new frame.
      child.stdin.write(JSON.stringify({ offer: Buffer.from(body).toString("base64") }) + "\n");
    });
  };
  return {
    startup, ended, relay, isAlive: () => ready && !closed && child.exitCode === null,
    async close() {
      stop();
      // The venv executable can be a redirector. EOF goes to the actual
      // interpreter, whose shutdown deadline expires before this fallback.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([exited, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            if (child.exitCode === null) child.kill();
            resolve();
          }, 14_000);
        })]);
      } finally {
        clearTimeout(timer);
        child.stdout.destroy();
        child.stdin.destroy();
      }
    },
  };
}
