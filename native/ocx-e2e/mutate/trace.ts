import { ALLOW_RULES, compileRules, hasRunToken, pointerPattern, type AllowRule, type CompiledRules } from "../compare/allowlist";
import { escapePointerPart } from "../compare/json-view";
import type { JsonValue } from "../schema";
import { M1_SCENARIOS } from "../sim/cases";
import { compareTraces } from "../verifier/comparator";
import { parseSseText } from "../verifier/sse-spec-parser";
import type { NormalizedLogRow, ScenarioTrace, TurnTrace, UpstreamDispatchRecord } from "../verifier/types";
import { changed, jsonEdits } from "./json-edits";

/**
 * Recorded mutations. Two runs of one engine are recorded, the second one is changed in one place at a time, and the
 * comparator has to report each change at its place. The changes are derived from the recording, and every value that
 * the comparator shows has to be hit by one, so a new field cannot stay unchecked.
 */

export const MUTATION_KINDS = ["value", "delete", "duplicate", "reorder", "key-order", "number-format", "disguise"] as const;
export type MutationKind = (typeof MUTATION_KINDS)[number];
export type ControlId = "NC01" | "NC02" | "NC03" | "NC04";

export interface TraceMutation {
  kind: MutationKind;
  /** Where the comparator has to report the change: there or below. null for evidence that is outside the compared output. */
  pointer: string | null;
  /** Where a rule would have to apply to hide the change, when that is not the same place. */
  valuePointer?: string;
  /** Texts that must be among the mismatches too. */
  reasons: readonly string[];
  /** The change belongs to a place that rules.json lists, so only its bad value is reported there. */
  isRunSpecific?: boolean;
  /** One of the four controls that scripts/ci/native-parity.ts requires by name. */
  control?: ControlId;
  apply: (trace: ScenarioTrace) => void;
  /** Applied to the first run, when the change needs a counterpart there. */
  prepare?: (trace: ScenarioTrace) => void;
}

export interface MutationResult { mutation: TraceMutation; problems: string[]; mismatches: string[] }
export interface MutationReport {
  results: MutationResult[];
  /** Everything that makes the check fail, with the mutation it belongs to. */
  problems: string[];
}

/**
 * Every place outside of dashboard reads and stored state that may hold a value of the run. It repeats what rules.json
 * says about them, so that a rule for one more place fails here until somebody decides it twice. One recording cannot
 * show that, because it need not have the place.
 */
const RUN_PLACES: ReadonlySet<string> = new Set([
  ...["access-control-allow-origin", "x-opencodex-request-id", "date", "connection", "transfer-encoding", "content-length"]
    .flatMap((name) => ["/client/*/headers/" + name, "/client/*/headers/" + name + "/*"]),
  ...["host", "connection", "transfer-encoding", "content-length"].map((name) => "/upstream/*/*/headers/" + name + "/*"),
  "/management/logs/*/requestId", "/client/t4/headers/retry-after", "/client/t4/body/error/message",
]);
const RUN_PATTERN = pointerPattern([...RUN_PLACES]);
const isRunSpecific = (pointer: string) => RUN_PATTERN.test(pointer);
/** No recording here has these places. The R10 comparison and the state checks read them. */
const isElsewhere = (place: string) => place.startsWith("/dashboard/") || place.startsWith("/state/");

/** These have one possible value in such a case: the first dispatch always opens its connection, and nothing asks for the other two. */
const CONSTANT = new Set(["/upstream/dispatches/0/connection", "/management/usageTotals", "/dashboard"]);

const DONE = /^data: ?\[DONE\]\n+$/;
const FRAME = /^((?:[^\n]*\n)*?data: ?)([^\n]*)(\n{2,})$/;
const isTextDelta = (frame: string) => frame.startsWith("event: response.output_text.delta\n");

function setAnswer(turn: TurnTrace, frames: readonly string[]): void {
  turn.rawBodyText = frames.join("");
  turn.rawBodyBase64 = Buffer.from(turn.rawBodyText).toString("base64");
  turn.sse = parseSseText(turn.rawBodyText);
}

/** The first event that differs, or the end marker when all events are equal. */
function changedEvent(before: readonly string[], after: readonly string[]): string {
  const events = (frames: readonly string[]) => (DONE.test(frames.at(-1) ?? "") ? frames.slice(0, -1) : frames);
  const [left, right] = [events(before), events(after)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) if (left[index] !== right[index]) return "/events/" + index;
  return "/done";
}

