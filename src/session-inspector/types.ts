/**
 * Session Inspector shared data contracts.
 *
 * Opt-in local prompt/context inspection for active and recent sessions:
 * captures wire-ordered prompt blocks, Anthropic cache breakpoints, prefix
 * divergence diagnostics, and estimated cache cutoffs.
 */

export type WireFormat =
  | "anthropic"
  | "openai-responses"
  | "openai-chat"
  | "google"
  | "generic";

export type PromptBlockSection = "tools" | "system" | "instructions" | "messages" | "response";

export type PromptBlockKind =
  | "tool-definitions"
  | "system"
  | "developer"
  | "user"
  | "assistant"
  | "thinking"
  | "tool-call"
  | "tool-result"
  | "image"
  | "other";

export interface CacheBreakpointInfo {
  type: string;
  ttl?: string;
}

export interface PromptSectionHeading {
  id: string;
  level: 1 | 2 | 3;
  title: string;
  charOffset: number;
  estimatedTokens: number;
  /** Bare tag name when this outline node corresponds to an XML tag block (e.g. `skill`). */
  xmlTagName?: string;
  /** Nesting depth for hierarchical indentation in the outline (0 = top-level). */
  depth?: number;
}

export interface PromptToolDefinition {
  name: string;
  description?: string;
  schema?: unknown;
  cacheControl?: CacheBreakpointInfo;
  estimatedTokens: number;
  contentHash: string;
}

export interface PromptBlock {
  id: string;
  index: number;
  section: PromptBlockSection;
  sectionIndex: number;
  kind: PromptBlockKind;
  role?: string;
  label: string;
  toolName?: string;
  toolCallId?: string;
  toolCount?: number;
  tools?: PromptToolDefinition[];
  text?: string;
  preview: string;
  rawData?: unknown;
  headings?: PromptSectionHeading[];
  cacheControl?: CacheBreakpointInfo;
  estimatedTokens: number;
  cumulativeEstimatedTokens: number;
  /** Content-only hash (ignores moving cache_control markers). */
  contentHash: string;
  /** Wire hash (includes cache_control markers). */
  wireHash: string;
  truncated?: boolean;
  /** True for per-turn telemetry/billing headers (e.g. `x-anthropic-billing-header`) stripped before caching. */
  volatileHeader?: boolean;
  /** True when reconstructed from the parent turn of a server-side thread/delta continuation. */
  inheritedFromThread?: boolean;
}

export type PrefixDivergenceStatus = "first" | "append-only" | "equal" | "diverged";

export type PrefixDivergenceReason =
  | "system-changed"
  | "tools-changed"
  | "message-edited"
  | "message-removed"
  | "settings-changed"
  | "compacted";

export interface SettingsDiffEntry {
  field: string;
  before?: unknown;
  after?: unknown;
}

export interface PrefixDivergence {
  status: PrefixDivergenceStatus;
  parentTurnId?: string;
  parentTurnNumber?: number;
  firstDivergentBlockIndex?: number;
  firstDivergentSection?: PromptBlockSection;
  firstDivergentLabel?: string;
  firstDivergentToolName?: string;
  reason?: PrefixDivergenceReason;
  settingsChanged?: boolean;
  settingsDiff?: SettingsDiffEntry[];
  beforePreview?: string;
  afterPreview?: string;
  sharedPrefixBlocks: number;
  parentTotalBlocks: number;
  overlapRatio: number;
}

export interface CacheCutoffEstimate {
  cachedTokens: number;
  cacheWriteTokens?: number;
  totalInputTokens?: number;
  hitRate?: number;
  estimatedCutoffBlockIndex?: number;
  estimatedCutoffPercentInBlock?: number;
  confidence: "reported" | "none";
  automaticCacheControl?: CacheBreakpointInfo;
  breakpointBlockIndices: number[];
}

export interface TurnTreePosition {
  parentTurnId: string | null;
  branchId: string;
  branchDepth: number;
  isBranchPoint: boolean;
  branchReason?: "fork" | "compacted" | "diverged";
}

export interface CapturedTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
}

export interface TurnContinuationMetadata {
  mode: "anthropic-thread" | "openai-previous-response" | "inferred-delta" | "openai-conversation";
  /** Exact captured predecessor. Absent for an unresolved continuation. */
  parentTurnId?: string;
  /** Some server-side history was unavailable to the inspector. */
  incomplete?: boolean;
  previousResponseId?: string;
  /** Number of blocks reconstructed from the parent turn's server-side thread context. */
  inheritedBlockCount: number;
  /** Number of newly sent delta blocks in this request (excluding volatile billing headers). */
  deltaBlockCount: number;
}

