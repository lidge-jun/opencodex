import { AsyncLocalStorage } from "node:async_hooks";
import { currentTurnReplayState, turnReplayRefusal, type TurnReplayState } from "../../lib/turn-replay-gate";
import { projectReplayRefusal, retainReplayRefusal, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from "../../lib/upstream-retry";

interface SendAdmission {
  parent: SendAdmission | undefined;
  /** The answer for a request that may no longer send, or undefined while it still may. */
  refusal?: () => Response | undefined;
  refused?: Response;
}

const admissionScope = new AsyncLocalStorage<SendAdmission>();

export class SendAdmissionRefusedError extends Error {
  constructor() {
    super("The Combo admission of this request was withdrawn before the send");
    this.name = "SendAdmissionRefusedError";
  }
}

export class TurnReplaySealedError extends Error {
  constructor() {
    super("The turn was already dispatched and may not be sent again");
    this.name = "TurnReplaySealedError";
  }
}

export async function runWithSendAdmission(
  refusal: (() => Response | undefined) | undefined,
  run: () => Promise<Response>,
): Promise<{ response: Response; refused: boolean }> {
  const admission: SendAdmission = { parent: admissionScope.getStore(), refusal };
  try {
    const response = await admissionScope.run(admission, run);
    if (!admission.refused) return { response, refused: false };
    // A nested slot may already answer with this same refusal, whose body must stay readable.
    if (response !== admission.refused) void response.body?.cancel().catch(() => undefined);
  } catch (error) {
    if (!admission.refused) throw error;
  }
  return { response: admission.refused, refused: true };
}

export async function withSendAdmissionScope(run: () => Promise<Response>): Promise<Response> {
  return (await runWithSendAdmission(undefined, run)).response;
}

/** Request preparation names the check its own sends must still pass. */
export function requireSendAdmission(refusal: () => Response | undefined): void {
  const admission = admissionScope.getStore();
  if (admission) admission.refusal = refusal;
}

function assertAdmitted(innermost: SendAdmission | undefined): void {
  for (let admission = innermost; admission; admission = admission.parent) {
    const refused = admission.refusal?.();
    if (!refused) continue;
    for (let marked = innermost; marked; marked = marked.parent) {
      marked.refused = refused;
      if (marked === admission) break;
    }
    throw new SendAdmissionRefusedError();
  }
}

/** The physical send boundary: throws when the current request may no longer send. */
export function assertSendAdmission(): void {
  assertAdmitted(admissionScope.getStore());
}

export function assertTurnReplayAdmission(
  state: TurnReplayState | undefined = currentTurnReplayState(),
  innermost: SendAdmission | undefined = admissionScope.getStore(),
): void {
  if (turnReplayRefusal(state) === undefined) return;
  if (!innermost) throw new TurnReplaySealedError();
  innermost.refused ??= retainReplayRefusal(projectReplayRefusal(UPSTREAM_RESET_REPLAY_REFUSED_CODE, true));
  throw new SendAdmissionRefusedError();
}

export function captureSendAdmission(): { assert(): void; run<T>(work: () => T): T; readonly turn: TurnReplayState | undefined } {
  const captured = admissionScope.getStore();
  const turn = currentTurnReplayState();
  return {
    assert: () => { assertAdmitted(captured); assertTurnReplayAdmission(turn, captured); },
    run: work => captured ? admissionScope.run(captured, work) : work(),
    turn,
  };
}
