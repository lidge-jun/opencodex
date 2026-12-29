import { sseDataPayload } from "../sse-payload-rewrite";
import { amend, closesPart, consistentText, type Earlier, type Frame } from "./reply-label-amend";
import { excludedFields, outputFree, StreamIdentity } from "./reply-label-closing";
import { jsonBody } from "./reply-label-json";
import { cap, decoder, type Find, type Row, skipItem } from "./reply-label-message";
import { adverseTargets } from "./reply-label-notices";
import { pump, type Sink, type Stage } from "./reply-label-pump";
const maxFrames = 32;
// The backend can finish its last item well before the response terminal.
// Once the terminal arrives the stream normally closes at once.
const upstreamClosureWaitMs = 8_000;
const afterTerminalWaitMs = 750;

function decode(raw: Buffer) {
  const source = decoder.decode(raw);
  const data = sseDataPayload(source);
  if (data === null) return { type: ":comment" };
  if (data === "[DONE]") return { type: ":done" };
  const e = JSON.parse(data);
  if (typeof e?.type !== "string" || e.type.startsWith(":")) throw Error();
  // A payload cannot mask a conflicting SSE event name such as "error".
  if (source.split(/\r?\n/).some(line => line.startsWith("event:") && !["", "message", e.type].includes(line.slice(6).trim())))
    throw Error();
  return e;
}

// Only closing frames wait. Live deltas go straight through. An EOF without a
// successful terminal, abort, malformed event or inconsistent ID keeps original bytes.
class FrameStage implements Stage {
  private readonly adverse = new Set<string>();
  private tail: Frame[] = [];
  private held = 0;
  private fragment: Buffer = Buffer.alloc(0);
  private used = 0;
  private delta: Row | undefined;
  private passthrough = false;
  private terminal = false;
  private messages = 0;
  private currentItem: string | undefined;
  private lastSequence = -1;
  private readonly earlier = new Map<unknown, Earlier>();
  private earlierSize = 0;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private readonly find: Find;
  private readonly identity: StreamIdentity;
  private readonly omit: Set<string>;

  constructor(find: Find, identity: StreamIdentity, omit: Set<string>) {
    this.find = find;
    this.identity = identity;
    this.omit = omit;
  }

  private cancelTimeout() {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
  }

  private emit(c: Sink) {
    this.cancelTimeout();
    for (const f of this.tail) c.enqueue(f.raw);
    this.tail = [];
    this.held = 0;
  }

  private observe(e: Row | undefined, kind: string | undefined, raw: Buffer) {
    if (kind === "response.created" && this.identity.id) this.passthrough = true;
    if (kind) this.identity.track(e!);
    if (kind === "response.metadata") for (const id of adverseTargets(e, raw.length)) this.adverse.add(id);
    if (kind === "response.output_item.added" && e!.item?.type === "message") this.currentItem = e!.item.id;
    if (kind === "response.output_text.delta" && e!.item_id && this.currentItem && this.currentItem !== e!.item_id)
      this.passthrough = true;
    if (kind === "response.output_item.done" && e!.item?.type === "message" && this.currentItem && e!.item.id !== this.currentItem)
      this.passthrough = true;
    if (kind === "response.output_item.done" && e!.item?.type === "message" && e!.item.phase !== "commentary")
      ++this.messages;
  }

  private refuses(e: Row | undefined, kind: string | undefined, raw: Buffer) {
    return !kind ||
      e!.error || e!.last_error || e!.incomplete_details ||
      (kind === ":done" && !this.terminal) ||
      this.messages > 1 ||
      skipItem(e?.item) ||
      ["error", "response.failed", "response.cancelled", "response.incomplete"].includes(kind) ||
      (this.terminal && !kind.startsWith(":")) ||
      (kind === "response.completed" && this.identity.id && e!.response?.id !== this.identity.id) ||
      (kind === "response.output_text.delta" && (typeof e!.delta !== "string"
        || this.earlierSize + (this.delta?.text?.length ?? 0) + e!.delta.length > cap)) ||
      this.held + raw.length > cap ||
      this.tail.length >= maxFrames || this.adverse.size >= maxFrames || this.earlier.size >= maxFrames;
  }