export interface CapturedTurn {
  id: string;
  turnNumber: number;
  timestamp: number;
  completedAt?: number;
  inFlight: boolean;
  status?: number;
  durationMs?: number;
  firstOutputMs?: number;
  provider: string;
  model: string;
  wireModel?: string;
  /** Retain the actual upstream provider when the log reports a combo or alias. */
  wireProvider?: string;
  client?: string;
  inboundProtocol?: string;
  wireFormat: WireFormat;
  payloadSource: "outbound" | "inbound-fallback";
  endpointPath?: string;
  /** Upstream provider response/message ID (`msg_...` or `resp_...`) for server-side thread linking. */
  upstreamResponseId?: string;
  /** A bridge already sent the whole replay. This only anchors its tree edge. */
  replayParentTurnId?: string;
  /** Present when this turn was a delta continuation reconstructed from an earlier server-side thread turn. */
  continuation?: TurnContinuationMetadata;
  usage?: CapturedTurnUsage;
  requestMetadata: Record<string, unknown>;
  settingsSnapshot: Record<string, unknown>;
  settingsFingerprint: string;
  blocks: PromptBlock[];
  /** Model output blocks (thinking, assistant text, tool calls) returned for this turn. */
  responseBlocks?: PromptBlock[];
  /** The model output was not retained because it exceeded the inspector's memory budget. */
  responseCaptureOmitted?: boolean;
  totalEstimatedTokens: number;
  divergence: PrefixDivergence;
  cacheCutoff: CacheCutoffEstimate;
  tree: TurnTreePosition;
  rawBodyJson?: string;
  rawBodyTruncated?: boolean;
}

/** Compact turn node for the session timeline/tree sidebar. */
export interface CapturedTurnSummary {
  id: string;
  turnNumber: number;
  timestamp: number;
  completedAt?: number;
  inFlight: boolean;
  status?: number;
  durationMs?: number;
  provider: string;
  model: string;
  wireFormat: WireFormat;
  blockCount: number;
  totalEstimatedTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRate?: number;
  breakpointCount: number;
  automaticCache: boolean;
  divergence: PrefixDivergence;
  tree: TurnTreePosition;
  lastUserPreview?: string;
  responsePreview?: string;
  responseToolCount?: number;
  isDeltaContinuation?: boolean;
  inheritedBlockCount?: number;
  deltaBlockCount?: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  client?: string;
  providers: string[];
  models: string[];
  wireFormats: WireFormat[];
  startedAt: number;
  lastActivityAt: number;
  active: boolean;
  inFlightCount: number;
  turnCount: number;
  branchCount: number;
  cacheBreakCount: number;
  latestInputTokens?: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  avgCacheHitRate?: number;
  conversationId?: string;
  /** Immediate parent in the inspector. The parent may have expired or never been captured. */
  parentSessionId?: string;
  subagentThreadId?: string;
  isSubagent?: boolean;
}

export interface SessionDetailResponse {
  summary: SessionSummary;
  turns: CapturedTurnSummary[];
  selectedTurn?: CapturedTurn;
}

export interface SessionInspectorSettings {
  enabled: boolean;
  persistToDisk: boolean;
  maxSessions: number;
  maxTurnsPerSession: number;
  maxDiskMb: number;
  redactSecrets: boolean;
}

export interface SessionInspectorSettingsState {
  settings: SessionInspectorSettings;
  effectiveEnabled: boolean;
  envForced: boolean;
  sessionCount: number;
  activeSessionCount: number;
  storageBytes: number;
  /** Includes unloaded and empty files. Older proxies only report storageBytes. */
  hasStoredSnapshots?: boolean;
  /** A saved session may have no live counterpart. The two encodings share one slot. */
  savedSessionCount?: number;
  savedSessionLimitExceeded?: boolean;
  storageMeasurementIncomplete?: boolean;
}

export const DEFAULT_SESSION_INSPECTOR_SETTINGS: SessionInspectorSettings = {
  enabled: false,
  persistToDisk: true,
  maxSessions: 100,
  maxTurnsPerSession: 200,
  maxDiskMb: 256,
  redactSecrets: true,
};
