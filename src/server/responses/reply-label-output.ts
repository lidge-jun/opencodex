import { replaceSseDataPayload, sseDataPayload } from "../sse-payload-rewrite";
import { excludedFields, HiddenTail, needsBinding, outputFree, StreamIdentity } from "./reply-label-closing";
import { strip } from "./reply-label-history";
import { adverseTargets, reviewNotice } from "./reply-label-notices";
type Row = Record<string, any>;
type Find = () => string | undefined;
const cap = 4 * 1024 * 1024;
const maxFrames = 32;
// The backend can finish its last item well before the response terminal.
// Once the terminal arrives the stream normally closes at once.
const upstreamClosureWaitMs = 8_000;
const afterTerminalWaitMs = 750;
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

function topMatches(r: Row, text: string) {
  return r.output_text === undefined || r.output_text === text;
}

function patchTop(r: Row, text: string, suffix: string) {
  if (r.output_text === text) r.output_text += suffix;
}
// The top-level text aggregates every part of the message.
const wholeText = (item: Row): string => item.content.map((p: Row) => p.text).join("");
function nonstream(buf: Buffer, find: Find) {
  const r = JSON.parse(decoder.decode(buf)),
    item = snapshot(r) ?? undefined,
    part = prose(item);
  if (!item || !part) return;
  // Only the selected message is read for decisions. The response echoes the
  // request, whose tool schemas may name the same fields.
  if (adverseTargets(item, 0).length) return;
  const whole = wholeText(item);
  if (!topMatches(r, whole)) return;
  const suffix = find();
  if (!suffix) return;
  patchTop(r, whole, suffix);
  part.text += suffix;
  return Buffer.from(JSON.stringify(r));
}

type Frame = { raw: Buffer; e: Row };
function decode(raw: Buffer) {
  const source = decoder.decode(raw);
  const data = sseDataPayload(source);
  if (!data) return { type: ":comment" };
  if (data === "[DONE]") return { type: ":done" };
  const e = JSON.parse(data);
  if (typeof e?.type !== "string" || e.type.startsWith(":")) throw Error();
  // A payload cannot mask a conflicting SSE event name such as "error".
  if (source.split(/\r?\n/).some(line => line.startsWith("event:") && !["", "message", e.type].includes(line.slice(6).trim())))
    throw Error();
  return e;
}
function encode(f: Frame) {
  return Buffer.from(replaceSseDataPayload(decoder.decode(f.raw), JSON.stringify(f.e)));
}

function consistentText(tail: Frame[], delta: Row | undefined, closed: Row, source: Row) {
  const item = closed.item;
  const same = (e: Row) =>
    (e.item_id == null || e.item_id === item.id) &&
    (e.output_index == null || e.output_index === closed.output_index) &&
    (e.content_index == null || e.content_index === item.content.length - 1);
  if (delta && (!same(delta) || delta.text !== source.text)) return false;
  return tail.every(({ e }) => {
    if (e.type === "response.output_text.done") return same(e) && e.text === source.text;
    if (e.type === "response.content_part.done") return same(e) && e.part?.type === "output_text" && e.part.text === source.text;
    return true;
  });
}

type Closing = {
  tail: Frame[]; adverse: Set<string>; delta: Row | undefined;
  identity: StreamIdentity; omit: Set<string>; lastSequence: number;
  /** Streamed and closed parts before the last one, by content index. */
  earlier: Map<unknown, Earlier>;
};
type Earlier = { text: string; item_id: unknown; output_index: unknown };

/**
 * A delta for the next part releases the closures held for the previous one,
 * so they get the checks `amend` applies to the last part's closures here.
 * Exactly one text closure and one part closure, both at the streamed position
 * and with the streamed text, and at most the next part's empty opening.
 * Returns the last sequence number among them, or undefined when they fail.
 */
