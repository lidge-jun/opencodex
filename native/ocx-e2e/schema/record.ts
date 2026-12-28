import { z } from "zod";
import { ENGINE_KINDS } from "../verifier/types";
import { PLATFORMS } from "./case";
import {
  base64Schema,
  dottedIdSchema,
  filePathSchema,
  idSchema,
  jsonValueSchema,
  oneOf,
  sha256Schema,
  textSchema,
} from "./common";

/** Raw bytes. A large body lives in a file whose name is the SHA-256 of its content, which the loader checks. */
export const rawBytesSchema = oneOf({
  base64: z.strictObject({ base64: base64Schema }),
  file: z.strictObject({ file: filePathSchema, size: z.int().min(0) }),
});
export type RawBytes = z.infer<typeof rawBytesSchema>;

const countSchema = z.int().min(0);
const pidSchema = z.int().min(1);
const digestPrefixSchema = z.string().regex(/^[0-9a-f]{16}$/, "must be 16 lowercase hex digits");
const observedHeadersSchema = z.array(z.tuple([z.string(), z.string()]));
const observedStatusSchema = z.int().min(100).max(999);
/** null when the system does not say which process it was. */
const ownerSchema = pidSchema.nullable();
/** When a snapshot was taken. snapshot:<id> belongs to the snapshotState step with that id. */
const momentSchema = z.string().regex(/^(?:before|mid-turn|after|snapshot:[A-Za-z0-9][A-Za-z0-9._-]*)$/, "must be before, mid-turn, after or snapshot:<step id>");
const modeSchema = z.string().regex(/^[0-7]{4}$/, "must be a file mode of four octal digits, such as 0600").nullable();
/** The case step that sent the request. */
const step = idSchema;

function event<Actor extends string, Kind extends string, Fields extends z.ZodRawShape>(actor: Actor, kind: Kind, fields: Fields) {
  return z.strictObject({
    /** Position in the file, counted from 0. */
    seq: countSchema,
    /** Nanoseconds on a monotonic clock since the run started. */
    tMonoNs: countSchema,
    actor: z.literal(actor),
    kind: z.literal(kind),
    ...fields,
  });
}

/**
 * Observed values such as paths, methods and file names are plain text: what an engine did wrong must
 * reach the comparison, and not stop the load. A kind that is not listed here
 * makes the record unreadable, and the run is then BLOCKED, never a pass.
 */
export const recordEventSchema = z.discriminatedUnion("kind", [
  event("harness", "run.start", {
    runId: idSchema,
    caseId: dottedIdSchema,
    engine: z.enum(ENGINE_KINDS),
    platform: z.enum(PLATFORMS),
    startedAt: z.iso.datetime({ error: "must be a UTC timestamp such as 2026-12-27T08:00:00.000Z" }),
    commit: z.string().regex(/^[0-9a-f]{40}$/, "must be a full lowercase commit SHA"),
    dirty: z.boolean(),
    /** Required for the Rust engine. null for TypeScript, which runs from source. */
    binarySha256: sha256Schema.nullable(),
    toolchain: textSchema,
    /** The digests that run-m1.ts writes as harness_hash and fixture_hash. */
    harnessHash: digestPrefixSchema,
    fixtureHash: digestPrefixSchema.nullable(),
  }),
  event("harness", "gate.released", { gate: idSchema }),
  /** Anything but "completed" means the record is partial and must not count as a pass. */
  event("harness", "run.end", {
    outcome: z.enum(["completed", "timed-out", "engine-exited", "harness-error"]),
    message: textSchema.nullable(),
  }),

  event("upstream", "upstream.request", {
    upstream: idSchema,
    connection: idSchema,
    /** Which request of the run this is for the upstream, counted from 1. */
    attempt: z.int().min(1),
    /** The alias from the case, never the credential. null when the request carried none that is known. */
    credential: idSchema.nullable(),
    method: textSchema,
    path: textSchema,
    headers: observedHeadersSchema,
    body: rawBytesSchema,
  }),
  event("upstream", "upstream.closed", {
    upstream: idSchema,
    connection: idSchema,
    attempt: z.int().min(1),
    /** null when no response byte was sent. */
    firstByteNs: countSchema.nullable(),
    lastByteNs: countSchema.nullable(),
    reason: z.enum(["complete", "reset", "peer-closed", "held"]),
  }),

  event("client", "client.head", { step, statusLine: textSchema, status: observedStatusSchema, headers: observedHeadersSchema }),
  /** One read, with the offset of its first byte in the response body. */
  event("client", "client.read", { step, offset: countSchema, bytes: rawBytesSchema }),
  event("client", "client.event", { step, type: textSchema, data: z.string() }),
  event("client", "client.closed", { step, terminalCount: countSchema, reason: z.enum(["complete", "reset", "client-abort", "no-response"]) }),

  event("engine", "state.files", {
    moment: momentSchema,
    /** Paths are relative to the engine's home. mode is null on Windows. */
    files: z.array(z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("file"), path: textSchema, mode: modeSchema, size: countSchema, sha256: sha256Schema }),
      z.strictObject({ type: z.literal("directory"), path: textSchema, mode: modeSchema }),
      z.strictObject({ type: z.literal("other"), path: textSchema, mode: modeSchema }),
    ])),
  }),
  /** The meaning of a config file or database, without its byte layout. */
  event("engine", "state.values", { moment: momentSchema, source: textSchema, value: jsonValueSchema }),
  event("engine", "state.api", { moment: momentSchema, path: textSchema, status: observedStatusSchema, body: jsonValueSchema }),
  /** Command lines are left out on purpose, because they can contain tokens. */
  event("engine", "process.tree", {
    moment: momentSchema,
    processes: z.array(z.strictObject({ pid: pidSchema, startTime: textSchema, executable: textSchema.nullable(), ppid: countSchema })),
    /** port is null for a listener that has none, such as a Unix socket. */
    listening: z.array(z.strictObject({ pid: ownerSchema, address: textSchema, port: z.int().min(1).max(65_535).nullable() })),
    sockets: z.array(z.strictObject({ pid: ownerSchema, local: textSchema, remote: textSchema, state: textSchema })),
  }),
]);
export type RecordEvent = z.infer<typeof recordEventSchema>;
export type RunStartEvent = Extract<RecordEvent, { kind: "run.start" }>;

