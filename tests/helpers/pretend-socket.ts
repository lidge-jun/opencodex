/**
 * Bun's WebSocket without a network, for tests on a fake clock. The same server ends also serve real
 * sockets in `colab-world.ts`.
 */

/** What a pretend server can do with a connected client. */
export interface SocketClient {
  send(text: string): void;
  close(): void;
}

/** What a client does to the pretend server. */
export interface ServerEnd {
  message(text: string): void;
  closed(): void;
  /** False once the connection is dead without anybody having said so. */
  readonly alive: boolean;
}

export type AcceptSocket = (client: SocketClient) => ServerEnd;

export interface SocketRequest {
  url: URL;
  headers: Headers;
  proxy: string | undefined;
}

/** `answer` decides about every new socket. Null refuses it. Addresses of this computer get a real one. */
export function pretendWebSocket(answer: (request: SocketRequest) => AcceptSocket | null): typeof WebSocket {
  const Real = globalThis.WebSocket;

  class PretendWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    #server?: ServerEnd;

    constructor(url: string, options: { headers?: Record<string, string>; proxy?: string } = {}) {
      super();
      const address = new URL(url);
      if (address.hostname === "127.0.0.1") return new Real(url, options as unknown as string[]) as unknown as PretendWebSocket;
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        const accept = answer({ url: address, headers: new Headers(options.headers), proxy: options.proxy });
        if (!accept) {
          this.dispatchEvent(new Event("error"));
          return this.#end();
        }
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this.#server = accept({
          send: text => queueMicrotask(() => { if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data: text })); }),
          close: () => queueMicrotask(() => this.#end()),
        });
      });
    }

    #end(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }

    send(text: string): void {
      queueMicrotask(() => this.#server?.message(text));
    }

    ping(): void {
      queueMicrotask(() => { if (this.#server?.alive) this.dispatchEvent(new Event("pong")); });
    }

    close(): void {
      if (this.readyState >= 2) return;
      this.#server?.closed();
      this.#end();
    }

    terminate(): void {
      this.close();
    }
  }

  return PretendWebSocket as unknown as typeof WebSocket;
}