function streamMutations(turn: TurnTrace, index: number): TraceMutation[] {
  const base = "/client/t" + (index + 1);
  const frames = turn.rawBodyText.split(/(?<=\n\n)(?!\n)/);
  const out: TraceMutation[] = [];
  const add = (kind: MutationKind, after: string[], more: Partial<TraceMutation> = {}) => {
    if (after.join("") === turn.rawBodyText) return;
    out.push({ kind, pointer: base + changedEvent(frames, after), reasons: [], apply: (trace) => setAnswer(trace.turns[index]!, after), ...more });
  };
  const lastDelta = frames.findLastIndex(isTextDelta);
  for (const [at, frame] of frames.entries()) {
    const [earlier, later] = [frames.slice(0, at), frames.slice(at + 1)];
    add("delete", [...earlier, ...later], at === lastDelta ? { control: "NC01", reasons: ["expected textConcat="] } : {});
    add("duplicate", [...earlier, frame, frame, ...later]);
    if (later.length > 0) {
      const isControl = frame.startsWith("event: response.output_item.added\n") && later[0]!.startsWith("event: response.content_part.added\n");
      add("reorder", [...earlier, later[0]!, frame, ...later.slice(1)], isControl ? { control: "NC03" } : {});
    }
    if (DONE.test(frame)) {
      add("value", [...earlier, frame.replace("data: ", "data:"), ...later]);
      add("value", [...earlier, frame.replace("[DONE]", "[ENDED]"), ...later]);
      continue;
    }
    const parts = FRAME.exec(frame);
    if (!parts) throw new Error("Cannot change a frame that has no single data line: " + JSON.stringify(frame));
    const [, before, data, after] = parts as unknown as [string, string, string, string];
    const replace = (text: string) => [...earlier, text, ...later];
    add("value", replace("id: 1\n" + frame), { pointer: base + "/events/" + at + "/before" });
    add("value", replace(frame + "\n"), { pointer: base + "/events/" + at + "/after" });
    for (const edit of jsonEdits(data)) add(edit.kind, replace(before + edit.text + after), { pointer: base + "/events/" + at + "/data" + edit.pointer });
    if (frame.startsWith("event: response.completed\n")) {
      // Two terminal events, and the second one without the space after "data:".
      const failed = 'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n';
      add("duplicate", replace(failed + "data:" + data + "\n\n"), { control: "NC04", reasons: ["wrong terminalCount"] });
    }
  }
  return out;
}

/** Changes every listed field of a record, one at a time. */
function fieldMutations<T extends object>(base: string, record: (trace: ScenarioTrace) => T, trace: ScenarioTrace, fields: readonly (keyof T & string)[]): TraceMutation[] {
  return fields.map((field) => ({
    kind: "value", pointer: base + "/" + field, reasons: [], isRunSpecific: isRunSpecific(base + "/" + field),
    apply: (target) => Object.assign(record(target), { [field]: changed(record(trace)[field]) }),
  }));
}

function turnMutations(trace: ScenarioTrace): TraceMutation[] {
  return trace.turns.flatMap((turn, index) => {
    const base = "/client/t" + (index + 1);
    const at = (target: ScenarioTrace) => target.turns[index]!;
    return [
      ...(turn.sse ? streamMutations(turn, index) : []),
      ...fieldMutations(base, at, trace, ["turnIndex", "model", "status", "firstDeltaBeforeRelease", "abortedByClient", "networkError", ...(turn.statusLine ? ["statusLine" as const] : [])]),
      { kind: "delete", pointer: base, reasons: ["wrong number of turns"], apply: (target) => { target.turns.splice(index, 1); } },
      { kind: "value", pointer: base + "/headers/x-ocx-added", reasons: [], apply: (target) => { at(target).headers["x-ocx-added"] = "1"; } },
      ...Object.keys(turn.headers).flatMap((name): TraceMutation[] => {
        const place = { pointer: base + "/headers/" + escapePointerPart(name.toLowerCase()), reasons: [] };
        const change: TraceMutation = { ...place, kind: "value", isRunSpecific: isRunSpecific(place.pointer), apply: (target) => { at(target).headers[name] += "~"; } };
        const remove: TraceMutation = { ...place, kind: "delete", apply: (target) => { delete at(target).headers[name]; } };
        return change.isRunSpecific ? [change] : [change, remove];
      }),
    ];
  });
}

