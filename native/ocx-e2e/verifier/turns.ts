import type { M1Case } from "../sim/cases";
import { localSimulator } from "../sim/server";
import { Timeline } from "../sim/timeline";
import { releaseUpstreamGate, sendResponsesRequest } from "./client";
import type { SseEvent, TurnTrace } from "./types";

/** Match the complete text, even when an engine emits several smaller deltas. */
export function createDeltaSentinelWatch(sentinel: string) {
  let tail = "", fired = false;
  return (ev: SseEvent) => {
    const delta = ev.json?.delta;
    if (fired || ev.effectiveType !== "response.output_text.delta" || typeof delta !== "string" || !delta) return false;
    const text = tail + delta;
    fired = text.includes(sentinel);
    tail = sentinel.length === 1 ? "" : text.slice(1 - sentinel.length);
    return fired;
  };
}

/**
 * M1 runs serial turns. Every release and abort must be preceded by its own client observation.
 * An engine that holds its answer back would wait for the gate forever, so the run normally breaks off after gateMs.
 * With releaseUnseen the driver opens the gate then and records that the client had seen nothing. That needs the
 * built-in simulator.
 */
export async function driveTurns(baseUrl: string, upstreamUrl: string, spec: M1Case, gateMs = 3000, releaseUnseen = false) {
  const simulator = localSimulator(upstreamUrl);
  const timeline = simulator?.timeline ?? new Timeline();
  const turns: TurnTrace[] = [];
  const { steps, expect } = spec.value;
  let i = 0;
  for (const request of spec.requests) {
    if (steps[i++] !== request) throw new Error("Expected Responses step " + request.id);
    const actions: {
      text: string;
      match: (event: SseEvent) => boolean;
      action: Extract<(typeof steps)[number], { do: "release" | "abort" }>;
    }[] = [];
    for (;;) {
      const step = steps[i++];
      if (step?.do !== "await" || !("of" in step) || step.of !== request.id) throw new Error("Expected await for " + request.id);
      if (step.event === "client.closed") break;
      const action = steps[i++];
      if (step.event !== "client.delta" || !(action?.do === "release" || (action?.do === "abort" && action.of === step.of))) {
        throw new Error("M1 expects a delta followed by release or abort");
      }
      actions.push({ text: step.text, match: createDeltaSentinelWatch(step.text), action });
    }
    const body = request.request.body;
    if (!body || !("json" in body) || !body.json || typeof body.json !== "object" || Array.isArray(body.json) ||
      typeof body.json.model !== "string") throw new Error("Missing JSON request model");
    const pending: Promise<void>[] = [];
    let next = 0, gateObserved = false, closed = false;
    const unseen = new Set<string>();
    const openUnseenGates = async () => {
      const deadline = performance.now() + gateMs;
      while (!closed) {
        const waitingFor = actions[next]?.action;
        if (performance.now() >= deadline && waitingFor?.do === "release" && !unseen.has(waitingFor.gate) && simulator?.isWaiting(waitingFor.gate)) {
          unseen.add(waitingFor.gate);
          simulator.release(waitingFor.gate);
        }
        await Bun.sleep(10);
      }
    };
    let failure: Error | undefined;
    timeline.mark(request.id + ".sent");
    const watch = releaseUnseen && actions.some(({ action }) => action.do === "release") ? openUnseenGates() : undefined;
    const turn = await sendResponsesRequest({
      engineBaseUrl: baseUrl, model: body.json.model, body: body.json, turnIndex: turns.length,
      timeoutMs: actions.length ? (watch ? 2 : 1) * gateMs : undefined,
      onHead: () => timeline.mark(request.id + ".head"),
      onEvent(event, { abortClient }) {
        timeline.mark(request.id + ".event:" + event.effectiveType);
        const observed = actions[next];
        if (!observed?.match(event)) return;
        next++;
        timeline.mark(request.id + ".delta:" + observed.text);
        const action = observed.action;
        if (action.do === "abort") {
          timeline.mark(request.id + ".abort");
          abortClient();
          return;
        }
        if (unseen.has(action.gate)) return;
        if (simulator) {
          if (!simulator.isWaiting(action.gate)) {
            failure = new Error("No upstream waiting at gate " + action.gate);
            abortClient();
            return;
          }
          simulator.release(action.gate);
        } else {
          timeline.mark("gate:" + action.gate);
          pending.push(releaseUpstreamGate(upstreamUrl, action.gate).catch(error => { failure = error; abortClient(); }));
        }
        gateObserved = true;
      },
    });
    timeline.mark(request.id + ".closed");
    closed = true;
    await watch;
    await Promise.all(pending);
    if (failure) throw failure;
    const missing = actions.slice(next).find(({ action }) => action.do !== "release" || !unseen.has(action.gate));
    if (missing) throw new Error("No client delta before " + (missing.action.do === "release" ? "gate " + missing.action.gate : "abort"));
    if (unseen.size) turn.firstDeltaBeforeRelease = false;
    else if (gateObserved) turn.firstDeltaBeforeRelease = true;
    turns.push(turn);
  }
  if (i + spec.reads.length !== steps.length) throw new Error("Unconsumed M1 steps");
  if (!simulator) timeline.check(expect.happensBefore.filter(pair => !pair.some(name => expect.dispatches.some(d => name.startsWith(d.id + ".")))));
  return turns;
}
