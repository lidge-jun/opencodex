import { inspectBodyReplayVetoWithBrain, isOcxWasmBrainEnabled } from "./ocx-core-brain";
import { currentTurnReplayState, sealTurnReplay, type TurnReplayState } from "./turn-replay-gate";
import {
  hasNoRetryDirective,
  replayRefusalProviderErrorVerdict,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  UPSTREAM_RESPONSE_REFUSED_CODE,
} from "./upstream-retry";

/**
 * Record an upstream answer's replay veto on its turn when the answer arrives.
 *
 * The header verdict is read at once. The body verdict is read by a pass-through tap: each byte
 * reaches whoever consumes the response only after the tap has seen it, so a parser, guard or
 * rewriter further down cannot act on an event before the turn knows that event vetoed replay.
 * The tap judges with the shared envelope walker, so echoed request data and model text never
 * count, and it never changes the bytes.
 *
 * The tap is installed on the same Response object. Replacing the object would drop every
 * in-process marker other modules key by it, which is the defect this exists to remove.
 */
const TAP_TEXT_LIMIT = 8 * 1024 * 1024;
const HINTS = ["retryable", UPSTREAM_RESET_REPLAY_REFUSED_CODE, UPSTREAM_RESPONSE_REFUSED_CODE];
const HINT_OVERLAP = Math.max(...HINTS.map(hint => hint.length)) - 1;
const tapped = new WeakSet<Response>();

export function observeTurnReplayReceipt(
  response: Response,
  state: TurnReplayState | undefined = currentTurnReplayState(),
  tapBody = true,
): Response {
  if (state === undefined || tapped.has(response)) return response;
  tapped.add(response);
  if (hasNoRetryDirective(response)) sealTurnReplay("header-veto", state);
  if (tapBody) installBodyTap(response, () => sealTurnReplay("body-veto", state));
  return response;
}

const hinted = (text: string): boolean => HINTS.some(hint => text.includes(hint));

/**
 * The one body recorder: a parsed upstream record that the envelope walker reads as an explicit
 * veto or a replay-refusal code seals its turn. The tap uses it for every byte stream it sees; a
 * relay that reads the upstream itself without the tap (native Messages, Codex WebSocket frames)
 * calls it on each record it parses, before acting on that record.
 */
export function recordUpstreamReplayVerdict(payload: unknown, state: TurnReplayState | undefined = currentTurnReplayState()): boolean {
  const verdict = replayRefusalProviderErrorVerdict(payload);
  const vetoed = verdict.explicitVeto || verdict.refusalCode !== undefined;
  if (vetoed) sealTurnReplay("body-veto", state);
  return vetoed;
}