function closesPart(tail: Frame[], delta: Row, next: Row, identity: StreamIdentity, lastSequence: number) {
  let sequence = lastSequence, text = 0, part = 0, opened = 0;
  const at = (e: Row, index: unknown) =>
    e.item_id === delta.item_id && e.output_index === delta.output_index && e.content_index === index;
  for (const { e } of tail) {
    if (e.type === ":comment") continue;
    if (e.sequence_number !== undefined) {
      if (!Number.isSafeInteger(e.sequence_number) || e.sequence_number <= sequence
        || e.sequence_number >= Number.MAX_SAFE_INTEGER) return;
      sequence = e.sequence_number;
    }
    // Control events that would change the final decision stay with the last part.
    if (outputFree(e, identity)) {
      if (needsBinding(e) || e.type === "codex.response.metadata") return;
      continue;
    }
    if ((e.response_id !== undefined && e.response_id !== identity.id)
      || (e.replayUnsafe !== undefined && e.replayUnsafe !== false)
      || adverseTargets(e, 0).length) return;
    if (e.type === "response.output_text.done" && at(e, delta.content_index) && e.text === delta.text) ++text;
    else if (e.type === "response.content_part.done" && at(e, delta.content_index)
      && e.part?.type === "output_text" && e.part.text === delta.text) ++part;
    else if (e.type === "response.content_part.added" && at(e, next.content_index)
      && e.part?.type === "output_text" && e.part.text === "") ++opened;
    else return;
  }
  return text === 1 && part === 1 && opened <= 1 ? sequence : undefined;
}
function amend({ tail, adverse, delta, identity, omit, lastSequence, earlier }: Closing, find: Find) {
  let closed: Row | undefined, terminal: Row | undefined;
  let sequence = lastSequence, echoedModel = false;
  const hidden = new HiddenTail(omit);
  const notices: Frame[] = [];
  // Events that are not part of the reply are forwarded without changes.
  const foreign = new Set<Row>();
  for (const f of tail) {
    const { e } = f;
    if (e.type === ":comment") continue;
    if (e.type === ":done" && terminal) continue;
    if (terminal) return;
    if (e.sequence_number !== undefined) {
      if (!Number.isSafeInteger(e.sequence_number) || e.sequence_number <= sequence
        || e.sequence_number >= Number.MAX_SAFE_INTEGER) return;
      sequence = e.sequence_number;
    }
    if (outputFree(e, identity)) {
      foreign.add(e);
      echoedModel ||= e.type === "codex.response.metadata" && Object.hasOwn(e.headers, "openai-model");
      continue;
    }
    if (e.type === "response.metadata") {
      foreign.add(e);
      notices.push(f);
      continue;
    }
    // A closing event for another response, or one carrying a decision against
    // the reply, counts the same as a notice that carries it. The terminal
    // echoes the whole request, so only its own fields are read here.
    if ((e.response_id !== undefined && e.response_id !== identity.id)
      || (e.replayUnsafe !== undefined && e.replayUnsafe !== false)
      || (e.type !== "response.completed" && adverseTargets(e, 0).length)) return;
    switch (e.type) {
      case "response.output_item.added":
      case "response.output_item.done":
        if (closed) {
          if (!hidden.accept(e, closed.output_index)) return;
          foreign.add(e);
          break;
        }
        if (e.type !== "response.output_item.done" || e.item?.type !== "message") return;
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
  if (!closed || !terminal || !hidden.settled()) return;
  const item = closed.item,
    source = prose(item),
    r = terminal.response,
    copy = snapshot(r);
  if (!source || copy === null) return;
  const whole = wholeText(item);
  if (!topMatches(r, whole)) return;
  // Each earlier part must have streamed and closed the finished text at this
  // item's position. A multipart message that streamed no text has no such evidence.
  if (earlier.size !== item.content.length - 1 || item.content.slice(0, -1).some((p: Row, i: number) => {
    const s = earlier.get(i);
    return !s || s.text !== p.text || s.item_id !== item.id || s.output_index !== closed.output_index;
  })) return;
  // A decision against this reply counts wherever it arrived in the stream.
  if (adverse.has("") || adverse.has(item.id)) return;
  if (notices.some(({ e, raw }) => reviewNotice(e, identity, item.id, raw.length) !== "neutral")) return;
  // The ChatGPT backend ends a streamed reply with an explicitly empty output
  // array. The items were already delivered, so there is no copy to compare.
  // The deltas, both text closures and the finished item must still agree.
  // Without a copy, exactly one text closure and one part closure must back the delta.
  const closures = (type: string) => tail.filter(({ e }) => e.type === type).length === 1;
  const streamed = !copy && Array.isArray(r.output) && !r.output.length && !hidden.items.length
    && !!delta?.coordinates && item.content.length === 1 && item.status === "completed"
    && closures("response.output_text.done") && closures("response.content_part.done")
    && (r.output_text === undefined || r.output_text === source.text);
  const index = closed.output_index;
  if (!identity.bound() || !identity.modelsAgree(r.model)) return;
  // The terminal confirms the reply with its own copy or with the backend's
  // explicitly empty output. A missing or null output confirms nothing.
  if (!(copy || streamed)) return;
  // A decision on the terminal's copy counts like one on the finished item.
  if (copy && adverseTargets(copy, 0).length) return;
  // A stated output position must be a valid index where the terminal keeps its copy.
  if (copy && index !== undefined && (!Number.isSafeInteger(index) || index < 0 || r.output[index] !== copy)) return;
  if (echoedModel && r.model != null && r.model !== identity.served && !identity.echo(r.model)) return;
  if (notices.length) {
    if (!delta?.coordinates
      || !Number.isSafeInteger(index) || index < 0 || item.content.length !== 1 || item.status !== "completed"
      || (r.output_text !== undefined && r.output_text !== source.text)) return;
    if (copy && (!hidden.matches(r.output, index, copy) || copy.status !== "completed"
      || r.output.filter((v: Row) => v.id === item.id).length !== 1
      || r.output.slice(0, index).some((v: Row) => v.type !== "reasoning"
        && !(v.type === "message" && v.phase === "commentary")))) return;
  }
  if (hidden.items.length && (!copy || !hidden.matches(r.output, index, copy))) return;
  if (!consistentText(tail, delta, closed, source)) return;
  const part = prose(copy);
  if (copy && (copy.id !== item.id || part?.text !== source.text || copy.content.length !== item.content.length
    || copy.content.some((p: Row, i: number) => p.text !== item.content[i].text))) return;
  const suffix = find();
  if (!suffix) return;
  const out: Buffer[] = [];
  const renumber = !!delta && !omit.has("delta.sequence_number");
  // Preserve sequence order and make streaming, completed and history text agree.
  if (delta) {
    const d = {
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: closed.output_index,
      content_index: item.content.length - 1,
      delta: suffix,
      sequence_number: renumber ? tail[0]?.e.sequence_number : undefined,
    };
    const nl = tail[0]!.raw.includes("\r\n") ? "\r\n" : "\n";
    out.push(Buffer.from("event: " + d.type + nl + "data: " + JSON.stringify(d) + nl + nl));
  }
  patchTop(r, whole, suffix);
  source.text += suffix;
  if (part) part.text += suffix;
  for (const f of tail) {
    const { e, raw } = f;
    if (e.type.startsWith(":") || (foreign.has(e) && (!renumber || e.sequence_number === undefined))) {
      out.push(raw);
      continue;
    }
    if (e.type === "response.output_text.done") e.text += suffix;
    if (e.type === "response.content_part.done") e.part.text += suffix;
    if (renumber && Number.isSafeInteger(e.sequence_number)) ++e.sequence_number;
    out.push(encode(f));
  }
  return Buffer.concat(out);
}

// Only closing frames wait. Live deltas go straight through. An EOF without a
// successful terminal, abort, malformed event or inconsistent ID keeps original bytes.
type Sink = { enqueue(chunk: Uint8Array): void };
type Stage = {
  transform(chunk: Uint8Array, c: Sink): void;
  flush(c: Sink): void;
  /** Forward everything still held, unchanged. */
  release(c: Sink): void;
  stop(): void;
};
function frames(find: Find, identity: StreamIdentity, omit: Set<string>): Stage {
  const adverse = new Set<string>();
  let tail: Frame[] = [],
    held = 0,
    fragment: Buffer = Buffer.alloc(0),
    used = 0,
    delta: Row | undefined;
  let passthrough = false,
    terminal = false,
    messages = 0;
  let currentItem: string | undefined, lastSequence = -1;
  const earlier = new Map<unknown, Earlier>();
  let earlierSize = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  function cancelTimeout() {
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
  }
  type Writer = Sink;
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
    if (kind === "response.created" && identity.id) passthrough = true;
    if (kind) identity.track(e);
    if (kind === "response.metadata") for (const id of adverseTargets(e, raw.length)) adverse.add(id);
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
      e.error || e.last_error || e.incomplete_details ||
      (kind === ":done" && !terminal) ||
      messages > 1 ||
      skipItem(e?.item) ||
      ["error", "response.failed", "response.cancelled", "response.incomplete"].includes(kind) ||
      (terminal && !kind.startsWith(":")) ||
      (kind === "response.completed" && identity.id && e.response?.id !== identity.id) ||
      (kind === "response.output_text.delta" && (typeof e.delta !== "string"
        || earlierSize + (delta?.text?.length ?? 0) + e.delta.length > cap)) ||
      held + raw.length > cap ||
      tail.length >= maxFrames || adverse.size >= maxFrames || earlier.size >= maxFrames
    )
      passthrough = true;
    // Every delta of the message names the same item and output position.
    if (!passthrough && kind === "response.output_text.delta" && delta
      && (e.item_id !== delta.item_id || e.output_index !== delta.output_index)) passthrough = true;
    // A delta for another part finishes the previous one. Its closures are about
    // to be released, so they must already show that the part closed cleanly,
    // and the new delta must follow them.
    if (!passthrough && kind === "response.output_text.delta" && delta && delta.content_index !== e.content_index) {
      const closedAt = earlier.has(delta.content_index) ? undefined : closesPart(tail, delta, e, identity, lastSequence);
      if (closedAt === undefined || (e.sequence_number !== undefined && !(e.sequence_number > closedAt))) passthrough = true;
      earlier.set(delta.content_index, { text: delta.text, item_id: delta.item_id, output_index: delta.output_index });
      earlierSize += delta.text.length;
    } else if (!passthrough && tail.some(f => f.e.type !== ":comment")
      && (kind === "response.output_text.delta" || (kind === "response.output_item.added" && e.item?.type === "message")))
      // Anything else that would release held closures unchecked: more text after a
      // part closed, or another message before this one finished.
      passthrough = true;
    if (passthrough) {
      emit(c);
      c.enqueue(raw);
      return;
    }
    // A finished progress message must not use up the reply's closing deadline.
    if (kind === "response.output_item.done" && e.item?.type === "message" && e.item.phase === "commentary" && tail.length) {
      const parts = e.item.content;
      if (typeof e.item.id !== "string" || !e.item.id || e.item.role !== "assistant" || e.item.status !== "completed"
        || !Array.isArray(parts) || !parts.length
        || !parts.every((p: Row) => p?.type === "output_text" && typeof p.text === "string")
        || !tail.every(f => [":comment", "response.output_text.done", "response.content_part.done"].includes(f.e.type)
          || outputFree(f.e, identity))
        || !consistentText(tail, delta, e, parts.at(-1))) passthrough = true;
      emit(c);
      c.enqueue(raw);
      currentItem = undefined;
      delta = undefined;
      earlier.clear();
      earlierSize = 0;
      return;
    }
    if (
      kind === "response.output_text.delta" ||
      (kind === "response.output_item.added" && e.item?.type === "message")
    ) {
      delta =
        kind === "response.output_text.delta"
          ? { item_id: e.item_id, output_index: e.output_index, content_index: e.content_index,
              // Every delta names the same item and position.
              coordinates: typeof e.item_id === "string" && !!e.item_id && e.content_index === 0
                && Number.isSafeInteger(e.output_index) && e.output_index >= 0 && (!delta
                  || (delta.coordinates && e.item_id === delta.item_id && e.output_index === delta.output_index)),
              text: (delta && delta.content_index === e.content_index ? delta.text : "") + e.delta }
          : undefined;
      if (!delta) {
        earlier.clear();
        earlierSize = 0;
      }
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
      if (!tail.length || kind === "response.completed") {
        // Do not hold the final item indefinitely if a proxy keeps sending
        // heartbeats or never closes an otherwise successful response. Only
        // the terminal of this response switches to the short deadline.
        cancelTimeout();
        timeout = setTimeout(() => {
          passthrough = true;
          try {
            emit(c);
          } catch {
            tail = [];
          } // downstream already cancelled
        }, terminal ? afterTerminalWaitMs : upstreamClosureWaitMs);
        timeout.unref();
      }
      tail.push({ e, raw });
      held += raw.length;
    } else {
      if (Number.isSafeInteger(e.sequence_number)) lastSequence = e.sequence_number;
      c.enqueue(raw);
    }
  }
  return {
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
          amended = amend({ tail, adverse, delta, identity, omit, lastSequence, earlier }, find);
        } catch {
          // The original frames remain available even if an optional rewrite fails.
          return emit(c);
        }
        if (amended) return c.enqueue(amended);
      }
      emit(c);
    },
    release(c) {
      passthrough = true;
      emit(c);
      if (used) c.enqueue(fragment.subarray(0, used));
      used = 0;
    },
    stop: cancelTimeout,
  };
}

