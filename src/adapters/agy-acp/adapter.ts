/**
 * Antigravity CLI over the Agent Client Protocol (`agy acp`): delegates shared ACP primitives to
 * `acp-core`, session retention to `./session-store.ts`, and per-turn stdio driving to
 * `./turn-driver.ts`. The official binary owns its own sign-in; this adapter never reads, stores
 * or forwards a Google credential.
 */
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { getConfigDir } from "../../config/paths";
import { markProxyError } from "../../lib/client-error-body";
import { debugProviderDiagnostic } from "../../lib/debug";
import { requiresToolCall, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig } from "../../types";
import type { AttemptRecoveryKind } from "../../usage/telemetry-contract";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { featureDisabled } from "../../features/kill-switches";
import { createAcpAccountSwitchGuard } from "../acp-core/account-switch";
import { clearParkedAgyTools, pendingAgyTools, resumeAgyTools } from "./parked-tools";
import { wireModelId } from "../acp-core/framing";
import { UnsupportedAcpMedia } from "./acp";
import {
  AGY_INSTALL_HINT,
  MAX_AGY_VERSION_OUTPUT_LENGTH,
  probeAgyVersion,
  readAgyExecutable,
  resolveAgyBinary,
  type AgyExecutable,
  type AgyVersionProbe,
} from "./binary";
import { AGY_FORCED_TOOL_CHOICE_MESSAGE, AgyToolCatalogError, stageClientTools } from "./client-tools";
import { linuxDescendantObserver } from "./descendants";
import { agyAcpProbeEnv } from "./env";
import {
  AGY_ACCOUNT_HINT,
  AGY_ACP_ARGS,
  AGY_ACP_IDENTITY_URL,
  agyChangedLogin,
  agyFailure,
  agyInvalidRequest,
  agyPoolUnavailable,
  emitAgyVersionFailure,
} from "./errors";
import { retryAgyPrompt, runAcrossAccounts } from "./failover";
import { createAcpImageWorkBudget, fitAcpImages } from "../acp-core/images";
import { configuredReasoningEfforts, isNewReasoningLevel } from "../../reasoning-effort";
import { effortLabels } from "./options";
import { agyAcpPolicyRefusal } from "./policy";
import {
  agyPoolAuthority,
  agyPoolLogin,
  chooseAgyAccount,
  noteAgyAccountServed,
  noteAgyQuotaRefusal,
  noteAgySignedOut,
  poolProvider,
  type AgyPoolContext,
} from "./pool";
import {
  AgyAcpCleanupError,
  AgyAcpTreeCleanupError,
  agySpawnCreatedNoProcess,
  createTurnWorkspace,
  defaultAgyAcpSpawn,
  reapProcessTree,
  type AgyAcpChild,
  type AgyAcpSpawn,
  type TurnWorkspace,
} from "./process";
import { selectionRevision } from "./profiles";
import {
  agyDescendants,
  clearKeptSessionsForTests as clearIdleSessions,
  conversationAccount,
  keepSessionForTests,
  takeKeptSession,
  toolsKeyOf,
  waitingForTools,
  type AccountAttempt,
  type PromptCount,
} from "./session-store";
import { trackAgyChild } from "./shutdown";
import { toolContinuation } from "./tool-wait";
import { clientTranscriptTokens, floorTranscriptUsage } from "./transcript-usage";
import { continueAgyChild, driveAgyTurn } from "./turn-driver";

export function clearKeptSessionsForTests(): void {
  clearParkedAgyTools();
  clearIdleSessions();
}

export {
  AGY_ACP_ARGS,
  keepSessionForTests,
  takeKeptSession,
};

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

export interface AgyAcpDeps {
  spawn?: AgyAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  createWorkspace?: () => Promise<TurnWorkspace>;
  fitImages?: typeof fitAcpImages;
  clientVersion?: string;
  turnTimeoutMs?: number;
  reap?: (child: AgyAcpChild) => Promise<void>;
  /** Where the turn's accounts and their usage come from. */
  pool?: Omit<AgyPoolContext, "provider">;
}

