import {
  type AdapterEvent,
  type OcxMessage,
  type OcxProviderOpaqueToolCallMetadata,
  type OcxThinkingContent,
  namespacedToolName,
  type OcxRequestOptions,
} from "../types";
import { cloneProviderOpaqueToolCallMetadata } from "../responses/provider-opaque-metadata";
import { isAutomaticReplayBlocked, RESET_RETRY_MAX_ATTEMPTS } from "../lib/upstream-retry";
import { runOutsideTurnReplay } from "../lib/turn-replay-gate";
import { getProviderRegistryEntry } from "../providers/registry";
import { resolveVideoImageInput } from "./video-image-input";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ProviderRequestSlot } from "../providers/request-pacing";
import { fulfillImageCall } from "./fulfill";
import { parseVideoCallArgs, pollVideoWithHeartbeats, buildVideoResult, createVideoBudget } from "./fulfill-video";
import { videoWireFor } from "./video-wire";
import { createImageBudget, pruneArtifacts } from "./artifacts";
import { IMAGE_GEN_TOOL_NAME, VIDEO_GEN_TOOL_NAME } from "./synthetic-tool";
import type { ImageBridgePlan, VideoBridgePlan } from "./types";
import { type SidecarDeps, type ModelTurn, createModelTurn, assertReplayAllowed } from "../lib/sidecar-model";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { collectMedia, consumeMedia } from "../lib/sidecar-model-stream";
import { runSidecarToolLoop } from "../lib/sidecar-response";
import { iterationContent, canExecuteTools, type ToolContinuation } from "../lib/sidecar-tool-loop";

const CONNECT_TIMEOUT_MS = 200_000;
const STALL_TIMEOUT_MS = 200_000;
export const DEFAULT_MAX_ROUNDS = 3;
/** Absolute ceiling so a hand-edited `images.maxRounds: 10000` cannot unbound paid xAI calls. */
export const MAX_ROUNDS_HARD_LIMIT = 10;
/** Cap paid xAI image fulfillments per turn (parallel calls in one round count separately). */
export const MAX_IMAGE_CALLS_PER_TURN = 10;
/** Cap paid xAI video fulfillments per turn (video is slower/costlier than image). */
export const MAX_VIDEO_CALLS_PER_TURN = 3;

/**
 * Clamp a configured maxRounds value to a safe integer in [0, MAX_ROUNDS_HARD_LIMIT].
 * Non-finite / non-number inputs fall back to DEFAULT_MAX_ROUNDS.
 */
export function clampImageMaxRounds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_ROUNDS;
  return Math.max(0, Math.min(MAX_ROUNDS_HARD_LIMIT, Math.floor(value)));
}

/** Drop image/video-specific tool_choice when media tools are stripped for a forced-final pass. */
function stripMediaToolChoice(
  options: OcxRequestOptions,
  plan?: ImageBridgePlan,
  videoPlan?: VideoBridgePlan,
): OcxRequestOptions {
  const tc = options.toolChoice;
  if (!tc || typeof tc !== "object") return options;
  const isMediaTool = (name: string): boolean =>
    name === IMAGE_GEN_TOOL_NAME ||
    name === VIDEO_GEN_TOOL_NAME ||
    (plan?.toolNames.has(name) ?? false) ||
    (videoPlan?.toolNames.has(name) ?? false);
  if ("name" in tc && typeof tc.name === "string") {
    if (isMediaTool(tc.name)) {
      return { ...options, toolChoice: "auto" };
    }
    return options;
  }
  if ("allowedTools" in tc && Array.isArray(tc.allowedTools)) {
    const filtered = tc.allowedTools.filter(name => !isMediaTool(name));
    if (filtered.length === tc.allowedTools.length) return options;
    if (filtered.length === 0) return { ...options, toolChoice: "auto" };
    return { ...options, toolChoice: { ...tc, allowedTools: filtered } };
  }
  return options;
}

interface ImageCall {
  id: string;
  name: string;
  args: string;
  /**
   * Provider-opaque metadata from the originating part (issue #1735). Stored PER CALL: a
   * signature belongs to one specific part, so parallel calls must not share one value.
   */
  providerMetadata?: OcxProviderOpaqueToolCallMetadata;
}