  private checkBoundary(e: Row, kind: string) {
    const delta = this.delta;
    // Every delta of the message names the same item and output position.
    if (kind === "response.output_text.delta" && delta
      && (e.item_id !== delta.item_id || e.output_index !== delta.output_index)) {
      this.passthrough = true;
      return;
    }
    // A delta for another part finishes the previous one. Its closures are about
    // to be released, so they must already show that the part closed cleanly,
    // and the new delta must follow them.
    if (kind === "response.output_text.delta" && delta && delta.content_index !== e.content_index) {
      const closedAt = this.earlier.has(delta.content_index) ? undefined
        : closesPart(this.tail, delta, e, this.identity, this.lastSequence);
      if (closedAt === undefined || (e.sequence_number !== undefined && !(e.sequence_number > closedAt))) this.passthrough = true;
      this.earlier.set(delta.content_index, { text: delta.text, item_id: delta.item_id, output_index: delta.output_index });
      this.earlierSize += delta.text.length;
    } else if (this.tail.some(f => f.e.type !== ":comment")
      && (kind === "response.output_text.delta" || (kind === "response.output_item.added" && e.item?.type === "message")))
      // Anything else that would release held closures unchecked: more text after a
      // part closed, or another message before this one finished.
      this.passthrough = true;
  }

  private finishProgress(c: Sink, e: Row, raw: Buffer) {
    const parts = e.item.content;
    if (typeof e.item.id !== "string" || !e.item.id || e.item.role !== "assistant" || e.item.status !== "completed"
      || !Array.isArray(parts) || !parts.length
      || !parts.every((p: Row) => p?.type === "output_text" && typeof p.text === "string")
      || !this.tail.every(f => [":comment", "response.output_text.done", "response.content_part.done"].includes(f.e.type)
        || outputFree(f.e, this.identity))
      || !consistentText(this.tail, this.delta, e, parts.at(-1))) this.passthrough = true;
    this.emit(c);
    c.enqueue(raw);
    this.currentItem = undefined;
    this.delta = undefined;
    this.earlier.clear();
    this.earlierSize = 0;
  }

  private startDelta(c: Sink, e: Row, kind: string) {
    const delta = this.delta;
    this.delta =
      kind === "response.output_text.delta"
        ? { item_id: e.item_id, output_index: e.output_index, content_index: e.content_index,
            // Every delta names the same item and position.
            coordinates: typeof e.item_id === "string" && !!e.item_id && e.content_index === 0
              && Number.isSafeInteger(e.output_index) && e.output_index >= 0 && (!delta
                || (delta.coordinates && e.item_id === delta.item_id && e.output_index === delta.output_index)),
            text: (delta && delta.content_index === e.content_index ? delta.text : "") + e.delta }
        : undefined;
    if (!this.delta) {
      this.earlier.clear();
      this.earlierSize = 0;
    }
    this.emit(c);
  }

  private armDeadline(c: Sink) {
    // Do not hold the final item indefinitely if a proxy keeps sending
    // heartbeats or never closes an otherwise successful response. Only
    // the terminal of this response switches to the short deadline.
    this.cancelTimeout();
    this.timeout = setTimeout(() => {
      this.passthrough = true;
      try {
        this.emit(c);
      } catch {
        this.tail = [];
      } // downstream already cancelled
    }, this.terminal ? afterTerminalWaitMs : upstreamClosureWaitMs);
    this.timeout.unref();
  }

  private holdOrForward(c: Sink, e: Row, kind: string, raw: Buffer) {
    if (
      this.tail.length ||
      this.terminal ||
      kind === "response.output_text.done" ||
      (kind === "response.content_part.done" && e.part?.type === "output_text") ||
      (kind === "response.output_item.done" && e.item?.type === "message" && e.item?.phase !== "commentary")
    ) {
      if (!this.tail.length || kind === "response.completed") this.armDeadline(c);
      this.tail.push({ e, raw });
      this.held += raw.length;
    } else {
      if (Number.isSafeInteger(e.sequence_number)) this.lastSequence = e.sequence_number;
      c.enqueue(raw);
    }
  }

