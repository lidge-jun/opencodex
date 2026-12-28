import { createServer, type Socket } from "node:net";
import { assertSafePort } from "../drive/guards";
import { allocateLoopbackPort } from "../drive/loopback";
import type { AbortedUpload, OtherRequest, TargetName, UpstreamDispatchRecord, UpstreamInspectResponse } from "../verifier/types";
import { cases, M1_SCENARIOS, scenario } from "./cases";
import { receive, type Head } from "./http";
import { play, sendJson } from "./playback";
import { Timeline } from "./timeline";

function parsed(body: Buffer) {
  try { return JSON.parse(body.toString()); } catch { return null; }
}

// Bound both retained bytes and metadata. Reservations last until reset because the
// inspection record retains even incomplete bodies, including requests receiving a 404.
const EPOCH_BYTES = 4 * 1024 * 1024;
const MAX_REQUESTS = 256;

class Epoch {
  private budget = EPOCH_BYTES;
  private requests = 0;

  private recovery?: Socket;

  begin(socket: Socket, controls: boolean) {
    // A failed diagnostic epoch still needs to accept POST /control/reset. Give
    // just one recovery request a separate, bounded head + body allowance.
    if (this.problem) {
      if (!controls || this.recovery) throw this.problem;
      this.recovery = socket;
      this.active.add(socket);
      let remaining = 8192;
      socket.once("close", () => { this.recovery = undefined; });
      return {
        epoch: this,
        recovery: true,
        reserve(bytes: number) {
          remaining -= bytes;
          if (remaining < 0) throw new Error("Reset request exceeds recovery budget");
        },
      };
    }
    this.active.add(socket);
    if (++this.requests > MAX_REQUESTS) throw new Error("Simulator epoch budget exceeded");
    return {
      epoch: this,
      recovery: false,
      reserve: (bytes: number) => {
        if (this.problem) throw this.problem;
        this.budget -= bytes;
        if (this.budget < 0) throw new Error("Simulator epoch budget exceeded");
      },
    };
  }

  readonly timeline = new Timeline();
  readonly active = new Set<Socket>();
  readonly waiting = new Map<string, Set<() => void>>();
  readonly released = new Set<string>();
  readonly dispatches: UpstreamDispatchRecord[] = [];
  readonly dispatchesByTarget = { p1: 0, p2: 0 };
  readonly abortedUploads: AbortedUpload[] = [];
  readonly otherRequests: OtherRequest[] = [];
  readonly spec;
  admittedRequests = 0;
  receivedRequests = 0;
  problem?: Error;

  constructor(readonly id: string) {
    this.spec = scenario(id).value;
    for (const step of this.spec.steps) if (step.do === "release") this.waiting.set(step.gate, new Set());
  }

  stop() {
    for (const socket of this.active) socket.destroy();
  }

  release(name: string) {
    const waiters = this.waiting.get(name);
    if (!waiters) throw new Error("Unknown gate " + name);
    const wasWaiting = waiters.size > 0;
    this.timeline.mark("gate:" + name);
    this.released.add(name);
    for (const wake of waiters) wake();
    return { ok: true, released: true, wasWaiting };
  }

