import { replaceSseDataPayload } from "../sse-payload-rewrite";
import { HiddenTail, needsBinding, outputFree, type StreamIdentity } from "./reply-label-closing";
import { decoder, type Find, patchTop, prose, type Row, snapshot, topMatches, wholeText } from "./reply-label-message";
import { adverseTargets, reviewNotice } from "./reply-label-notices";

export type Frame = { raw: Buffer; e: Row };
export type Earlier = { text: string; item_id: unknown; output_index: unknown };
type Closing = {
  tail: Frame[]; adverse: Set<string>; delta: Row | undefined;
  identity: StreamIdentity; omit: Set<string>; lastSequence: number;
  /** Streamed and closed parts before the last one, by content index. */
  earlier: Map<unknown, Earlier>;
};
type Scan = { closed: Row; terminal: Row; hidden: HiddenTail; notices: Frame[]; foreign: Set<Row>; echoedModel: boolean };
type Judged = { item: Row; source: Row; r: Row; whole: string; part: Row | undefined };

function encode(f: Frame) {
  return Buffer.from(replaceSseDataPayload(decoder.decode(f.raw), JSON.stringify(f.e)));
}
const rises = (n: number, after: number) => Number.isSafeInteger(n) && n > after && n < Number.MAX_SAFE_INTEGER;

// A closing event for another response, or one carrying a decision against
// the reply, counts the same as a notice that carries it. The terminal
// echoes the whole request, so only its own fields are read here.
function conflicts(e: Row, identity: StreamIdentity) {
  return (e.response_id !== undefined && e.response_id !== identity.id)
    || (e.replayUnsafe !== undefined && e.replayUnsafe !== false)
    || (e.type !== "response.completed" && adverseTargets(e, 0).length > 0);
}

export function consistentText(tail: Frame[], delta: Row | undefined, closed: Row, source: Row) {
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

// A delta for the next part releases the closures held for the previous one.
// They need exactly one text and one part closure with the streamed position and
// text, and at most the next part's empty opening. Returns their last sequence.
export function closesPart(tail: Frame[], delta: Row, next: Row, identity: StreamIdentity, lastSequence: number) {
  let sequence = lastSequence, text = 0, part = 0, opened = 0;
  const at = (e: Row, index: unknown) =>
    e.item_id === delta.item_id && e.output_index === delta.output_index && e.content_index === index;
  for (const { e } of tail) {
    if (e.type === ":comment") continue;
    if (e.sequence_number !== undefined) {
      if (!rises(e.sequence_number, sequence)) return;
      sequence = e.sequence_number;
    }
    // Control events that would change the final decision stay with the last part.
    if (outputFree(e, identity)) {
      if (needsBinding(e) || e.type === "codex.response.metadata") return;
      continue;
    }
    if (conflicts(e, identity)) return;
    if (e.type === "response.output_text.done" && at(e, delta.content_index) && e.text === delta.text) ++text;
    else if (e.type === "response.content_part.done" && at(e, delta.content_index)
      && e.part?.type === "output_text" && e.part.text === delta.text) ++part;
    else if (e.type === "response.content_part.added" && at(e, next.content_index)
      && e.part?.type === "output_text" && e.part.text === "") ++opened;
    else return;
  }
  return text === 1 && part === 1 && opened <= 1 ? sequence : undefined;
}

function place(e: Row, closed: Row | undefined, hidden: HiddenTail) {
  switch (e.type) {
    case "response.output_item.added":
    case "response.output_item.done":
      if (closed) return hidden.accept(e, closed.output_index) ? "foreign" : undefined;
      return e.type === "response.output_item.done" && e.item?.type === "message" ? "closed" : undefined;
    case "response.completed":
      return e.error || !closed ? undefined : "terminal";
    case "response.output_text.done":
    case "response.content_part.done":
      return closed ? undefined : "text";
  }
}

function scanTail(tail: Frame[], identity: StreamIdentity, omit: Set<string>, lastSequence: number): Scan | undefined {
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
      if (!rises(e.sequence_number, sequence)) return;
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
    if (conflicts(e, identity)) return;
    const role = place(e, closed, hidden);
    if (!role) return;
    if (role === "foreign") foreign.add(e);
    else if (role === "closed") closed = e;
    else if (role === "terminal") terminal = e;
  }
  if (!closed || !terminal || !hidden.settled()) return;
  return { closed, terminal, hidden, notices, foreign, echoedModel };
}