interface AgyRuntime {
  provider: OcxProviderConfig;
  deps: AgyAcpDeps;
  observeLinux?: Awaited<ReturnType<typeof linuxDescendantObserver>>;
  spawnChild: AgyAcpSpawn;
  resolveBinary: () => string | undefined;
  makeWorkspace: () => Promise<TurnWorkspace>;
  reap: (child: AgyAcpChild, immediate?: boolean) => Promise<void>;
  cleanup: (workspace: TurnWorkspace, child?: AgyAcpChild) => Promise<void>;
  probeVersion: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  fitImages: typeof fitAcpImages;
  turnTimeoutMs: number;
}

/** Run `agy --version` with no shell, a scoped env, a private cwd, bounded output, and a timeout. */
async function runAgyVersion(
  binary: string,
  makeWorkspace: () => Promise<TurnWorkspace>,
  spawnChild: AgyAcpSpawn,
  cleanup: (workspace: TurnWorkspace, child?: AgyAcpChild) => Promise<void>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let workspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let version: string | undefined;
  try {
    workspace = await makeWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) {
      throw new Error("Version probe cancelled before spawn");
    }
    const probe = spawnChild(executable.path, ["--version"], { cwd: workspace.dir, env: agyAcpProbeEnv(workspace) });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => { spawnFailed = agySpawnCreatedNoProcess(probe, error); finish(); });
      probe.once("close", finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) { out = undefined; return; }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
      });
      stderr.on("data", () => { /* drain stderr */ });
      stdin.on("error", () => { /* broken pipe handled via close */ });
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch { /* probe failed */ }
  if (workspace) {
    try { await cleanup(workspace, spawnFailed ? undefined : child); } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
      if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") return undefined;
    } finally {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    }
  }
  return signal?.aborted ? undefined : version;
}

function turnRuntimeOptions(rt: AgyRuntime) {
  return {
    provider: rt.provider, profilesDir: rt.deps.pool?.profiles,
    clientVersion: rt.deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
    turnTimeoutMs: rt.turnTimeoutMs, fitImages: rt.fitImages, observeLinux: rt.observeLinux,
    spawnChild: rt.spawnChild, reap: rt.reap, cleanup: rt.cleanup,
  };
}

function verifiedAgyVersion(
  incoming: IncomingMeta,
  refreshed: AgyVersionProbe,
  binary: string,
  executable: AgyExecutable,
): string | undefined {
  if (incoming.abortSignal?.aborted || !refreshed.ok || readAgyExecutable(binary)?.identity !== executable.identity) return;
  return refreshed.version;
}

