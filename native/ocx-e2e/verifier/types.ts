import type { CustomCaReport } from "../drive/custom-ca";
import type { EgressReport } from "../drive/network";
import type { TeardownReport } from "../drive/protocol";

export type ScenarioId =
  | "R01"
  | "R02"
  | "R03"
  | "R04"
  | "R05"
  | "R06"
  | "R07A"
  | "R07B"
  | "R07C"
  | "R08"
  | "R09"
  | "R10";

export const M1_SCENARIOS: readonly ScenarioId[] = [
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

export const ENGINE_KINDS = ["ts", "rust"] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];

export type TargetName = "p1" | "p2";

export interface SseEvent {
  /** Event index (0-based) in stream order. */
  index: number;
  /** Value of the `event` field, defaulting to "message" per WHATWG SSE spec when omitted. */
  event: string;
  /** Whether an explicit `event:` field was present in this frame. */
  explicitEvent: boolean;
  /** Joined `data` buffer with single trailing LF removed per WHATWG SSE spec. */
  data: string;
  /** Last event ID if set on this event. */
  id: string | null;
  /** Retry interval in ms if valid ASCII digits were set on this event. */
  retry: number | null;
  /** Parsed JSON object when `data` is valid JSON, otherwise null. */
  json: Record<string, unknown> | null;
  /** Parse error message if `data` was non-empty and not `[DONE]` yet failed JSON.parse. */
  jsonError: string | null;
  /** Effective Responses API event type (`json.type` if string, else `event`). */
  effectiveType: string;
}

export interface TerminalTuple {
  type: string | null;
  responseStatus: string | null;
  errorCode: string | null;
  incompleteReason: string | null;
}

export interface TerminalEventRecord {
  index: number;
  tuple: TerminalTuple;
  event: SseEvent;
}

export interface ExtractedFunctionCall {
  id: string | null;
  callId: string | null;
  name: string | null;
  arguments: string;
  /** Concatenated `response.function_call_arguments.delta` chunks, or null if none arrived. */
  deltaArguments: string | null;
  /** Final arguments from `function_call_arguments.done` / `output_item.done` / `response.completed`, or null if absent. */
  finalArguments: string | null;
}

