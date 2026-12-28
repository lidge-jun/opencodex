import { findDifferences } from "../../native/ocx-e2e/compare/diff";
import { fingerprint } from "../../native/ocx-e2e/compare/fingerprint";
import { viewJson } from "../../native/ocx-e2e/compare/json-view";
import { createParityRecorder, type NewEvent, type RecordIdentity } from "../../native/ocx-e2e/compare/recorder";
import { findSecrets } from "../../native/ocx-e2e/compare/secrets";
import { parseStrictJson, type JsonValue } from "../../native/ocx-e2e/schema";
import { createSseSpecParser } from "../../native/ocx-e2e/verifier/sse-spec-parser";
import { redactSecrets, redactSecretString, REDACTED_SECRET, SENSITIVE_KEY_PATTERN } from "../../src/lib/redact";
import { decodeRequestBody } from "../../src/server/request-decompress";
import { installPreSendForTests, type EditStage } from "../../src/server/responses/pre-send";

const editStages = ["up.edit.history", "up.edit.pairing", "up.edit.destination", "up.edit.tools",
  "up.edit.compaction", "up.edit.finalize"] as const satisfies readonly EditStage[];
export const checkpoints = ["in.body", "in.parsed", "route.selected", ...editStages,
  "up.request", "up.events", "down.events", "usage.row", "state.diff", "end.settle"] as const;

const fields = new Set(["model", "input", "instructions", "role", "content", "text", "type", "id", "store", "stream",
  "reasoning", "effort", "summary", "service_tier", "max_output_tokens", "tools", "tool_choice", "function", "name",
  "description", "parameters", "properties", "required", "items", "arguments", "call_id", "output", "encrypted_content"]);

/** Keep PH-05's byte position, length delta and diff class. Only expose protocol names in the piece. */
export function editFingerprint(stage: EditStage, before: JsonValue, after: JsonValue): string[] {
  const view = (value: JsonValue): JsonValue => {
    const parsed = viewJson(JSON.stringify(value), (_, v) => v);
    if (!parsed) throw new Error("Cannot fingerprint edit");
    return { ...parsed };
  };
  return findDifferences(view(before), view(after)).map(diff => {
    const parts = diff.pointer.split("/").slice(1);
    const piece = parts.map((key, index) => {
      if (parts[index - 1] === "properties") return "?";
      if (/^\d+$/.test(key)) return "*";
      return fields.has(key) ? key : "?";
    });
    const [, , first, delta, kind] = fingerprint(diff).split("|");
    return [stage, "/" + piece.join("/"), first, delta, kind].join("|");
  });
}

const limit = 8 * 1024 * 1024;
type Peer = { upstream: string; connection: string };
type Edit = { stage: EditStage; body: JsonValue };
const inline = (bytes: Uint8Array) => ({ base64: Buffer.from(bytes).toString("base64") });

/**
 * One isolated HTTP fixture. Only finish() releases observations. The outer harness still owns
 * process, state and upstream-close evidence. Never invent those events from a fetch response.
 */
