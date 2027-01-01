import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runStart, type JsonValue, type ParityCase, type ParityRecord, type RawBytes, type RecordEvent } from "../schema";
import { RunView, type RunFacts } from "./allowlist";
import { bodyKind, eventEnds, viewAnswer, viewBytes, viewContent, viewHeaders, type BodyKind } from "./body-view";
import { escapePointerPart } from "./json-view";
import { judge, type JudgedDifference, type LedgerInput } from "./judge";
import type { Loaded } from "./load";
import { bothSecrets, findSecrets, maskSecrets, withheld, type Secret, type SecretPlace } from "./secrets";
import { parseSseText } from "../verifier/sse-spec-parser";
import { streamEndProblem, streamEnds } from "./stream-ends";
import { findHeader, type HeaderField } from "./wire";

export interface RecordSide {
  /** As returned by loadRecords or loadParitySuite, which check the schema, the digests and the file paths. */
  record: Loaded<ParityRecord>;
  /** What the harness assigned to this run. rules.json uses it to check run-specific values. */
  facts?: Omit<RunFacts, "window" | "retryAfter">;
  /** Texts that no answer, stored state or upstream request may show. */
  secrets?: readonly Secret[];
}

export interface RecordComparison {
  /** True only when there is no problem of any kind and every difference is excused. */
  ok: boolean;
  /** Reasons why the two records are no valid pair, or cannot be judged. The ledger cannot excuse them. */
  problems: string[];
  differences: JudgedDifference[];
  /** Expired, unused and forbidden ledger entries for this case. Each of them fails the comparison. */
  ledgerProblems: string[];
  /** The normalized outputs that ledger places refer to. null after a leaked secret, and the lists above then say only where it is. */
  normalizedA: JsonValue;
  normalizedB: JsonValue;
}

/**
 * What a comparison leaves out, apart from the values that rules.json lists. Everything else in a record is compared.
 * - Times, because they differ in every run. The timeline keeps the orders that a normal run guarantees: which
 *   upstream answers had started, or ended without a byte, before the engine sent another request or answered its
 *   client. So an upstream should record a reset before it sends one. A case with overlapping requests has no such
 *   order and no timeline. What it does guarantee is in its happensBefore, which the runner checks.
 * - The split of an answer into reads, because it depends on TCP. Its progress compares how many events were complete
 *   before each gate, or where a body without events ended. So a gate should be released when nothing is on its way.
 * - The letter case of header names and the order of different names, see viewHeaders.
 * - client.event where the answer has raw bytes. The bytes are compared, and both must show the same events.
 * - The size and digest of a file whose meaning state.values holds at the same moment.
 * - Process ids and names, start times, the ports of listeners and the addresses of connections. Their number is
 *   compared, and so is the address that a listener is bound to. A socket in TIME_WAIT belongs to no process any more
 *   and does not count.
 * - The run id between two runs of one engine, and dirty, toolchain and binarySha256. The runner decides which builds
 *   it accepts.
 */
type EventOf<Kind extends RecordEvent["kind"]> = Extract<RecordEvent, { kind: Kind }>;
type Fields = { [field: string]: JsonValue };

/** What every record has to show, so that leftovers and changed files cannot go unnoticed. */
const REQUIRED_STATE: readonly (readonly ["state.files" | "process.tree", string])[] = [["state.files", "before"], ["state.files", "after"], ["process.tree", "after"]];

const headerFields = (headers: readonly (readonly [string, string])[]): HeaderField[] => headers.map(([name, value]) => ({ name, value }));

