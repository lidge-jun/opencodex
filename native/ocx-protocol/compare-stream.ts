// Offline differential streaming SSE probe; compares TS decodeServerSentEvents
// against Rust ocx_protocol::SseDecoder across hundreds of arbitrary byte splits.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { decodeServerSentEvents, type ServerSentEvent, type SseRecord } from "../../src/lib/sse-decoder";
import {
  TRANSLATOR_MAX_SSE_EVENT_BYTES,
  TranslatorBudgetExceededError,
  createTranslatorBudget,
} from "../../src/lib/translator-budget";

const enc = new TextEncoder();

type ChunkSpec = Uint8Array | { repeatByte: number; count: number };

interface StreamCase {
  name: string;
  mode: "F" | "H";
  includeComments: boolean;
  maxEventBytes: number;
  chunks: ChunkSpec[];
  rustOnly?: boolean;
  expectedRust?: string;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fnv1a64(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function formatRecord(record: ServerSentEvent | SseRecord, hashMode: boolean): string {
  if ("kind" in record && record.kind === "comment") {
    const bytes = enc.encode(record.comment);
    return hashMode ? `C#${bytes.byteLength}:${fnv1a64(bytes)}` : `C:${toHex(bytes)}`;
  }
  const hasEv = record.event !== undefined ? "1" : "0";
  const evHex = record.event !== undefined ? toHex(enc.encode(record.event)) : "";
  const dataBytes = enc.encode(record.data);
  if (hashMode) {
    return `E#${hasEv}:${evHex}:${dataBytes.byteLength}:${fnv1a64(dataBytes)}`;
  }
  return `E:${hasEv}:${evHex}:${toHex(dataBytes)}`;
}

function streamFromSpecs(specs: ChunkSpec[]): ReadableStream<Uint8Array> {
  const SLICE = 64 * 1024;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const spec of specs) {
        if (spec instanceof Uint8Array) {
          controller.enqueue(spec);
        } else {
          let remaining = spec.count;
          const fill = new Uint8Array(Math.min(remaining, SLICE));
          fill.fill(spec.repeatByte);
          while (remaining > 0) {
            const step = Math.min(remaining, fill.byteLength);
            controller.enqueue(step === fill.byteLength ? fill : fill.subarray(0, step));
            remaining -= step;
          }
        }
      }
      controller.close();
    },
  });
}

async function runTsOracle(c: StreamCase): Promise<string> {
  const translatorBudget = createTranslatorBudget({
    maxTurnBytes: 4 * TRANSLATOR_MAX_SSE_EVENT_BYTES,
  });
  try {
    const records: Array<ServerSentEvent | SseRecord> = [];
    const stream = streamFromSpecs(c.chunks);
    if (c.includeComments) {
      for await (const rec of decodeServerSentEvents(stream, { includeComments: true, translatorBudget })) {
        records.push(rec);
      }
    } else {
      for await (const rec of decodeServerSentEvents(stream, { includeComments: false, translatorBudget })) {
        records.push(rec);
      }
    }
    const formatted = records.map((rec) => formatRecord(rec, c.mode === "H"));
    return ["OK", String(formatted.length), ...formatted].join("\t");
  } catch (err) {
    if (err instanceof TranslatorBudgetExceededError) {
      return "ERR\tEVENT_TOO_LARGE";
    }
    throw err;
  } finally {
    translatorBudget.dispose();
  }
}

function splitFixed(bytes: Uint8Array, step: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += step) {
    out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + step)));
  }
  return out;
}

function splitWithEmpties(bytes: Uint8Array, step: number): Uint8Array[] {
  const out: Uint8Array[] = [new Uint8Array(0)];
  for (let i = 0; i < bytes.byteLength; i += step) {
    out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + step)));
    out.push(new Uint8Array(0));
  }
  return out;
}

function splitSeeded(bytes: Uint8Array, seed: number): Uint8Array[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const size = (next() % 7); // 0..6 bytes (includes occasional empty chunks)
    const end = Math.min(bytes.byteLength, offset + size);
    out.push(bytes.subarray(offset, end));
    offset = end;
  }
  return out;
}