type Report = (path: (string | number)[], message: string) => void;

/**
 * Each step has interim heads such as 103, at most one final head, then its reads in order, then one end.
 * A contradiction is a harness fault.
 */
function checkResponses(events: readonly RecordEvent[], report: Report): void {
  const responses = new Map<string, { head: boolean; closed: boolean; offset: number }>();
  events.forEach((entry, index) => {
    if (!("step" in entry)) return;
    let response = responses.get(entry.step);
    if (response === undefined) responses.set(entry.step, (response = { head: false, closed: false, offset: 0 }));
    if (response.closed) return report([index, "kind"], "comes after client.closed of the same step");
    if (entry.kind === "client.head") {
      if (response.head) report([index, "kind"], "comes after the final response head of this step");
      if (/^HTTP\/\S+ (\d{3})(?: |$)/.exec(entry.statusLine)?.[1] !== String(entry.status)) report([index, "status"], "does not match statusLine");
      if (entry.status >= 200 || entry.status === 101) response.head = true;
      return;
    }
    if (entry.kind === "client.closed") {
      if (response.head && entry.reason === "no-response") report([index, "reason"], "must not be no-response after a response head");
      if (!response.head && entry.reason === "complete") report([index, "reason"], "must not be complete without a response head");
      response.closed = true;
      return;
    }
    if (!response.head) report([index, "kind"], "comes before client.head of the same step");
    if (entry.kind !== "client.read") return;
    if (entry.offset !== response.offset) report([index, "offset"], "must be " + response.offset + ", right after the previous read of this step");
    response.offset = entry.offset + ("file" in entry.bytes ? entry.bytes.size : Buffer.byteLength(entry.bytes.base64, "base64"));
  });
}

/** The attempts of an upstream count from 1, and each one ends at most once, on its own connection. */
function checkUpstreamRequests(events: readonly RecordEvent[], report: Report): void {
  const attempts = new Map<string, number>();
  const open = new Set<string>();
  events.forEach((entry, index) => {
    if (entry.kind !== "upstream.request" && entry.kind !== "upstream.closed") return;
    const key = JSON.stringify([entry.upstream, entry.connection, entry.attempt]);
    if (entry.kind === "upstream.closed") {
      if (!open.delete(key)) report([index, "attempt"], "no open request has this upstream, connection and attempt");
      return;
    }
    const expected = (attempts.get(entry.upstream) ?? 0) + 1;
    if (entry.attempt !== expected) report([index, "attempt"], "must be " + expected + ", the next request to this upstream");
    attempts.set(entry.upstream, entry.attempt);
    open.add(key);
  });
}

/** What one engine did for one case: the lines of events.jsonl. */
export const recordSchema = z.array(recordEventSchema).superRefine((events, ctx) => {
  const report = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  if (events.length === 0) return report([], "must not be empty");
  const last = events.length - 1;
  events.forEach((entry, index) => {
    if (entry.seq !== index) report([index, "seq"], "must be " + index + ", the position of the event");
    if (index > 0 && entry.tMonoNs < events[index - 1]!.tMonoNs) report([index, "tMonoNs"], "must not be earlier than the previous event");
    if ((entry.kind === "run.start") !== (index === 0)) report([index, "kind"], "run.start must be the first event and appear once");
    if ((entry.kind === "run.end") !== (index === last)) report([index, "kind"], "run.end must be the last event and appear once");
    if (entry.kind === "run.start" && entry.engine === "rust" && entry.binarySha256 === null) {
      report([index, "binarySha256"], "is required for engine \"rust\"");
    }
    if (entry.kind === "run.end" && (entry.message === null) !== (entry.outcome === "completed")) {
      report([index, "message"], "must be null for a completed run and explain any other outcome");
    }
    if (entry.kind === "upstream.closed") {
      if ((entry.firstByteNs === null) !== (entry.lastByteNs === null)) report([index, "lastByteNs"], "must be null exactly when firstByteNs is");
      else if (entry.firstByteNs !== null && entry.lastByteNs! < entry.firstByteNs) report([index, "lastByteNs"], "must not be earlier than firstByteNs");
    }
  });
  checkResponses(events, report);
  checkUpstreamRequests(events, report);
});
export type ParityRecord = z.infer<typeof recordSchema>;

/** The first event, which names the run, the case and the engine. */
export function runStart(record: ParityRecord): RunStartEvent {
  const first = record[0];
  if (first?.kind !== "run.start") throw new Error("the record does not start with run.start");
  return first;
}
