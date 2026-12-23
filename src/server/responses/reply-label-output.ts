import { replaceSseDataPayload, sseDataPayload } from "../sse-payload-rewrite";
import { strip } from "./reply-label-history";
type Row = Record<string, any>;
type Find = () => string | undefined;
const cap = 4 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
function skipItem(item?: Row) {
  if (!item) return false;
  if (typeof item.type !== "string") return true;
  return /^(?:function_call|custom_tool_call|local_shell_call|shell_call|computer_call|apply_patch_call|tool_search_call|tool_search|mcp_call)$/.test(
    item.type,
  );
}
function complete(r: Row) {
  return r?.status === "completed" && !r.error && !r.last_error && !r.incomplete_details;
}
function prose(item?: Row): Row | undefined {
  if (
    item?.type !== "message" ||
    item.role !== "assistant" ||
    typeof item.id !== "string" ||
    !item.id ||
    (item.status && item.status !== "completed") ||
    (item.phase && item.phase !== "final_answer") ||
    !Array.isArray(item.content) ||
    !item.content.length ||
    !item.content.every((p: Row) => p?.type === "output_text" && typeof p.text === "string" && p.text)
  )
    return;
  const text = item.content.map((p: Row) => p.text).join("");
  if (!text.trim() || strip(text) !== text) return;
  try {
    JSON.parse(text);
    return;
  } catch {
    return item.content.at(-1);
  }
}
function snapshot(r: Row): Row | null | undefined {
  if (!complete(r) || (r.output != null && !Array.isArray(r.output))) return null;
  let found;
  for (const i of r.output || []) {
    if (!i || skipItem(i)) return null;
    if (i.type === "message" && i.phase !== "commentary") {
      if (found) return null;
      found = i;
    }
  }
  return found;
}

function patchTop(r: Row, text: string, suffix: string) {
  if (typeof r.output_text === "string" && r.output_text.endsWith(text)) r.output_text += suffix;
}
function nonstream(buf: Buffer, find: Find) {
  const r = JSON.parse(decoder.decode(buf)),
    part = prose(snapshot(r) ?? undefined);
  if (!part) return;
  const suffix = find();
  if (!suffix) return;
  patchTop(r, part.text, suffix);
  part.text += suffix;
  return Buffer.from(JSON.stringify(r));
}

type Frame = { raw: Buffer; e: Row };
function decode(raw: Buffer) {
  const data = sseDataPayload(decoder.decode(raw));
  if (!data) return { type: ":comment" };
  if (data === "[DONE]") return { type: ":done" };
  const e = JSON.parse(data);
  if (typeof e?.type !== "string" || e.type.startsWith(":")) throw Error();
  return e;
}
function encode(f: Frame) {
  return Buffer.from(replaceSseDataPayload(decoder.decode(f.raw), JSON.stringify(f.e)));
}

