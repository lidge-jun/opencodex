import type { CustomCaReport } from "../drive/custom-ca";
import type { EgressReport } from "../drive/network";
import type { TeardownReport } from "../drive/protocol";

export type ScenarioId = string;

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
  /** With the query. */
  path: string;
  headers: Record<string, string>;
  /** Numbers the TCP connections of the server. */
  connection: number;
  /** Every header line in order. Node drops a repeated user-agent or authorization from the map above. */
  rawHeaders: [string, string][];
  rawHeadBase64?: string;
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

/** A request that is not a dispatch: one to another endpoint, or an upload to a scripted endpoint that broke off. */
export interface OtherRequest {
  method: string;
  /** With the query. */
  path: string;
  rawHeaders: [string, string][];
  rawHeadBase64?: string;
  /** The bytes that arrived, or null while the request is still open. */
  bodyBase64: string | null;
  /** The request broke off before its end. */
  aborted: boolean;
}

/** The head was complete, but the provider request never reached the reply script. */
export interface AbortedUpload extends OtherRequest {
  target: TargetName;
  received: number;
  aborted: true;
  bodyBase64: string;
}

export interface UpstreamInspectResponse {
  scenario: ScenarioId;
  activeResponses: number;
  /** Every request to a scripted endpoint, also one that broke off before it became a dispatch. */
  receivedRequests: number;
  abortedUploads?: AbortedUpload[];
  /** In the order of arrival. */
  otherRequests: OtherRequest[];
  dispatches: UpstreamDispatchRecord[];
  dispatchesByTarget: {
    p1: number;
    p2: number;
  };
  gates: Record<string, { waiting: boolean; released: boolean }>;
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
  statusLine?: string;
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
  /** What the harness gave this run. Without the ports the comparator accepts no other port. */
  assigned?: { enginePort: number; upstreamPort: number; adminToken: string; packageVersion: string | null };
  /** R10 only: the dashboard reads taken after the turn. */
  dashboard?: DashboardProbe | null;
  /** What was left when the engine had ended. Absent in traces that are written by hand. */
  remains?: EngineRemains;
  /** Live checks that failed. A normal run breaks off at the first one, so only a fault run has any, see mutate/live.ts. */
  failedChecks?: string[];
}

export interface EngineRemains {
  /** Why the shutdown was not clean, as drive/protocol.ts judges it. */
  shutdownProblems: string[];
  /** Connections to the upstream that outlived the engine. null when the upstream runs in another process. */
  upstreamSockets: number | null;
  /** Every file below the temporary homes, sorted, with "/" between the parts. */
  homeFiles: string[];
}

export interface DashboardRead {
  method: string;
  path: string;
  /** Whether the admin token was sent. */
  auth: boolean;
  status: number;
  headers: Record<string, string>;
  json: unknown;
  /** Decoded as UTF-8, see TurnTrace.rawBodyText. */
  rawText: string;
  /** The body exactly as received. Absent in reads that are written by hand. */
  rawBodyBase64?: string;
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
  /** How many differences known-differences.json lists for this scenario. Absent when the same engine ran twice. */
  knownDifferences?: number;
  ledger?: { currentPhase: string; now: string; digest: string };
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

/** PH-05 retains these requests without advancing the script or the dispatch count. */
export function isBrokenUpload(request: Pick<OtherRequest, "method" | "path" | "aborted">) {
  return request?.aborted === true && request.method === "POST" && /^\/p[12]\/v1\/responses(?:\?|$)/.test(request.path);
}
