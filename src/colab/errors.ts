/** Refusals of the Colab routes and jobs that do not come from Google, and one projection for all. */
import { ColabApiError, type ColabApiErrorCode } from "./google-api";
import { ColabSettingsError, readColabState } from "./state";

/** Fixed text and HTTP status per code. A caller may replace the text by one that names limits or hardware. */
const refusals = {
  invalid_body: [400, "The request is not valid."],
  agent_access_off: [403, "Google Colab is off for agents. Only the user can enable it in the dashboard or with ocx colab agents on."],
  runtime_not_found: [404, "OpenCodex runs no Colab runtime of this name. It may have stopped. See the current ones with colab_status."],
  job_not_found: [404, "No Colab job has this ID. OpenCodex keeps finished jobs for 30 minutes. When it restarts, it forgets all jobs and stops its runtimes."],
  file_not_found: [404, "The runtime has no such file."],
  runtime_busy: [409, "The runtime is not ready for this. Try again in a moment."],
  not_eligible: [409, "This account cannot use the chosen hardware."],
  limit_reached: [409, "A limit for Google Colab is reached."],
  file_too_large: [413, "One part of a file may have at most 16 MiB."],
  session_lost: [502, "The Python process of this session ended while the code ran, often because it used up the memory of the machine. The code was not run again. The variables and imports of the session are gone, and what it printed last may be missing. The files are still there."],
  run_unclear: [502, "The connection broke while the code was being sent, and the runtime does not say whether it arrived. OpenCodex did not send it again. Check what it left behind before you repeat it."],
  session_stuck: [502, "Earlier code of this session has to stop, but the runtime does not answer, so this code was not run. Use another runtime, and stop this one if you do not need it any more."],
  proxy_not_usable: [502, "Code on Colab needs a WebSocket, and OpenCodex cannot send one through the SOCKS proxy that is set. Set an HTTP proxy in HTTPS_PROXY, or add colab.dev to NO_PROXY."],
  transfer_failed: [502, "The file could not be transferred. Try again."],
  shutting_down: [503, "OpenCodex is stopping, so nothing new is started."],
} as const satisfies Record<string, readonly [number, string]>;

export type ColabRequestErrorCode = keyof typeof refusals;

export class ColabRequestError extends Error {
  readonly httpStatus: number;

  constructor(readonly code: ColabRequestErrorCode, message?: string) {
    super(message ?? refusals[code][1]);
    this.name = "ColabRequestError";
    this.httpStatus = refusals[code][0];
  }
}

/** Check at admission and again at the first irreversible send after a wait. */
export function assertAgentAccess() {
  const state = readColabState();
  if (!state.agentAccess) throw new ColabRequestError("agent_access_off");
  return state;
}

/** Never 401: a client of these routes would read that as its own key being refused. */
const API_STATUS: Readonly<Record<ColabApiErrorCode, number>> = {
  not_signed_in: 409,
  sign_in_again: 409,
  account_changed: 409,
  api_not_enabled: 409,
  no_capacity: 409,
  permission_denied: 403,
  quota: 429,
  unavailable: 503,
  sign_in_failed: 502,
  unreachable: 502,
  unexpected_response: 502,
};

export interface ColabFailure {
  code: string;
  message: string;
  enableUrl?: string;
}

/** What may be shown about an error of the Colab feature, or undefined for an error of another kind. */
export function describeColabError(error: unknown): { httpStatus: number; failure: ColabFailure } | undefined {
  if (error instanceof ColabApiError) {
    const { code, message, enableUrl } = error;
    return { httpStatus: API_STATUS[code], failure: { code, message, ...(enableUrl ? { enableUrl } : {}) } };
  }
  if (error instanceof ColabRequestError || error instanceof ColabSettingsError) {
    return { httpStatus: error.httpStatus, failure: { code: error.code, message: error.message } };
  }
  return undefined;
}