// Each earlier part must have streamed and closed the finished text at this
// item's position. A multipart message that streamed no text has no such evidence.
function earlierMatch(earlier: Map<unknown, Earlier>, item: Row, index: unknown) {
  return earlier.size === item.content.length - 1 && !item.content.slice(0, -1).some((p: Row, i: number) => {
    const s = earlier.get(i);
    return !s || s.text !== p.text || s.item_id !== item.id || s.output_index !== index;
  });
}

// The ChatGPT backend ends a streamed reply with an explicitly empty output
// array. The items were already delivered, so there is no copy to compare.
// The deltas, both text closures and the finished item must still agree.
// Without a copy, exactly one text closure and one part closure must back the delta.
function emptyOutput(tail: Frame[], delta: Row | undefined, item: Row, r: Row, source: Row, hidden: HiddenTail) {
  const closures = (type: string) => tail.filter(({ e }) => e.type === type).length === 1;
  return Array.isArray(r.output) && !r.output.length && !hidden.items.length
    && !!delta?.coordinates && item.content.length === 1 && item.status === "completed"
    && closures("response.output_text.done") && closures("response.content_part.done")
    && (r.output_text === undefined || r.output_text === source.text);
}

function terminalConfirms(r: Row, copy: Row | undefined, streamed: boolean, index: unknown) {
  // The terminal confirms the reply with its own copy or with the backend's
  // explicitly empty output. A missing or null output confirms nothing.
  if (!(copy || streamed)) return false;
  // A decision on the terminal's copy counts like one on the finished item.
  if (copy && adverseTargets(copy, 0).length) return false;
  // A stated output position must be a valid index where the terminal keeps its copy.
  return !copy || index === undefined || (Number.isSafeInteger(index) && (index as number) >= 0 && r.output[index as number] === copy);
}

function noticeShape(delta: Row | undefined, index: any, item: Row, r: Row, source: Row, copy: Row | undefined, hidden: HiddenTail) {
  if (!delta?.coordinates
    || !Number.isSafeInteger(index) || index < 0 || item.content.length !== 1 || item.status !== "completed"
    || (r.output_text !== undefined && r.output_text !== source.text)) return false;
  return !copy || (hidden.matches(r.output, index, copy) && copy.status === "completed"
    && r.output.filter((v: Row) => v.id === item.id).length === 1
    && !r.output.slice(0, index).some((v: Row) => v.type !== "reasoning"
      && !(v.type === "message" && v.phase === "commentary")));
}

function copyMatches(copy: Row, part: Row | undefined, item: Row, source: Row) {
  return copy.id === item.id && part?.text === source.text && copy.content.length === item.content.length
    && !copy.content.some((p: Row, i: number) => p.text !== item.content[i].text);
}

function judge({ tail, adverse, delta, identity, earlier }: Closing, scan: Scan): Judged | undefined {
  const { closed, terminal, hidden, notices, echoedModel } = scan;
  const item = closed.item,
    source = prose(item),
    r = terminal.response,
    copy = snapshot(r);
  if (!source || copy === null) return;
  const whole = wholeText(item);
  if (!topMatches(r, whole)) return;
  if (!earlierMatch(earlier, item, closed.output_index)) return;
  // A decision against this reply counts wherever it arrived in the stream.
  if (adverse.has("") || adverse.has(item.id)) return;
  if (notices.some(({ e, raw }) => reviewNotice(e, identity, item.id, raw.length) !== "neutral")) return;
  const streamed = !copy && emptyOutput(tail, delta, item, r, source, hidden);
  const index = closed.output_index;
  if (!identity.bound() || !identity.modelsAgree(r.model)) return;
  if (!terminalConfirms(r, copy, streamed, index)) return;
  if (echoedModel && r.model != null && r.model !== identity.served && !identity.echo(r.model)) return;
  if (notices.length && !noticeShape(delta, index, item, r, source, copy, hidden)) return;
  if (hidden.items.length && (!copy || !hidden.matches(r.output, index, copy))) return;
  if (!consistentText(tail, delta, closed, source)) return;
  const part = prose(copy);
  if (copy && !copyMatches(copy, part, item, source)) return;
  return { item, source, r, whole, part };
}

function rewrite({ tail, delta, omit }: Closing, { closed, foreign }: Scan, { item, source, r, whole, part }: Judged, suffix: string) {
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

export function amend(closing: Closing, find: Find) {
  const scan = scanTail(closing.tail, closing.identity, closing.omit, closing.lastSequence);
  if (!scan) return;
  const judged = judge(closing, scan);
  if (!judged) return;
  const suffix = find();
  if (!suffix) return;
  return rewrite(closing, scan, judged, suffix);
}