  wait(name: string, signal: AbortSignal) {
    if (this.released.has(name)) return Promise.resolve();
    const waiters = this.waiting.get(name)!;
    this.timeline.mark("waiting:" + name);
    return new Promise<void>((resolve) => {
      const wake = () => {
        signal.removeEventListener("abort", wake);
        waiters.delete(wake);
        resolve();
      };
      waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  async settled() {
    const deadline = performance.now() + 1000;
    while (this.otherRequests.some(r => r.bodyBase64 === null) && performance.now() < deadline) await Bun.sleep(10);
    return structuredClone(this.inspect());
  }

  inspect(): UpstreamInspectResponse & { admittedRequests: number; abortedUploads: AbortedUpload[] } {
    if (this.problem) throw this.problem;
    return {
      scenario: this.id, activeResponses: this.active.size, receivedRequests: this.receivedRequests, admittedRequests: this.admittedRequests,
      abortedUploads: this.abortedUploads.toSorted((a, b) => a.received - b.received),
      otherRequests: this.otherRequests, dispatches: this.dispatches, dispatchesByTarget: this.dispatchesByTarget,
      gates: Object.fromEntries([...this.waiting].map(([name, set]) => [name, { waiting: set.size > 0, released: this.released.has(name) }])),
    };
  }

  admit(socket: Socket, connection: number, head: Head, close: boolean) {
    const { method, path, rawHeaders } = head;
    this.active.add(socket);
    const target = /^\/(p[12])\/v1\/responses(?:\?|$)/.exec(path)?.[1] as TargetName | undefined;
    if (!target || method !== "POST") {
      const other: OtherRequest = { method, path, rawHeaders, rawHeadBase64: head.rawHeadBase64, aborted: false, bodyBase64: null };
      this.otherRequests.push(other);
      return {
        complete: async (body: Buffer) => {
          this.active.delete(socket);
          other.bodyBase64 = body.toString("base64");
          sendJson(socket, 404, { error: "Unscripted request" }, close);
        },
        broken: (body: Buffer) => {
          this.active.delete(socket);
          other.bodyBase64 = body.toString("base64");
          other.aborted = true;
        },
      };
    }
    const startedAtMs = Date.now();
    this.admittedRequests++;
    const received = ++this.receivedRequests;
    // PH-05 consumers inspect an upload here until it becomes a dispatch. On abort
    // keep that view and the ordered PH-06 record backed by the same partial bytes.
    const upload: OtherRequest = { method, path, rawHeaders, aborted: false, bodyBase64: null };
    this.otherRequests.push(upload);
    return {
      broken: (bytes: Buffer) => {
        upload.aborted = true;
        upload.bodyBase64 = bytes.toString("base64");
        this.abortedUploads.push({
          received, target, method, path, rawHeaders, rawHeadBase64: head.rawHeadBase64,
          aborted: true, bodyBase64: upload.bodyBase64,
        });
        this.active.delete(socket);
      },
      complete: async (body: Buffer) => {
        this.otherRequests.splice(this.otherRequests.indexOf(upload), 1);
        const seq = this.dispatches.length + 1;
        const name = this.spec.expect.dispatches[seq - 1]?.id ?? "extra" + seq;
        this.timeline.mark(name + ".request");
        const record: UpstreamDispatchRecord = {
          ...head, target, seq, connection, scenario: this.id, startedAtMs,
          body: parsed(body), bodyBase64: body.toString("base64"), aborted: false, abortedAtMs: null,
          completed: false, statusSent: null, rstInjected: false,
        };
        this.dispatches.push(record);
        let index = this.dispatchesByTarget[target]++;
        const entry = this.spec.upstreams[target]?.script.find(({ times }) => {
          if (index < times) return true;
          index -= times;
          return false;
        });
        if (!entry || entry.match.path !== path || entry.match.method !== method) {
          this.active.delete(socket);
          sendJson(socket, 404, { error: "No matching reply" }, true);
          return;
        }
        const controller = new AbortController();
        const signal = controller.signal;
        const abort = () => {
          if (signal.aborted) return;
          record.aborted = true;
          record.abortedAtMs = Date.now();
          controller.abort();
        };
        socket.once("close", abort);
        socket.once("end", abort);
        try {
          const reply = entry.reply;
          await play(socket, reply, close, signal, gate => this.wait(gate, signal),
            () => { record.statusSent = reply.status; },
            () => {
              record.completed = (reply.end ?? "complete") === "complete";
              record.rstInjected = reply.end === "reset";
            });
        } finally {
          socket.off("close", abort);
          socket.off("end", abort);
          this.timeline.mark(name + ".closed");
          this.active.delete(socket);
        }
      },
    };
  }
}

export type Simulator = Awaited<ReturnType<typeof startUpstreamServer>>;
const local = new Map<string, Simulator>();
export const localSimulator = (url: string) => local.get(url);

export async function startUpstreamServer(options: { port?: number; initialScenario?: string; controls?: boolean } = {}) {
  const port = assertSafePort(options.port || await allocateLoopbackPort());
  const baseUrl = "http://127.0.0.1:" + port;
  let epoch = new Epoch(options.initialScenario ?? M1_SCENARIOS[0]!);
  const sockets = new Set<Socket>();
  let connections = 0;
  const reset = (id: string) => {
    epoch.stop();
    epoch = new Epoch(id);
  };
  const server = createServer((socket) => {
    const connection = ++connections;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    socket.setTimeout(35_000, () => socket.destroy());
    receive(socket, () => epoch.begin(socket, options.controls !== false), ({ epoch: current, recovery }, head) => {
      const { path, method, headers } = head;
      if (recovery && (method !== "POST" || path !== "/control/reset")) throw current.problem;
      current.active.delete(socket);
      const close = recovery || headers.connection?.toLowerCase() === "close";
      const control = method === "GET" ? path === "/control/inspect" || path === "/control/health"
        : method === "POST" && (path === "/control/reset" || path === "/control/release");
      if (options.controls === false || !control) return current.admit(socket, connection, head, close);
      if (path === "/control/release") current.admittedRequests++;
      return {
        broken: () => {},
        complete: async (body: Buffer) => {
          const send = (status: number, data: unknown) => sendJson(socket, status, data, close);
          if (method === "GET" && path === "/control/health") return send(200, { ok: true });
          if (method === "GET" && path === "/control/inspect") {
            return send(200, await current.settled());
          }
          const input = parsed(body);
          if (method !== "POST" || !input || typeof input !== "object" || Array.isArray(input)) return send(400, { ok: false });
          if (path === "/control/reset" && cases.has(input.scenario)) {
            if (current !== epoch) return send(409, { ok: false });
            reset(input.scenario);
            return send(200, { ok: true, scenario: input.scenario });
          }
          if (path === "/control/release") {
            if (current !== epoch) return send(409, { ok: false });
            const name = "gate" in input ? input.gate : [...current.waiting.keys()][0];
            if (current.waiting.has(name)) return send(200, current.release(name));
          }
          send(400, { ok: false });
        },
      };
    }, (reason, token) => {
      const owner = token?.epoch ?? epoch;
      owner.active.delete(socket);
      if (owner.problem) return;
      owner.problem = reason instanceof Error ? reason : new Error(String(reason));
      owner.stop();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>((resolve, reject) => {
    local.delete(baseUrl);
    for (const socket of sockets) socket.destroy();
    server.close(error => error ? reject(error) : resolve());
  });
  const simulator = {
    server, port, baseUrl, reset, close, release: (name: string) => epoch.release(name),
    isWaiting: (name: string) => !!epoch.waiting.get(name)?.size,
    inspect: () => epoch.inspect(), settled: () => epoch.settled(),
    async afterStop() {
      const deadline = performance.now() + 1000;
      while (sockets.size && performance.now() < deadline) await Bun.sleep(10);
      if (sockets.size) throw new Error("Engine left " + sockets.size + " upstream sockets open");
      return epoch.settled();
    },
    get timeline() { return epoch.timeline; },
  };
  local.set(baseUrl, simulator);
  return simulator;
}