function readBytes(record: Loaded<ParityRecord>, raw: RawBytes, where: string, problems: string[]): Uint8Array {
  if ("base64" in raw) return Buffer.from(raw.base64, "base64");
  const reference = record.references.find((candidate) => candidate.path === raw.file);
  // A file can disappear or change between the load and the comparison.
  let bytes: Buffer;
  try {
    bytes = readFileSync(reference!.absolutePath);
  } catch {
    problems.push(where + ": the file cannot be read");
    return Buffer.alloc(0);
  }
  if (bytes.byteLength !== raw.size || createHash("sha256").update(bytes).digest("hex") !== raw.file.split("/").at(-1)) {
    problems.push(where + ": the file does not match its size and digest");
  }
  return bytes;
}

/** Nanoseconds at which each upstream answer sent its first byte, or ended without one, on the clock of the record. */
function answerStarts(events: readonly RecordEvent[], problems: string[]): { name: string; ns: number }[] {
  const requested = new Map<string, number>();
  return events.flatMap((event) => {
    if (event.kind !== "upstream.request" && event.kind !== "upstream.closed") return [];
    const name = event.upstream + " " + event.attempt;
    if (event.kind === "upstream.request") {
      requested.set(name, event.tMonoNs);
      return [];
    }
    const ns = event.firstByteNs ?? event.tMonoNs;
    if (ns < (requested.get(name) ?? 0)) problems.push(name + " answered before it was asked, so its times are not on the clock of the record");
    return [{ name, ns }];
  });
}

/** For each upstream request, and the head and first bytes of each client answer: the upstream answers that had started. */
function timelineOf(events: readonly RecordEvent[], starts: readonly { name: string; ns: number }[]): Fields {
  const timeline: Fields = {};
  for (const event of events) {
    const name = event.kind === "upstream.request" ? "request " + event.upstream + " " + event.attempt
      : event.kind === "client.head" || event.kind === "client.read" ? event.kind + " " + event.step : null;
    if (name === null || Object.hasOwn(timeline, name)) continue;
    timeline[name] = starts.filter((answer) => answer.ns <= event.tMonoNs).map((answer) => answer.name).sort();
  }
  return timeline;
}

/** Whether the case sends a request while another one is open. */
function overlaps({ steps }: ParityCase): boolean {
  const open = new Set<string>();
  for (const step of steps) {
    if (step.do === "http" || step.do === "admin" || step.do === "ws.open") {
      if (open.size > 0) return true;
      open.add(step.id);
    } else if ((step.do === "await" && step.event === "client.closed") || step.do === "abort" || step.do === "ws.close") open.delete(step.of);
    else if (step.do === "restartEngine" || step.do === "kill") open.clear();
  }
  return false;
}

/** The connection of each request, as the first request that used it, whichever upstream that went to. */
function connectionNames(events: readonly RecordEvent[]): (event: EventOf<"upstream.request">) => string {
  const first = new Map<string, string>();
  for (const event of events) {
    if (event.kind === "upstream.request" && !first.has(event.connection)) first.set(event.connection, "opened by " + event.upstream + " " + event.attempt);
  }
  return (event) => first.get(event.connection)!;
}

export interface NormalizedRecord {
  /** What is compared and what ledger places refer to. */
  output: JsonValue;
  problems: string[];
  /** Where the output shows a secret. */
  leaks: string[];
  /** How the answer to each client step ends. */
  ends: Map<string, string[]>;
}

/** Whether the raw answer holds exactly the recorded events. A type may be the name of the event or the type in its data. */
function showsEvents(text: string, kind: BodyKind, recorded: readonly EventOf<"client.event">[]): boolean {
  if (kind !== "sse") return false;
  // The end marker is no event of the protocol, so a recorder may leave it out.
  const isEvent = ({ data }: { data: string }) => data.trim() !== "[DONE]";
  const [raw, listed] = [parseSseText(text).events.filter(isEvent), recorded.filter(isEvent)];
  return raw.length === listed.length && raw.every(({ event, json, data }, index) => {
    const { type, data: recordedData } = listed[index]!;
    return data === recordedData && (type === event || type === json?.type);
  });
}

