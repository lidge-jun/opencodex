import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dispatchScenario } from "./scenarios";
import {
  isGateName,
  isScenarioId,
  type ControlInspectResponse,
  type ControlReleaseResponse,
  type ControlResetResponse,
  type GateName,
  type OtherRequest,
  type ReadyPayload,
  type ScenarioId,
  type TargetName,
  type UpstreamDispatchRecord,
} from "./types";

interface GateInternal {
  released: boolean;
  waiters: Set<() => void>;
}

interface EpochState {
  scenario: ScenarioId;
  nextSeq: number;
  admittedRequests: number;
  receivedRequests: number;
  otherRequests: OtherRequest[];
  dispatches: UpstreamDispatchRecord[];
  dispatchesByTarget: Record<TargetName, number>;
  gates: Record<GateName, GateInternal>;
  activeAborts: Set<AbortController>;
  activeResponses: Set<ServerResponse>;
  markResetting: () => void;
  isResetting: () => boolean;
}

function createEpoch(scenario: ScenarioId): EpochState {
  let resetting = false;
  return {
    scenario,
    nextSeq: 0,
    admittedRequests: 0,
    receivedRequests: 0,
    otherRequests: [],
    dispatches: [],
    dispatchesByTarget: { p1: 0, p2: 0 },
    gates: {
      r01_completion: { released: false, waiters: new Set() },
      r07a_close: { released: false, waiters: new Set() },
      r07c_rst: { released: false, waiters: new Set() },
    },
    activeAborts: new Set(),
    activeResponses: new Set(),
    markResetting: () => {
      resetting = true;
    },
    isResetting: () => resetting,
  };
}

function destroyResponseHard(res: ServerResponse, req?: IncomingMessage): void {
  const sock = req?.socket ?? res.socket;
  if (sock && !sock.destroyed) {
    sock.destroy();
    return;
  }
  if (!res.destroyed && !res.writableEnded) {
    res.destroy();
  }
}

function teardownEpoch(epoch: EpochState): void {
  epoch.markResetting();
  for (const gate of Object.values(epoch.gates)) {
    gate.waiters.clear();
  }
  for (const controller of epoch.activeAborts) {
    controller.abort();
  }
  epoch.activeAborts.clear();
  for (const res of epoch.activeResponses) {
    if (!res.destroyed && !res.writableEnded) {
      destroyResponseHard(res);
    }
  }
  epoch.activeResponses.clear();
}

const connections = new WeakMap<Socket, number>();
let connectionCount = 0;

/** The number of a TCP connection, in the order in which connections first sent a request. */
export function connectionNumber(socket: Socket): number {
  const number = connections.get(socket) ?? ++connectionCount;
  connections.set(socket, number);
  return number;
}

/** Every header line as received. What may vary per run is the comparator's decision, so nothing is dropped here. */
export function pairHeaders(rawHeaders: readonly string[]): [string, string][] {
  return rawHeaders.flatMap((name, index) => (index % 2 === 0 ? [[name, rawHeaders[index + 1] ?? ""] as [string, string]] : []));
}

/** The same headers by name, as Node merges them. */
function recordHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const key of Object.keys(headers).sort()) {
    const lower = key.toLowerCase();
    const value = headers[key];
    if (value !== undefined) {
      out[lower] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return out;
}

interface RawBodyResult {
  bytes: Buffer;
  raw: string;
  aborted: boolean;
}

function readRawBody(req: IncomingMessage, signal?: AbortSignal): Promise<RawBodyResult> {
  if (signal?.aborted || req.aborted || (!req.complete && req.destroyed)) {
    return Promise.resolve({ bytes: Buffer.alloc(0), raw: "", aborted: true });
  }
  return new Promise<RawBodyResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (aborted: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      const bytes = Buffer.concat(chunks);
      resolve({ bytes, raw: bytes.toString("utf8"), aborted });
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    };
    const onEnd = () => {
      finish(false);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      finish(true);
    };
    const onClose = () => {
      if (!req.complete) {
        finish(true);
      }
    };
    const onSignalAbort = () => {
      finish(true);
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      signal?.removeEventListener("abort", onSignalAbort);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
    req.once("close", onClose);
    signal?.addEventListener("abort", onSignalAbort, { once: true });
  });
}

/** A request whose body has not arrived yet. */
function openRequest(req: IncomingMessage): OtherRequest {
  return { method: req.method ?? "", path: req.url ?? "", rawHeaders: pairHeaders(req.rawHeaders), bodyBase64: null, aborted: false };
}

/** How long an inspection waits for the end of the requests that are still open. */
const OPEN_REQUEST_WAIT_MS = 1_000;

