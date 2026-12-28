import type { Socket } from "node:net";

export type Head = {
  /** Includes original whitespace as well as the request line and CRLFs. */
  rawHeadBase64: string;
  method: string;
  path: string;
  rawHeaders: [string, string][];
  headers: Record<string, string>;
};

type Receiver = {
  complete(body: Buffer): Promise<void>;
  broken(body: Buffer): void;
};

const MAX_HEAD = 64 * 1024;
const MAX_BODY = 1024 * 1024;
const PAGE_BYTES = 16 * 1024;
const invalid = (): never => { throw new Error("Malformed or oversized simulator request"); };

function parseHead(bytes: Buffer): Head {
  const lines = bytes.toString("latin1").split("\r\n");
  const match = /^([^ ]+) (\/[^ ]*) HTTP\/1\.[01]$/.exec(lines.shift()!);
  if (!match) return invalid();
  const rawHeaders: Head["rawHeaders"] = [];
  const headers: Head["headers"] = Object.create(null);
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 1) return invalid();
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    rawHeaders.push([name, value]);
    const key = name.toLowerCase();
    headers[key] = headers[key] === undefined ? value : headers[key] + ", " + value;
  }
  const rawHeadBase64 = Buffer.concat([bytes, Buffer.of(13, 10, 13, 10)]).toString("base64");
  return { rawHeadBase64, method: match[1]!, path: match[2]!, headers, rawHeaders };
}

/** Bind the epoch on the first byte. A partial head is never an idle keep-alive socket. */
export function receive<T extends { reserve(bytes: number): void }>(
  socket: Socket,
  begin: () => T,
  admit: (epoch: T, head: Head) => Receiver,
  fail: (reason: unknown, epoch?: T) => void,
) {
  let reading: T | undefined;
  let pending = Buffer.alloc(0);
  let owner: T | undefined;
  let current: Receiver | undefined;
  let state: "head" | "length" | "size" | "data" | "delimiter" | "trailers" = "head";
  let remaining = 0, total = 0, trailerBytes = 0;
  let chunks: Buffer[] = [];
  let busy = false;

  // Every wire byte is charged before entering pending, including partial heads,
  // chunk extensions, trailers and pipelined requests. Reserve the rest of a
  // declared payload now, then spend that credit as the socket delivers it.
  let prepaid = 0;
  const reservePayload = (size: number) => {
    prepaid = Math.max(0, size - pending.length);
    owner!.reserve(prepaid);
  };

  const take = (size: number) => {
    const result = pending.subarray(0, size);
    pending = pending.subarray(size);
    return result;
  };
  const until = (end: string) => {
    const index = pending.indexOf(end);
    if ((index < 0 ? pending.length : index) > MAX_HEAD) return invalid();
    if (index < 0) return null;
    return take(index + end.length).subarray(0, index);
  };
  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      while (!socket.destroyed) {
        if (state === "head") {
          if (!pending.length) return;
          reading ??= begin();
          const bytes = until("\r\n\r\n");
          if (!bytes) return;
          const head = parseHead(bytes);
          const length = head.headers["content-length"];
          const coding = head.headers["transfer-encoding"];
          if (coding !== undefined && (coding.toLowerCase() !== "chunked" || length !== undefined)) invalid();
          if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) invalid();
          owner = reading;
          current = admit(owner, head);
          reservePayload(Number(length ?? 0));
          reading = undefined;
          if (head.headers.expect?.toLowerCase() === "100-continue") socket.write("HTTP/1.1 100 Continue\r\n\r\n");
          state = coding ? "size" : "length";
          remaining = Number(length ?? 0);
        }
        if (state === "size") {
          const line = until("\r\n");
          if (!line) return;
          const hex = line.toString("latin1").split(";")[0]!;
          if (!/^[0-9a-f]+$/i.test(hex)) invalid();
          remaining = parseInt(hex, 16);
          if (total + remaining > MAX_BODY) invalid();
          reservePayload(remaining);
          state = remaining ? "data" : "trailers";
        }
        if (state === "trailers") {
          const line = until("\r\n");
          if (!line) return;
          trailerBytes += line.length + 2;
          if (trailerBytes > MAX_HEAD) invalid();
          if (line.length) continue;
        } else {
          if (remaining) {
            if (!pending.length) return;
            const block = take(Math.min(remaining, pending.length));
            // A tiny chunk must not pin the entire input buffer. Bound the number of
            // retained allocations too, even for one-byte chunks or slow sends.
            const offset = total % PAGE_BYTES;
            let copied = 0;
            if (offset) copied = block.copy(chunks.at(-1)!, offset);
            while (copied < block.length) {
              const page = Buffer.allocUnsafe(PAGE_BYTES);
              copied += block.copy(page, 0, copied);
              chunks.push(page);
            }
            total += block.length;
            remaining -= block.length;
            if (remaining) return;
          }
          if (state === "data") state = "delimiter";
          if (state === "delimiter") {
            if (pending.length < 2) return;
            if (take(2).toString() !== "\r\n") invalid();
            state = "size";
            continue;
          }
        }
        const request = current!;
        current = undefined;
        await request.complete(Buffer.concat(chunks, total));
        chunks = [];
        total = trailerBytes = 0;
        state = "head";
        owner = undefined;
      }
    } catch (error) {
      fail(error, reading ?? owner);
      socket.destroy();
    } finally { busy = false; }
  };
  socket.on("data", (data: Buffer) => {
    if (socket.destroyed || !data.length) return;
    try {
      if (!owner && !reading) reading = begin();
      const credit = Math.min(prepaid, data.length);
      prepaid -= credit;
      (reading ?? owner)!.reserve(data.length - credit);
      if (pending.length + data.length > MAX_BODY + MAX_HEAD) throw new Error("Simulator input queue limit exceeded");
      pending = Buffer.concat([pending, data]);
      void pump();
    } catch (error) {
      fail(error, reading ?? owner);
      socket.destroy();
    }
  });
  socket.once("error", () => socket.destroy());
  const ended = () => {
    if (reading) {
      fail(new Error("Connection ended with an incomplete request head"), reading);
      reading = undefined;
    } else if (current) {
      current.broken(Buffer.concat(chunks, total));
      current = undefined;
    } else if (pending.length) {
      fail(new Error("Connection ended with unprocessed pipelined bytes"), owner);
    }
  };
  socket.once("close", ended);
}
