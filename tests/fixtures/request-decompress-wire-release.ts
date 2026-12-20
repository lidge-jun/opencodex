// Measures readBoundedJsonRequestBody's wire-copy release in a fresh process (#9434 follow-up).
// Bun's collector scans native stacks conservatively, so a stale stack value left by unrelated earlier
// work in the same process can keep the released copy reachable. Bun 1.5 on Windows did, even with the
// JIT off. A fresh process measures what the reader itself still references. Prints one JSON line.
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { bindInboundBodyLease, createInboundBodyBudget } from "../../src/server/inbound-body-budget";
import { requestBodyFactsHolder } from "../../src/server/request-body-facts";
import { readBoundedJsonRequestBody } from "../../src/server/request-decompress";

const bodyObject = { model: "gpt-5.5", input: "hello-".repeat(1024), stream: true };
const decodedBytes = new TextEncoder().encode(JSON.stringify(bodyObject));
const compressed = Bun.zstdCompressSync(decodedBytes);

const budget = createTranslatorBudget({ maxTurnBytes: 64 * 1024 * 1024 });
const inboundBudget = createInboundBodyBudget(1024 * 1024);
const lease = await inboundBudget.acquire(1024 * 1024, new AbortController().signal);
if (!lease) throw new Error("fixture: inbound lease refused");

const req = new Request("http://localhost/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json", "content-encoding": "zstd" },
  body: compressed,
});
const unbind = bindInboundBodyLease(req, lease);
const factsHolder = requestBodyFactsHolder(req);

const origSlice = Uint8Array.prototype.slice;
const origDecode = TextDecoder.prototype.decode;
const origParse = JSON.parse;
let weakRaw: WeakRef<Uint8Array> | null = null;
let rawAliveDuringDecode: boolean | null = null;
let rawAliveDuringParse: boolean | null = null;

// Plain replacements: a spy's recorded results would keep strong references to arguments and returns.
Uint8Array.prototype.slice = function (this: Uint8Array, start?: number, end?: number) {
  const out = origSlice.call(this, start, end);
  if (this.byteLength === 64 * 1024 && start === 0 && end === compressed.byteLength) weakRaw = new WeakRef(out);
  return out;
};
TextDecoder.prototype.decode = function (this: TextDecoder, input?: Parameters<TextDecoder["decode"]>[0], options?: TextDecodeOptions) {
  Bun.gc(true);
  rawAliveDuringDecode = weakRaw?.deref() !== undefined;
  return origDecode.call(this, input, options);
};
JSON.parse = function (text: string, reviver?: Parameters<typeof JSON.parse>[1]) {
  Bun.gc(true);
  rawAliveDuringParse = weakRaw?.deref() !== undefined;
  return origParse(text, reviver);
} as typeof JSON.parse;

let parsed: unknown;
try {
  parsed = await readBoundedJsonRequestBody(req, 1024 * 1024, budget);
} finally {
  Uint8Array.prototype.slice = origSlice;
  TextDecoder.prototype.decode = origDecode;
  JSON.parse = origParse;
}
const result = {
  parsed,
  expected: bodyObject,
  compressedBytes: compressed.byteLength,
  decodedBytes: decodedBytes.byteLength,
  weakRawSeen: weakRaw !== null,
  rawAliveDuringDecode,
  rawAliveDuringParse,
  facts: factsHolder.facts,
  budget: budget.snapshot(),
  inboundReservedBytes: inboundBudget.snapshot().reservedBytes,
};
unbind();
lease.release();
budget.dispose();
console.log(JSON.stringify(result));
