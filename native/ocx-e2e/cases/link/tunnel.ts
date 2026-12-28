/**
 * The way from the Child's tunnel port to the Home's link listener. In use that is an SSH forward. Here it is a
 * forwarder on loopback, which keeps the heads that cross it and can break or change an exchange.
 */
import { connect, createServer, type Server, type Socket } from "node:net";
import { encodeHead, onBytes, takeHead, valuesOf, type Head } from "./wire";

/** One connection: the Child's challenge and the Home's proof, and the request that follows unless it was a probe. */
export interface Exchange {
  challenge: Head;
  proven?: Head;
  request?: Head & { body: string };
  response?: Head;
}
/** lost: the request arrives at the Home and the connection ends. garbled: the Home's answer arrives with an impossible length. */
export type Fault = "lost" | "garbled";

export class Tunnel {
  exchanges: Exchange[] = [];
  fault: Fault | null = null;
  /** Replaces the headers of the Home's proof. */
  rewrite: ((proven: Head, challenge: Head) => [string, string][]) | null = null;
  /** Is never kept, whatever crosses. */
  secret = "";
  linkId = "";
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(readonly port: number, private readonly home: () => number) {}

  open(): Promise<void> {
    this.server = createServer(socket => this.join(socket));
    return new Promise((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, "127.0.0.1", resolve);
    });
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    return new Promise(resolve => server ? server.close(() => resolve()) : resolve());
  }

  /** Every exchange that carried more than a proof, since the last call. */
  everything(): (Exchange & { request: NonNullable<Exchange["request"]> })[] {
    const found = this.exchanges.flatMap(exchange => exchange.request ? [{ ...exchange, request: exchange.request }] : []);
    this.exchanges = [];
    return found;
  }

  /** The same without the reports that the relay sends about its own link, whenever it likes. */
  requests() {
    return this.everything().filter(({ request }) => request.start !== "POST /v1/link-management/child-parity HTTP/1.1"
      || (JSON.parse(request.body) as { linkId?: string }).linkId !== this.linkId);
  }

  private redact = (head: Head): Head => ({ start: head.start, headers: head.headers.map(([name, value]) => [name, value.replaceAll(this.secret, "[link key]")]) });

  private join(child: Socket) {
    const home = connect(this.home(), "127.0.0.1");
    for (const [socket, other] of [[child, home], [home, child]] as const) {
      this.sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { this.sockets.delete(socket); other.end(); });
    }
    let exchange: Exchange | undefined;
    let upward: Buffer = Buffer.alloc(0), downward: Buffer = Buffer.alloc(0);
    onBytes(child, chunk => {
      home.write(chunk);
      upward = Buffer.concat([upward, chunk]);
      if (!exchange) {
        const first = takeHead(upward);
        if (!first) return;
        exchange = { challenge: this.redact(first.head) };
        this.exchanges.push(exchange);
        upward = first.rest;
      }
      const next = exchange.request ? null : takeHead(upward);
      const length = next ? Number(valuesOf(next.head, "content-length")[0] ?? 0) : 0;
      if (next && next.rest.length >= length) exchange.request = { ...this.redact(next.head), body: next.rest.toString("utf8").replaceAll(this.secret, "[link key]") };
    });
    onBytes(home, chunk => {
      if (exchange?.response) return void child.write(chunk);
      downward = Buffer.concat([downward, chunk]);
      if (!exchange!.proven) {
        const proven = takeHead(downward);
        if (!proven) return;
        exchange!.proven = this.redact(proven.head);
        child.write(encodeHead({ start: proven.head.start, headers: this.rewrite?.(proven.head, exchange!.challenge) ?? proven.head.headers }));
        downward = proven.rest;
      }
      const response = takeHead(downward);
      if (!response) return;
      exchange!.response = this.redact(response.head);
      if (this.fault === "lost") return void child.destroy();
      if (this.fault === "garbled") return void child.end("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n{}");
      child.write(downward);
    });
  }
}
