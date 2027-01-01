import type { ChildProcess } from "node:child_process";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta } from "../base";
import type { CodingAgentDeps, CodingAgentFailure, CodingAgentToolBridgeInput } from "../coding-agent/turn-contract";
import type { StreamMessage } from "../coding-agent/protocol";
import type { CodeBuddyToolBridge } from "../codebuddy/tool-bridge";
import type { ClaudeCliProfile } from "./profiles";
import type { ClaudeResumeOwner, ClaudeSessionPoolOptions } from "./session-pool";

export interface ClaudePersistentDeps extends CodingAgentDeps, ClaudeSessionPoolOptions {
  initializeTimeoutMs?: number;
  interruptGraceMs?: number;
}

export interface PersistentClaudeTurnInput {
  provider: OcxProviderConfig;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => AdapterEvent | void;
  owner: ClaudeResumeOwner;
  bridge: CodeBuddyToolBridge;
  toolBridge?: CodingAgentToolBridgeInput;
  stagedSystemPrompt: string;
  /** The staged prompt without later developer messages, which a kept session receives as input. */
  stableSystemPrompt: string;
  structuredOutput?: boolean;
  effort?: string;
  autoCompactWindow?: number;
  profileName?: string;
  profileConfigDir?: string;
  profileAuthority?: string;
  buildArgs: (
    profile: ClaudeCliProfile,
    parsed: OcxParsedRequest,
    provider: OcxProviderConfig,
    systemPromptFile: string,
    options: { persistent: true; sessionId?: string; resumeSessionId?: string; autoCompactWindow?: number },
  ) => string[];
  buildEnv: (profile: ClaudeCliProfile, apiKey: string, options?: { resume?: boolean }) => Record<string, string>;
  classifyFailure: (failure: CodingAgentFailure) => Extract<AdapterEvent, { type: "error" }>;
  onCliOutputError?: (message: string, rateLimitResetAt?: number) => void;
  onRateLimitEvent?: (frame: StreamMessage) => void;
  onChildSpawned?: (child: ChildProcess) => void;
  deps: ClaudePersistentDeps;
}
