import type { AdapterEvent, OcxAssistantContentPart, OcxAssistantMessage, OcxMessage } from "../../types";
import { modelRecordValue } from "../../reasoning-effort";
import { modelIdWithoutBracketSuffix } from "../../lib/model-suffix";
import { developerMessageText, projectedHistoryCharLimit } from "../coding-agent/protocol";
import { laterDeveloperMessages } from "./developer-reminders";
import { resolveCodingAgentBinary, resolveProfileByBaseUrl } from "../coding-agent/profile";
import { CLAUDE_CLI_PROFILES } from "./profiles";
import { getClaudeReplayHistories, keepClaudeFallbackHistory, matchesClaudeSession, type ClaudeSessionFingerprint, type ClaudeSessionHistory } from "./session-pool";
import { hashCanonicalClaudeMessage, planClaudeReplay } from "./stable-replay";
import { sha256Hex } from "./session-pool";
import type { PersistentClaudeTurnInput } from "./session-contract";
type SynthesizedAssistantEntry =
  | { type: "text"; text: string }
  | { type: "toolCall"; id: string; name: string; argParts: string[] };

function buildSynthesizedAssistantMessage(
  entries: ReadonlyArray<SynthesizedAssistantEntry>,
): OcxAssistantMessage {
  const content: OcxAssistantContentPart[] = [];
  for (const entry of entries) {
    if (entry.type === "text") {
      if (entry.text.length > 0) content.push({ type: "text", text: entry.text });
      continue;
    }
    let args: Record<string, unknown> = {};
    const raw = entry.argParts.join("");
    if (raw.length > 0) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch { /* fallback empty */ }
    }
    content.push({ type: "toolCall", id: entry.id, name: entry.name, arguments: args });
  }
  return { role: "assistant", content, timestamp: 0 };
}

/** Persistent and stateless turns must agree on the assistant message a client replays. */
export function createHistoryRecorder(messages: readonly OcxMessage[]) {
  const entries: SynthesizedAssistantEntry[] = [];
  let call: Extract<SynthesizedAssistantEntry, { type: "toolCall" }> | undefined;
  return {
    observe(event: AdapterEvent): void {
      if (event.type === "text_delta") {
        const last = entries.at(-1);
        if (last?.type === "text") last.text += event.text;
        else entries.push({ type: "text", text: event.text });
      } else if (event.type === "tool_call_start") {
        call = { type: "toolCall", id: event.id, name: event.name, argParts: [] };
      } else if (event.type === "tool_call_delta" && call) {
        call.argParts.push(event.arguments);
      } else if (event.type === "tool_call_end" && call) {
        entries.push(call);
        call = undefined;
      }
    },
    hashes: () => [...messages.map(hashCanonicalClaudeMessage), hashCanonicalClaudeMessage(buildSynthesizedAssistantMessage(entries))],
  };
}

export function enrichFreshUserFrame(line: string, sessionId: string, uuid: string): string {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.type === "user") {
      return JSON.stringify({
        ...parsed,
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid,
      });
    }
  } catch { /* pass through */ }
  return line;
}

export function sessionFingerprint(input: PersistentClaudeTurnInput, binary: string): ClaudeSessionFingerprint {
  const { parsed, bridge, stableSystemPrompt } = input;
  return {
    modelId: parsed.modelId,
    effort: input.effort ?? "",
    thinkingKey: JSON.stringify({
      thinkingEnabled: parsed.options.thinkingEnabled ?? null,
      hideThinkingSummary: parsed.options.hideThinkingSummary ?? null,
    }),
    systemKey: sha256Hex(stableSystemPrompt),
    developerKeys: laterDeveloperMessages(parsed.context.messages).map(message => sha256Hex(developerMessageText(message))),
    toolsKey: sha256Hex(JSON.stringify({
      tools: bridge.tools,
      emitted: [...bridge.emittedNameMap],
    })),
    envKey: sha256Hex(JSON.stringify({
      binary,
      profileName: input.profileName ?? "default",
      configDir: input.profileConfigDir ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? "",
      profileAuthority: input.profileAuthority ?? "",
      autoCompactWindow: input.autoCompactWindow ?? null,
    })),
    ...(input.profileName ? { profileName: input.profileName } : {}),
  };
}

