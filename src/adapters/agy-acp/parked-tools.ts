import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { OcxParsedRequest } from "../../types";
import { NdjsonLineDecoder, type JsonRpcId, type ClassifiedAcpFrame } from "../acp-core/framing";
import { isLiveAcpChildUsable, releaseParkedStreams } from "../acp-core/live-child";
import { acpToolPermissionReply, type AcpParkedCall, type AcpToolBridge } from "../acp-core/parked-mcp";
import { parkAcpTurn, type AcpAttachStdout } from "../acp-core/parked-turn";
import { createAcpSessionPool, type AcpLiveChildHandle } from "../acp-core/session";
import { UnsupportedAcpMedia } from "./acp";
import { readAgyExecutable } from "./binary";
import { agyAcpNetworkEnv } from "./env";
import { AGY_ACP_IDENTITY_URL, agyChangedLogin, agyFailure, agyInvalidRequest } from "./errors";
import { proveModel } from "./options";
import { launchForProfile } from "./profiles";
import { isAgySessionRetired, retireAgySession } from "./recovery";
import { systemKeyOf, type LiveAgy, type ResumeFrom, type StderrState } from "./session-store";
import { killTrackedAgyProcesses } from "./shutdown";
import { agyLiveTimeout } from "./tool-wait";
import type { AgyTurnCtx, AgyTurnParams } from "./turn-protocol";

const parked = createAcpSessionPool({ shutdownKey: "agy-acp-parked", onShutdownIncomplete: killTrackedAgyProcesses });

interface Waiting {
  owner: NonNullable<AgyTurnCtx["owner"]>;
  account: string;
  login: string;
  selection: string;
  workspace: AgyTurnParams["workspace"];
  tools: AgyTurnParams["tools"];
  stderrState: StderrState;
  output: AgyTurnCtx["output"];
  ids: readonly string[];
  fixedThinking: boolean;
  modelChanged?: boolean;
  reasoning?: string;
}

const waiting = new Map<string, Waiting>();

export function clearParkedAgyTools(): void {
  void parked.clear();
}

export function pendingAgyTools(parsed: OcxParsedRequest): Waiting | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted || !waiting.size) return;
  const account = parked.pinnedAccount({ owner, parsed });
  if (!account) return;
  const { messages } = parsed.context;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "toolResult") continue;
    const entry = waiting.get(message.toolCallId);
    if (entry?.owner.key === owner.key && entry.owner.signal === owner.signal && entry.account === account) return entry;
  }
}

function forget(entry: Waiting): void {
  for (const id of entry.ids) waiting.delete(id);
}

export function agyToolPermission(
  id: JsonRpcId, params: unknown, sessionId: string | undefined, bridge: AcpToolBridge, tools: Waiting["tools"],
) {
  const request = params as { sessionId?: unknown; toolCall?: unknown } | undefined;
  const identity = sessionId && request?.sessionId === sessionId ? tools.permissionIdentity(request.toolCall) : undefined;
  return acpToolPermissionReply(id, params, bridge, identity);
}

export function parkAgyTools(ctx: AgyTurnCtx, calls: readonly AcpParkedCall[]): void {
  const { owner, bridge, sessionId, promptIdSent, turn, child, stderrState } = ctx;
  if (!owner || owner.signal.aborted || !sessionId || promptIdSent === undefined || !bridge || !turn.toolOwner.login
      || !turn.sameLogin() || !isLiveAcpChildUsable(child)) return ctx.finish(agyChangedLogin());
  const events = calls.flatMap(turn.tools.parkedEvents);
  const entry: Waiting = {
    owner, account: turn.account, login: turn.toolOwner.login, selection: turn.toolOwner.selection,
    workspace: turn.workspace, tools: turn.tools, reasoning: turn.parsed.options.reasoning,
    stderrState, output: ctx.output, ids: calls.map(c => c.callId), fixedThinking: ctx.fixedThinking,
  };
  const live: AcpLiveChildHandle = {
    child, toolBridge: bridge, nextId: ctx.nextId, configOptions: ctx.configState, modes: undefined,
    allowsImage: ctx.allowsImage, allowsAudio: ctx.allowsAudio, allowsEmbeddedContext: ctx.allowsEmbeddedContext,
    supportsResume: ctx.supportsResume, supportsLoad: false, toolsKey: turn.toolsKey, profileKey: ctx.profileKey,
    executableIdentity: turn.executableIdentity, seenToolCalls: ctx.batcher.allSeenIds(),
    claim: () => undefined,
    release: () => {
      forget(entry);
      return releaseParkedStreams(child, () => turn.reap(child), true, true);
    },
  };
  ctx.settled = true;
  clearTimeout(ctx.turnTimer);
  turn.incoming.abortSignal?.removeEventListener("abort", ctx.onAbort);
  ctx.detachTurn();
  const held = parkAcpTurn({
    live, bridge, sessionId, promptId: promptIdSent, calls, guard: turn.guard, maxParkMs: agyLiveTimeout(true),
    decoder: new NdjsonLineDecoder({ initialTail: ctx.pump.takeBuffer(), allowLeadingBanners: false }),
    onConfigUpdate: options => {
      if (!options || !proveModel(options, "selected", turn.requested).ok) entry.modelChanged = true;
    },
    answerAgentRequest: frame => !entry.modelChanged && frame.method === "session/request_permission" && turn.sameLogin() && !owner.signal.aborted
      ? agyToolPermission(frame.id, frame.params, sessionId, bridge, entry.tools) : undefined,
  });
  let release: (() => void) | undefined;
  stderrState.onFailure = action => {
    if (action === "fail_and_retire") retireAgySession(sessionId);
    release?.();
  };
  for (const id of entry.ids) waiting.set(id, entry);
  parked.park({
    owner, turn: { ...held, onLost(handler) { release = handler; held.onLost(handler); } },
    live, workspace: entry.workspace, model: turn.requested, systemKey: ctx.systemKey,
    profileKey: ctx.profileKey, toolsKey: turn.toolsKey, executableIdentity: turn.executableIdentity,
    historyMessages: turn.parsed.context.messages,
  });
  try {
    ctx.invalidEnvelope.flush();
    ctx.quotaBanner.flush();
    ctx.output.park();
    for (const event of events) turn.emit(event);
    turn.emit({ type: "done", stopReason: "tool_use", endTurn: false, usage: ctx.provisionalUsage });
    ctx.resolveTurn();
  } catch (error) { release?.(); ctx.rejectTurn(error); }
}

