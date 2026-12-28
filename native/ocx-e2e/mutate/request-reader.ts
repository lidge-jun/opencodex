/** Finds the requests on one connection, wherever the reads split them and also when the server answers early. */
export class RequestReader {
  /** How many request heads have arrived, and the last of these requests as it was sent. */
  count = 0;
  method = "";
  private raw = "";
  private pending = "";
  private state: "head" | "counted" | "size" | "data" | "trailers" = "head";
  private remaining = 0;

  push(bytes: Buffer): void {
    this.pending += bytes.toString("latin1");
    for (let piece = this.next(); piece !== null; piece = this.next()) this.raw += piece;
  }

  /** The bytes of the last request, or null while a part of it is missing. */
  last(): Buffer | null {
    return this.count > 0 && this.state === "head" && this.pending === "" ? Buffer.from(this.raw, "latin1") : null;
  }

  private next(): string | null {
    if (this.state === "head") {
      const head = this.through("\r\n\r\n");
      if (head === null) return null;
      const method = /^([A-Z]+) \S+ HTTP\/1\.[01]\r\n/.exec(head)?.[1];
      if (method === undefined) throw new Error("Not a request: " + JSON.stringify(head.slice(0, 80)));
      this.count++;
      this.method = method;
      this.raw = "";
      this.remaining = Number(/^content-length:[ \t]*(\d+)[ \t]*\r$/im.exec(head)?.[1] ?? 0);
      if (/^transfer-encoding:[ \t]*chunked[ \t]*\r$/im.test(head)) this.state = "size";
      else if (this.remaining > 0) this.state = "counted";
      return head;
    }
    if (this.state === "counted") {
      if (this.pending === "") return null;
      const part = this.take(Math.min(this.remaining, this.pending.length));
      this.remaining -= part.length;
      if (this.remaining === 0) this.state = "head";
      return part;
    }
    if (this.state === "data") {
      if (this.pending.length < this.remaining + 2) return null;
      this.state = "size";
      return this.take(this.remaining + 2);
    }
    const line = this.through("\r\n");
    if (line === null) return null;
    if (this.state === "trailers") {
      if (line === "\r\n") this.state = "head";
      return line;
    }
    this.remaining = parseInt(line, 16);
    if (Number.isNaN(this.remaining)) throw new Error("Invalid chunk size " + JSON.stringify(line));
    this.state = this.remaining === 0 ? "trailers" : "data";
    return line;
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