export function replayOptions({ provider, parsed, toolBridge }: PersistentClaudeTurnInput) {
  const vendorNameByWire = toolBridge?.projectHistoryToolNames
    ? new Map([...toolBridge.emittedNameMap].map(([emitted, wire]) => [wire, emitted]))
    : undefined;

  const explicitWindow = modelRecordValue(provider.modelContextWindows, parsed.modelId);
  const suffixed1m = explicitWindow === undefined && /\[1m\]$/i.test(parsed.modelId) ? 1_000_000 : undefined;
  const baseModelId = modelIdWithoutBracketSuffix(parsed.modelId);
  const baseWindow = explicitWindow === undefined && suffixed1m === undefined && baseModelId !== parsed.modelId
    ? modelRecordValue(provider.modelContextWindows, baseModelId)
    : undefined;
  const historyCharLimit = projectedHistoryCharLimit(
    explicitWindow ?? suffixed1m ?? baseWindow ?? provider.contextWindow,
  );
  return { vendorNameByWire, historyCharLimit };
}

/** Protect prior history on fresh replay and record even the first owned stateless success. */
export function prepareClaudeReplay(
  input: PersistentClaudeTurnInput,
  beforeCheck: readonly (ClaudeSessionHistory | undefined)[] = [],
  canPersist = false,
): { matched?: ClaudeSessionHistory; observe?: (event: AdapterEvent) => void } {
  const { provider, parsed, owner, deps } = input;
  const current = getClaudeReplayHistories(owner);
  const [, session, detached] = current;
  const observedSession = session ?? detached;
  const resumable = canPersist ? session : undefined;
  const candidates = new Set([...current, ...beforeCheck]);
  candidates.delete(undefined);
  candidates.delete(resumable);
  // Leave the ordinary persistent path to claimClaudeSession's single prefix check.
  if (canPersist && !candidates.size) return {};
  const profile = resolveProfileByBaseUrl(CLAUDE_CLI_PROFILES, provider.baseUrl);
  const binary = profile && resolveCodingAgentBinary(profile, deps.which);
  if (!binary) return {};
  const fingerprint = sessionFingerprint(input, binary);
  const messages = parsed.context.messages.filter(message => message.role !== "developer");
  let matched: ClaudeSessionHistory | undefined;
  if (resumable && matchesClaudeSession(owner, fingerprint, messages, resumable)) return {};
  for (const candidate of candidates) {
    if (matchesClaudeSession(owner, fingerprint, messages, candidate)) {
      matched = candidate;
      break;
    }
  }
  if (canPersist) return { matched };
  const recorder = createHistoryRecorder(messages);
  return {
    matched,
    observe(event) {
      recorder.observe(event);
      if (event.type !== "done" || input.incoming.abortSignal?.aborted || owner.signal.aborted) return;
      try {
        const history = Object.freeze({
          fingerprint: Object.freeze(fingerprint),
          expectedHashes: Object.freeze(recorder.hashes()),
        });
        keepClaudeFallbackHistory(owner, history, deps, { observedSession });
      } catch { /* As with a persistent turn, never suppress a completed response if hashing fails. */ }
    },
  };
}

/** A fresh persistent session uses the same bounded replay as a stateless turn. */
export function refuseLossyClaudeReplay(input: PersistentClaudeTurnInput, busy = false): boolean {
  try {
    const { vendorNameByWire, historyCharLimit } = replayOptions(input);
    if (!planClaudeReplay(input.parsed, { vendorNameByWire, maxHistoryChars: historyCharLimit }).omitted) return false;
  } catch {
    input.emit({ type: "error", status: 502, errorType: "upstream_error", message: "Claude replay could not be prepared.", retryable: false });
    return true;
  }
  input.emit(busy
    ? { type: "error", status: 503, errorType: "server_error", code: "claude_transcript_check_busy",
        message: "Claude session storage checks are busy. Retry shortly to keep the session history.", retryable: true }
    : { type: "error", status: 413, errorType: "invalid_request_error", code: "context_length_exceeded",
        message: "Claude session continuity is unavailable and replay would omit history. Restore storage or compact the conversation.",
        retryable: false });
  return true;
}