type ResumeParams = Omit<AgyTurnParams, "tools" | "workspace">;
export interface AgyHandoff {
  frames: ClassifiedAcpFrame[];
  promptId?: JsonRpcId;
  output?: AgyTurnCtx["output"];
  fixedThinking: boolean;
}

function currentProfileKey(params: ResumeParams, entry: Waiting): string | undefined {
  if (entry.login !== params.toolOwner.login || entry.selection !== params.toolOwner.selection || entry.reasoning !== params.parsed.options.reasoning) return;
  try {
    const profile = launchForProfile(params.account, params.version, params.profilesDir);
    const env = agyAcpNetworkEnv(entry.workspace, params.provider);
    return JSON.stringify([profile.args, profile.env, env, params.toolOwner.login]);
  } catch { return undefined; }
}

export async function resumeAgyTools(
  params: ResumeParams, entry: Waiting,
  start: (turn: AgyTurnParams, resume: ResumeFrom & { live: LiveAgy }, handoff: AgyHandoff) => Promise<void>,
): Promise<boolean> {
  const { parsed, incoming, guard, emit, requested, toolsKey, executableIdentity } = params;
  if (entry.account !== params.account) { emit(agyChangedLogin()); return true; }
  const profileKey = currentProfileKey(params, entry);
  let session: Awaited<ReturnType<typeof parked.resumeParked>>;
  try {
    session = await parked.resumeParked({
      owner: entry.owner, parsed, guard, account: params.account, signal: incoming.abortSignal,
      model: requested, toolsKey, executableIdentity, profileKey: profileKey ?? "", systemKey: systemKeyOf(parsed),
    });
  } catch (error) {
    if (incoming.abortSignal?.aborted) return true;
    if (!(error instanceof UnsupportedAcpMedia)) throw error;
    emit(agyInvalidRequest("unsupported_input_modality", error.message));
    return true;
  }
  if (!session) return Boolean(incoming.abortSignal?.aborted || entry.owner.signal.aborted);
  if (session.kind === "account_mismatch") { emit(agyChangedLogin()); return true; }
  const { live, workspace, sessionId } = session;
  let active: Promise<void> | undefined;
  try {
    if (!profileKey || !live.toolBridge || entry.stderrState.failed || isAgySessionRetired(sessionId)) return false;
    const delta = session.kind === "rehydrate"
      ? await params.fitImages(session.delta, incoming.abortSignal, { workBudget: params.imageWorkBudget }) : parsed;
    const turn = { ...params, workspace, tools: entry.tools };
    const inPlace = session.kind === "in_place";
    const decision = inPlace ? incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: AGY_ACP_IDENTITY_URL }) : undefined;
    if (decision && !decision.allowed) throw new SendBudgetExhaustedError();
    const permit = decision?.permit;
    const take = async (): Promise<boolean> => {
      if (incoming.abortSignal?.aborted || entry.owner.signal.aborted) return true;
      if (inPlace) incoming.beforePhysicalSend?.();
      if (incoming.abortSignal?.aborted || entry.owner.signal.aborted) return true;
      if (!params.sameLogin() || currentProfileKey(params, entry) !== profileKey || readAgyExecutable(params.binary)?.identity !== executableIdentity) {
        emit(agyChangedLogin());
        return true;
      }
      if (entry.stderrState.failed || !isLiveAcpChildUsable(live.child)) return false;
      const state = live.configOptions ?? [];
      if (entry.modelChanged || (inPlace && !proveModel(state, "selected", requested).ok)) { emit(agyFailure("agy_acp_model_switched")); return true; }
      const attach: AcpAttachStdout = ({ frames, decoder }) => {
        if (inPlace) {
          if (permit && !permit.use()) throw new SendBudgetExhaustedError();
          const ordinal = ++params.sent.count;
          incoming.onPhysicalSend?.({ ordinal });
          debugProviderDiagnostic("agy-acp", "session", { resumeMode: "parked-mcp" });
        }
        forget(entry);
        const resumed = {
          sessionId, profileKey, delta, liveTail: decoder.tail(),
          live: {
            ...live, configOptions: state.map(option => ({ ...option, options: option.values })),
            seen: live.seenToolCalls, stderrState: entry.stderrState,
          },
        };
        active = start(turn, resumed, {
          frames, fixedThinking: entry.fixedThinking, output: entry.output,
          promptId: session.kind === "in_place" ? session.promptId : undefined,
        });
      };
      return session.kind === "in_place" ? session.deliver(attach) : session.claim(attach);
    };
    let taken;
    try { taken = await (permit?.execute ? permit.execute(take) : take()); }
    finally { permit?.release(); }
    await active;
    return taken;
  } catch (error) {
    if (incoming.abortSignal?.aborted) return true;
    if (!(error instanceof UnsupportedAcpMedia)) throw error;
    emit(agyInvalidRequest("unsupported_input_modality", error.message));
    return true;
  } finally {
    if (!active) await session.release();
  }
}
