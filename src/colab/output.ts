const KEPT_BYTES = { stdout: 40_000, stderr: 16_000, result: 16_000, traceback: 16_000 } as const;
const KEPT_MESSAGE_BYTES = 4_000;
const LONGEST_OPEN_LINE = 64_000;
const TERMINAL_CODES = /\u001b\[[0-9;?]*[A-Za-z]/g;
const UP_AND_DOWN = /\u001b\[A(\r?)\n/g;

interface ShortenedField {
  field: keyof typeof KEPT_BYTES;
  omittedBytes: number;
}

export interface JobOutput {
  stdout: string;
  stderr: string;
  result: string;
  executionError?: { name: string; message: string; traceback?: string };
  shortened?: ShortenedField[];
  mayBeIncomplete?: true;
}

const startOf = (bytes: Buffer, length: number): string => bytes.subarray(0, length).toString("utf8").replace(/\uFFFD+$/, "");
const endOf = (bytes: Buffer, length: number): string => bytes.subarray(Math.max(0, bytes.length - length)).toString("utf8").replace(/^\uFFFD+/, "");

class KeptText {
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

class ShownText {
  readonly #kept: KeptText;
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

  static #lastState(line: string): string {
    let end = line.length;
    while (line[end - 1] === "\r") end -= 1;
    return line.slice(line.lastIndexOf("\r", end - 1) + 1);
  }

  static #shown(line: string): string {
    return ShownText.#lastState(line).replace(/\r+$/, "").replace(TERMINAL_CODES, "");
  }
}

export class OutputCollector {
  readonly #texts = {
    stdout: new ShownText(KEPT_BYTES.stdout), stderr: new ShownText(KEPT_BYTES.stderr),
    result: new ShownText(KEPT_BYTES.result), traceback: new ShownText(KEPT_BYTES.traceback),
  };
  #error?: { name: string; message: string };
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