function scanEventsForImageCall(events: AdapterEvent[], toolNames: Set<string>): {
  calls: ImageCall[];
  passthrough: AdapterEvent[];
  hasRealToolCall: boolean;
  hasIncompleteToolCall: boolean;
} {
  const calls: ImageCall[] = [];
  const passthrough: AdapterEvent[] = [];
  let hasRealToolCall = false;
  let hasIncompleteToolCall = false;
  let pending: { name: string; id: string; argsBuf: string; events: AdapterEvent[]; providerMetadata?: OcxProviderOpaqueToolCallMetadata } | null = null;
  const flushPending = (): void => {
    if (!pending) return;
    if (toolNames.has(pending.name)) {
      calls.push({ id: pending.id, name: pending.name, args: pending.argsBuf, providerMetadata: pending.providerMetadata });
    } else {
      passthrough.push(...pending.events);
      hasRealToolCall = true;
    }
    pending = null;
  };
  for (const e of events) {
    if (e.type === "tool_call_start") {
      flushPending();
      pending = { name: e.name, id: e.id, argsBuf: "", events: [e], providerMetadata: e.providerMetadata };
    } else if (e.type === "tool_call_delta" && pending) {
      pending.argsBuf += e.arguments;
      pending.events.push(e);
    } else if (e.type === "tool_call_end" && pending) {
      pending.events.push(e);
      if (e.incomplete) {
        hasIncompleteToolCall = true;
        passthrough.push(...pending.events);
      } else if (toolNames.has(pending.name)) {
        calls.push({ id: pending.id, name: pending.name, args: pending.argsBuf, providerMetadata: pending.providerMetadata });
      } else {
        passthrough.push(...pending.events);
        hasRealToolCall = true;
      }
      pending = null;
    } else {
      flushPending();
      passthrough.push(e);
    }
  }
  flushPending();
  return { calls, passthrough, hasRealToolCall, hasIncompleteToolCall };
}

export interface ImageBridgeDeps extends SidecarDeps {
  plan?: ImageBridgePlan;
  videoPlan?: VideoBridgePlan;
  videoTimeoutMs?: number;
  forwardHeaders?: Headers;
  onProducerStart?: () => void;
  onProducerEnd?: () => void;
  maxRounds?: number;
  fetchImpl?: typeof globalThis.fetch;
  waitForRequestSlot?: (signal?: AbortSignal) => Promise<ProviderRequestSlot | void>;
}

type MediaRound = ReturnType<typeof scanEventsForImageCall>;
type MediaResult = Awaited<ReturnType<typeof fulfillImageCall>>;
type Fulfilled = { call: ImageCall; result: MediaResult; args: Record<string, unknown> };

function parsedArguments(call: ImageCall): Record<string, unknown> {
  let parsedArgs: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(call.args || "{}");
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      parsedArgs = raw as Record<string, unknown>;
    }
  } catch { /* malformed args */ }
  return parsedArgs;
}

function appendMediaResults(messages: OcxMessage[], iterationThinking: OcxThinkingContent[], fulfilled: Fulfilled[]) {
  for (const f of fulfilled) {
    if (!f.result.ok || !f.result.files || f.result.files.length === 0) continue;
    const survivors = f.result.files.filter(p => existsSync(p));
    if (survivors.length === f.result.files.length) continue; // nothing pruned
    if (survivors.length === 0) {
      f.result = {
        ok: false, model: f.result.model, prompt: f.result.prompt ?? "",
        files: [], count: 0,
        error: "artifact was pruned before delivery (increase artifactsKeepCount)",
      } as typeof f.result;
    } else {
      f.result = { ...f.result, files: survivors, count: survivors.length };
      const primary = survivors[0]!;
      (f.result as { path?: string }).path = primary;
      if ("markdown" in f.result && f.result.markdown) {
        if (f.result.markdown.startsWith("![")) {
          (f.result as { markdown: string }).markdown = `![image](${pathToFileURL(primary).href})`;
        } else {
          (f.result as { markdown: string }).markdown = `[video](${pathToFileURL(primary).href})`;
        }
      }
    }
  }
  const now = Date.now();
  messages.push({
    role: "assistant",
    content: [
      ...iterationThinking,
      ...fulfilled.map(({ call, args }) => ({
        type: "toolCall" as const,
        id: call.id,
        name: call.name,
        arguments: args,
        ...(cloneProviderOpaqueToolCallMetadata(call.providerMetadata)
          ? { providerMetadata: cloneProviderOpaqueToolCallMetadata(call.providerMetadata) }
          : {}),
      })),
    ],
    timestamp: now,
  });
  for (const { call, result } of fulfilled) {
    messages.push({
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: JSON.stringify(result),
      isError: !result.ok,
      timestamp: now,
    });
  }
}