export function normalizeRecord({ record, facts, secrets }: RecordSide, hasTimeline = true): NormalizedRecord {
  const events = record.value;
  const start = runStart(events);
  const problems: string[] = [];
  const fromMs = Date.parse(start.startedAt);
  // A start time with less than three decimals was cut, so the run can have started later by the part that is missing.
  const decimals = /\.(\d+)/.exec(start.startedAt)?.[1]!.length ?? 0;
  const cutMs = decimals < 3 ? 10 ** (3 - decimals) - 1 : 0;
  const lengthMs = events.at(-1)!.tMonoNs / 1e6;
  const run = new RunView(start.caseId, { ...facts, window: { fromMs, toMs: fromMs + cutMs + lengthMs }, lengthMs });
  const places: SecretPlace[] = [];
  const ends = new Map<string, string[]>();
  const of = <Kind extends RecordEvent["kind"]>(kind: Kind) => events.filter((event): event is EventOf<Kind> => event.kind === kind);

  const gateSeqs = of("gate.released").map((event) => event.seq);
  for (const [kind, moment] of REQUIRED_STATE) {
    if (!of(kind).some((event) => event.moment === moment)) problems.push(kind + " for the moment " + JSON.stringify(moment) + " is missing");
  }

  const viewStep = (step: string): JsonValue => {
    const pointer = "/client/" + escapePointerPart(step);
    const heads = of("client.head").filter((event) => event.step === step);
    const reads = events.flatMap((event, index) => (event.kind === "client.read" && event.step === step ? [{ event, bytes: readBytes(record, event.bytes, "event " + index, problems) }] : []));
    const parsed = of("client.event").filter((event) => event.step === step);
    const closed = of("client.closed").find((event) => event.step === step);
    if (!closed) problems.push("client.closed for the step " + JSON.stringify(step) + " is missing");
    const body = Buffer.concat(reads.map((read) => read.bytes));
    const text = body.toString("utf8");
    places.push({ name: "client " + step, text: [step, JSON.stringify([heads, parsed]), text].join("\n") });
    ends.set(step, reads.length > 0 ? streamEnds(text) : parsed.flatMap((event) => streamEnds("event: " + event.type + "\ndata: " + event.data + "\n\n")));

    const final = heads.at(-1);
    const kind = bodyKind(final && findHeader(headerFields(final.headers), "content-type"));
    if (reads.length > 0 && parsed.length > 0 && !showsEvents(text, kind, parsed)) {
      problems.push("client.read and client.event of the step " + JSON.stringify(step) + " show different events");
    }
    const message = { bodyBytes: body.byteLength };
    const viewHead = (head: EventOf<"client.head">, at: string): Fields => ({
      statusLine: run.value(at + "/statusLine", head.statusLine), status: head.status,
      headers: viewHeaders(headerFields(head.headers), { run, pointer: at + "/headers", message }),
    });
    const gatesBefore = ({ seq }: RecordEvent) => gateSeqs.filter((gate) => gate < seq).length;
    const rows = new Map<number, number>();
    const eventsEnd = eventEnds(body, kind);
    let complete = 0;
    for (const { event, bytes } of reads) {
      while (complete < eventsEnd.length && eventsEnd[complete]! <= event.offset + bytes.byteLength) complete++;
      rows.set(gatesBefore(event), complete);
    }
    // Messages of a WebSocket have no raw bytes, and each of them is complete.
    if (reads.length === 0) for (const [index, event] of parsed.entries()) rows.set(gatesBefore(event), index + 1);
    const all = [...rows].map(([gates, count]) => ({ gates, events: count }));
    const progress = all.filter((row, index) => row.events > (all[index - 1]?.events ?? 0));
    return {
      ...(final ? viewHead(final, pointer) : {}),
      ...(heads.length > 1 ? { interim: heads.slice(0, -1).map((head, index) => viewHead(head, pointer + "/interim/" + index)) } : {}),
      ...(reads.length > 0 || parsed.length === 0
        ? viewAnswer(body, kind, { run, pointer, message })
        : { events: parsed.map((event, index) => ({ type: event.type, data: viewContent(event.data, { run, pointer: pointer + "/events/" + index + "/data" }) })) }),
      progress: progress.length > 0 ? progress : all.slice(-1),
      terminalCount: closed?.terminalCount ?? null,
      reason: closed?.reason ?? null,
    };
  };

  const connectionOf = connectionNames(events);
  const viewRequest = (event: EventOf<"upstream.request">): JsonValue => {
    const pointer = "/upstream/" + escapePointerPart(event.upstream) + "/" + (event.attempt - 1);
    const body = readBytes(record, event.body, "event " + event.seq, problems);
    const name = "upstream " + event.upstream + " " + event.attempt;
    const { path, headers, body: _raw, ...rest } = event;
    places.push(
      { name, upstream: event.upstream, text: path + "\n" + JSON.stringify(headers) },
      { name: name + " body", text: Buffer.from(body).toString("utf8") },
      { name: name + " fields", text: JSON.stringify(rest) },
    );
    const closed = of("upstream.closed").find((end) => end.upstream === event.upstream && end.attempt === event.attempt);
    if (!closed) problems.push("upstream.closed for " + event.upstream + " " + event.attempt + " is missing");
    return {
      credential: event.credential, connection: connectionOf(event), method: event.method, path: event.path,
      headers: viewHeaders(headerFields(event.headers), { run, pointer: pointer + "/headers", message: { bodyBytes: body.byteLength } }),
      body: viewBytes(body, { run, pointer: pointer + "/body" }),
      reason: closed?.reason ?? null,
    };
  };

  const viewMoment = (moment: string): JsonValue => {
    const pointer = "/state/" + escapePointerPart(moment);
    const at = <Kind extends "state.files" | "state.values" | "state.api" | "process.tree">(kind: Kind) => of(kind).filter((event) => (event as { moment: string }).moment === moment);
    const values = at("state.values");
    const stored = (value: JsonValue, where: string) => viewContent(JSON.stringify(value), { run, pointer: pointer + where });
    const isRead = (path: string) => values.some(({ source }) => source.replace(/^file:/, "") === path);
    const trees = at("process.tree");
    for (const names of [values.map((event) => event.source), at("state.api").map((event) => event.path), ...at("state.files").map(({ files }) => files.map((file) => file.path))]) {
      for (const name of new Set(names.filter((other, index) => names.indexOf(other) !== index))) problems.push(name + " is recorded twice for the moment " + JSON.stringify(moment));
    }
    return {
      files: at("state.files").map(({ files }) => Object.fromEntries(files.map((file) => [
        file.path, file.type === "file" && isRead(file.path) ? { type: file.type, mode: file.mode } : { ...file },
      ]))),
      values: Object.fromEntries(values.map(({ source, value }) => [source, stored(value, "/values/" + escapePointerPart(source))])),
      api: Object.fromEntries(at("state.api").map(({ path, status, body }) => [path, { status, body: stored(body, "/api/" + escapePointerPart(path) + "/body") }])),
      processes: trees.map((tree) => tree.processes.length),
      // A Unix socket has a path in the temporary home.
      listening: trees.map((tree) => tree.listening.map(({ address, port }) => (port === null ? "a Unix socket" : address)).sort()),
      sockets: trees.map((tree) => tree.sockets.filter((socket) => !/^TIME[-_]WAIT$/i.test(socket.state)).length),
    };
  };

  for (const event of events) {
    // The requests and the answers have places of their own.
    if (event.kind === "upstream.request" || event.actor === "client") continue;
    places.push({ name: "moment" in event ? event.kind + " " + event.moment : event.kind, text: JSON.stringify(event) });
  }
  const unique = (names: string[]) => [...new Set(names)].sort();
  // Sorted by name, so that ids get the same numbers when two clients overlap.
  const steps = unique(events.flatMap((event) => ("step" in event ? [event.step] : [])));
  const requests = of("upstream.request");
  // Also without a timeline, because it checks that the times are on the clock of the record.
  const starts = answerStarts(events, problems);
  const output: JsonValue = {
    timeline: hasTimeline ? timelineOf(events, starts) : null,
    client: Object.fromEntries(steps.map((step) => [step, viewStep(step)])),
    upstream: Object.fromEntries(unique(requests.map((event) => event.upstream)).map((name) => [name, requests.filter((event) => event.upstream === name).map(viewRequest)])),
    gates: of("gate.released").map((event) => event.gate),
    state: Object.fromEntries(unique(events.flatMap((event) => ("moment" in event ? [event.moment] : []))).map((moment) => [moment, viewMoment(moment)])),
  };
  return { output, problems: [...problems, ...run.problems], leaks: findSecrets(secrets ?? [], places), ends };
}