async function waitForOpenRequests(requests: readonly OtherRequest[]): Promise<void> {
  const deadline = Date.now() + OPEN_REQUEST_WAIT_MS;
  while (requests.some((request) => request.bodyBase64 === null) && Date.now() < deadline) await Bun.sleep(5);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

export interface UpstreamServerHandle {
  server: http.Server;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startUpstreamServer(options?: {
  port?: number;
  initialScenario?: ScenarioId;
}): Promise<UpstreamServerHandle> {
  const listenPort = options?.port ?? 0;
  let epoch = createEpoch(options?.initialScenario ?? "R01");
  const sockets = new Set<Socket>();

  const waitForGate = (
    currentEpoch: EpochState,
    gateName: GateName,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const gate = currentEpoch.gates[gateName];
    if (gate.released) return Promise.resolve(true);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onRelease = () => {
        signal.removeEventListener("abort", onAbort);
        gate.waiters.delete(onRelease);
        resolve(true);
      };
      const onAbort = () => {
        gate.waiters.delete(onRelease);
        resolve(false);
      };
      gate.waiters.add(onRelease);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const handleDispatch = async (
    req: IncomingMessage,
    res: ServerResponse,
    target: TargetName,
    pathname: string,
  ): Promise<void> => {
    const currentEpoch = epoch;
    currentEpoch.admittedRequests += 1;
    currentEpoch.receivedRequests += 1;
    const startedAtMs = Date.now();
    const abortController = new AbortController();
    currentEpoch.activeAborts.add(abortController);
    currentEpoch.activeResponses.add(res);

    let onReqAborted: (() => void) | null = null;
    let onResClose: (() => void) | null = null;
    let onResError: (() => void) | null = null;
    let serverDestroyed = false;
    let record: UpstreamDispatchRecord | null = null;
    // Kept with the other requests until it becomes a dispatch. An upload that breaks off stays there.
    const upload = openRequest(req);
    currentEpoch.otherRequests.push(upload);

    try {
      const body = await readRawBody(req, abortController.signal);
      if (
        body.aborted ||
        currentEpoch.isResetting() ||
        currentEpoch !== epoch ||
        abortController.signal.aborted ||
        res.destroyed
      ) {
        Object.assign(upload, { bodyBase64: body.bytes.toString("base64"), aborted: true });
        destroyResponseHard(res, req);
        return;
      }
      currentEpoch.otherRequests.splice(currentEpoch.otherRequests.indexOf(upload), 1);

      const rawBody = body.raw;
      let parsedBody: unknown = null;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      currentEpoch.nextSeq += 1;
      currentEpoch.dispatchesByTarget[target] += 1;
      const targetAttempt = currentEpoch.dispatchesByTarget[target];

      record = {
        seq: currentEpoch.nextSeq,
        target,
        scenario: currentEpoch.scenario,
        method: req.method ?? "POST",
        path: req.url ?? pathname,
        headers: recordHeaders(req.headers),
        connection: connectionNumber(req.socket),
        rawHeaders: pairHeaders(req.rawHeaders),
        body: parsedBody,
        bodyBase64: body.bytes.toString("base64"),
        startedAtMs,
        aborted: false,
        abortedAtMs: null,
        completed: false,
        statusSent: null,
        rstInjected: false,
      };
      currentEpoch.dispatches.push(record);

      const activeRecord = record;
      const markClientAbort = () => {
        if (serverDestroyed || currentEpoch.isResetting() || activeRecord.completed || res.writableFinished) {
          return;
        }
        if (!activeRecord.aborted) {
          activeRecord.aborted = true;
          activeRecord.abortedAtMs = Date.now();
        }
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
      };

      onReqAborted = () => markClientAbort();
      onResClose = () => {
        if (!activeRecord.completed && !res.writableFinished) {
          markClientAbort();
        }
      };
      onResError = () => {
        if (!activeRecord.completed) {
          markClientAbort();
        }
      };

      req.once("aborted", onReqAborted);
      res.once("close", onResClose);
      res.once("error", onResError);

      if (req.aborted || res.destroyed || (!req.complete && req.destroyed)) {
        markClientAbort();
      }

      await dispatchScenario(currentEpoch.scenario, {
        req,
        res,
        record: activeRecord,
        target,
        targetAttempt,
        abortSignal: abortController.signal,
        waitForGate: (gate, signal) => waitForGate(currentEpoch, gate, signal),
        markServerDestroy: () => {
          serverDestroyed = true;
        },
      });
    } catch (err) {
      if (!record?.completed && !serverDestroyed && !currentEpoch.isResetting() && !res.destroyed) {
        res.destroy();
      }
      if (!currentEpoch.isResetting()) {
        process.stderr.write(`[upstream] dispatchScenario(${currentEpoch.scenario}) error: ${err instanceof Error ? err.message : String(err)}\n`);
        throw err;
      }
    } finally {
      if (onReqAborted) req.off("aborted", onReqAborted);
      if (onResClose) res.off("close", onResClose);
      if (onResError) res.off("error", onResError);
      currentEpoch.activeAborts.delete(abortController);
      currentEpoch.activeResponses.delete(res);
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (method === "GET" && pathname === "/control/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "GET" && pathname === "/control/inspect") {
      await waitForOpenRequests(epoch.otherRequests);
      const payload: ControlInspectResponse = {
        scenario: epoch.scenario,
        activeResponses: epoch.activeResponses.size,
        admittedRequests: epoch.admittedRequests,
        receivedRequests: epoch.receivedRequests,
        otherRequests: epoch.otherRequests,
        dispatches: epoch.dispatches,
        dispatchesByTarget: { ...epoch.dispatchesByTarget },
        gates: {
          r01_completion: {
            waiting: epoch.gates.r01_completion.waiters.size > 0,
            released: epoch.gates.r01_completion.released,
          },
          r07a_close: {
            waiting: epoch.gates.r07a_close.waiters.size > 0,
            released: epoch.gates.r07a_close.released,
          },
          r07c_rst: {
            waiting: epoch.gates.r07c_rst.waiters.size > 0,
            released: epoch.gates.r07c_rst.released,
          },
        },
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === "POST" && pathname === "/control/reset") {
      const body = await readRawBody(req);
      if (body.aborted || res.destroyed) {
        destroyResponseHard(res, req);
        return;
      }
      const parsed = parseJsonBody(body.raw);
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        sendJson(res, 400, { ok: false, error: "invalid JSON body" });
        return;
      }
      const scenario = parsed.value.scenario;
      if (!isScenarioId(scenario)) {
        sendJson(res, 400, { ok: false, error: "invalid scenario" });
        return;
      }
      teardownEpoch(epoch);
      epoch = createEpoch(scenario);
      const response: ControlResetResponse = { ok: true, scenario };
      sendJson(res, 200, response);
      return;
    }

    if (method === "POST" && pathname === "/control/release") {
      const targetEpoch = epoch;
      targetEpoch.admittedRequests += 1;
      const body = await readRawBody(req);
      if (body.aborted || res.destroyed) {
        destroyResponseHard(res, req);
        return;
      }
      const parsed = parseJsonBody(body.raw);
      if (!parsed.ok || !isPlainObject(parsed.value)) {
        sendJson(res, 400, { ok: false, error: "invalid JSON body" });
        return;
      }
      const hasGate = "gate" in parsed.value;
      const gateName = hasGate ? parsed.value.gate : "r01_completion";
      if (!isGateName(gateName)) {
        sendJson(res, 400, { ok: false, error: "unknown gate" });
        return;
      }
      if (targetEpoch !== epoch || targetEpoch.isResetting()) {
        sendJson(res, 409, { ok: false, error: "release crossed reset epoch" });
        return;
      }
      const gate = targetEpoch.gates[gateName];
      const wasWaiting = gate.waiters.size > 0;
      gate.released = true;
      const waiters = Array.from(gate.waiters);
      gate.waiters.clear();
      for (const wake of waiters) {
        wake();
      }
      const response: ControlReleaseResponse = {
        ok: true,
        released: true,
        wasWaiting,
      };
      sendJson(res, 200, response);
      return;
    }

    if (method === "POST" && pathname === "/p1/v1/responses") {
      await handleDispatch(req, res, "p1", pathname);
      return;
    }

    if (method === "POST" && pathname === "/p2/v1/responses") {
      await handleDispatch(req, res, "p2", pathname);
      return;
    }

    const other = openRequest(req);
    epoch.otherRequests.push(other);
    const body = await readRawBody(req);
    Object.assign(other, { bodyBase64: body.bytes.toString("base64"), aborted: body.aborted });
    sendJson(res, 404, { ok: false, error: "not found" });
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  server.on("connection", (socket: Socket) => {
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address.port !== "number") {
    throw new Error("failed to determine bound loopback port");
  }
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      teardownEpoch(epoch);
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    })();
    return closePromise;
  };

  return { server, port, baseUrl, close };
}

function parseCliPort(argv: string[]): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--port") {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --port value: ${String(next)}`);
      }
      return parsed;
    }
    if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length));
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`invalid --port value: ${arg}`);
      }
      return parsed;
    }
  }
  return 0;
}

if (import.meta.main) {
  const port = parseCliPort(process.argv.slice(2));
  const handle = await startUpstreamServer({ port });

  const ready: ReadyPayload = { port: handle.port, baseUrl: handle.baseUrl };
  process.stdout.write(`READY ${JSON.stringify(ready)}\n`);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle.close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
