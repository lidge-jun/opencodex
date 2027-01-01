import type { ChildProcess } from "node:child_process";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import { modelRecordValue } from "../../reasoning-effort";
import { modelIdWithoutBracketSuffix } from "../../lib/model-suffix";
import {
  buildConversationInput,
  CodingAgentProtocolError,
  projectedHistoryCharLimit,
  readJsonLines,
  releaseOpenToolBlocks,
  type StreamParseState,
} from "./protocol";
import type { CodingAgentToolBridgeInput, CodingAgentTurnInput } from "./turn-contract";
import type { CodingAgentProviderProfile } from "./profile";
import { consumeHeadlessMessages, type HeadlessMessageRuntime } from "./headless-turn-message";
import { fitConversationImages } from "./turn-images";
import { CodingAgentInputError, invalidTurnInput } from "./turn-input-error";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => void;

interface HeadlessTurnStreamInput {
  child: ChildProcess;
  input: CodingAgentTurnInput;
  provider: OcxProviderConfig;
  parsed: OcxParsedRequest;
  incoming: CodingAgentTurnInput["incoming"];
  profile: CodingAgentProviderProfile;
  apiKey: string;
  toolBridge?: CodingAgentToolBridgeInput;
  wireToolNames?: Set<string>;
  emitOnce: EmitOnce;
  kill: () => void;
  cleanup: () => void;
  outputWasCutOff: () => boolean;
  isTerminalEmitted: () => boolean;
}

interface HeadlessTurnStreamResult {
  state: StreamParseState;
  streamProtocolError?: string;
  streamProtocolCode?: string;
  turnError?: string;
  deferredResultDone?: Extract<AdapterEvent, { type: "done" }>;
}

export async function runHeadlessTurnStream(ctx: HeadlessTurnStreamInput): Promise<HeadlessTurnStreamResult> {
  const { child, input, provider, parsed, incoming, profile, apiKey, toolBridge, wireToolNames, emitOnce, kill, cleanup } = ctx;
  let turnError: string | undefined;
  const state: StreamParseState = {
    sawPartialText: false,
    sawPartialThinking: false,
    sawTerminalResult: false,
    openToolBlocks: new Map(),
    translatorBudget: incoming.translatorBudget,
    maxToolBlockStarts: toolBridge?.maxTurnToolCalls,
    strictToolBlockCapture: Boolean(toolBridge),
    partialToolCallIds: toolBridge ? new Set<string>() : undefined,
    completeAssistantToolUse: toolBridge?.completeAssistantToolUse,
    toolBridgeNames: toolBridge?.completeAssistantToolUse
      ? profile.family === "qoder" && wireToolNames
        ? new Map([...toolBridge.emittedNameMap, ...Array.from(wireToolNames, name => [name, name] as const)])
        : toolBridge.emittedNameMap
      : undefined,
  };
  const runtime: HeadlessMessageRuntime = { input, profile, apiKey, toolBridge, wireToolNames, state, initValidated: false, emitOnce, kill, isTerminalEmitted: ctx.isTerminalEmitted };
  let streamProtocolError: string | undefined;
  let streamProtocolCode: string | undefined;
  try {
    const stdin = child.stdin;
    if (stdin) {
      stdin.on("error", () => { /* EPIPE is surfaced through close/stderr */ });
      const explicitWindow = modelRecordValue(provider.modelContextWindows, parsed.modelId);
      const suffixed1m = explicitWindow === undefined && /\[1m\]$/i.test(parsed.modelId) ? 1_000_000 : undefined;
      const baseModelId = modelIdWithoutBracketSuffix(parsed.modelId);
      const baseWindow = explicitWindow === undefined && suffixed1m === undefined && baseModelId !== parsed.modelId
        ? modelRecordValue(provider.modelContextWindows, baseModelId)
        : undefined;
      const historyCharLimit = projectedHistoryCharLimit(explicitWindow ?? suffixed1m ?? baseWindow ?? provider.contextWindow);
      const vendorNameByWire = toolBridge?.projectHistoryToolNames
        ? new Map([...toolBridge.emittedNameMap].map(([emitted, wire]) => [wire, emitted]))
        : undefined;
      const lines = (input.conversationInput ?? buildConversationInput)(parsed, { maxHistoryChars: historyCharLimit, vendorNameByWire });
      // Qoder CN accepts only PNG and gets images its adapter already sized; resizing here could emit JPEG.
      const imagesPrepared = profile.family === "qoder" && profile.region === "cn";
      for (const line of imagesPrepared ? lines : await fitConversationImages(lines, incoming.abortSignal)) stdin.write(`${line}\n`);
      stdin.end();
    }
    const stdout = child.stdout;
    if (!stdout) throw new CodingAgentProtocolError(`${profile.label} CLI produced no stdout stream`);
    const result = await consumeHeadlessMessages({
      stdout: readJsonLines(stdout),
      runtime,
      incoming,
      onRateLimitEvent: input.onRateLimitEvent,
      outputWasCutOff: ctx.outputWasCutOff,
    });
    streamProtocolError = result.streamProtocolError;
    streamProtocolCode = result.streamProtocolCode;
  } catch (error) {
    kill();
    if (error instanceof CodingAgentInputError) emitOnce(invalidTurnInput(error.message, error.code));
    turnError = error instanceof Error ? error.message : String(error);
  } finally {
    releaseOpenToolBlocks(state);
    cleanup();
  }
  return { state, streamProtocolError, streamProtocolCode, turnError, deferredResultDone: runtime.deferredResultDone };
}