function dispatchMutations(trace: ScenarioTrace): TraceMutation[] {
  const { dispatches } = trace.upstream;
  return dispatches.flatMap((dispatch, index): TraceMutation[] => {
    const base = "/upstream/dispatches/" + index;
    const at = (target: ScenarioTrace): UpstreamDispatchRecord => target.upstream.dispatches[index]!;
    const seen = new Map<string, number>();
    return [
      ...fieldMutations(base, at, trace, ["seq", "method", "path", "aborted", "completed", "statusSent"]),
      { kind: "value", pointer: base + "/target", reasons: ["expected dispatches"], apply: (target) => { at(target).target = dispatch.target === "p1" ? "p2" : "p1"; } },
      { kind: "value", pointer: base + "/rstInjected", reasons: [], apply: (target) => { at(target).rstInjected = !dispatch.rstInjected; } },
      { kind: "delete", pointer: "/upstream/dispatches", reasons: ["expected dispatches"], apply: (target) => { target.upstream.dispatches.splice(index, 1); } },
      {
        kind: "duplicate", pointer: "/upstream/dispatches/" + dispatches.length, reasons: ["expected dispatches"], ...(index === 0 ? { control: "NC02" } : {}),
        apply({ upstream }) {
          upstream.dispatches.push({ ...structuredClone(dispatch), seq: dispatches.length + 1 });
          upstream.dispatchesByTarget[dispatch.target]++;
          upstream.receivedRequests++;
        },
      },
      ...jsonEdits(Buffer.from(dispatch.bodyBase64, "base64").toString("utf8")).map((edit): TraceMutation => ({
        kind: edit.kind, pointer: base + "/body" + edit.pointer, reasons: [],
        apply: (target) => Object.assign(at(target), { bodyBase64: Buffer.from(edit.text).toString("base64"), body: JSON.parse(edit.text) }),
      })),
      { kind: "value", pointer: base + "/headers/x-ocx-added", valuePointer: base + "/headers/x-ocx-added/0", reasons: [], apply: (target) => { at(target).rawHeaders.push(["X-Ocx-Added", "1"]); } },
      ...dispatch.rawHeaders.flatMap(([name], line): TraceMutation[] => {
        const field = base + "/headers/" + escapePointerPart(name.toLowerCase());
        const count = seen.get(field) ?? 0;
        seen.set(field, count + 1);
        const place = field + "/" + count;
        // A rule leaves out some of these headers, and a bad value then brings the whole field back.
        const isOfRun = isRunSpecific(place);
        return [
          { kind: "value", pointer: isOfRun ? field : place, reasons: [], isRunSpecific: isOfRun, apply: (target) => { at(target).rawHeaders[line]![1] += "~"; } },
          ...(isOfRun ? [] : [{ kind: "delete" as const, pointer: field, valuePointer: place, reasons: [], apply: (target: ScenarioTrace) => { at(target).rawHeaders.splice(line, 1); } }]),
        ];
      }),
    ];
  });
}

function stateMutations(trace: ScenarioTrace): TraceMutation[] {
  const { upstream, management } = trace;
  const other = { method: "POST", path: "/other", rawHeaders: [], bodyBase64: "", aborted: false };
  const upload = { ...other, path: "/p1/v1/responses", aborted: true as const };
  const rowFields = Object.keys(management.logs[0] ?? {}) as (keyof NormalizedLogRow)[];
  return [
    { kind: "value", pointer: "/scenario", reasons: ["scenario mismatch"], apply: (target) => { target.scenario = M1_SCENARIOS.find((id) => id !== trace.scenario)!; } },
    ...fieldMutations("/upstream", (target) => target.upstream, trace, ["scenario", "activeResponses", "receivedRequests"]),
    ...fieldMutations("/upstream/dispatchesByTarget", (target) => target.upstream.dispatchesByTarget, trace, ["p1", "p2"]),
    { kind: "value", pointer: "/upstream/otherRequests", reasons: [], apply: (target) => { target.upstream.otherRequests.push(other); } },
    {
      kind: "value", pointer: "/upstream/abortedUploads", reasons: [],
      apply(target) {
        target.upstream.otherRequests.push(upload);
        target.upstream.abortedUploads = [...(target.upstream.abortedUploads ?? []), { ...upload, target: "p1", received: ++target.upstream.receivedRequests }];
      },
    },
    { kind: "value", pointer: "/upstream/releasedGates", reasons: [], apply: (target) => { target.upstream.gates.added = { waiting: false, released: true }; } },
    ...Object.keys(upstream.gates).filter((name) => upstream.gates[name]!.released).map((name): TraceMutation =>
      ({ kind: "delete", pointer: "/upstream/releasedGates", reasons: [], apply: (target) => { target.upstream.gates[name]!.released = false; } })),
    ...fieldMutations("/management", (target) => target.management, trace, ["activeTurnCount", "isDraining", "logsTotal"]),
    ...management.logs.flatMap((row, index): TraceMutation[] => [
      ...fieldMutations("/management/logs/" + index, (target) => target.management.logs[index]!, trace, rowFields),
      { kind: "delete", pointer: "/management/logs", reasons: ["new /api/logs row(s)"], apply: (target) => { target.management.logs.splice(index, 1); } },
      { kind: "duplicate", pointer: "/management/logs/" + management.logs.length, reasons: ["new /api/logs row(s)"], apply: (target) => { target.management.logs.push(structuredClone(row)); } },
    ]),
  ];
}

