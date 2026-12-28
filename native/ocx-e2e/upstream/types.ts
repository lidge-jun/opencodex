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
  "R09",
  "R10",
] as const;

export type ScenarioId = (typeof SCENARIO_IDS)[number];

export function isScenarioId(value: unknown): value is ScenarioId {
  return typeof value === "string" && (SCENARIO_IDS as readonly string[]).includes(value);
}

export type TargetName = "p1" | "p2";

/** Upstream holds: R01 completion, and the R07A close and R07C RST until the client has the delta before them. */
export type GateName = "r01_completion" | "r07a_close" | "r07c_rst";
export const GATE_NAMES: readonly GateName[] = ["r01_completion", "r07a_close", "r07c_rst"];

export function isGateName(value: unknown): value is GateName {
  return typeof value === "string" && (GATE_NAMES as readonly string[]).includes(value);
}

export interface UpstreamDispatchRecord {
  seq: number;
  target: TargetName;
  scenario: ScenarioId;
  method: string;
  /** With the query. */
  path: string;
  headers: Record<string, string | string[] | undefined>;
  /** Numbers the TCP connections of the server. */
  connection: number;
  /** Every header line in order. Node drops a repeated user-agent or authorization from the map above. */
  rawHeaders: [string, string][];
  body: unknown;
  /** The request body exactly as received. The parsed body loses key order checks and number spelling. */
  bodyBase64: string;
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

/** A request that is not a dispatch: one to another endpoint, or an upload to a scripted endpoint that broke off. */
export interface OtherRequest {
  method: string;
  /** With the query. */
  path: string;
  rawHeaders: [string, string][];
  /** The bytes that arrived, or null while the request is still open. */
  bodyBase64: string | null;
  /** The request broke off before its end. */
  aborted: boolean;
}

export interface ControlInspectResponse {
  scenario: ScenarioId;
  activeResponses: number;
  /** Every request to a scripted endpoint, also one that broke off before it became a dispatch. */
  receivedRequests: number;
  /** In the order of arrival. */
  otherRequests: OtherRequest[];
  admittedRequests: number;
  dispatches: UpstreamDispatchRecord[];
  dispatchesByTarget: Record<TargetName, number>;
  /** The later gates are optional so older inspect snapshots still parse. */
  gates: { r01_completion: GateSnapshot; r07a_close?: GateSnapshot; r07c_rst?: GateSnapshot };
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