function concatBytes(...parts: Array<Uint8Array | number[] | string>): Uint8Array {
  const chunks = parts.map((p) => (typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p)));
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

const fixtures: Array<{ name: string; bytes: Uint8Array }> = [
  { name: "empty", bytes: new Uint8Array(0) },
  { name: "blank-lines-only", bytes: enc.encode("\n\n\r\n\r\r\n") },
  {
    name: "korean-and-non-bmp",
    bytes: enc.encode("event: 한글_🚀\ndata: 안녕하세요 𐐀🚀👨‍👩‍👧‍👦\ndata: 끝\n\n"),
  },
  {
    name: "invalid-utf8-matrix",
    bytes: concatBytes(
      "data: ",
      [0x80, 0xff, 0xc0, 0xaf, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xe0, 0x80, 0x61],
      "\n\n",
      "data: ",
      [0xc2],
      "\n\n",
      "data: ",
      [0xe0, 0xa0],
    ),
  },
  {
    name: "leading-bom-stripped",
    bytes: concatBytes([0xef, 0xbb, 0xbf], "event: bom\ndata: ok\n\n"),
  },
  {
    name: "double-bom-second-preserved",
    bytes: concatBytes([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], "data: x\n\ndata: after\n\n"),
  },
  {
    name: "bom-after-invalid-byte",
    bytes: concatBytes([0xff, 0xef, 0xbb, 0xbf], "data: ignored_line\ndata: kept\n\n"),
  },
  {
    name: "crlf-lone-cr-double-cr",
    bytes: enc.encode("data: a\r\ndata: b\r\n\r\ndata: c\rdata: d\r\rdata: e\n\rdata: f\r"),
  },
  {
    name: "colonless-and-spacing",
    bytes: enc.encode(
      'data:{"a":1}\n\ndata: {"a":1}\n\ndata:  two_spaces\n\ndata:\ttab\n\ndata\n\ndata:\ndata\n\nDATA: skip\n data: skip\nid: 7\nretry: 100\ndata: kept\n\n',
    ),
  },
  {
    name: "empty-event-resets-and-orphan-event",
    bytes: enc.encode(
      "event: first\nevent:\ndata: cleared1\n\nevent: second\nevent: \ndata: cleared2\n\nevent: third\nevent\ndata: cleared3\n\nevent: orphan\n\ndata: plain\n\n",
    ),
  },
  {
    name: "comments-preserve-pending-and-eof-comment",
    bytes: enc.encode(
      ": leading\nevent: keep\n: mid1\n:mid2\n:  spaced\n:\ttab\n:\n: \n::colon\ndata: line1\n: between\ndata: line2\n\ndata: before_eof_comment\n: eof_tail",
    ),
  },
  {
    name: "comment-invalid-utf8-eof",
    bytes: concatBytes("data: before\n: ", [0xf0, 0x90, 0x80]),
  },
  {
    name: "eof-without-newline-or-blank",
    bytes: enc.encode('event: response.completed\ndata: {"type":"response.completed","output":[]}'),
  },
  {
    name: "nul-bytes-and-invalid-event-name",
    bytes: concatBytes("event: ", [0xed, 0xa0, 0x80, 0x00], "\ndata: a\x00b\n: c\x00d\n\n"),
  },
  {
    name: "bom-then-crlf-and-empty-data-lines",
    bytes: concatBytes([0xef, 0xbb, 0xbf], "\r\ndata:\r\ndata: \r\ndata:  \r\ndata\r\n\r\n"),
  },
  {
    name: "non-bmp-at-eof-no-newline",
    bytes: enc.encode("data: 𐐀🚀"),
  },
  {
    name: "multi-event-responses-turn",
    bytes: enc.encode(
      [
        'event: response.created\r\ndata: {"type":"response.created","response":{"id":"r1","output":[]}}\r\n\r\n',
        'data: {"type":"codex.rate_limits","used":1}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"한"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"글🚀"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
        "data: [DONE]\n\n",
      ].join(""),
    ),
  },
];