/** Evidence that decides the verdict without being part of the compared output. */
function evidenceMutations(trace: ScenarioTrace): TraceMutation[] {
  const probe = (reason: string, apply: (target: ScenarioTrace) => void): TraceMutation => ({ kind: "value", pointer: null, reasons: [reason], apply });
  const editText = (from: string | RegExp, to: string) => (target: ScenarioTrace) => {
    const turn = target.turns[0]!;
    const text = turn.rawBodyText.replace(from, to);
    if (text === turn.rawBodyText) throw new Error("The recording has no " + from);
    setAnswer(turn, [text]);
  };
  return [
    probe("a live check failed: added", (target) => { target.failedChecks = ["added"]; }),
    probe("missing response header x-opencodex-request-id", (target) => { delete target.turns[0]!.headers["x-opencodex-request-id"]; }),
    probe("does not match turn[0] x-opencodex-request-id", (target) => { target.management.logs[0]!.requestId = "ocx-another-1"; }),
    probe("forbidden HTTP status 500", (target) => { target.turns[0]!.status = 500; }),
    probe("expected text/event-stream", (target) => { target.turns[0]!.contentType = "application/json"; }),
    probe("unexpected malformed JSON frames", editText(/"delta":"[^"]*"/, '"delta":')),
    ...(trace.turns[0]!.abortedByClient ? [] : [
      probe("unexpected trailing truncated SSE frame", editText(/\n\n$/, "")),
      probe("the raw body and the parsed events differ", (target) => { target.turns[0]!.sse!.events.pop(); }),
    ]),
    ...(trace.remains ? [
      probe("did not shut down cleanly: added", (target) => { target.remains!.shutdownProblems.push("added"); }),
      probe("openUpstreamSockets must be 0", (target) => { target.remains!.upstreamSockets = 1; }),
      probe('only B left the home file "added"', (target) => { target.remains!.homeFiles.push("added"); }),
      probe("only A left the home file", (target) => { target.remains!.homeFiles.pop(); }),
      probe("only one side recorded what the engine left behind", (target) => { delete target.remains; }),
    ] : []),
  ];
}

type Disguise = { place: "header"; values: (trace: ScenarioTrace) => [string | null, string | null] } | { place: "number"; values: (trace: ScenarioTrace) => [number, number] };
/** The last even or odd multiple of a unit before the first dispatch. Two runs therefore never show the same time, whenever they ran. */
function earlier(trace: ScenarioTrace, unitMs: number, parity: 0 | 1): number {
  const units = Math.floor(trace.upstream.dispatches[0]!.startedAtMs / unitMs);
  return (units % 2 === parity ? units : units - 1) * unitMs;
}

/**
 * Two different values that a check of rules.json accepts, the first for run A and the second for run B. Where no rule
 * applies they have to count as a difference. null leaves the header out.
 */
const DISGUISES: { [check: string]: Disguise } = {
  engine_port: { place: "header", values: ({ assigned }) => ["http://127.0.0.1:" + assigned?.enginePort, "http://127.0.0.1:" + assigned?.enginePort] },
  upstream_port: { place: "header", values: ({ assigned }) => ["http://127.0.0.1:" + assigned?.upstreamPort, "http://127.0.0.1:" + assigned?.upstreamPort] },
  generated_id: { place: "header", values: () => ["generated-1", "generated-2"] },
  random_uuid: { place: "header", values: () => ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] },
  http_date: { place: "header", values: (trace) => [new Date(earlier(trace, 1_000, 0)).toUTCString(), new Date(earlier(trace, 1_000, 1)).toUTCString()] },
  connection: { place: "header", values: () => ["keep-alive", "close"] },
  transfer_encoding: { place: "header", values: () => ["chunked", null] },
  content_length: { place: "header", values: ({ turns }) => [String(Buffer.byteLength(turns[0]!.rawBodyText)), null] },
  build_sha: { place: "header", values: () => ["a".repeat(40), "b".repeat(40)] },
  clock_ms: { place: "number", values: (trace) => [earlier(trace, 1, 0), earlier(trace, 1, 1)] },
  duration: { place: "number", values: () => [0, 1] },
  uptime: { place: "number", values: () => [1, 2] },
};
/** These accept a value only with facts that a dashboard read or R09 supplies, so no other recording can show one in disguise. */
const NEEDS_OTHER_FACTS = new Set([
  "snapshot_window", "usage_window", "usage_day", "turn_duration", "tokens_per_second", "pid", "attestation_proof", "package_version", "retry_after", "retry_message",
]);
const DISGUISE_PLACE = { header: "/client/t1/headers/x-ocx-disguise", number: "/client/t1/events/0/data/ocx_disguise" } as const;

