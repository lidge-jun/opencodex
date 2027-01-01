import type { ScenarioId, UpstreamInspectResponse } from "../verifier/types";
export type { ScenarioId };
export type GateName = string;
export type ControlInspectResponse = UpstreamInspectResponse & { admittedRequests: number };

export interface ControlResetResponse {
  ok: true;
  scenario: ScenarioId;
}

export interface ControlReleaseRequest {
  gate?: GateName;
}

export interface ControlReleaseResponse {
  ok: true;
  released: true;
  wasWaiting: boolean;
}

export interface ReadyPayload {
  port: number;
  baseUrl: string;
}