/** Incremental SSE and JSON veto scanner. Exported for unit tests. */
export function createReplayVetoScanner(onVeto: () => void) {
  const decoder = new TextDecoder();
  let decided = false;
  let line = "";
  let pendingCr = false;
  let data: string[] = [];
  let dataSize = 0;
  let dataOverflow = false;
  let dataHinted = false;
  let sawData = false;
  let whole = "";
  let wholeOverflow = false;
  let wholeHinted = false;
  let tail = "";

  const veto = () => { if (!decided) { decided = true; onVeto(); } };
  const judge = (text: string): void => {
    if (isOcxWasmBrainEnabled()) {
      try {
        const brainVerdict = inspectBodyReplayVetoWithBrain(text);
        if (brainVerdict !== null) {
          if (brainVerdict) veto();
          return;
        }
      } catch {
        // Never fail open on bridge errors (e.g. OCX_WASM_BRAIN_REQUIRE=1 without artifact):
        // fall through to the native replay-veto envelope walker below.
      }
    }
    try {
      const verdict = replayRefusalProviderErrorVerdict(JSON.parse(text));
      if (verdict.explicitVeto || verdict.refusalCode !== undefined) veto();
    } catch { /* not a JSON record: no verdict */ }
  };
  const endEvent = (): void => {
    if (data.length > 0) {
      // A record too large to judge that still names a veto is not evidence for another send.
      if (dataOverflow) { if (dataHinted) veto(); }
      else {
        const text = data.join("\n");
        if (hinted(text)) judge(text);
      }
    }
    data = []; dataSize = 0; dataOverflow = false; dataHinted = false;
  };
  const onLine = (value: string): void => {
    if (value === "") { endEvent(); return; }
    if (!value.startsWith("data:")) return;
    sawData = true;
    let field = value.slice(5);
    if (field.startsWith(" ")) field = field.slice(1);
    dataHinted ||= hinted(field);
    if (dataOverflow) return;
    if (dataSize + field.length > TAP_TEXT_LIMIT) { dataOverflow = true; data = [""]; return; }
    data.push(field);
    dataSize += field.length + 1;
  };
  const feed = (text: string): void => {
    if (!sawData) {
      if (!wholeOverflow && whole.length + text.length <= TAP_TEXT_LIMIT) whole += text;
      else { wholeOverflow = true; whole = ""; }
      wholeHinted ||= hinted(tail + text);
      tail = (tail + text).slice(-HINT_OVERLAP);
    }
    let start = 0;
    for (let index = 0; index < text.length; index++) {
      const char = text.charCodeAt(index);
      if (char !== 10 && char !== 13) continue;
      if (char === 10 && pendingCr && index === start) { pendingCr = false; start = index + 1; continue; }
      onLine(line + text.slice(start, index));
      line = "";
      pendingCr = char === 13;
      start = index + 1;
    }
    if (start < text.length) { pendingCr = false; line += text.slice(start); }
  };
  return {
    push(chunk: Uint8Array): void {
      if (decided) return;
      feed(decoder.decode(chunk, { stream: true }));
    },
    end(): void {
      if (decided) return;
      feed(decoder.decode());
      if (line !== "") { onLine(line); line = ""; }
      endEvent();
      if (sawData || decided) return;
      if (wholeOverflow) { if (wholeHinted) veto(); }
      else if (hinted(whole)) judge(whole);
    },
  };
}

type BodyMethod = "text" | "json" | "arrayBuffer" | "bytes" | "blob" | "formData";
const BODY_METHODS: readonly BodyMethod[] = ["text", "json", "arrayBuffer", "bytes", "blob", "formData"];

function installBodyTap(response: Response, onVeto: () => void): void {
  // A Response another layer already instrumented keeps its own body methods; it still has its
  // header verdict, and replacing those methods would change what that layer observes.
  if (["body", "clone", ...BODY_METHODS].some(name => Object.prototype.hasOwnProperty.call(response, name))) return;
  const own = Object.getOwnPropertyDescriptor(response, "body");
  const source = (): ReadableStream<Uint8Array> | null => (own?.get
    ? own.get.call(response)
    : own && "value" in own ? own.value : Reflect.get(Response.prototype, "body", response)) ?? null;
  let current: ReadableStream<Uint8Array> | null | undefined;
  const body = (): ReadableStream<Uint8Array> | null => {
    if (current !== undefined) return current;
    const upstream = source();
    if (upstream === null) return (current = null);
    const scanner = createReplayVetoScanner(onVeto);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    current = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reader ??= upstream.getReader();
        const { done, value } = await reader.read();
        if (done) { scanner.end(); controller.close(); return; }
        scanner.push(value);
        controller.enqueue(value);
      },
      cancel(reason) {
        if (!reader) return upstream.cancel(reason);
        // Cancel the upstream stream itself, unlocked, exactly as a consumer without the tap would.
        try { reader.releaseLock(); } catch { return reader.cancel(reason); }
        return upstream.cancel(reason);
      },
    }, { highWaterMark: 0 });
    return current;
  };
  const init = (): ResponseInit => ({ status: response.status, statusText: response.statusText, headers: response.headers });
  const define = (name: string, descriptor: PropertyDescriptor) =>
    Object.defineProperty(response, name, { configurable: true, ...descriptor });
  try {
    define("body", { get: body });
    for (const method of BODY_METHODS) {
      define(method, { writable: true, value: () => new Response(body(), init())[method]() });
    }
    define("clone", { writable: true, value: () => {
      const stream = body();
      if (stream === null) return new Response(null, init());
      const [kept, copy] = stream.tee();
      current = kept;
      const clone = new Response(copy, init());
      for (const name of ["url", "redirected", "type"] as const) {
        Object.defineProperty(clone, name, { configurable: true, value: response[name] });
      }
      return clone;
    } });
  } catch {
    // A Response that refuses instance properties keeps its header verdict only.
  }
}

