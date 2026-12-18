import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dispatchScenario } from "./scenarios";
import {
  isScenarioId,
  type ControlInspectResponse,
  type ControlReleaseResponse,
  type ControlResetResponse,
  type GateName,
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
    dispatches: [],
    dispatchesByTarget: { p1: 0, p2: 0 },
    gates: {
      r01_completion: { released: false, waiters: new Set() },
    },
    activeAborts: new Set(),
    activeResponses: new Set(),
    markResetting: () => {
      resetting = true;
    },
    isResetting: () => resetting,
  };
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
      res.destroy();
    }
  }
  epoch.activeResponses.clear();
}

function normalizeHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
  });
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
    const startedAtMs = Date.now();
    const rawBody = await readRawBody(req);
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

    const record: UpstreamDispatchRecord = {
      seq: currentEpoch.nextSeq,
      target,
      scenario: currentEpoch.scenario,
      method: req.method ?? "POST",
      path: pathname,
      headers: normalizeHeaders(req.headers),
      body: parsedBody,
      startedAtMs,
      aborted: false,
      abortedAtMs: null,
      completed: false,
      statusSent: null,
    };
    currentEpoch.dispatches.push(record);

    const abortController = new AbortController();
    currentEpoch.activeAborts.add(abortController);
    currentEpoch.activeResponses.add(res);

    let serverDestroyed = false;
    const markClientAbort = () => {
      if (serverDestroyed || currentEpoch.isResetting() || record.completed || res.writableFinished) {
        return;
      }
      if (!record.aborted) {
        record.aborted = true;
        record.abortedAtMs = Date.now();
      }
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
    };

    const onReqAborted = () => markClientAbort();
    const onResClose = () => {
      if (!record.completed && !res.writableFinished) {
        markClientAbort();
      }
    };
    const onResError = () => {
      if (!record.completed) {
        markClientAbort();
      }
    };

    req.once("aborted", onReqAborted);
    res.once("close", onResClose);
    res.once("error", onResError);

    if (req.aborted || res.destroyed || (!req.complete && req.destroyed)) {
      markClientAbort();
    }

    try {
      await dispatchScenario(currentEpoch.scenario, {
        req,
        res,
        record,
        target,
        targetAttempt,
        abortSignal: abortController.signal,
        waitForGate: (gate, signal) => waitForGate(currentEpoch, gate, signal),
        markServerDestroy: () => {
          serverDestroyed = true;
        },
      });
    } catch {
      if (!record.completed && !serverDestroyed && !currentEpoch.isResetting() && !res.destroyed) {
        res.destroy();
      }
    } finally {
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);
      res.off("error", onResError);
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
      const payload: ControlInspectResponse = {
        scenario: epoch.scenario,
        dispatches: epoch.dispatches,
        dispatchesByTarget: { ...epoch.dispatchesByTarget },
        gates: {
          r01_completion: {
            waiting: epoch.gates.r01_completion.waiters.size > 0,
            released: epoch.gates.r01_completion.released,
          },
        },
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === "POST" && pathname === "/control/reset") {
      const raw = await readRawBody(req);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
        sendJson(res, 400, { ok: false, error: "invalid JSON body" });
        return;
      }
      const scenario = (parsed.value as { scenario?: unknown }).scenario;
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
      const raw = await readRawBody(req);
      const parsed = parseJsonBody(raw);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
        sendJson(res, 400, { ok: false, error: "invalid JSON body" });
        return;
      }
      const gateName = (parsed.value as { gate?: unknown }).gate ?? "r01_completion";
      if (gateName !== "r01_completion") {
        sendJson(res, 400, { ok: false, error: "unknown gate" });
        return;
      }
      const gate = epoch.gates.r01_completion;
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

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    teardownEpoch(epoch);
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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
