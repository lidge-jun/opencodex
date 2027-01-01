import type { OcxUsage } from "../../types";
import type { OcxMessage, OcxRequestOptions, OcxTool } from "../../types";
import type { CursorRoutingLevel } from "./discovery";
import type { CursorCheckpointInvalidationReason } from "./checkpoint-store";
import type { ResolvedCursorImage } from "./images";
import type { ActiveCursorClientToolTraceTurn, CursorClientToolTraceIngress } from "./client-tool-trace";

export interface CursorRequestedModelParameter {
  id: string;
  value: string;
}

export interface CursorRunRequest {
  modelId: string;
  /** Normalized Cursor identity scope carried from request parsing so checkpoint observations stay scope-local. */
  _cursorIdentityScope?: string;
  /** Cursor model-picker parameters encoded through AgentRunRequest.requested_model. */
  requestedModelParameters?: readonly CursorRequestedModelParameter[];
  /** Cursor Router optimization parameter; valid only while modelId is the `default` wire model. */
  routingLevel?: CursorRoutingLevel;
  /** Cursor Max Mode (ultra/big-context). */
  maxMode?: boolean;
  /**
   * Bare API callers (no caller tools, no Codex thread identity) pay a ~10-15K input-token preamble
   * because an absent AgentRunRequest.mcp_tools field makes Cursor inject its default native tool
   * catalog.
   */
  suppressDefaultCursorToolCatalog?: boolean;
  /** Corrective active-turn text for the single envelope-echo retry. */
  echoRetryContinuationText?: string;
  conversationId: string;
  /** Prompt fallback for Responses structured output; Cursor has no native schema field. */
  textFormat?: OcxRequestOptions["textFormat"];
  system: string[];
  messages: CursorRequestMessage[];
  rawMessages?: readonly OcxMessage[];
  /** Images for the active user/developer turn or an external model's trailing tool-result run. */
  selectedImages?: readonly ResolvedCursorImage[];
  tools?: OcxTool[];
  toolChoice?: OcxRequestOptions["toolChoice"];
  parallelToolCalls?: boolean;
  /** Clear provider-private context-usage carry-forward before this run. */
  contextUsageReset?: boolean;
  /**
   * Defaults to true. Set false for compaction summarizer turns: their checkpoints describe the
   * pre-compaction history being summarized and must not become the next turn's carry-forward total.
   */
  contextUsageStoreCheckpoints?: boolean;
  /** Reuse a previously captured ConversationStateStructure instead of rebuilding historical root/turn blobs. */
  checkpointBytes?: Uint8Array;
  continuationMode?: "full-replay" | "checkpoint";
  checkpointInvalidationReason?: CursorCheckpointInvalidationReason;
  /**
   * When set with checkpointBytes, only this suffix of rawMessages is replayed onto the
   * decoded ConversationStateStructure. Used for tool-result continuations.
   */
  checkpointSuffixStart?: number;
  /** Checkpoint adopted by principal rather than thread; dropped when the turn fails. */
  _principalCheckpointRef?: string;
  /** Fingerprint of the reply this turn emitted, recorded before its checkpoint is saved. */
  _replyFingerprint?: string;
  /** Internal ingress snapshot for single-turn metadata trace; never serialized on the wire. */
  _clientToolTraceIngress?: CursorClientToolTraceIngress;
  /** Internal handle carrying the active trace turn across retries; never serialized on the wire. */
  _clientToolTraceTurn?: ActiveCursorClientToolTraceTurn;
  /** Internal: the logical turn owner already decided trace eligibility for this request. */
  _clientToolTraceDecided?: boolean;
}

export interface CursorRequestMessage {
  role: "user" | "assistant" | "developer" | "tool";
  content: string;
}

export type CursorServerMessage =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; arguments: string }
  | { type: "tool_call_end"; id?: string }
  | { type: "done"; usage?: OcxUsage }
  | { type: "error"; message: string; usage?: OcxUsage }
  | { type: "heartbeat" }
  | { type: "kv_get"; key: string }
  | { type: "kv_set"; key: string; value: Uint8Array }
  | { type: "exec"; execCase: string; requestId: string }
  /** A native exec/MCP action ran locally; retrying this turn could duplicate its side effects. */
  | { type: "local_side_effect" };

export type CursorClientMessage =
  | { type: "kv_value"; key: string; value?: Uint8Array }
  | { type: "kv_stored"; key: string }
  | { type: "exec_result"; requestId: string; ok: boolean; message: string };
