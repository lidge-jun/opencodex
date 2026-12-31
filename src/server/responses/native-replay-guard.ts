import type { AdapterRequest } from "../../adapters/base";
import {
  createPhysicalReplayGuard, nativePassthroughReplayJudgmentBody, selfContainedResponsesBody,
} from "./reset-replay";

export interface NativeReplayGuardOptions {
  providerExecuted: () => boolean;
  parsed: Parameters<typeof nativePassthroughReplayJudgmentBody>[0];
  /**
   * The outbound request, read per send: the recovery loop reassigns it as adapters rebuild.
   * Received as a thunk rather than a value for exactly that reason.
   */
  currentRequest: () => AdapterRequest;
}

export interface NativeReplayGuard {
  isSelfContained: () => boolean;
  authorize: () => void;
  /** The `onPhysicalDispatch` handler for a send of the current request. */
  sendHandler: (next?: () => void) => (body?: BodyInit | null) => void;
  record: (request: AdapterRequest, body: BodyInit | null | undefined) => void;
}

export function createNativeReplayGuard(options: NativeReplayGuardOptions): NativeReplayGuard {
  const physical = createPhysicalReplayGuard(options.providerExecuted);
  // Judged once: walking the input array is not something a provider that never opted in should
  // pay for on every leg, and the inbound body cannot change mid-request.
  let selfContained: boolean | undefined;
  return {
    isSelfContained: (): boolean =>
      (selfContained ??= selfContainedResponsesBody(nativePassthroughReplayJudgmentBody(options.parsed)))
      && physical.isSelfContained(options.currentRequest()),
    authorize: () => physical.authorize(),
    sendHandler: (next?: () => void) => (body?: BodyInit | null): void =>
      physical.record(options.currentRequest(), body, next),
    record: (request: AdapterRequest, body: BodyInit | null | undefined) => physical.record(request, body),
  };
}