function reportRefreshFailure(incoming: IncomingMeta, refreshed: AgyVersionProbe, emit: (event: AdapterEvent) => void) {
  if (incoming.abortSignal?.aborted) return;
  if (!refreshed.ok) emitAgyVersionFailure(refreshed, emit);
  else emit(agyFailure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
}

async function claimAgySession(parsed: OcxParsedRequest, requested: string, toolsKey: string, executableIdentity: string) {
  const kept = takeKeptSession(parsed, requested);
  if (!kept) return;
  try {
    await kept.reaping;
    if (kept.live && (kept.live.toolsKey !== toolsKey || kept.live.executableIdentity !== executableIdentity
      || (kept.live.toolBridge && featureDisabled("parked-mcp")))) {
      await kept.live.release();
      kept.live = undefined;
      kept.liveTail = undefined;
    }
    return kept;
  } catch { return undefined; }
}

/** One attempt at the turn on one account. */
async function runAgyOnAccount(
  rt: AgyRuntime,
  turn: AccountAttempt & {
    recovery: AttemptRecoveryKind | undefined;
    sent: PromptCount;
    binary: string;
    initial: AgyExecutable;
    version: string;
    parsed: OcxParsedRequest;
    incoming: IncomingMeta;
    requested: string;
    thoughtWanted: readonly string[] | undefined;
    emit: (event: AdapterEvent) => void;
  },
): Promise<void> {
  const { account, recovery, sent, binary, initial, parsed, incoming, requested, thoughtWanted, emit } = turn;
  let { version } = turn;
  const toolsKey = toolsKeyOf(parsed);
  const guard = createAcpAccountSwitchGuard({ emit });
  const publish = guard.begin(account);
  const imageWorkBudget = createAcpImageWorkBudget();
  const attempt = {
    ...turnRuntimeOptions(rt), account, toolOwner: turn.toolOwner, sameLogin: turn.sameLogin, recovery, sent,
    parsed, incoming, requested, thoughtWanted, toolsKey, guard, imageWorkBudget, emit: publish,
  };
  try {
    const pending = pendingAgyTools(parsed);
    if (pending && await resumeAgyTools({ ...attempt, version, binary, executableIdentity: initial.identity }, pending, continueAgyChild)) return;
  } catch (error) {
    if (!(error instanceof AgyAcpCleanupError)) throw error;
    return emit({ type: "error", status: 502, errorType: "upstream_error", code: "agy_acp_protocol", message: error.message });
  }
  if (incoming.abortSignal?.aborted) return;
  const kept = await claimAgySession(parsed, requested, toolsKey, initial.identity);
  let workspace: TurnWorkspace;
  try { workspace = kept?.workspace ?? await rt.makeWorkspace(); } catch {
    emit(agyFailure("agy_acp_unavailable", "no private workspace could be created outside the OpenCodex home"));
    return;
  }

  try {
    let tools: Awaited<ReturnType<typeof stageClientTools>>;
    try {
      const toolDir = kept && parsed.context.tools?.length ? await mkdtemp(join(workspace.tmp, "turn-")) : workspace.tmp;
      tools = await stageClientTools(parsed, toolDir);
    } catch (error) {
      if (kept?.live) await kept.live.release();
      await rt.cleanup(workspace);
      emit(agyInvalidRequest("agy_acp_tool_catalog", error instanceof AgyToolCatalogError ? error.message : "The client tool catalog could not be prepared."));
      return;
    }
    let prompt: OcxParsedRequest | undefined;
    let promptDelta: OcxParsedRequest | undefined;
    try {
      if (kept) promptDelta = await rt.fitImages(kept.delta, incoming.abortSignal, { workBudget: imageWorkBudget });
      else prompt = await rt.fitImages(parsed, incoming.abortSignal, { workBudget: imageWorkBudget });
    } catch (error) {
      if (kept?.live) await kept.live.release();
      await rt.cleanup(workspace);
      if (!incoming.abortSignal?.aborted) {
        emit(agyInvalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
      }
      return;
    }
    const executable = readAgyExecutable(binary);
    if (incoming.abortSignal?.aborted || !executable) {
      if (kept?.live) await kept.live.release();
      await rt.cleanup(workspace);
      if (!incoming.abortSignal?.aborted) emit(agyFailure("agy_acp_unavailable", AGY_INSTALL_HINT));
      return;
    }
    if (executable.identity !== initial.identity) {
      if (kept?.live) {
        await kept.live.release();
        kept.live = undefined;
        kept.liveTail = undefined;
      }
      const refreshed = await rt.probeVersion(executable.path, incoming.abortSignal);
      const nextVersion = verifiedAgyVersion(incoming, refreshed, binary, executable);
      if (nextVersion === undefined) {
        await rt.cleanup(workspace);
        reportRefreshFailure(incoming, refreshed, emit);
        return;
      }
      version = nextVersion;
    }
    const resumeFrom = kept && promptDelta ? { ...kept, delta: promptDelta } : kept;
    await driveAgyTurn({
      ...attempt, version, binary: executable.path, executableIdentity: executable.identity, tools, workspace, prompt, resumeFrom,
    });
  } catch (error) {
    if (!(error instanceof AgyAcpCleanupError)) throw error;
    emit({ type: "error", status: 502, errorType: "upstream_error", code: "agy_acp_protocol", message: error.message });
  }
}

function validateAgyTurnRequest(
  provider: OcxProviderConfig,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): {
  parsed: OcxParsedRequest;
  requested: string;
  thoughtWanted: readonly string[] | undefined;
  held: ReturnType<typeof waitingForTools>;
} | undefined {
  const refusal = agyAcpPolicyRefusal({
    headers: incoming.headers, body: parsed._rawBody, comboAttempt: incoming.comboAttempt,
    internalDecisionCall: incoming.internalDecisionCall, subagentFallback: incoming.subagentFallback,
    inboundTransport: incoming.inboundTransport, unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn,
  }, provider);
  if (refusal) { debugProviderDiagnostic("agy-acp", "failure", { code: refusal.code }); emit({ type: "error", ...refusal }); return undefined; }
  if (incoming.abortSignal?.aborted) return undefined;

  const requested = wireModelId(parsed.modelId);
  if (!/^(?:gemini|claude)[-.]/i.test(requested)) {
    emit(agyInvalidRequest("agy_acp_model_not_gemini", "The Antigravity CLI (ACP) provider serves Gemini and Claude models only."));
    return undefined;
  }
  const effort = parsed.options.reasoning;
  const allowNewLevel = effort !== undefined && isNewReasoningLevel(effort)
    && (configuredReasoningEfforts(provider, parsed.modelId)?.includes(effort) === true
      || configuredReasoningEfforts(provider, requested)?.includes(effort) === true);
  const thoughtWanted = effort && effort !== "none" ? effortLabels(effort, allowNewLevel) : undefined;
  if (effort && effort !== "none" && !thoughtWanted) {
    emit(agyInvalidRequest("agy_acp_effort_not_offered", "This reasoning effort has no Antigravity CLI thinking level."));
    return undefined;
  }
  if (requiresToolCall(parsed.options.toolChoice)) {
    emit(agyInvalidRequest("agy_acp_tool_catalog", AGY_FORCED_TOOL_CHOICE_MESSAGE));
    return undefined;
  }
  const held = waitingForTools(parsed, requested);
  if (held?.toolWait) {
    const complete = toolContinuation(parsed, held.toolWait.ids);
    if (!complete) {
      emit(agyInvalidRequest("agy_acp_tool_catalog", "Send each outstanding tool result with the complete call batch."));
      return undefined;
    }
    parsed = complete;
  }
  return { parsed, requested, thoughtWanted, held };
}

async function runAgyTurn(
  rt: AgyRuntime,
  rawParsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emitToClient: (event: AdapterEvent) => void,
): Promise<void> {
  const emit = floorTranscriptUsage(event => {
    if (event.type === "error") markProxyError(event, undefined, event.code);
    emitToClient(event);
  }, () => clientTranscriptTokens(rawParsed, rt.provider));
  const validated = validateAgyTurnRequest(rt.provider, rawParsed, incoming, emit);
  if (!validated) return;
  const { parsed, requested, thoughtWanted, held } = validated;

  const binary = rt.resolveBinary();
  if (!binary) { emit(agyFailure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
  if (!rt.deps.spawn && process.platform === "linux") rt.observeLinux ??= await linuxDescendantObserver();
  const initial = readAgyExecutable(binary);
  if (!initial) { emit(agyFailure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
  const version = await rt.probeVersion(initial.path, incoming.abortSignal);
  if (incoming.abortSignal?.aborted) return;
  if (!version.ok) { emitAgyVersionFailure(version, emit); return; }

  const pool: AgyPoolContext = { provider: poolProvider(rt.provider), ...rt.deps.pool };
  let unusable = false;
  const owners = new Map<string, AccountAttempt["toolOwner"]>();
  const choose = (tried: readonly string[]) => {
    try {
      const waiting = !tried.length && held?.toolWait?.login && waitingForTools(parsed, requested) === held
        ? { account: held.account, login: held.toolWait.login, selection: held.toolWait.selection } : undefined;
      const selection = selectionRevision(pool.configDir);
      const choice = chooseAgyAccount(pool, {
        model: requested, tried, held: waiting ?? pendingAgyTools(parsed), conversation: () => conversationAccount(parsed, requested, pool, selection),
      });
      if (choice.ok) {
        const authority = agyPoolAuthority(pool, choice.id);
        const login = agyPoolLogin(pool, choice.id);
        if (authority && (login || choice.id === "default")) owners.set(choice.id, { authority, login, selection });
      }
      return choice;
    } catch {
      unusable = true;
      return { ok: false, reason: "none" } as const;
    }
  };
  const record = (account: string, apply: (authority: string) => void) => {
    const owner = owners.get(account);
    if (owner) apply(owner.authority);
  };
  const sent = { count: 0 };
  let startupRetried = false;
  await runAcrossAccounts({
    emit, signal: incoming.abortSignal, choose,
    attempt: async (account, recovery, emitAttempt) => {
      const toolOwner = owners.get(account);
      if (!toolOwner) return emitAttempt({ ...agyFailure("agy_acp_unavailable", AGY_ACCOUNT_HINT), retryable: false });
      const current = () => toolOwner.authority === agyPoolAuthority(pool, account)
        && toolOwner.login === agyPoolLogin(pool, account);
      return retryAgyPrompt((publish, retry) => runAgyOnAccount(rt, {
        account, toolOwner, sameLogin: current, recovery: retry ?? recovery, sent, binary, initial,
        version: version.version, parsed, incoming, requested, thoughtWanted, emit: publish,
      }), emitAttempt, {
        signal: incoming.abortSignal,
        startup: () => {
          if (startupRetried || sent.count || !toolOwner.login || !current() || incoming.abortSignal?.aborted
            || incoming.sendBudget?.remainingBaseSends(1) === 0) return false;
          startupRetried = true;
          return true;
        },
        allowed: () => Boolean(incoming.sendBudget) && !incoming.abortSignal?.aborted,
        canStart: () => incoming.sendBudget?.remainingBaseSends(1) !== 0,
        loginRefusal: () => (toolOwner.login && current() ? undefined : agyChangedLogin()),
      });
    },
    refused: (account, resetAt) => record(account, authority => noteAgyQuotaRefusal(pool, account, requested, resetAt, Date.now(), authority)),
    signedOut: account => record(account, authority => noteAgySignedOut(pool, account, requested, Date.now(), authority)),
    served: account => record(account, authority => noteAgyAccountServed(pool, account, requested, authority)),
    unavailable: r => (unusable ? agyFailure("agy_acp_unavailable", AGY_ACCOUNT_HINT) : agyPoolUnavailable(r)),
    withheld: () => incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" }),
  });
}

export function createAgyAcpAdapter(provider: OcxProviderConfig, deps: AgyAcpDeps = {}): ProviderAdapter {
  const tracked = new WeakMap<AgyAcpChild, () => void>();
  const spawnChild: AgyAcpSpawn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultAgyAcpSpawn)(binary, args, options);
    if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackAgyChild(child));
    return child;
  };
  const makeWorkspace = deps.createWorkspace ?? (() => createTurnWorkspace(getConfigDir()));
  const reap = async (child: AgyAcpChild, immediate = false): Promise<void> => {
    const group = () => (deps.reap ? deps.reap(child) : reapProcessTree(child, { graceMs: immediate ? 0 : KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS }));
    const observe = agyDescendants.get(child);
    await (observe ? observe(group) : group());
    tracked.get(child)?.();
    tracked.delete(child);
  };
  const cleanup = async (workspace: TurnWorkspace, child?: AgyAcpChild): Promise<void> => {
    if (child) await reap(child);
    await workspace.remove();
  };
  const rt: AgyRuntime = {
    provider, deps, spawnChild, makeWorkspace, reap, cleanup,
    resolveBinary: deps.resolveBinary ?? (() => resolveAgyBinary()),
    probeVersion: deps.probeVersion ?? ((binary, signal) =>
      probeAgyVersion(binary, target => runAgyVersion(target, makeWorkspace, spawnChild, cleanup, signal))),
    fitImages: deps.fitImages ?? fitAcpImages,
    turnTimeoutMs: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
  };

  return {
    name: "agy-acp",
    reportsPhysicalSends: true,
    buildRequest: () => ({ url: provider.baseUrl || AGY_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" }),
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield markProxyError(agyFailure("agy_acp_protocol", "runTurn only"), undefined, "agy_acp_protocol");
    },
    runTurn: (parsed, incoming, emit) => runAgyTurn(rt, parsed, incoming, emit),
  };
}
