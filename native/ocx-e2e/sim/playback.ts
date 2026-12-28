import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { ParityCase, ReplyPart } from "../schema";
import { root } from "./cases";

type Reply = ParityCase["upstreams"][string]["script"][number]["reply"];

/** An event mark is the byte just after the named SSE frame (first-text-delta is the first text delta). */
function offset(bytes: Buffer, mark: string) {
  const name = mark.slice("event:".length);
  const wanted = name === "first-text-delta" ? "response.output_text.delta" : name;
  const wire = bytes.toString("latin1");
  let start = 0;
  for (const blank of wire.matchAll(/\r\n\r\n|\n\n|\r\r/g)) {
    const end = blank.index + blank[0].length;
    const frame = wire.slice(start, blank.index);
    if (frame.split(/\r\n?|\n/).some(line => line.replace(/^event: ?/, "") === wanted && line.startsWith("event:"))) return end;
    start = end;
  }
  throw new Error("No such SSE boundary " + mark);
}

/** Strings here are gates. Everything else, including a partial UTF-8 character, is bytes. */
export function* parts(body: ReplyPart[]): Generator<Buffer | string> {
  for (const part of body) {
    if ("gate" in part) yield part.gate;
    else if ("file" in part) {
      const bytes = readFileSync(join(root, part.file));
      const start = part.from ? offset(bytes, part.from) : 0;
      const end = part.until ? offset(bytes, part.until) : bytes.length;
      if (end <= start) throw new Error("Empty or reversed range in " + part.file);
      let cursor = start;
      for (const cut of part.splitAt ?? []) {
        if (start + cut >= end) throw new Error("splitAt outside byte range in " + part.file);
        yield bytes.subarray(cursor, start + cut);
        cursor = start + cut;
      }
      yield bytes.subarray(cursor, end);
    } else if ("base64" in part) yield Buffer.from(part.base64, "base64");
    else {
      const text = "text" in part ? part.text : JSON.stringify(part.json);
      yield Buffer.from(text);
    }
  }
}

export function sendJson(socket: Socket, status: number, value: unknown, close: boolean) {
  const bytes = Buffer.from(JSON.stringify(value));
  socket.write("HTTP/1.1 " + status + " Reply\r\nContent-Type: application/json\r\nContent-Length: " + bytes.length +
    (close ? "\r\nConnection: close" : "") + "\r\n\r\n");
  if (close) socket.end(bytes);
  else socket.write(bytes);
}

export async function play(socket: Socket, reply: Reply, close: boolean, signal: AbortSignal,
  wait: (gate: string) => Promise<void>, head: () => void, finish: () => void) {
  const headers = new Map(reply.headers.map(([key, value]) => [key.toLowerCase(), value.toLowerCase()]));
  const chunked = !headers.has("content-length");
  if (headers.has("transfer-encoding") && (!chunked || headers.get("transfer-encoding") !== "chunked")) throw new Error("Conflicting reply framing");
  close ||= headers.get("connection") === "close";
  const lines = reply.headers.map(([key, value]) => key + ": " + value);
  if (chunked && !headers.has("transfer-encoding")) lines.push("Transfer-Encoding: chunked");
  if (reply.headerDelayMs) await Bun.sleep(reply.headerDelayMs);
  if (signal.aborted) return;
  // Send an ordinary, complete reply in one flush, like the original fixture.
  const only = reply.body.length === 1 ? reply.body[0] : undefined;
  const batch = only && !("gate" in only) && !("splitAt" in only) && (reply.end ?? "complete") === "complete";
  if (batch) socket.cork();
  socket.write(["HTTP/1.1 " + reply.status + " Reply", ...lines, "", ""].join("\r\n"), "latin1");
  head();
  let written = 0;
  const crlf = Buffer.of(13, 10);
  for (const range of reply.body) {
    let cuts = "file" in range ? range.splitAt?.length ?? 0 : 0;
    for (const part of parts([range])) {
      if (signal.aborted) return;
      if (typeof part === "string") { await wait(part); continue; }
      if (!part.length) continue;
      written += part.length;
      const wire = chunked ? Buffer.concat([Buffer.from(part.length.toString(16) + "\r\n"), part, crlf]) : part;
      if (!socket.write(wire) && !batch) await new Promise<void>((resolve) => {
        const resume = () => { signal.removeEventListener("abort", resume); socket.off("drain", resume); resolve(); };
        signal.addEventListener("abort", resume, { once: true });
        socket.once("drain", resume);
      });
      // Yield at each requested cut, including cuts in the final event, but never after
      // the last byte. Only a gate guarantees that a reader has consumed the prefix.
      if (cuts-- > 0) await Bun.sleep(1);
    }
  }
  if (signal.aborted) return;
  if (reply.end === "hold") return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  if (reply.end === "reset") socket.resetAndDestroy();
  else if (reply.end === "fin") socket.end();
  else {
    if (chunked) socket.write("0\r\n\r\n");
    else if (Number(headers.get("content-length")) !== written) throw new Error("Wrong scripted content-length");
    if (batch) socket.uncork();
    if (close) socket.end();
  }
  finish();
}