function mediaExecutor(deps: ImageBridgeDeps, turn: ModelTurn) {
  const { signal, messages } = turn;
  const { plan, videoPlan, videoTimeoutMs } = deps;
  let paidImageCalls = 0;
  let paidVideoCalls = 0;
  const budget = createImageBudget();
  const vBudget = createVideoBudget();

  async function* video(call: ImageCall, videoPlan: VideoBridgePlan): AsyncGenerator<AdapterEvent, MediaResult> {
    if (paidVideoCalls >= MAX_VIDEO_CALLS_PER_TURN) {
      return {
        ok: false, model: videoPlan.model, prompt: "", files: [], count: 0,
        error: `video call budget exhausted (max ${MAX_VIDEO_CALLS_PER_TURN} per turn)`,
      };
    }
    const vArgs = parseVideoCallArgs(call.args, videoPlan.model);
    const videoAuth = videoPlan.auth;
    let vResult;
    if (!vArgs.ok) {
      vResult = { ok: false, model: videoPlan.model, prompt: "", files: [], count: 0, error: vArgs.error };
    } else if (!videoAuth) {
      vResult = { ok: false, model: videoPlan.model, prompt: vArgs.prompt, files: [], count: 0, error: videoPlan.unavailable };
    } else {
      const videoTimeout = videoTimeoutMs ?? 300_000;
      const deadlineSignal = AbortSignal.timeout(videoTimeout);
      try {
        const videoDeadline = Date.now() + videoTimeout;
        const linkedDeadline = AbortSignal.any([signal, deadlineSignal]);
        const allowArtifacts = videoAuth.providerName === "xai" && videoAuth.baseUrl === (getProviderRegistryEntry("xai")?.baseUrl ?? "https://api.x.ai/v1").replace(/\/+$/, "");
        const resolveInput = (value: string) => resolveVideoImageInput(value, Date.now(), allowArtifacts);
        const image = vArgs.image === undefined ? undefined : resolveInput(vArgs.image);
        const lastFrame = vArgs.lastFrame === undefined ? undefined : resolveInput(vArgs.lastFrame);
        const keyframes = vArgs.keyframes?.map(frame => ({ ...frame, image: resolveInput(frame.image) }));
        const referenceImages = vArgs.referenceImages?.map(resolveInput);
        const wire = videoWireFor(videoAuth);
        paidVideoCalls += 1;
        const { requestId } = await runOutsideTurnReplay(() => wire.submit(
          {
            prompt: vArgs.prompt, model: videoPlan.model,
            ...(image !== undefined ? { image } : {}),
            ...(lastFrame !== undefined ? { lastFrame } : {}),
            ...(keyframes !== undefined ? { keyframes } : {}),
            ...(referenceImages !== undefined ? { referenceImages } : {}),
            ...(vArgs.duration != null ? { duration: vArgs.duration } : {}),
            ...(vArgs.resolution != null ? { resolution: vArgs.resolution } : {}),
            ...(vArgs.aspectRatio != null ? { aspectRatio: vArgs.aspectRatio } : {}),
          },
          videoAuth, linkedDeadline,
        ));
        const remainingMs = videoDeadline - Date.now();
        if (remainingMs <= 0) {
          vResult = { ok: false, model: videoPlan.model, prompt: vArgs.prompt, files: [], count: 0, error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s` };
        } else {
          const pollGen = pollVideoWithHeartbeats(requestId, videoAuth, linkedDeadline, remainingMs, undefined, wire.poll, wire.requireUrl);
          let pollResult: { ok: true; videoUrl?: string } | { ok: false; error: string };
          try {
            for (;;) {
              const { value, done } = await pollGen.next();
              if (done) { pollResult = value; break; }
              yield { type: "heartbeat" };
            }
          } finally {
            await pollGen.return({ ok: false, error: "cancelled" }).catch(() => undefined);
          }
          if (signal.aborted) throw new LoopError(499, "client closed request during video-bridge");
          if (pollResult.ok) {
            const dlPath = await wire.download(requestId, pollResult.videoUrl, videoAuth, vBudget, signal);
            vResult = buildVideoResult(dlPath, vArgs.prompt, videoPlan.model);
          } else {
            vResult = { ok: false, model: videoPlan.model, prompt: vArgs.prompt, files: [], count: 0, error: pollResult.error };
          }
        }
      } catch (e) {
        if (deadlineSignal.aborted && !signal.aborted) {
          vResult = { ok: false, model: videoPlan.model, prompt: vArgs.prompt ?? "", files: [], count: 0, error: `video generation timed out after ${Math.floor(videoTimeout / 1000)}s` };
        } else if (signal.aborted) {
          throw new LoopError(499, "client closed request during video-bridge");
        } else {
          const error = e instanceof Error ? e.message : String(e);
          vResult = { ok: false, model: videoPlan.model, prompt: vArgs.prompt ?? "", files: [], count: 0, error };
        }
      }
    }
    if (signal.aborted) throw new LoopError(499, "client closed request during video-bridge");
    return vResult;
  }

  return async function* execute(split: MediaRound): AsyncGenerator<AdapterEvent> {
    const thinking = iterationContent(split.passthrough, "image-bridge");
    const fulfilled: Fulfilled[] = [];
    for (const call of split.calls) {
      const isVideo = videoPlan?.toolNames.has(call.name) === true;
      yield { type: "heartbeat" };
      if (isVideo) {
        const result = yield* video(call, videoPlan!);
        fulfilled.push({ call, result, args: parsedArguments(call) });
        continue;
      }
      if (!plan) {
        fulfilled.push({ call, result: { ok: false, model: "", prompt: "", files: [], count: 0, error: "image bridge not configured" }, args: {} });
        continue;
      }
      let result: Awaited<ReturnType<typeof fulfillImageCall>>;
      if (paidImageCalls >= MAX_IMAGE_CALLS_PER_TURN) {
        result = {
          ok: false,
          model: plan.model,
          prompt: "",
          files: [],
          count: 0,
          error: `image call budget exhausted (max ${MAX_IMAGE_CALLS_PER_TURN} per turn)`,
        };
      } else {
        paidImageCalls += 1;
        result = await runOutsideTurnReplay(() => fulfillImageCall(
          { id: call.id, name: call.name, arguments: call.args },
          plan, budget, signal,
        ));
      }
      if (signal.aborted) throw new LoopError(499, "client closed request during image-bridge");
      fulfilled.push({ call, result, args: parsedArguments(call) });
    }
    pruneArtifacts(videoPlan?.artifactsKeepCount ?? plan?.artifactsKeepCount);
    appendMediaResults(messages, thinking, fulfilled);
  };
}

export async function runWithImageBridge(deps: ImageBridgeDeps): Promise<Response> {
  const { parsed, plan, videoPlan, adapter } = deps;
  const maxRounds = clampImageMaxRounds(deps.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const HARD_CAP = maxRounds + 1;
  const connectTimeoutMs = typeof deps.connectTimeoutMs === "number" && Number.isFinite(deps.connectTimeoutMs) && deps.connectTimeoutMs >= 0
    ? Math.floor(deps.connectTimeoutMs)
    : CONNECT_TIMEOUT_MS;
  const stallTimeoutMs = typeof deps.stallTimeoutSec === "number" && Number.isFinite(deps.stallTimeoutSec) && deps.stallTimeoutSec >= 0
    ? Math.floor(deps.stallTimeoutSec * 1000)
    : STALL_TIMEOUT_MS;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const turn = createModelTurn(deps, {
    kind: "image-bridge", headers: deps.forwardHeaders, waitForRequestSlot: deps.waitForRequestSlot,
    fetchImpl, connectTimeoutMs, stallTimeoutMs,
    retryHeartbeatMs: stallTimeoutMs === 0 ? 10_000 : Math.min(10_000, Math.max(250, stallTimeoutMs / 2)),
  });
  const { messages, usage, browser } = turn;
  let browserReasks = 0;
  const allTools = parsed.context.tools ?? [];
  const mediaToolNames = new Set<string>();
  if (plan) for (const n of plan.toolNames) mediaToolNames.add(n);
  if (videoPlan) for (const n of videoPlan.toolNames) mediaToolNames.add(n);
  const toolsNoMedia = allTools.filter(t => {
    if (t.imageGeneration) return false;
    if (t.videoGeneration) return false;
    if (plan && plan.toolNames.has(t.name)) return false;
    if (plan && t.namespace && plan.toolNames.has(namespacedToolName(t.namespace, t.name))) return false;
    if (videoPlan && videoPlan.toolNames.has(t.name)) return false;
    return true;
  });
  const rateLimitRetryPolicy = deps.retryOn429Policy ?? null;
  deps.configureModelSendAllowance?.((adapter.hostedIterationSendLimit ?? RESET_RETRY_MAX_ATTEMPTS)
    * (HARD_CAP + Number(browser.active) + (rateLimitRetryPolicy?.attempts ?? 0)));
  const skipEagerDrain = !!adapter.runTurn;
  if (skipEagerDrain) deps.onProducerStart?.();

  return runSidecarToolLoop<MediaRound>(turn, {
    budget: {
      limit: () => HARD_CAP + browserReasks,
      forced: index => index - browserReasks >= maxRounds,
      eagerForced: maxRounds <= 0,
    },
    schema(forceFinal) {
      return {
        ...parsed,
        stream: true,
        context: { ...parsed.context, messages, tools: forceFinal ? toolsNoMedia : allTools },
        options: forceFinal ? stripMediaToolChoice(parsed.options, plan, videoPlan) : parsed.options,
      };
    },
    collect: iter => collectMedia(turn, iter, deps),
    async *consume(prepared) {
      return scanEventsForImageCall(yield* consumeMedia(turn, prepared), mediaToolNames);
    },
    *continuation(split, prepared, forceFinal): ToolContinuation {
      const replayBlocked = isAutomaticReplayBlocked(prepared.response);
      const shouldLoop = split.calls.length > 0 && !split.hasRealToolCall && !split.hasIncompleteToolCall
        && !forceFinal && canExecuteTools(split.passthrough);
      const terminal = split.passthrough.findLast(e => e.type === "done" || e.type === "incomplete");
      if (terminal) usage.take(terminal.usage);
      if (shouldLoop) {
        assertReplayAllowed(turn);
        return "execute";
      }
      browser.beginIteration();
      const delivered = [...browser.deliver(split.passthrough, deps.incomingMeta.translatorBudget)];
      if (browser.owesAnswer(terminal) && !turn.signal.aborted && split.calls.length === 0) {
        yield* delivered.filter(event => event.type !== "done");
        messages.push(...browser.askForAnswer(parsed, messages, split.passthrough, replayBlocked));
        browserReasks++;
        return "retry";
      }
      const total = usage.mediaTotal();
      if (terminal) delivered[delivered.lastIndexOf(terminal)] = { ...terminal, usage: total };
      yield* delivered;
      return "stop";
    },
    execute: mediaExecutor(deps, turn),
    failure(event) {
      const total = usage.mediaTotal();
      return total ? { ...event, usage: total } : event;
    },
    dispose() {
      if (skipEagerDrain && turn.activeProducers === 0) deps.onProducerEnd?.();
    },
  });
}