function disguiseMutation(check: string): TraceMutation | null {
  const disguise = DISGUISES[check];
  if (!disguise) return null;
  const put = (side: 0 | 1) => (trace: ScenarioTrace) => {
    const value = disguise.values(trace)[side];
    if (value === null) return;
    const turn = trace.turns[0]!;
    if (disguise.place === "header") turn.headers["x-ocx-disguise"] = String(value);
    else setAnswer(turn, [turn.rawBodyText.replace("}\n\n", ',"ocx_disguise":' + value + "}\n\n")]);
  };
  return { kind: "disguise", pointer: DISGUISE_PLACE[disguise.place], reasons: [], prepare: put(0), apply: put(1) };
}

/** Every change that the comparator has to notice in this recording. */
export function createTraceMutations(trace: ScenarioTrace): TraceMutation[] {
  if (trace.dashboard) throw new Error("Recorded mutations cover the Responses cases without a dashboard");
  return [
    ...turnMutations(trace), ...dispatchMutations(trace), ...stateMutations(trace), ...evidenceMutations(trace),
    ...Object.keys(DISGUISES).map((check) => disguiseMutation(check)!),
  ];
}

/** Every value of a normalized output with its pointer, as compare/diff.ts names it. An empty list or object is a value too. */
function valuesOf(value: JsonValue, pointer = "", isEngineData = false): [string, JsonValue][] {
  if (typeof value !== "object" || value === null) return [[pointer, value]];
  if (!isEngineData && !Array.isArray(value) && typeof value.format === "string" && "value" in value) return valuesOf(value.value!, pointer, true);
  const children = Object.entries(value);
  if (children.length === 0) return [[pointer, value]];
  return children.flatMap(([key, item]) => valuesOf(item, pointer + "/" + escapePointerPart(key), isEngineData));
}

const STREAM_END = /^\/client\/t\d+\/ends\/\d+$/;
const isAtOrBelow = (pointer: string, place: string) => pointer === place || pointer.startsWith(place + "/");
const nameOf = ({ kind, pointer, reasons }: TraceMutation) => kind + " " + (pointer ?? JSON.stringify(reasons[0]));

/** Applies one mutation to copies of both runs and tells what the comparator missed. */
export function runMutation(first: ScenarioTrace, second: ScenarioTrace, mutation: TraceMutation, rules: CompiledRules = compileRules(ALLOW_RULES)) {
  const [a, b] = [structuredClone(first), structuredClone(second)];
  mutation.prepare?.(a);
  mutation.apply(b);
  const { mismatches, differences } = compareTraces(a, b, undefined, rules);
  const pointers = differences.map((difference) => difference.pointer);
  const problems: string[] = [];
  const { pointer, reasons } = mutation;
  if (mismatches.length === 0) problems.push("the comparator accepts it");
  else if (pointer !== null && !pointers.some((found) => isAtOrBelow(found, pointer))) problems.push("the comparator does not report it at its place");
  for (const reason of reasons) if (!mismatches.some((mismatch) => mismatch.includes(reason))) problems.push("no mismatch says " + JSON.stringify(reason));
  if (pointer !== null && !mutation.isRunSpecific) {
    for (const rule of rules) if (rule.pattern.test(mutation.valuePointer ?? pointer)) problems.push("rule " + rule.id + " covers this place");
  }
  return { result: { mutation, problems, mismatches } satisfies MutationResult, pointers };
}

