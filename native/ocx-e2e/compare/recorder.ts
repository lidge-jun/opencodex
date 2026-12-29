import { createHash } from "node:crypto";
import { recordSchema, type ParityRecord, type RawBytes, type RecordEvent, type RunStartEvent } from "../schema";

type WithoutStamp<T> = T extends RecordEvent ? Omit<T, "seq" | "tMonoNs"> : never;
/** An event without its position and time, which the recorder adds. */
export type NewEvent = WithoutStamp<Exclude<RecordEvent, { kind: "run.start" | "run.end" }>>;
export type RecordIdentity = Omit<RunStartEvent, "seq" | "tMonoNs" | "actor" | "kind">;

export interface RecorderOptions {
  monotonicNs: () => number;
  /** Stores a large body under this path, relative to the folder of the record. */
  saveFile: (path: string, bytes: Uint8Array) => void;
}

export interface ParityRecorder {
  /** Raw bytes for an event, exactly as they crossed the boundary. Large ones go to a file named after their digest. */
  bytes(data: Uint8Array): RawBytes;
  /** Adds an event in the order of the calls. */
  add(event: NewEvent): void;
  /** Closes the recording. Later calls throw, so a late callback cannot change a finished record. */
  finish(end?: { outcome: "timed-out" | "engine-exited" | "harness-error"; message: string }): ParityRecord;
}

const INLINE_BYTES = 16_384;

export function createParityRecorder(identity: RecordIdentity, { monotonicNs, saveFile }: RecorderOptions): ParityRecorder {
  const start = monotonicNs();
  const events: unknown[] = [];
  let isFinished = false;
  const assertOpen = () => {
    if (isFinished) throw new Error("the record of " + identity.runId + " is already finished");
  };
  const push = (event: object) => {
    assertOpen();
    // Copied, so that a later change of the caller's object does not reach the record.
    events.push({ seq: events.length, tMonoNs: Math.max(0, Math.floor(monotonicNs() - start)), ...structuredClone(event) });
  };
  push({ actor: "harness", kind: "run.start", ...identity });
  return {
    bytes(data) {
      assertOpen();
      if (data.byteLength <= INLINE_BYTES) return { base64: Buffer.from(data).toString("base64") };
      const file = "blobs/" + createHash("sha256").update(data).digest("hex");
      saveFile(file, data);
      return { file, size: data.byteLength };
    },
    add: push,
    finish(end) {
      push({ actor: "harness", kind: "run.end", outcome: end?.outcome ?? "completed", message: end?.message ?? null });
      isFinished = true;
      return recordSchema.parse(events);
    },
  };
}

/** The text of an events.jsonl file. */
export function writeRecord(record: ParityRecord): string {
  return record.map((event) => JSON.stringify(event) + "\n").join("");
}
