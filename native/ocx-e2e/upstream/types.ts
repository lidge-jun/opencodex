export const SCENARIO_IDS = [
  "R01",
  "R02",
  "R03",
  "R04",
  "R05",
  "R06",
  "R07A",
  "R07B",
  "R07C",
  "R08",
] as const;

export type ScenarioId = (typeof SCENARIO_IDS)[number];

export function isScenarioId(value: unknown): value is ScenarioId {
  return typeof value === "string" && (SCENARIO_IDS as readonly string[]).includes(value);
}

export type TargetName = "p1" | "p2";

export type GateName = "r01_completion";

export interface UpstreamDispatchRecord {
  seq: number;
  target: TargetName;
  scenario: ScenarioId;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  startedAtMs: number;
  aborted: boolean;
  abortedAtMs: number | null;
  completed: boolean;
  statusSent: number | null;
  rstInjected?: boolean;
}

export interface GateSnapshot {
  waiting: boolean;
  released: boolean;
}

export interface ControlInspectResponse {
  scenario: ScenarioId;
  activeResponses: number;
  admittedRequests: number;
  dispatches: UpstreamDispatchRecord[];
  dispatchesByTarget: Record<TargetName, number>;
  gates: Record<GateName, GateSnapshot>;
}

export interface ControlResetRequest {
  scenario: ScenarioId;
}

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
