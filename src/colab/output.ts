/** Text of a finished execution in the size an agent can read. */
import type { ColabExecution } from "./google-mcp";

/** Bytes kept per field. Together they stay below what common clients accept as one tool result. */
const KEPT_BYTES = { stdout: 40_000, stderr: 16_000, result: 16_000, traceback: 16_000 } as const;
const KEPT_MESSAGE_BYTES = 4_000;
/** Google cuts each field to 1 MiB and does not say which one, so a field near that size was cut. */
const CUT_BY_GOOGLE_BYTES = 1_000_000;
const TERMINAL_COLOURS = /\u001b\[[0-9;]*m/g;

export interface ShortenedField {
  field: keyof typeof KEPT_BYTES;
  /** Null when Google had already cut the text, because then nobody knows how much there was. */
  omittedBytes: number | null;
}

export interface JobOutput {
  stdout: string;
  stderr: string;
  result: string;
  executionError?: { name: string; message: string; traceback?: string };
  shortened?: ShortenedField[];
}

/** What a terminal would show: no colours, and of a progress bar that overwrites itself only the last state. */
function asShown(text: string): string {
  return text.replace(TERMINAL_COLOURS, "").split("\n").map(line => {
    let end = line.length;
    while (line[end - 1] === "\r") end -= 1;
    return line.slice(line.lastIndexOf("\r", end - 1) + 1, end);
  }).join("\n");
}

/** Keep the first quarter and the last three quarters: a log explains itself mostly at its end. */
function shorten(text: string, kept: number): { text: string; omittedBytes: number } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= kept) return { text, omittedBytes: 0 };
  // A cut inside a character leaves replacement characters, which are dropped again.
  const head = bytes.subarray(0, Math.floor(kept / 4)).toString("utf8").replace(/\uFFFD+$/, "");
  const tail = bytes.subarray(bytes.length - Math.ceil(kept * 3 / 4)).toString("utf8").replace(/^\uFFFD+/, "");
  const omittedBytes = bytes.length - Buffer.byteLength(head) - Buffer.byteLength(tail);
  return { text: `${head}\n[... ${omittedBytes} bytes left out here ...]\n${tail}`, omittedBytes };
}

export function boundedOutput(execution: ColabExecution): JobOutput {
  const shortened: ShortenedField[] = [];
  const keep = (field: ShortenedField["field"], text: string): string => {
    const cutByGoogle = execution.truncated && Buffer.byteLength(text) >= CUT_BY_GOOGLE_BYTES;
    const kept = shorten(asShown(text), KEPT_BYTES[field]);
    if (cutByGoogle || kept.omittedBytes > 0) shortened.push({ field, omittedBytes: cutByGoogle ? null : kept.omittedBytes });
    return kept.text;
  };
  const { error } = execution;
  const output: JobOutput = {
    stdout: keep("stdout", execution.stdout),
    stderr: keep("stderr", execution.stderr),
    result: keep("result", execution.result),
  };
  if (error) {
    const traceback = keep("traceback", error.traceback);
    output.executionError = { name: error.name, message: shorten(error.message, KEPT_MESSAGE_BYTES).text, ...(traceback ? { traceback } : {}) };
  }
  if (shortened.length > 0) output.shortened = shortened;
  return output;
}
