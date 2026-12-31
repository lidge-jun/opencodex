import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";
import type { CodingAgentProviderProfile, WhichFn } from "./profile";
import type { ReadDispatcherFn } from "./batch-dispatcher";
import type { buildConversationInput } from "./protocol";

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
type KillWindowsProcessTreeFn = (pid: number) => void;

export interface CodingAgentDeps {
  spawn?: SpawnFn;
  which?: WhichFn;
  timeoutMs?: number;
  killGraceMs?: number;
  reapTimeoutMs?: number;
  platform?: NodeJS.Platform;
  readDispatcher?: ReadDispatcherFn;
  killWindowsProcessTree?: KillWindowsProcessTreeFn;
  writeToolBridgeFile?: typeof import("node:fs/promises").writeFile;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export type CodingAgentFailure = {
  profile: CodingAgentProviderProfile;
  error: Extract<AdapterEvent, { type: "error" }>;
} & (
  | { source: "result"; frame: Record<string, unknown> }
  | { source: "process-exit"; exitCode: number; stderr: string }
);

export interface CodingAgentToolBridgeInput {
  serverName: string;
  serverModulePath: string;
  tools: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  emittedNameMap: Map<string, string>;
  acceptWireToolNames?: boolean;
  maxTurnToolCalls: number;
  projectHistoryToolNames?: boolean;
  completeAssistantToolUse?: boolean;
  toolTurnCompletionSignal?: "message_stop" | "assistant_tool_use_stop";
  allowedToolsFlag?: string;
  standaloneEntrypoint?: string;
  requireToolCall?: boolean;
}

export interface CodingAgentTurnInput {
  profiles: readonly CodingAgentProviderProfile[];
  provider: OcxProviderConfig;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  onCliOutputError?: (message: string, rateLimitResetAt?: number) => void;
  onRateLimitEvent?: (frame: Record<string, unknown>) => void;
  onChildSpawned?: (child: ChildProcess) => void;
  buildArgs: (profile: CodingAgentProviderProfile, parsed: OcxParsedRequest, provider: OcxProviderConfig) => string[];
  buildEnv: (profile: CodingAgentProviderProfile, apiKey: string) => Record<string, string>;
  toolBridge?: CodingAgentToolBridgeInput;
  classifyFailure?: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  conversationInput?: typeof buildConversationInput;
  deps: CodingAgentDeps;
}