export function recordPreSend(planted: Record<string, string>, identity: RecordIdentity) {
  const secrets = Object.entries(planted).map(([name, text]) => ({ name, text }));
  // PH-05 handles escaped JSON. Also check common spellings used in paths and opaque fields.
  const spellings = secrets.flatMap(({ name, text }) => [text, encodeURIComponent(text),
    Buffer.from(text).toString("base64"), Buffer.from(text).toString("base64url")].map(value => ({ name, text: value })));
  const unsafe = (text: string) => findSecrets(spellings, [{ name: "observation", text }]).length !== 0;
  if (unsafe(JSON.stringify(identity)) || unsafe(JSON.stringify(Object.keys(planted)))) throw new Error("Unsafe fixture identity");
  // The client and the transport supply evidence after a tap runs. Resolve it at finish
  // while retaining the original order and monotonic times, even for overlapping sends.
  type Pending = (peers: readonly Peer[]) => NewEvent | null;
  const timeline: { at: number; event: NewEvent | Pending }[] = [];
  const add = (event: NewEvent | Pending) => timeline.push({ at: Bun.nanoseconds(), event });
  const start = Bun.nanoseconds();
  let clock = start;
  const recorder = createParityRecorder(identity, {
    monotonicNs: () => clock,
    saveFile() { throw new Error("Pre-send observations must stay in memory"); },
  });
  const builds: Edit[][] = [];
  // buildResponsesTransport creates a new header object for every build. Only its identity
  // passes through the physical receipt. Neither header contents nor URLs identify a build.
  const identities = new WeakMap<object, Edit[]>();
  const pendingBuilds = new Set<object>();
  let dispatching: Edit[] | undefined;
  const stages: (EditStage | "up.request" | "down.events")[] = [];
  type Delivery = {
    step: string;
    status: number;
    sent: { tMonoNs: number; data: Buffer }[];
    received: Buffer[];
    publish: boolean;
    complete: boolean;
  };
  const deliveries: Delivery[] = [];
  const attempts = new Map<string, number>();
  let confirmedSends = 0, client = 0, open = 0;
  let partial = false;
  const withheld = () => { partial = true; return null; };
  // A pair per observed line preserves multiplicity, including separate Set-Cookie fields.
  function safeHeaders(headers: Iterable<readonly [string, string]>): [string, string][] {
    const pairs: [string, string][] = [];
    for (const [key, value] of headers) {
      if (unsafe(key)) { withheld(); continue; }
      const mask = SENSITIVE_KEY_PATTERN.test(key) || unsafe(value);
      pairs.push([key, mask ? REDACTED_SECRET : redactSecretString(value)]);
    }
    return pairs;
  }

  function safeJson(bytes: Uint8Array): boolean {
    const { value, issues } = parseStrictJson(bytes);
    if (issues.length) return false;
    const text = JSON.stringify(value);
    return !unsafe(text) && JSON.stringify(redactSecrets(value)) === text;
  }

  function upstreamBytes(body: BodyInit | null | undefined, encoding: string | null) {
    try {
      const bytes = typeof body === "string" ? Buffer.from(body)
        : body instanceof Uint8Array ? body : body instanceof ArrayBuffer ? new Uint8Array(body) : null;
      if (body == null) return { base64: "" };
      if (!bytes || bytes.length > limit) return withheld();
      const plain = decodeRequestBody(bytes, encoding, limit);
      const text = Buffer.from(plain).toString();
      if (!safeJson(plain) || unsafe(text) || unsafe(Buffer.from(bytes).toString())) return withheld();
      return inline(bytes);
    } catch { return withheld(); }
  }

  const stop = installPreSendForTests({
    edit(stage, body, buildHeaders) {
      stages.push(stage);
      if (stage === "up.edit.history") builds.push([]);
      const build = builds.at(-1);
      if (!build || editStages[build.length] !== stage) { withheld(); return; }
      try {
        const text = JSON.stringify(body);
        const bytes = Buffer.from(text);
        const safe = bytes.length <= limit && safeJson(bytes);
        build.push({ stage, body: safe ? JSON.parse(text) : withheld() });
        if (stage === "up.edit.finalize" && safe) {
          if (!buildHeaders || identities.has(buildHeaders)) { withheld(); return; }
          identities.set(buildHeaders, build);
          pendingBuilds.add(build);
        }
      } catch { withheld(); }
    },
    dispatched(buildHeaders) {
      dispatching = identities.get(buildHeaders);
    },
    captureDispatch(receipt) {
      // Dispatch is synchronous. Isolate nested receipts and never leave a refused attempt
      // available to the next request, even when the destination and bytes are identical.
      const previous = dispatching;
      dispatching = undefined;
      try { receipt(); return dispatching; }
      finally { dispatching = previous; }
    },
    upstream(target, method, headers, body, build) {
      stages.push("up.request");
      const auth = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? headers.get("x-api-key") ?? headers.get("x-goog-api-key");
      const credential = secrets.find(secret => secret.text === auth)?.name ?? null;
      const url = new URL(target);
      const path = url.pathname + url.search;
      const sensitive = unsafe(path) || redactSecretString(path) !== path
        || [...url.searchParams].some(([key, value]) => SENSITIVE_KEY_PATTERN.test(key)
          || unsafe(key) || unsafe(value) || redactSecretString(value) !== value);
      if (sensitive) withheld();
      const bytes = upstreamBytes(body, headers.get("content-encoding"));
      const snapshot = { credential, method, path: sensitive ? REDACTED_SECRET : path,
        headers: safeHeaders(headers), body: bytes ?? { base64: "" } };
      let confirmed = false;
      add(peers => {
        if (!confirmed) return withheld();
        const peer = peers[confirmedSends++];
        if (!peer) throw new Error("Missing upstream connection evidence");
        const { upstream, connection } = peer;
        const attempt = (attempts.get(upstream) ?? 0) + 1;
        attempts.set(upstream, attempt);
        return { actor: "upstream", kind: "upstream.request", upstream, connection, attempt, ...snapshot };
      });
      return () => {
        confirmed = true;
        if (build) pendingBuilds.delete(build);
      };
    },
    client(response) {
      stages.push("down.events");
      const delivery: Delivery = { step: "request-" + (deliveries.length + 1), status: response.status,
        sent: [], received: [], publish: false, complete: false };
      deliveries.push(delivery);
      let size = 0, closed = false;
      open++;
      // This is a server emission, not evidence of an HTTP client read or successful delivery.
      function close(reason: "complete" | "reset" | "client-abort") {
        if (closed) return;
        closed = true;
        open--;
        delivery.complete = reason === "complete" && size <= limit;
      }
      if (!response.body) { close("complete"); return response; }
      const reader = response.body.getReader();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (closed) return;
            if (next.done) { close("complete"); controller.close(); return; }
            size += next.value.byteLength;
            if (size <= limit) delivery.sent.push({ tMonoNs: Bun.nanoseconds() - start, data: Buffer.from(next.value) });
            controller.enqueue(next.value);
          } catch (error) { close("reset"); controller.error(error); }
        },
        cancel(reason) { close("client-abort"); return reader.cancel(reason); },
      }, { highWaterMark: 0 }), response);
    },
  });
  return {
    stop,
    /** The fixture client reports each final head in tap order, then its own reads and terminal state. */
    clientHead(statusLine: string, headers: readonly (readonly [string, string])[]) {
      const delivery = deliveries[client++];
      if (!delivery || /[\r\n]/.test(statusLine) || unsafe(statusLine) || redactSecretString(statusLine) !== statusLine) {
        throw new Error("Unexpected or unsafe client status line");
      }
      const { step, status } = delivery;
      add({ actor: "client", kind: "client.head", step, status, statusLine, headers: safeHeaders(headers) });
      const contentType = headers.find(([key]) => key.toLowerCase() === "content-type")?.[1];
      const sse = contentType?.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
      const parser = sse ? createSseSpecParser() : undefined;
      let size = 0, closed = false;
      open++;
      return {
        read(bytes: Uint8Array) {
          if (closed) throw new Error("Client read after close");
          const offset = size;
          size += bytes.byteLength;
          if (size > limit) return;
          const chunk = Buffer.from(bytes);
          delivery.received.push(chunk);
          // Reserve sequence and time now. Payloads remain private until the joined stream
          // passes validation, including secrets and UTF-8 scalars split across reads.
          add(() => delivery.publish ? { actor: "client", kind: "client.read", step, offset, bytes: inline(chunk) } : null);
          for (const event of parser?.push(chunk) ?? []) {
            add(() => delivery.publish ? { actor: "client", kind: "client.event", step, type: event.effectiveType, data: event.data } : null);
          }
        },
        close(reason: "complete" | "reset" | "client-abort") {
          if (closed) throw new Error("Client already closed");
          closed = true;
          open--;
          const parsed = parser?.finish();
          add({ actor: "client", kind: "client.closed", step, reason, terminalCount: parsed?.terminalCount ?? 0 });
          if (reason !== "complete" || size > limit) return;
          try {
            const bytes = Buffer.concat(delivery.received);
            const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            if (unsafe(text) || redactSecretString(text) !== text) return;
            delivery.publish = parsed
              ? !parsed.hasTrailingTruncatedFrame && parsed.events.every(event =>
                event.data.trim() === "[DONE]" || safeJson(Buffer.from(event.data)))
              : size === 0 || safeJson(bytes);
          } catch { withheld(); }
        },
      };
    },
    /** The upstream fixture supplies its aliases and socket identities in confirmed send order. */
    finish(peers: readonly Peer[] = []) {
      stop();
      if (open) throw new Error("Client observation still in progress");
      if (client !== deliveries.length) throw new Error("Missing client observation");
      const emissions = deliveries.map(delivery => {
        if (!delivery.complete || !delivery.publish
          || !Buffer.concat(delivery.sent.map(chunk => chunk.data)).equals(Buffer.concat(delivery.received))) {
          delivery.publish = false;
          withheld();
        }
        return { step: delivery.step, chunks: delivery.publish
          ? delivery.sent.map(({ tMonoNs, data }) => ({ tMonoNs, bytes: inline(data) })) : [] };
      });
      for (const { at, event } of timeline) {
        clock = at;
        const observation = typeof event === "function" ? event(peers) : event;
        if (observation) recorder.add(observation);
      }
      if (peers.length !== confirmedSends) throw new Error("Unexpected upstream connection evidence");
      clock = Bun.nanoseconds();
      const incomplete = partial || pendingBuilds.size > 0 || builds.some(build => build.length !== editStages.length);
      const record = recorder.finish(incomplete ? { outcome: "harness-error", message: "Incomplete pre-send observation" } : undefined);
      const result = { record, builds, stages, emissions };
      if (unsafe(JSON.stringify(result))) throw new Error("Unsafe pre-send observation");
      return result;
    },
  };
}
