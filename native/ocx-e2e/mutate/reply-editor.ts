/** What a fault does to the event stream of an answer. */
export interface FrameEdit {
  /** The frames to send in place of this one. A frame includes its blank line and holds one character per byte. */
  frame: (frame: string) => string[];
  /** Sends nothing of the body before its end. */
  isHeldBack?: boolean;
}

/**
 * Edits the chunked event streams on one connection and passes every other byte on as it arrived. An edited frame
 * leaves as soon as it is complete, because the client may have to see it before the upstream continues.
 */
export class ReplyEditor {
  private pending = "";
  private state: "head" | "size" | "data" | "trailers" | "counted" | "rest" = "head";
  private remaining = 0;
  private isEdited = false;
  /** The part of a frame that has arrived, and what a fault holds back. */
  private partial = "";
  private held = "";

  constructor(private readonly edit: FrameEdit) {}

  push(bytes: Buffer): Buffer {
    this.pending += bytes.toString("latin1");
    let out = "";
    for (let step = this.next(); step !== null; step = this.next()) out += step;
    return Buffer.from(out, "latin1");
  }

  /** The next piece that can be sent, or null when more bytes are needed. */
  private next(): string | null {
    if (this.state === "head") {
      const head = this.through("\r\n\r\n");
      if (head !== null) this.readHead(head);
      return head;
    }
    if (this.state === "size") {
      const line = this.through("\r\n");
      if (line === null) return null;
      this.remaining = parseInt(line, 16);
      if (Number.isNaN(this.remaining)) throw new Error("Invalid chunk size " + JSON.stringify(line));
      this.state = this.remaining === 0 ? "trailers" : "data";
      if (!this.isEdited) return line;
      if (this.remaining > 0) return "";
      const rest = this.held + this.partial;
      this.held = this.partial = "";
      return chunk(rest) + line;
    }
    if (this.state === "data") {
      if (this.pending.length < this.remaining + 2) return null;
      const data = this.take(this.remaining + 2);
      this.state = "size";
      return this.isEdited ? this.editData(data.slice(0, -2)) : data;
    }
    if (this.state === "trailers") {
      const line = this.through("\r\n");
      if (line === "\r\n") this.state = "head";
      return line;
    }
    if (this.pending === "") return null;
    if (this.state === "rest") return this.take(this.pending.length);
    const counted = this.take(Math.min(this.remaining, this.pending.length));
    this.remaining -= counted.length;
    if (this.remaining === 0) this.state = "head";
    return counted;
  }

  private readHead(head: string): void {
    const status = Number(head.slice(9, 12));
    const header = (name: string) => new RegExp("^" + name + ":[ \t]*(.*?)[ \t]*\r$", "im").exec(head)?.[1]?.toLowerCase();
    const length = header("content-length");
    const isStream = header("content-type")?.startsWith("text/event-stream") === true;
    this.isEdited = isStream && header("transfer-encoding") === "chunked";
    if (isStream && !this.isEdited) throw new Error("Only a chunked event stream can be edited");
    if (status < 200 || status === 204 || status === 304) return;
    if (header("transfer-encoding") === "chunked") this.state = "size";
    else if (length === undefined) this.state = "rest";
    else if (Number(length) > 0) {
      this.remaining = Number(length);
      this.state = "counted";
    }
  }

  private editData(data: string): string {
    this.partial += data;
    let out = "";
    for (let end = /\r\n\r\n|\n\n/.exec(this.partial); end !== null; end = /\r\n\r\n|\n\n/.exec(this.partial)) {
      const size = end.index + end[0].length;
      out += this.edit.frame(this.partial.slice(0, size)).join("");
      this.partial = this.partial.slice(size);
    }
    if (!this.edit.isHeldBack) return chunk(out);
    this.held += out;
    return "";
  }

  private through(end: string): string | null {
    const index = this.pending.indexOf(end);
    return index < 0 ? null : this.take(index + end.length);
  }

  private take(size: number): string {
    const taken = this.pending.slice(0, size);
    this.pending = this.pending.slice(size);
    return taken;
  }
}

function chunk(data: string): string {
  return data === "" ? "" : data.length.toString(16) + "\r\n" + data + "\r\n";
}
