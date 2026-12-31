import { effectiveProxyFor, isSocks5ProxyUrl, noProxyMatches } from "../lib/proxy-env";
import type { ColabClock } from "./clock";
import { ColabRequestError } from "./errors";
import { ColabApiError, getColabConnection, type ColabConnection } from "./google-api";
import type { ColabRuntimes, OwnRuntime } from "./runtimes";

const TOKEN_HEADER = "X-Colab-Runtime-Proxy-Token";
const TOKEN_MARGIN_MS = 2 * 60_000;
export const REQUEST_TIMEOUT_MS = 180_000;
const OPEN_TIMEOUT_MS = 60_000;
const PING_MS = 20_000;
const SILENT_MS = 50_000;
const SLOW_LINE_BYTES_PER_MS = 16;
const REFUSED = new Set([401, 403, 404]);

export class RuntimeUnreachableError extends Error {
  constructor() {
    super("The runtime could not be reached.");
    this.name = "RuntimeUnreachableError";
  }
}

interface SocketListener {
  message(text: string): void;
  closed(): void;
}

export interface RuntimeSocket {
  send(text: string): void;
  close(): void;
}

type NativeSocket = WebSocket & { ping(): void; terminate(): void };
const openNativeSocket = (url: string, options: { headers: Record<string, string>; proxy?: string }): NativeSocket =>
  new WebSocket(url, options as unknown as string[]) as NativeSocket;

function addressOf({ url }: ColabConnection, path: string): URL {
  return new URL(`${url.origin}${url.pathname.replace(/\/+$/, "")}${path}`);
}

function proxyFor(address: URL): string | undefined {
  const proxy = noProxyMatches(address) ? null : effectiveProxyFor(address);
  if (proxy && isSocks5ProxyUrl(proxy)) throw new ColabRequestError("proxy_not_usable");
  return proxy ?? undefined;
}

export class ColabConnections {
  readonly #known = new WeakMap<OwnRuntime, ColabConnection>();

  constructor(readonly runtimes: ColabRuntimes, readonly clock: ColabClock) {}

  async #connection(runtime: OwnRuntime, signal?: AbortSignal | null): Promise<ColabConnection> {
    const known = this.#known.get(runtime);
    if (known && known.expiresAt - this.clock.now() > TOKEN_MARGIN_MS) return known;
    try {
      const connection = await getColabConnection(runtime.id, runtime.account, signal ?? undefined);
      this.#known.set(runtime, connection);
      return connection;
    } catch (error) {
      if (!(error instanceof ColabApiError) || error.status !== "NOT_FOUND") throw error;
      throw await this.runtimes.confirmGone(runtime) ? runtime.gone.signal.reason : new RuntimeUnreachableError();
    }
  }

  async send(runtime: OwnRuntime, path: string, init: RequestInit = {}, readDeadline?: AbortSignal): Promise<Response> {
    const first = await this.#connection(runtime, init.signal);
    const response = await this.#sendOnce(runtime, first, path, init, readDeadline);
    if (!REFUSED.has(response.status)) return response;
    this.#known.delete(runtime);
    const second = await this.#connection(runtime, init.signal);
    if (second.token === first.token) return response;
    await response.body?.cancel();
    return this.#sendOnce(runtime, second, path, init, readDeadline);
  }

  async #sendOnce(runtime: OwnRuntime, connection: ColabConnection, path: string, init: RequestInit, readDeadline?: AbortSignal): Promise<Response> {
    this.runtimes.assertRegistered(runtime);
    const headers = new Headers(init.headers);
    headers.set(TOKEN_HEADER, connection.token);
    const signals = [runtime.gone.signal, readDeadline ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(init.signal ? [init.signal] : [])];
    try {
      return await fetch(addressOf(connection, path), { ...init, headers, redirect: "manual", signal: AbortSignal.any(signals) });
    } catch {
      if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
      throw new RuntimeUnreachableError();
    }
  }

  async openSocket(runtime: OwnRuntime, path: string, listener: SocketListener, signal: AbortSignal): Promise<RuntimeSocket> {
    const connection = await this.#connection(runtime, signal);
    const address = addressOf(connection, path);
    const proxy = proxyFor(address);
    address.protocol = "wss:";
    signal.throwIfAborted();
    this.runtimes.assertRegistered(runtime);
    const socket = openNativeSocket(address.href, { headers: { [TOKEN_HEADER]: connection.token }, ...(proxy ? { proxy } : {}) });
    const opened = Promise.withResolvers<void>();
    const over = new AbortController();
    let heardAt = this.clock.now();
    const heard = (): void => { heardAt = Math.max(heardAt, this.clock.now()); };
    const send = (text: string): void => {
      if (over.signal.aborted) return;
      socket.send(text);
      heardAt += Buffer.byteLength(text) / SLOW_LINE_BYTES_PER_MS;
    };
    const close = (): void => {
      if (over.signal.aborted) return;
      over.abort();
      signal.removeEventListener("abort", close);
      opened.reject(new RuntimeUnreachableError());
      socket.close();
      void this.clock.sleep(1_000, undefined, true).then(() => socket.terminate());
      listener.closed();
    };
    signal.addEventListener("abort", close, { once: true });
    socket.addEventListener("open", () => { heard(); opened.resolve(); });
    socket.addEventListener("pong", heard);
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      heard();
      if (typeof data === "string" && !over.signal.aborted) listener.message(data);
    });
    socket.addEventListener("close", close);
    void this.clock.sleep(OPEN_TIMEOUT_MS, over.signal, true).then(() => opened.reject(new RuntimeUnreachableError()));
    try {
      await opened.promise;
    } catch (error) {
      if (this.#known.get(runtime) === connection) this.#known.delete(runtime);
      close();
      throw error;
    }
    void this.#watch(socket, over.signal, () => heardAt, close);
    return { send, close };
  }

  async #watch(socket: NativeSocket, over: AbortSignal, heardAt: () => number, close: () => void): Promise<void> {
    for (;;) {
      await this.clock.sleep(PING_MS, over, true);
      if (over.aborted) return;
      if (this.clock.now() - heardAt() >= SILENT_MS) return close();
      socket.ping();
    }
  }
}