function pairProblems(a: ParityRecord, b: ParityRecord): string[] {
  const [left, right] = [runStart(a), runStart(b)];
  const problems: string[] = [];
  for (const field of ["caseId", "runId", "platform", "commit", "harnessHash", "fixtureHash"] as const) {
    // Two runs of one engine check that the harness is repeatable, and have two run ids.
    if (left[field] === right[field] || (field === "runId" && left.engine === right.engine)) continue;
    problems.push(field + " differs: " + JSON.stringify(left[field]) + " and " + JSON.stringify(right[field]));
  }
  for (const record of [a, b]) {
    const end = record.at(-1)!;
    if (end.kind === "run.end" && end.outcome !== "completed") problems.push("the record of " + runStart(record).engine + " is partial: " + end.outcome + ", " + end.message);
  }
  if (a === b || (left.engine === right.engine && left.runId === right.runId)) problems.push("both sides are the same run");
  return problems;
}

export interface RecordOptions {
  ledger?: LedgerInput;
  /** Needed for a case whose requests overlap. Without it the requests count as sent one after another. */
  parityCase?: ParityCase;
}

/** Compares what two engines did for one case, byte for byte and in order. */
export function compareRecords(a: RecordSide, b: RecordSide, { ledger, parityCase }: RecordOptions = {}): RecordComparison {
  const [left, right] = [runStart(a.record.value), runStart(b.record.value)];
  const hasTimeline = !parityCase || !overlaps(parityCase);
  const secrets = bothSecrets(a.secrets ?? [], b.secrets ?? []);
  const [normalizedA, normalizedB] = [normalizeRecord({ ...a, secrets }, hasTimeline), normalizeRecord({ ...b, secrets }, hasTimeline)];
  if (normalizedA.leaks.length + normalizedB.leaks.length > 0) {
    return { ok: false, problems: withheld(normalizedA.leaks, normalizedB.leaks), differences: [], ledgerProblems: [], normalizedA: null, normalizedB: null };
  }
  const { differences, ledgerProblems } = judge({
    caseId: left.caseId,
    a: { engine: left.engine, output: normalizedA.output },
    b: { engine: right.engine, output: normalizedB.output },
    ledger,
  });
  const problems = [
    ...pairProblems(a.record.value, b.record.value),
    ...[...new Set([...normalizedA.ends.keys(), ...normalizedB.ends.keys()])].flatMap((step) =>
      streamEndProblem("client " + step, normalizedA.ends.get(step) ?? [], normalizedB.ends.get(step) ?? [])),
    ...normalizedA.problems.map((problem) => "A: " + problem),
    ...normalizedB.problems.map((problem) => "B: " + problem),
  ];
  return maskSecrets({
    ok: problems.length === 0 && ledgerProblems.length === 0 && differences.every((difference) => difference.excusedBy !== null),
    problems,
    differences,
    ledgerProblems,
    normalizedA: normalizedA.output,
    normalizedB: normalizedB.output,
  }, secrets);
}
