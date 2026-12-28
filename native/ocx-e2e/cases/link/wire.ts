/** HTTP/1.1 heads as they cross the tunnel, and the relay proofs, written from the fixture's vectors and not from the product. */
import { createHash, createHmac } from "node:crypto";
import { connect, type Socket } from "node:net";

export interface Head {
  /** The request line or the status line. */
  start: string;
  headers: [string, string][];
}
export interface Answer extends Head { status: number; body: string }
export interface LinkKey { linkId: string; apiKeyId: string; key: string }

const END = "\r\n\r\n";

/** Splits the first complete head off, or returns null while it is incomplete. */
export function takeHead(bytes: Buffer): { head: Head; raw: Buffer; rest: Buffer } | null {
  const end = bytes.indexOf(END);
  if (end < 0) return null;
  const [start, ...lines] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  const headers = lines.map((line): [string, string] => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
  return { head: { start: start!, headers }, raw: bytes.subarray(0, end + END.length), rest: bytes.subarray(end + END.length) };
}

export const valuesOf = (head: Head, name: string) => head.headers.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
export const encodeHead = ({ start, headers }: Head) => Buffer.from([start, ...headers.map(([name, value]) => name + ": " + value)].join("\r\n") + END, "latin1");

function dechunk(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; ;) {
    const line = bytes.indexOf("\r\n", at);
    const size = line < 0 ? NaN : Number.parseInt(bytes.subarray(at, line).toString("latin1"), 16);
    if (!Number.isInteger(size)) throw new Error("incomplete chunked body");
    if (size === 0) return Buffer.concat(parts);
    parts.push(bytes.subarray(line + 2, line + 2 + size));
    at = line + 2 + size + 2;
  }
}

/** A socket without a text encoding gives bytes, which its type does not say. */
export const onBytes = (socket: Socket, use: (chunk: Buffer) => void) =>
  void socket.on("data", chunk => use(typeof chunk === "string" ? Buffer.from(chunk) : chunk));

/** Collects bytes from the socket until the other side closes it. */
function readAll(port: number, limitMs: number, started: (write: (bytes: Buffer | string) => void) => (chunk: Buffer) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => { receive = started(bytes => void socket.write(bytes)); });
    let receive = (_chunk: Buffer) => {};
    socket.setTimeout(limitMs, () => socket.destroy(new Error("no answer within " + limitMs + " ms")));
    onBytes(socket, chunk => {
      try {
        receive(chunk);
      } catch (error) {
        reject(error);
        socket.destroy();
      }
    });
    socket.once("error", reject);
    socket.once("close", () => resolve());
  });
}

function parseAnswer(bytes: Buffer): Answer {
  const parsed = takeHead(bytes);
  if (!parsed) throw new Error("connection closed without an answer");
  const chunked = valuesOf(parsed.head, "transfer-encoding").includes("chunked");
  return { ...parsed.head, status: Number(parsed.head.start.split(" ")[1]), body: (chunked ? dechunk(parsed.rest) : parsed.rest).toString("utf8") };
}

/** Sends exactly these header lines, which fetch() would refuse or change. */
export async function send(port: number, start: string, headers: [string, string][], body = ""): Promise<Answer> {
  let received = Buffer.alloc(0);
  await readAll(port, 20_000, write => {
    write(Buffer.concat([encodeHead({ start, headers }), Buffer.from(body)]));
    return chunk => { received = Buffer.concat([received, chunk]); };
  });
  return parseAnswer(received);
}

export const fingerprintOf = (key: string) => createHash("sha256").update(key).digest("hex");
/** Every proof is an HMAC over a label and its fields, joined by zero bytes and keyed with the hash of the link key. */
export function proof(fingerprint: string, label: string, ...fields: string[]): string {
  return createHmac("sha256", Buffer.from(fingerprint, "hex")).update([label, ...fields].join("\0")).digest("hex");
}
export const relayProof = (fingerprint: string, side: "caller" | "listener", keyId: string, linkId: string, nonce: string) =>
  proof(fingerprint, "opencodex-link-relay-v2", side, keyId, linkId, nonce);
export const connectionProof = (fingerprint: string, keyId: string, linkId: string, nonce: string, generation: string) =>
  proof(fingerprint, "opencodex-link-connection-v1", keyId, linkId, nonce, generation);
export const capabilityProof = (fingerprint: string, keyId: string, linkId: string, nonce: string, capabilities: string) =>
  proof(fingerprint, "opencodex-link-caps-v1", keyId, linkId, nonce, capabilities);

/** The Home answered the challenge without proving itself, as it does for a link that it does not know. */
export class UnprovenHome extends Error {
  constructor(readonly answer: string) {
    super("the Home did not prove itself: " + answer);
  }
}

/** A Child of the harness's own: proves itself to the Home and sends one request on the same connection. */
export async function sendAsChild(port: number, { linkId, apiKeyId, key }: LinkKey, start: string, body: string): Promise<Answer> {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const fingerprint = fingerprintOf(key);
  const query = new URLSearchParams({ version: "2", key: apiKeyId, link: linkId, nonce, proof: relayProof(fingerprint, "caller", apiKeyId, linkId, nonce) });
  const host: [string, string] = ["Host", "127.0.0.1:" + port];
  let received = Buffer.alloc(0);
  let proven = false;
  await readAll(port, 20_000, write => {
    write(encodeHead({ start: "GET /.well-known/opencodex/link-relay-auth?" + query + " HTTP/1.1", headers: [host] }));
    return chunk => {
      received = Buffer.concat([received, chunk]);
      const answer = proven ? null : takeHead(received);
      if (!answer) return;
      if (valuesOf(answer.head, "x-opencodex-link-proof")[0] !== relayProof(fingerprint, "listener", apiKeyId, linkId, nonce)) throw new UnprovenHome(answer.head.start);
      proven = true;
      received = Buffer.from(answer.rest);
      write(Buffer.concat([encodeHead({ start, headers: [host, ["Authorization", "Bearer " + key], ["x-opencodex-link-session", nonce],
        ["Content-Type", "application/json"], ["Content-Length", String(Buffer.byteLength(body))], ["Connection", "close"]] }), Buffer.from(body)]));
    };
  });
  return parseAnswer(received);
}