function amend(tail: Frame[], delta: Row | undefined, find: Find) {
  let closed: Row | undefined, terminal: Row | undefined;
  for (const { e } of tail) {
    if (e.type === ":comment") continue;
    if (e.type === ":done" && terminal) continue;
    if (terminal) return;
    switch (e.type) {
      case "response.output_item.done":
        if (closed || e.item?.type !== "message") return;
        closed = e;
        break;
      case "response.completed":
        if (e.error || !closed) return;
        terminal = e;
        break;
      case "response.output_text.done":
      case "response.content_part.done":
        if (closed) return;
        break;
      default:
        return;
    }
  }
  if (!closed || !terminal) return;
  const item = closed.item,
    source = prose(item),
    r = terminal.response,
    copy = snapshot(r);
  if (!source || copy === null) return;
  const part = prose(copy);
  if (copy && (copy.id !== item.id || part?.text !== source.text || copy.content.length !== item.content.length
    || copy.content.some((p: Row, i: number) => p.text !== item.content[i].text))) return;
  const same = (e: Row) =>
    (e.item_id == null || e.item_id === item.id) &&
    (e.output_index == null || e.output_index === closed.output_index) &&
    (e.content_index == null || e.content_index === item.content.length - 1);
  if (delta && (!same(delta) || delta.text !== source.text)) return;
  for (const { e } of tail) {
    if (e.type === "response.output_text.done" && (!same(e) || e.text !== source.text)) return;
    if (
      e.type === "response.content_part.done" &&
      (!same(e) || e.part?.type !== "output_text" || e.part.text !== source.text)
    )
      return;
  }
  const suffix = find();
  if (!suffix) return;
  const out: Buffer[] = [];
  // Preserve sequence order and make streaming, completed and history text agree.
  if (delta) {
    const d = {
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: closed.output_index,
      content_index: item.content.length - 1,
      delta: suffix,
      sequence_number: tail[0]?.e.sequence_number,
    };
    const nl = tail[0]!.raw.includes("\r\n") ? "\r\n" : "\n";
    out.push(Buffer.from("event: " + d.type + nl + "data: " + JSON.stringify(d) + nl + nl));
  }
  patchTop(r, source.text, suffix);
  source.text += suffix;
  if (part) part.text += suffix;
  for (const f of tail) {
    const { e, raw } = f;
    if (e.type.startsWith(":")) {
      out.push(raw);
      continue;
    }
    if (e.type === "response.output_text.done") e.text += suffix;
    if (e.type === "response.content_part.done") e.part.text += suffix;
    if (delta && Number.isSafeInteger(e.sequence_number)) ++e.sequence_number;
    out.push(encode(f));
  }
  return Buffer.concat(out);
}