const cases: StreamCase[] = [];

for (const fixture of fixtures) {
  for (const includeComments of [false, true]) {
    const splits: Array<[string, Uint8Array[]]> = [
      ["whole", [fixture.bytes]],
      ["1b", splitFixed(fixture.bytes, 1)],
      ["2b", splitFixed(fixture.bytes, 2)],
      ["3b", splitFixed(fixture.bytes, 3)],
      ["5b", splitFixed(fixture.bytes, 5)],
      ["1b-empty", splitWithEmpties(fixture.bytes, 1)],
      ["seeded-1", splitSeeded(fixture.bytes, 101)],
      ["seeded-2", splitSeeded(fixture.bytes, 202)],
      ["seeded-3", splitSeeded(fixture.bytes, 303)],
    ];
    for (const [splitName, chunks] of splits) {
      cases.push({
        name: `${fixture.name}/${includeComments ? "comments" : "events"}/${splitName}`,
        mode: "F",
        includeComments,
        maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
        chunks,
      });
    }
  }
}

// Explicit split CRLF with empty chunk between \r and \n.
cases.push({
  name: "explicit-split-crlf-with-empty-middle",
  mode: "F",
  includeComments: false,
  maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
  chunks: [enc.encode("data: a\r"), new Uint8Array(0), enc.encode("\ndata: b\r"), new Uint8Array(0), enc.encode("\n\r"), enc.encode("\n")],
});

// Explicit split BOM with leading empty chunk.
cases.push({
  name: "explicit-split-bom-with-leading-empty",
  mode: "F",
  includeComments: false,
  maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
  chunks: [new Uint8Array(0), new Uint8Array([0xef]), new Uint8Array([0xbb]), new Uint8Array([0xbf]), enc.encode("data: ok\n\n")],
});

// Exact 32 MiB boundary (pass) and 32 MiB + 1 overflow (single-line and multi-line) vs TS oracle.
cases.push({
  name: "size-limit-exact-32mib",
  mode: "H",
  includeComments: false,
  maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
  chunks: [enc.encode("data: "), { repeatByte: 0x78, count: TRANSLATOR_MAX_SSE_EVENT_BYTES }, enc.encode("\n\n")],
});
cases.push({
  name: "size-limit-32mib-plus-1-single-line",
  mode: "H",
  includeComments: false,
  maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
  chunks: [enc.encode("data: "), { repeatByte: 0x78, count: TRANSLATOR_MAX_SSE_EVENT_BYTES + 1 }, enc.encode("\n\n")],
});
cases.push({
  name: "size-limit-32mib-plus-1-multi-line",
  mode: "H",
  includeComments: false,
  maxEventBytes: TRANSLATOR_MAX_SSE_EVENT_BYTES,
  chunks: [
    enc.encode("data: "),
    { repeatByte: 0x78, count: TRANSLATOR_MAX_SSE_EVENT_BYTES / 2 },
    enc.encode("\ndata: "),
    { repeatByte: 0x79, count: TRANSLATOR_MAX_SSE_EVENT_BYTES / 2 },
    enc.encode("\n\n"),
  ],
});

// Rust custom small max_event_bytes limit verification.
cases.push({
  name: "rust-custom-limit-16-ok",
  mode: "F",
  includeComments: false,
  maxEventBytes: 16,
  chunks: [enc.encode("data: 1234567890123456\n\n")],
  rustOnly: true,
  expectedRust: `OK\t1\tE:0::${toHex(enc.encode("1234567890123456"))}`,
});
cases.push({
  name: "rust-custom-limit-16-overflow",
  mode: "F",
  includeComments: false,
  maxEventBytes: 16,
  chunks: [enc.encode("data: 12345678901234567\n\n")],
  rustOnly: true,
  expectedRust: "ERR\tEVENT_TOO_LARGE",
});

