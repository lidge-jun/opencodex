import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorText, stopAfter } from "../drive/launch";
import { scenario as lookup } from "../sim/cases";
import { startUpstreamServer, type Simulator } from "../sim/server";
import { compareTraces } from "../verifier/comparator";
import { concludeScenario, executeScenario, startEngine, type EngineHandle } from "../verifier/engine-runner";
import { packageVersion } from "../verifier/run-m1";
import type { ScenarioId, ScenarioTrace } from "../verifier/types";
import { startRelay, type Relay, type RelayedConnection, type RelayFault } from "./relay";
import type { FrameEdit } from "./reply-editor";
import { checkTraceMutations, widenEachRule } from "./trace";

/**
 * Live faults. The TypeScript engine runs a whole case between two relays, one on its client side and one on its
 * upstream side. A fault makes a relay or the engine's surroundings misbehave, so together they act like an engine
 * with that defect. The recorded trace goes through the same steps as in run-m1.ts, and the comparator judges it
 * against a run without relays. Nothing here writes to a trace.
 */

/** What a fault may use, and what it has to count, so that a fault that never happened cannot pass as detected. */
interface FaultRun {
  applied: number;
  homeDir: string | null;
}

interface LiveFault {
  scenario: ScenarioId;
  /** Every one of these must be among the comparator's mismatches. */
  reasons: readonly RegExp[];
  /** What else the fault causes. A mismatch that neither list explains fails the check. */
  consequences?: readonly RegExp[];
  client?: (run: FaultRun) => RelayFault;
  upstream?: (run: FaultRun) => RelayFault;
  /** See EngineLaunchOptions.launcher. */
  launcher?: readonly string[];
  /** The canceled request stays open at the upstream after the engine has closed it. */
  isCancellationLost?: boolean;
}

const hasType = (frame: string, type: string) => frame.includes('"type":"' + type + '"');
const isTextDelta = (frame: string) => hasType(frame, "response.output_text.delta");

/** Edits the second text delta. The driver opens the gate of R01 only after the client has seen the first one. */
function onSecondDelta(run: FaultRun, edit: (frame: string) => string[]): FrameEdit {
  let seen = 0;
  return {
    frame(frame) {
      if (!isTextDelta(frame) || ++seen !== 2) return [frame];
      run.applied++;
      return edit(frame);
    },
  };
}

const CANCEL_SCENARIO = "R04";
/** Longer than the case allows for the cancellation to reach the upstream. */
const LATE_CANCEL_MS = (lookup(CANCEL_SCENARIO).checks.turns[0]?.abortMs ?? Number.NaN) + 500;

/** Its recording has everything that the mutations of trace.ts change. */
const MUTATED_SCENARIO = "R01";