  private accept(c: Sink, raw: Buffer) {
    let e;
    try {
      e = decode(raw);
    } catch {
      this.passthrough = true;
    }
    const kind: string | undefined = e?.type;
    this.observe(e, kind, raw);
    if (this.refuses(e, kind, raw)) this.passthrough = true;
    if (!this.passthrough) this.checkBoundary(e, kind!);
    if (this.passthrough) {
      this.emit(c);
      c.enqueue(raw);
      return;
    }
    // A finished progress message must not use up the reply's closing deadline.
    if (kind === "response.output_item.done" && e.item?.type === "message" && e.item.phase === "commentary" && this.tail.length)
      return this.finishProgress(c, e, raw);
    if (kind === "response.output_text.delta" || (kind === "response.output_item.added" && e.item?.type === "message"))
      this.startDelta(c, e, kind);
    if (kind === "response.completed") this.terminal = true;
    this.holdOrForward(c, e, kind!, raw);
  }

  transform(chunk: Uint8Array, c: Sink) {
    if (this.passthrough) {
      if (this.used) c.enqueue(this.fragment.subarray(0, this.used));
      this.used = 0;
      c.enqueue(chunk);
      return;
    }
    // Keep raw bytes until a delimiter arrives. Grow geometrically for a
    // fragmented event so one-byte reads never re-copy the entire prefix.
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
    let i = 0;
    while (i < buf.length && !this.passthrough) {
      const lf = buf.indexOf(10, i);
      const end = lf < 0 ? buf.length : lf + 1;
      const size = this.used + end - i;
      if (this.held + size > cap) {
        this.passthrough = true;
        this.emit(c);
        if (this.used) c.enqueue(this.fragment.subarray(0, this.used));
        this.used = 0;
        break;
      }
      if (size > this.fragment.length) {
        const next = Buffer.allocUnsafe(Math.min(cap, Math.max(size, this.fragment.length * 2, 256)));
        this.fragment.copy(next, 0, 0, this.used);
        this.fragment = next;
      }
      buf.copy(this.fragment, this.used, i, end);
      this.used = size;
      i = end;
      const f = this.fragment, used = this.used;
      if (lf >= 0 && (f[used - 2] === 10 || (f[used - 2] === 13 && f[used - 3] === 10))) {
        this.accept(c, Buffer.from(f.subarray(0, used)));
        this.used = 0;
      }
    }
    if (i < buf.length) c.enqueue(buf.subarray(i));
  }

  flush(c: Sink) {
    if (this.used) {
      if (this.passthrough) c.enqueue(this.fragment.subarray(0, this.used));
      else this.accept(c, this.fragment.subarray(0, this.used));
    }
    this.cancelTimeout();
    if (this.terminal && !this.passthrough) {
      let amended;
      try {
        amended = amend({ tail: this.tail, adverse: this.adverse, delta: this.delta, identity: this.identity,
          omit: this.omit, lastSequence: this.lastSequence, earlier: this.earlier }, this.find);
      } catch {
        // The original frames remain available even if an optional rewrite fails.
        return this.emit(c);
      }
      if (amended) return c.enqueue(amended);
    }
    this.emit(c);
  }

  release(c: Sink) {
    this.passthrough = true;
    this.emit(c);
    if (this.used) c.enqueue(this.fragment.subarray(0, this.used));
    this.used = 0;
  }

  stop() {
    this.cancelTimeout();
  }
}

export function decorateReply(r: Response, find: Find, excluded: string | null = null, echoes?: readonly string[]) {
  if (r.status !== 200 || r.bodyUsed || !r.body || r.body.locked || r.headers.has("content-encoding"))
    return r;
  const mime = r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const t = mime === "text/event-stream"
    ? new FrameStage(find, new StreamIdentity(r.headers.get("openai-model"), echoes), excludedFields(excluded))
    : mime === "application/json" ? jsonBody(find) : null;
  if (!t) return r;
  const headers = new Headers(r.headers);
  for (const name of ["content-length", "etag", "content-md5", "digest", "content-digest"])
    headers.delete(name);
  return new Response(pump(r.body, t), { headers, status: r.status, statusText: r.statusText });
}
