import net from "node:net";

/** What the fake token endpoint does with one request, after it has read the whole request. */
export type FakeIdpReply =
  | { status: number; json?: unknown; headers?: Record<string, string> }
  /** Close the socket without answering. */
  | "drop"
  /** Answer 200 with a partial body, then close the socket. */
  | "drop-mid-body"
  /** Answer 200 with a partial body and keep the socket open. */
  | "stall-mid-body"
  /** Never answer. */
  | "stall";

export interface FakeIdpRequest {
  /** Original destination, without its query string. */
  url: string;
  method: string;
  body: string;
  authorization: string;
  /** Every request header, names in lower case. */
  headers: Record<string, string>;
}

export interface FakeIdp {
  /** For another process, which has to redirect its own requests. */
  port: number;
  requests: FakeIdpRequest[];
  /** Requests that reached one destination. */
  sentTo(url: string): FakeIdpRequest[];
  close(): Promise<void>;
}

/**
 * A real loopback TCP server standing in for a provider's token endpoint. `globalThis.fetch` is
 * redirected to it, so connection loss is produced by the transport and not by a stubbed error.
 */
export async function startFakeIdp(
  answer: (request: FakeIdpRequest) => FakeIdpReply | Promise<FakeIdpReply>,
): Promise<FakeIdp> {
  const realFetch = globalThis.fetch;
  const requests: FakeIdpRequest[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = "";
    let handled = false;
    socket.on("data", chunk => {
      buffered += chunk.toString("utf8");
      const split = buffered.indexOf("\r\n\r\n");
      if (handled || split < 0) return;
      const head = buffered.slice(0, split);
      const header = (name: string) => new RegExp(`^${name}:[ ]*(.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
      const body = buffered.slice(split + 4);
      if (Buffer.byteLength(body) < Number(header("content-length") || "0")) return;
      handled = true;
      const request = { url: header("x-fake-idp-url"), method: head.split(" ")[0]!, body, authorization: header("authorization"),
        headers: Object.fromEntries(head.split("\r\n").slice(1).map(line => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()])) };
      requests.push(request);
      void Promise.resolve(answer(request)).then(reply => {
        if (reply === "stall") return;
        if (reply === "drop") { socket.destroy(); return; }
        if (reply === "drop-mid-body" || reply === "stall-mid-body") {
          const partial = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\n\r\n{"access_token":"';
          socket.write(partial, () => { if (reply === "drop-mid-body") socket.destroy(); });
          return;
        }
        const payload = reply.json === undefined ? "" : JSON.stringify(reply.json);
        const headers = Object.entries({ "Content-Type": "application/json", ...reply.headers })
          .map(([name, value]) => `${name}: ${value}\r\n`).join("");
        socket.end(`HTTP/1.1 ${reply.status} Fake\r\n${headers}Content-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`);
      });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    headers.set("x-fake-idp-url", `${url.origin}${url.pathname}`);
    return realFetch(`http://127.0.0.1:${port}${url.pathname}`, { ...init, headers });
  }) as typeof fetch;
  return {
    port,
    requests,
    sentTo: url => requests.filter(request => request.url === url),
    async close() {
      globalThis.fetch = realFetch;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