function jsonBody(find: Find): Stage {
  const parts: Uint8Array[] = [];
  let size = 0;
  return {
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
    release(c) {
      for (const raw of parts.splice(0)) c.enqueue(raw);
    },
    stop() {},
  };
}

// A source error must not discard bytes that were received before it. The
// held bytes are released first and the error follows once they are read.
function pump(source: ReadableStream<Uint8Array>, stage: Stage) {
  const reader = source.getReader();
  let failure: { error: unknown } | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (failure) return c.error(failure.error);
      let wrote = false;
      const sink: Sink = {
        enqueue(chunk) {
          wrote = true;
          c.enqueue(chunk);
        },
      };
      while (!wrote) {
        let step;
        try {
          step = await reader.read();
        } catch (error) {
          stage.release(sink);
          if (wrote) failure = { error };
          else c.error(error);
          return;
        }
        if (step.done) {
          stage.flush(sink);
          return c.close();
        }
        stage.transform(step.value, sink);
      }
    },
    cancel(reason) {
      stage.stop();
      return reader.cancel(reason);
    },
  });
}

export function decorateReply(r: Response, find: Find, excluded: string | null = null, echoes?: readonly string[]) {
  if (r.status !== 200 || r.bodyUsed || !r.body || r.body.locked || r.headers.has("content-encoding"))
    return r;
  const mime = r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const t = mime === "text/event-stream"
    ? frames(find, new StreamIdentity(r.headers.get("openai-model"), echoes), excludedFields(excluded)) : mime === "application/json" ? jsonBody(find) : null;
  if (!t) return r;
  const headers = new Headers(r.headers);
  for (const name of ["content-length", "etag", "content-md5", "digest", "content-digest"])
    headers.delete(name);
  return new Response(pump(r.body, t), { headers, status: r.status, statusText: r.statusText });
}