// Only closing frames wait. Live deltas go straight through. An EOF without a
// successful terminal, abort, malformed event or inconsistent ID keeps original bytes.
function frames(find: Find) {
  let tail: Frame[] = [],
    held = 0,
    fragment: Buffer = Buffer.alloc(0),
    used = 0,
    delta: Row | undefined;
  let passthrough = false,
    terminal = false,
    messages = 0;
  let responseID: string | undefined, currentItem: string | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  function cancelTimeout() {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
  }
  type Writer = TransformStreamDefaultController<Uint8Array>;
  function emit(c: Writer) {
    cancelTimeout();
    for (const f of tail) c.enqueue(f.raw);
    tail = [];
    held = 0;
  }
  function accept(c: Writer, raw: Buffer) {
    let e;
    try {
      e = decode(raw);
    } catch {
      passthrough = true;
    }
    const kind = e?.type;
    if (kind === "response.created") {
      if (responseID) passthrough = true;
      responseID = e.response?.id;
    }
    if (kind === "response.output_item.added" && e.item?.type === "message") currentItem = e.item.id;
    if (kind === "response.output_text.delta" && e.item_id && currentItem && currentItem !== e.item_id)
      passthrough = true;
    if (
      kind === "response.output_item.done" &&
      e.item?.type === "message" &&
      currentItem &&
      e.item.id !== currentItem
    )
      passthrough = true;
    if (kind === "response.output_item.done" && e.item?.type === "message" && e.item.phase !== "commentary")
      ++messages;
    if (
      !kind ||
      messages > 1 ||
      skipItem(e?.item) ||
      ["error", "response.failed", "response.cancelled", "response.incomplete"].includes(kind) ||
      (terminal && !kind.startsWith(":")) ||
      (kind === "response.completed" && responseID && e.response?.id !== responseID) ||
      (kind === "response.output_text.delta" && (typeof e.delta !== "string"
        || (delta?.text?.length ?? 0) + e.delta.length > cap)) ||
      held + raw.length > cap ||
      tail.length >= 32
    )
      passthrough = true;
    if (passthrough) {
      emit(c);
      c.enqueue(raw);
      return;
    }
    if (
      kind === "response.output_text.delta" ||
      (kind === "response.output_item.added" && e.item?.type === "message")
    ) {
      delta =
        kind === "response.output_text.delta"
          ? { item_id: e.item_id, output_index: e.output_index, content_index: e.content_index,
              text: (delta && delta.content_index === e.content_index ? delta.text : "") + e.delta }
          : undefined;
      emit(c);
    }
    if (kind === "response.completed") terminal = true;
    if (
      tail.length ||
      terminal ||
      kind === "response.output_text.done" ||
      (kind === "response.content_part.done" && e.part?.type === "output_text") ||
      (kind === "response.output_item.done" && e.item?.type === "message" && e.item?.phase !== "commentary")
    ) {
      if (!tail.length) {
        // Do not hold the final item indefinitely if a proxy keeps sending
        // heartbeats or never closes an otherwise successful response.
        timeout = setTimeout(() => {
          passthrough = true;
          try {
            emit(c);
          } catch {
            tail = [];
          } // downstream already cancelled
        }, 750);
        timeout.unref();
      }
      tail.push({ e, raw });
      held += raw.length;
    } else c.enqueue(raw);
  }
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, c) {
      if (passthrough) {
        if (used) c.enqueue(fragment.subarray(0, used));
        used = 0;
        c.enqueue(chunk);
        return;
      }
      // Keep raw bytes until a delimiter arrives. Grow geometrically for a
      // fragmented event so one-byte reads never re-copy the entire prefix.
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
      let i = 0;
      while (i < buf.length && !passthrough) {
        const lf = buf.indexOf(10, i);
        const end = lf < 0 ? buf.length : lf + 1;
        const size = used + end - i;
        if (held + size > cap) {
          passthrough = true;
          emit(c);
          if (used) c.enqueue(fragment.subarray(0, used));
          used = 0;
          break;
        }
        if (size > fragment.length) {
          const next = Buffer.allocUnsafe(Math.min(cap, Math.max(size, fragment.length * 2, 256)));
          fragment.copy(next, 0, 0, used);
          fragment = next;
        }
        buf.copy(fragment, used, i, end);
        used = size;
        i = end;
        if (lf >= 0 && (fragment[used - 2] === 10 || (fragment[used - 2] === 13 && fragment[used - 3] === 10))) {
          accept(c, Buffer.from(fragment.subarray(0, used)));
          used = 0;
        }
      }
      if (i < buf.length) c.enqueue(buf.subarray(i));
    },
    flush(c) {
      if (used) {
        if (passthrough) c.enqueue(fragment.subarray(0, used));
        else accept(c, fragment.subarray(0, used));
      }
      cancelTimeout();
      if (terminal && !passthrough) {
        let amended;
        try {
          amended = amend(tail, delta, find);
        } catch {
          // The original frames remain available even if an optional rewrite fails.
          return emit(c);
        }
        if (amended) return c.enqueue(amended);
      }
      emit(c);
    },
  });
}

function jsonBody(find: Find) {
  const parts: Uint8Array[] = [];
  let size = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, c) {
      size += chunk.length;
      if (parts.length >= 4096) size = cap + 1;
      if (size <= cap) {
        parts.push(chunk);
        return;
      }
      for (const raw of parts.splice(0)) c.enqueue(raw);
      c.enqueue(chunk);
    },
    flush(c) {
      if (!parts.length) return;
      const original = Buffer.concat(parts);
      let out;
      try {
        out = nonstream(original, find);
      } catch {
        // Invalid JSON or missing evidence must never truncate the answer.
        out = original;
      }
      c.enqueue(out ?? original);
    },
  });
}

export function decorateReply(r: Response, find: Find) {
  if (r.status !== 200 || r.bodyUsed || !r.body || r.body.locked || r.headers.has("content-encoding"))
    return r;
  const mime = r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const t = mime === "text/event-stream" ? frames(find) : mime === "application/json" ? jsonBody(find) : null;
  if (!t) return r;
  const headers = new Headers(r.headers);
  for (const name of ["content-length", "etag", "content-md5", "digest", "content-digest"])
    headers.delete(name);
  const next = new Response(t.readable, { headers, status: r.status, statusText: r.statusText });
  void r.body.pipeTo(t.writable).catch(() => {
    /* pipeTo propagates cancellation to the original */
  });
  return next;
}
