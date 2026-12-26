/** What code prints, collected while it runs in the size an agent can read. */

/** Bytes kept per field. Together they stay below what common clients accept as one tool result. */
const KEPT_BYTES = { stdout: 40_000, stderr: 16_000, result: 16_000, traceback: 16_000 } as const;
const KEPT_MESSAGE_BYTES = 4_000;
/** A line longer than this is not held back any more to see whether the code overwrites it. */
const LONGEST_OPEN_LINE = 64_000;
/** Colours, "clear the line" and the like. */
const TERMINAL_CODES = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** One line up and then one down again, as nested progress bars do between two states of the inner one. */
const UP_AND_DOWN = /\u001b\[A(\r?)\n/g;

export interface ShortenedField {
  field: keyof typeof KEPT_BYTES;
  omittedBytes: number;
}

export interface JobOutput {
  stdout: string;
  stderr: string;
  /** Text of the last expression, empty when there is none. */
  result: string;
  /** The code raised this. */
  executionError?: { name: string; message: string; traceback?: string };
  shortened?: ShortenedField[];
  /** The connection broke while the code ran, so some of the output may never have arrived. */
  mayBeIncomplete?: true;
}

/** A cut inside a character leaves replacement characters, which are dropped again. */
const startOf = (bytes: Buffer, length: number): string => bytes.subarray(0, length).toString("utf8").replace(/\uFFFD+$/, "");
const endOf = (bytes: Buffer, length: number): string => bytes.subarray(Math.max(0, bytes.length - length)).toString("utf8").replace(/^\uFFFD+/, "");

/** Text that may go on for ever. The first quarter and the last three quarters are kept: a log explains itself mostly at its end. */
class KeptText {
  /** Set once there was more than fits. */
  #start: string | undefined;
  #rest: string[] = [];
  #restBytes = 0;
  #omittedBytes = 0;

  constructor(readonly kept: number) {}

  add(text: string): void {
    this.#rest.push(text);
    this.#restBytes += Buffer.byteLength(text);
    if (this.#restBytes > 2 * this.kept) this.#shorten();
  }

  #shorten(): void {
    let bytes: Buffer = Buffer.from(this.#rest.join(""));
    if (this.#start === undefined) {
      this.#start = startOf(bytes, Math.floor(this.kept / 4));
      bytes = bytes.subarray(Buffer.byteLength(this.#start));
    }
    const end = endOf(bytes, Math.ceil(this.kept * 3 / 4));
    this.#rest = [end];
    this.#restBytes = Buffer.byteLength(end);
    this.#omittedBytes += bytes.length - this.#restBytes;
  }

  read(): { text: string; omittedBytes: number } {
    if (this.#start !== undefined || this.#restBytes > this.kept) this.#shorten();
    const rest = this.#rest.join("");
    return {
      text: this.#start === undefined ? rest : `${this.#start}\n[... ${this.#omittedBytes} bytes left out here ...]\n${rest}`,
      omittedBytes: this.#omittedBytes,
    };
  }
}

/** What a terminal would show: no colours, and of a progress bar that overwrites itself only the last state. */
class ShownText {
  readonly #kept: KeptText;
  /** The line without an end so far. */
  #line = "";

  constructor(kept: number) {
    this.#kept = new KeptText(kept);
  }

  add(text: string): void {
    const lines = (this.#line + text).replace(UP_AND_DOWN, "$1").split("\n");
    this.#line = ShownText.#lastState(lines.pop()!);
    for (const line of lines) this.#kept.add(`${ShownText.#shown(line)}\n`);
    if (this.#line.length > LONGEST_OPEN_LINE) this.#endLine();
  }

  read(): ReturnType<KeptText["read"]> {
    this.#endLine();
    return this.#kept.read();
  }

  #endLine(): void {
    this.#kept.add(ShownText.#shown(this.#line));
    this.#line = "";
  }

  /** A return at the end overwrites nothing yet. */
  static #lastState(line: string): string {
    let end = line.length;
    while (line[end - 1] === "\r") end -= 1;
    return line.slice(line.lastIndexOf("\r", end - 1) + 1);
  }

  static #shown(line: string): string {
    return ShownText.#lastState(line).replace(/\r+$/, "").replace(TERMINAL_CODES, "");
  }
}

/** The output of one run. However much arrives, only what is kept stays in memory. */
export class OutputCollector {
  readonly #texts = {
    stdout: new ShownText(KEPT_BYTES.stdout), stderr: new ShownText(KEPT_BYTES.stderr),
    result: new ShownText(KEPT_BYTES.result), traceback: new ShownText(KEPT_BYTES.traceback),
  };
  #error?: { name: string; message: string };
  /** The connection broke while the code ran. */
  mayBeIncomplete = false;

  add(field: "stdout" | "stderr" | "result", text: string): void {
    this.#texts[field].add(text);
  }

  addError(name: string, message: string, traceback: string): void {
    const shown = new ShownText(KEPT_MESSAGE_BYTES);
    shown.add(message);
    this.#error = { name, message: shown.read().text };
    this.#texts.traceback.add(traceback);
  }

  read(): JobOutput {
    const shortened: ShortenedField[] = [];
    const keep = (field: ShortenedField["field"]): string => {
      const { text, omittedBytes } = this.#texts[field].read();
      if (omittedBytes > 0) shortened.push({ field, omittedBytes });
      return text;
    };
    const output: JobOutput = { stdout: keep("stdout"), stderr: keep("stderr"), result: keep("result") };
    const traceback = keep("traceback");
    if (this.#error) output.executionError = { ...this.#error, ...(traceback ? { traceback } : {}) };
    if (shortened.length > 0) output.shortened = shortened;
    if (this.mayBeIncomplete) output.mayBeIncomplete = true;
    return output;
  }
}