export interface UsageTokens {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface SseParseResult {
  events: SseEvent[];
  eventTypes: string[];
  terminalEvents: TerminalEventRecord[];
  terminalCount: number;
  terminalTuple: TerminalTuple | null;
  hasMalformedJson: boolean;
  malformedJsonCount: number;
  hasTrailingTruncatedFrame: boolean;
  trailingBuffer: string;
  rawByteLength: number;
  textDeltas: string[];
  textConcat: string;
  functionCalls: ExtractedFunctionCall[];
  usage: UsageTokens | null;
  hadReplacementChar: boolean;
}

export interface UpstreamDispatchRecord {
  seq: number;
  target: TargetName;
  scenario: ScenarioId;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  startedAtMs: number;
  aborted: boolean;
  abortedAtMs: number | null;
  completed: boolean;
  statusSent: number | null;
  rstInjected?: boolean;
}

export interface UpstreamInspectResponse {
  scenario: ScenarioId;
  activeResponses: number;
  dispatches: UpstreamDispatchRecord[];
  dispatchesByTarget: {
    p1: number;
    p2: number;
  };
  gates: {
    r01_completion: {
      waiting: boolean;
      released: boolean;
    };
    /** Held until the client has the delta before the R07A close (absent on older upstreams). */
    r07a_close?: {
      waiting: boolean;
      released: boolean;
    };
    /** Held until the client has the R07C pre-RST delta (absent on older upstreams). */
    r07c_rst?: {
      waiting: boolean;
      released: boolean;
    };
  };
}

export interface TurnTrace {
  turnIndex: number;
  model: string;
  status: number;
  contentType: string | null;
  headers: Record<string, string>;
  sse: SseParseResult | null;
  jsonBody: Record<string, unknown> | null;
  /** Decoded as UTF-8, so different invalid bytes can look the same here. */
  rawBodyText: string;
  /** The response body exactly as received, as in the client.read events of a record. Absent in traces that are written by hand. */
  rawBodyBase64?: string;
  firstDeltaBeforeRelease: boolean | null;
  abortedByClient: boolean;
  clientAbortedAtMs: number | null;
  abortPropagationMs: number | null;
  networkError: string | null;
  elapsedMs: number;
}

export interface NormalizedLogRow {
  requestId: string | null;
  status: number | null;
  closeReason: string | null;
  terminalSource: string | null;
  provider: string | null;
  model: string | null;
  requestedModel: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  attemptCount: number;
  spendSends: number | null;
  spendSettled: number | null;
  spendUnresolved: number | null;
}

export interface UsageTotalsSnapshot {
  requests: number;
  sends: number;
  settledSends: number;
  unresolvedSends: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ManagementSnapshot {
  activeTurnCount: number;
  isDraining: boolean;
  logsTotal: number;
  logs: NormalizedLogRow[];
  usageTotals: UsageTotalsSnapshot | null;
}

export interface ScenarioTrace {
  engine: EngineKind;
  scenario: ScenarioId;
  turns: TurnTrace[];
  upstream: UpstreamInspectResponse;
  management: ManagementSnapshot;
  /** R10 only: the dashboard reads taken after the turn. */
  dashboard?: DashboardProbe | null;
}

export interface DashboardRead {
  method: string;
  path: string;
  /** Whether the admin token was sent. */
  auth: boolean;
  status: number;
  headers: Record<string, string>;
  json: unknown;
  rawText: string;
  /** When the request was sent and its body fully read; a usage window must fit one of them. */
  startedAtMs: number;
  finishedAtMs: number;
}

export interface DashboardProbe {
  enginePort: number;
  adminToken: string;
  /** The pid /healthz reported; attestation binds the proof to it. */
  pid: number | null;
  probedAtMs: number;
  /** When the R10 turn was sent and finished; it falls in a usage window by that interval. */
  turnStartedAtMs: number | null;
  turnFinishedAtMs: number | null;
  reads: DashboardRead[];
  attestation: {
    proof: string | null;
    /** HMAC recomputed by the verifier from the secret the engine published for local verifiers. */
    expectedProof: string | null;
    invalidChallengeProof: string | null;
    secretFound: boolean;
  };
}

export interface ComparisonResult {
  ok: boolean;
  mismatches: string[];
  invariantErrorsA: string[];
  invariantErrorsB: string[];
  normalizedA: unknown;
  normalizedB: unknown;
}

export type VerdictState =
  | "PASS"
  | "FAIL"
  | "BLOCKED"
  | "UNSUPPORTED"
  | "SKIP"
  | "NOT_RUN"
  | "STALE"
  | "FLAKY";

export interface RunsJsonlRow {
  run: string;
  scope: "M1-v1";
  id: ScenarioId;
  ts_sha: string | null;
  candidate_sha: string | null;
  os: string;
  toolchain: string | null;
  rustcVersion: string | null;
  rustBinSha256: string | null;
  buildSha: string | null;
  buildDirty: boolean | null;
  allowStaleRustBin: boolean;
  partialRun: boolean;
  fixture_hash: string | null;
  harness_hash: string | null;
  ts: VerdictState;
  rust: VerdictState;
  diff: VerdictState;
  verdict: VerdictState;
  command: string | null;
  evidence: string | null;
  /** Whether the engines were cut off from the network, and how each engine ended. */
  isolation?: RunIsolation;
}

export interface RunIsolation {
  egress: EgressReport;
  customCa: CustomCaReport;
  /** Settings that only the TypeScript engine got. */
  tsConfigAdditions: { clientIntegrations: { codex: boolean } };
  /** One entry per process start, in the order in which they were stopped. */
  teardowns: ({ process: EngineKind | "upstream" | "certificate check" } & TeardownReport)[];
}