function encodeCaseLine(c: StreamCase): string {
  const chunkField = c.chunks
    .map((spec) =>
      spec instanceof Uint8Array
        ? toHex(spec)
        : `R:${spec.repeatByte.toString(16).padStart(2, "0")}:${spec.count}`,
    )
    .join(",");
  return `${c.mode}\t${c.includeComments ? "1" : "0"}\t${c.maxEventBytes}\t${chunkField}`;
}

async function computeExpected(): Promise<string[]> {
  const out: string[] = [];
  for (const c of cases) {
    if (c.rustOnly) {
      out.push(c.expectedRust!);
    } else {
      out.push(await runTsOracle(c));
    }
  }
  return out;
}

const expected = await computeExpected();

// Verify TS oracle determinism on the small corpus (skipping 32 MiB repeats for speed).
const smallSubset = cases.filter((c) => !c.rustOnly && c.mode === "F").slice(0, 40);
const det1 = await Promise.all(smallSubset.map(runTsOracle));
const det2 = await Promise.all(smallSubset.map(runTsOracle));
assert.deepEqual(det1, det2, "TS SSE oracle was not deterministic");

const inputPayload = cases.map(encodeCaseLine).join("\n") + "\n";
const result = spawnSync(
  "cargo",
  ["run", "--offline", "--locked", "--quiet", "--example", "stream_probe"],
  {
    cwd: import.meta.dir,
    input: inputPayload,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  },
);
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr);

const actual = result.stdout.split("\n");
assert.equal(actual.pop(), "", "stream_probe stdout must end with newline");

function compareAll(candidate: string[]) {
  assert.equal(candidate.length, expected.length, "case count mismatch");
  for (let i = 0; i < expected.length; i++) {
    assert.equal(candidate[i], expected[i], `SSE stream mismatch at case ${i} (${cases[i]!.name})`);
  }
}

compareAll(actual);

// Negative controls (mutated counterexamples MUST fail):
// Pick the multi-event Responses turn case (6 records: created, rate_limits, delta x2, completed, [DONE]).
const multiIdx = cases.findIndex((c) => c.name === "multi-event-responses-turn/events/1b");
assert.ok(multiIdx >= 0, "missing multi-event-responses-turn case");
const baseParts = actual[multiIdx]!.split("\t");
assert.equal(baseParts[0], "OK");
const baseRecords = baseParts.slice(2);
assert.equal(baseRecords.length, 6);

// 1) Dropped record (누락)
const dropped = actual.slice();
const droppedRecs = [...baseRecords.slice(0, 2), ...baseRecords.slice(3)];
dropped[multiIdx] = ["OK", String(droppedRecs.length), ...droppedRecs].join("\t");
assert.throws(() => compareAll(dropped), /SSE stream mismatch/, "dropped event mutation was not rejected");

// 2) Reordered records (순서변경)
const reordered = actual.slice();
const swappedRecs = baseRecords.slice();
[swappedRecs[2], swappedRecs[3]] = [swappedRecs[3]!, swappedRecs[2]!];
reordered[multiIdx] = ["OK", String(swappedRecs.length), ...swappedRecs].join("\t");
assert.throws(() => compareAll(reordered), /SSE stream mismatch/, "reordered event mutation was not rejected");

// 3) Duplicate terminal (이중종료)
const dupTerminal = actual.slice();
const dupRecs = [...baseRecords.slice(0, 5), baseRecords[4]!, baseRecords[5]!];
dupTerminal[multiIdx] = ["OK", String(dupRecs.length), ...dupRecs].join("\t");
assert.throws(() => compareAll(dupTerminal), /SSE stream mismatch/, "duplicate terminal mutation was not rejected");

console.log(
  `${cases.length} SSE streaming cases matched (${cases.filter((c) => !c.rustOnly).length} TS-vs-Rust differential, including 32 MiB boundary + overflow); 3 mutated traces (drop/reorder/duplicate-terminal) rejected`,
);