/** Requires two equal recordings of one engine on different ports, and the rejection of every mutation of the second one. */
export function checkTraceMutations(
  first: ScenarioTrace, second: ScenarioTrace, rules: readonly AllowRule[] = ALLOW_RULES, mutations: readonly TraceMutation[] = createTraceMutations(second),
): MutationReport {
  const compiled = compileRules(rules);
  const problems: string[] = [];
  if (first.engine !== second.engine) problems.push("the two runs are not of one engine");
  if (!first.assigned || !second.assigned || first.assigned.enginePort === second.assigned.enginePort || first.assigned.upstreamPort === second.assigned.upstreamPort) {
    problems.push("the two runs did not use different ports");
  }
  const repeated = compareTraces(first, second, undefined, compiled);
  problems.push(...repeated.mismatches.map((mismatch) => "the two runs differ: " + mismatch));

  // Only a changed value counts, and only where it was meant to be reported. A deleted turn or a shifted event would
  // otherwise count for every value in it. The ends of a stream follow from the types of its events.
  const reached = new Set<string>();
  const results = mutations.map((mutation) => {
    const { result, pointers } = runMutation(first, second, mutation, compiled);
    const target = mutation.kind === "value" ? mutation.pointer : null;
    if (target !== null) for (const found of pointers) if (isAtOrBelow(found, target) || STREAM_END.test(found)) reached.add(found);
    problems.push(...result.problems.map((problem) => nameOf(mutation) + ": " + problem));
    return result;
  });
  for (const [pointer, value] of repeated.normalizedB === null ? [] : valuesOf(repeated.normalizedB as JsonValue)) {
    if (typeof value === "string" && hasRunToken(value) && !isRunSpecific(pointer)) problems.push(pointer + ": a rule replaces a value that has to be compared");
    // A change of an empty list or object is reported below it.
    const isEmpty = typeof value === "object" && value !== null;
    if (!CONSTANT.has(pointer) && !reached.has(pointer) && !(isEmpty && [...reached].some((found) => isAtOrBelow(found, pointer)))) problems.push(pointer + ": no mutation changes this value");
  }
  for (const { id, check, at } of rules) {
    if (!DISGUISES[check] && !NEEDS_OTHER_FACTS.has(check)) problems.push("rule " + id + ": no value in disguise for " + check);
    for (const place of at) if (!isElsewhere(place) && !RUN_PLACES.has(place)) problems.push("rule " + id + ": " + place + " is not a known place for a value of the run");
  }
  return { results, problems };
}

export interface WideningResult {
  ruleId: string;
  /** Whether this recording has a value in disguise for the check of the rule. */
  isShownHere: boolean;
  /** The comparator itself accepted a change that it reports without the wider rule. */
  isDifferenceHidden: boolean;
  /** What checkTraceMutations() fails with under the wider rule. Only the disguised values are tried here, to save time. */
  problems: string[];
}

/** Widens each rule by the places of the disguised values. Every result needs a problem, or a wider rule could go unnoticed. */
export function widenEachRule(first: ScenarioTrace, second: ScenarioTrace, rules: readonly AllowRule[] = ALLOW_RULES): WideningResult[] {
  const disguises = Object.keys(DISGUISES).map((check) => disguiseMutation(check)!);
  return rules.map((rule) => {
    const wider: AllowRule = { ...rule, case: undefined, at: [...rule.at, ...Object.values(DISGUISE_PLACE)] };
    const compiled = compileRules(rules.map((other) => (other.id === rule.id ? wider : other)));
    const results = disguises.map((mutation) => runMutation(first, second, mutation, compiled).result);
    return {
      ruleId: rule.id, isShownHere: rule.check in DISGUISES,
      isDifferenceHidden: results.some(({ mismatches }) => mismatches.length === 0), problems: results.flatMap(({ problems }) => problems),
    };
  });
}