const TEXT_CHANGED = [/expected textConcat=/, /\|\/client\/t1\/events\//];

export const LIVE_FAULTS = {
  "drop-character": {
    scenario: "R01",
    reasons: TEXT_CHANGED,
    client: (run) => ({ editReply: onSecondDelta(run, (frame) => [frame.replace(/("delta":")[^"\\]/, "$1")]) }),
  },
  "drop-byte": {
    scenario: "R02",
    // A body that is not UTF-8 is compared as bytes, so its events are gone.
    reasons: [/UTF-8 replacement character$/, /\|\/client\/t1\/body\|/],
    consequences: [/expected textConcat=/, /\|\/client\/t1\/(?:events|done)\|/],
    client: (run) => ({
      editReply: {
        frame(frame) {
          if (run.applied > 0 || !isTextDelta(frame) || !/[\x80-\xff]/.test(frame)) return [frame];
          run.applied++;
          return [frame.replace(/[\x80-\xff]/, "")];
        },
      },
    }),
  },
  "buffer-until-eof": {
    scenario: "R01",
    reasons: [/firstDeltaBeforeRelease must be true/, /\|\/client\/t1\/firstDeltaBeforeRelease\|/],
    consequences: [/a live check failed: Expected t1\.delta:first before gate:r01_completion$/],
    client: (run) => ({
      editReply: {
        isHeldBack: true,
        frame(frame) {
          run.applied++;
          return [frame];
        },
      },
    }),
  },
  "duplicate-frame": {
    scenario: "R01",
    reasons: TEXT_CHANGED,
    client: (run) => ({ editReply: onSecondDelta(run, (frame) => [frame, frame]) }),
  },
  "extra-terminal-event": {
    scenario: "R01",
    reasons: [/wrong terminalCount/, /\|\/client\/t1\/ends\/1\|/],
    consequences: [/\|\/client\/t1\/(?:ends\/2|events\/7)\|/],
    client: (run) => ({
      editReply: {
        frame(frame) {
          if (!hasType(frame, "response.completed")) return [frame];
          run.applied++;
          return [frame, frame];
        },
      },
    }),
  },
  "duplicate-upstream-request": {
    scenario: "R01",
    reasons: [/expected dispatches p1$/, /\|\/upstream\/dispatches\/1\|/],
    // The case scripts one answer, so the upstream refuses the second request.
    consequences: [/(?:unexpected|wrong reply status at) dispatch 2$/, /\|\/upstream\/(?:dispatchesByTarget\/p1|receivedRequests)\|/],
    upstream: (run) => ({ isPostRepeated: true, onPost: () => { run.applied++; } }),
  },
  "ignore-cancellation": {
    scenario: CANCEL_SCENARIO,
    reasons: [/missing client or upstream abort$/, /upstream\.activeResponses must be 0/, /openUpstreamSockets must be 0/, /\|\/upstream\/dispatches\/0\/aborted\|/],
    consequences: [
      /invalid abortPropagationMs$/, /\|\/upstream\/activeResponses\|/,
      /a live check failed: (?:Expected t1\.delta:abort-me before d1\.closed|Upstream response still active after the turn|Engine left 1 upstream sockets open)$/,
    ],
    isCancellationLost: true,
    upstream: (run) => ({ afterClose: { do: "hold" }, onPost: () => { run.applied++; } }),
  },
  "delay-cancellation": {
    scenario: CANCEL_SCENARIO,
    reasons: [/invalid abortPropagationMs$/],
    upstream: (run) => ({ afterClose: { do: "delay", ms: LATE_CANCEL_MS }, onPost: () => { run.applied++; } }),
  },
  "leaked-upstream-socket": {
    scenario: "R01",
    reasons: [/openUpstreamSockets must be 0 after shutdown, got 1$/],
    consequences: [/a live check failed: Engine left 1 upstream sockets open$/],
    upstream: (run) => ({ afterClose: { do: "hold" }, onPost: () => { run.applied++; } }),
  },
  "leaked-child": {
    scenario: "R01",
    reasons: [/did not shut down cleanly: these processes did not end in time after SIGTERM and were killed: sleep \(pid \d+\)$/],
    consequences: [/did not shut down cleanly: these processes ignore SIGTERM: sleep \(pid \d+\)$/],
    // The shell becomes the engine, so the sleep stays behind as a child of the engine's own process.
    launcher: ["/bin/sh", "-c", '(trap "" TERM; exec sleep 600) >/dev/null 2>&1 & exec "$@"', "sh"],
  },
  "extra-home-file": {
    scenario: "R01",
    reasons: [/only B left the home file "ocx-home\/unexpected\.json"/],
    upstream: (run) => ({
      onPost() {
        writeFileSync(join(run.homeDir!, "ocx-home", "unexpected.json"), "{}\n", { mode: 0o600 });
        run.applied++;
      },
    }),
  },
} satisfies Record<string, LiveFault>;

export type LiveFaultId = keyof typeof LIVE_FAULTS;
export const ALL_LIVE_FAULTS = Object.keys(LIVE_FAULTS) as LiveFaultId[];
/**
 * The faults that run on every pull request, at least one for each part of a recording: the answer, its timing, the
 * upstream's view, the processes and the files. The self-check of the verifier runs all of them.
 */
export const PULL_REQUEST_FAULTS = [
  "drop-character", "buffer-until-eof", "ignore-cancellation", "delay-cancellation", "leaked-child", "extra-home-file",
] as const satisfies readonly LiveFaultId[];

export interface LiveEvidence {
  applied: number;
  /** When the turn was over and the engine still ran. */
  beforeStop: { upstreamConnections: RelayedConnection[]; upstreamAborted: boolean[]; activeResponses: number };
  /** When the relays had closed. All of it has to be over by then, whatever the fault was. */
  afterClose: { openConnections: number; upstreamSockets: number; activeResponses: number; unfinishedDispatches: number };
  relayProblems: string[];
}
export interface LiveRun { trace: ScenarioTrace; evidence: LiveEvidence }

interface RunOptions { allowOpenEgress: boolean }

/** Runs one case with the real engine between two relays. Without a fault every failed check breaks the run off, as in run-m1.ts. */
export async function recordRelayed(simulator: Simulator, id: LiveFaultId | null, scenario: ScenarioId, options: RunOptions): Promise<LiveRun> {
  const fault: LiveFault | null = id === null ? null : LIVE_FAULTS[id];
  const run: FaultRun = { applied: 0, homeDir: null };
  const failedChecks: string[] = [];
  const onFailedCheck = fault ? (error: unknown) => { failedChecks.push(errorText(error)); } : undefined;
  const relays: Relay[] = [];
  let trace: ScenarioTrace;
  let beforeStop: LiveEvidence["beforeStop"];
  simulator.reset(scenario);
  try {
    const upstream = await startRelay(simulator.baseUrl, fault?.upstream?.(run));
    relays.push(upstream);
    const engine = await startEngine({
      kind: "ts", upstreamBaseUrl: upstream.baseUrl, fixture: lookup(scenario), allowOpenEgress: options.allowOpenEgress, launcher: fault?.launcher,
    });
    if (fault?.launcher) run.applied++;
    const [live, seen] = await untilStopped(engine, fault !== null, async () => {
      run.homeDir = engine.homeDir;
      const client = await startRelay(engine.baseUrl, fault?.client?.(run));
      relays.push(client);
      const executed = await executeScenario({ ...engine, baseUrl: client.baseUrl }, simulator.baseUrl, scenario, onFailedCheck);
      const { dispatches, activeResponses } = simulator.inspect();
      return [executed, { upstreamConnections: upstream.connections(), upstreamAborted: dispatches.map(({ aborted }) => aborted), activeResponses }] as const;
    });
    beforeStop = seen;
    trace = await concludeScenario(engine, live, simulator.baseUrl, assignedTo(engine, upstream.port), onFailedCheck);
  } finally {
    await Promise.all(relays.map((relay) => relay.close()));
  }
  const upstreamSockets = await simulator.drain();
  const { dispatches, activeResponses } = simulator.inspect();
  const connections = relays.flatMap((relay) => relay.connections());
  return {
    trace: failedChecks.length > 0 ? { ...trace, failedChecks } : trace,
    evidence: {
      applied: run.applied, beforeStop,
      afterClose: {
        openConnections: connections.filter(({ isNearOpen, isFarOpen }) => isNearOpen || isFarOpen).length, upstreamSockets, activeResponses,
        unfinishedDispatches: dispatches.filter(({ completed, aborted, statusSent }) => statusSent !== null && !completed && !aborted).length,
      },
      relayProblems: relays.flatMap(({ problems }) => problems),
    },
  };
}

/** Stops the engine after the body, and names both failures when both fail. */
export async function untilStopped<T>(engine: Pick<EngineHandle, "stop" | "remains" | "homeDir">, isFaulty: boolean, body: () => Promise<T>): Promise<T> {
  // An unclean end of the processes is in engine.remains() too, where the comparator finds it. A home that is still
  // there is not, and no fault explains it.
  const stop = () => engine.stop().catch((error: unknown) => {
    if (!isFaulty || !engine.remains()?.shutdownProblems.length || existsSync(engine.homeDir)) throw error;
  });
  let result: T;
  try {
    result = await body();
  } catch (error) {
    await stopAfter(stop, error);
    throw error;
  }
  await stop();
  return result;
}

const assignedTo = (engine: EngineHandle, upstreamPort: number) =>
  ({ enginePort: engine.port, upstreamPort, adminToken: engine.adminToken, packageVersion });

/** Runs one case as run-m1.ts does, without relays. */
export async function recordDirect(simulator: Simulator, scenario: ScenarioId, options: RunOptions): Promise<ScenarioTrace> {
  simulator.reset(scenario);
  const engine = await startEngine({ kind: "ts", upstreamBaseUrl: simulator.baseUrl, fixture: lookup(scenario), allowOpenEgress: options.allowOpenEgress });
  const trace = await untilStopped(engine, false, () => executeScenario(engine, simulator.baseUrl, scenario));
  return concludeScenario(engine, trace, simulator.baseUrl, assignedTo(engine, simulator.port));
}

/** Everything that is wrong with a run: a mismatch that was not expected, a missing one, or a fault that did not happen or did not end. */
export function judgeLiveRun(id: LiveFaultId | null, reference: ScenarioTrace, { trace, evidence }: LiveRun): { problems: string[]; mismatches: string[] } {
  const fault: LiveFault | null = id === null ? null : LIVE_FAULTS[id];
  const { mismatches } = compareTraces(reference, trace);
  const problems = evidence.relayProblems.map((problem) => "a relay failed: " + problem);
  if (fault && evidence.applied === 0) problems.push("the fault never happened");
  for (const reason of fault?.reasons ?? []) if (!mismatches.some((mismatch) => reason.test(mismatch))) problems.push("no mismatch matches " + reason);
  const explained = [...(fault?.reasons ?? []), ...(fault?.consequences ?? [])];
  for (const mismatch of mismatches) if (!explained.some((reason) => reason.test(mismatch))) problems.push("unexpected mismatch: " + mismatch);
  if ([reference, trace].some(({ turns }) => turns.some((turn) => turn.abortedByClient))) problems.push(...cancellationProblems(evidence, fault?.isCancellationLost === true));
  for (const [what, count] of Object.entries(evidence.afterClose)) if (count !== 0) problems.push(what + " is " + count + " after the relays closed");
  return { problems, mismatches };
}

/**
 * Follows the one canceled request over the whole path. The engine has to close its connection in every run, also
 * under the faults, because they only concern what happens behind it. Then the upstream sees the end, or it does not.
 */
function cancellationProblems({ beforeStop }: LiveEvidence, isLost: boolean): string[] {
  const requests = beforeStop.upstreamConnections.filter(({ carriedPost }) => carriedPost);
  if (requests.length !== 1 || beforeStop.upstreamAborted.length !== 1) return ["expected one upstream request, found " + requests.length];
  const problems: string[] = [];
  if (requests[0]!.isNearOpen) problems.push("the engine kept the connection of the canceled request open");
  if (requests[0]!.isFarOpen !== isLost) problems.push("the connection to the upstream is " + (isLost ? "closed" : "open") + " after the cancellation");
  if (beforeStop.upstreamAborted[0] === isLost) problems.push("the upstream " + (isLost ? "saw" : "did not see") + " the cancellation");
  if (beforeStop.activeResponses !== (isLost ? 1 : 0)) problems.push("the upstream still answers " + beforeStop.activeResponses + " requests after the cancellation");
  return problems;
}

export interface LiveResult {
  /** "control R01", "mutations R01" or a fault. */
  id: string;
  problems: string[];
  /** How many mismatches the comparator found, and the first of them. */
  mismatchCount: number;
  mismatches: string[];
  evidence: LiveEvidence | null;
  seconds: number;
}

/**
 * Records the cases of the faults without relays and with idle ones, which must be equal, applies the recorded mutations
 * to these two runs, and then runs each fault. Every step reports its own problems, so one failure does not hide the others.
 */
export async function runLiveFaults(ids: readonly LiveFaultId[], options: RunOptions, onResult: (result: LiveResult) => void): Promise<LiveResult[]> {
  const results: LiveResult[] = [];
  const step = async (id: string, run: () => Promise<{ problems: string[]; mismatches: string[]; evidence: LiveEvidence | null }>) => {
    const startedAt = performance.now();
    const outcome = await run().catch((error: unknown) => ({ problems: [errorText(error)], mismatches: [], evidence: null }));
    const result = {
      id, ...outcome, mismatchCount: outcome.mismatches.length, mismatches: outcome.mismatches.slice(0, 20),
      seconds: Math.round((performance.now() - startedAt) / 100) / 10,
    };
    results.push(result);
    onResult(result);
  };
  const simulator = await startUpstreamServer({ controls: false });
  try {
    const references = new Map<ScenarioId, ScenarioTrace>();
    for (const scenario of [...new Set(ids.map((id) => LIVE_FAULTS[id].scenario))]) {
      let control: ScenarioTrace | undefined;
      await step("control " + scenario, async () => {
        const reference = await recordDirect(simulator, scenario, options);
        const run = await recordRelayed(simulator, null, scenario, options);
        references.set(scenario, reference);
        control = run.trace;
        return { ...judgeLiveRun(null, reference, run), evidence: run.evidence };
      });
      if (scenario !== MUTATED_SCENARIO) continue;
      await step("mutations " + scenario, async () => {
        const reference = references.get(scenario);
        if (!reference || !control) throw new Error("There is no recording to change");
        const unnoticed = widenEachRule(reference, control)
          .filter(({ problems, isShownHere, isDifferenceHidden }) => problems.length === 0 || isShownHere !== isDifferenceHidden);
        return {
          problems: [...checkTraceMutations(reference, control).problems, ...unnoticed.map(({ ruleId }) => "a wider rule " + ruleId + " is not noticed")],
          mismatches: [], evidence: null,
        };
      });
    }
    for (const id of ids) {
      await step(id, async () => {
        const { scenario } = LIVE_FAULTS[id];
        const reference = references.get(scenario);
        if (!reference) throw new Error("There is no clean run of " + scenario + " to compare with");
        const run = await recordRelayed(simulator, id, scenario, options);
        return { ...judgeLiveRun(id, reference, run), evidence: run.evidence };
      });
    }
  } finally {
    await simulator.close();
  }
  return results;
}
