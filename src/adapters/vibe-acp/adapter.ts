/**
 * Mistral Vibe over the Agent Client Protocol (`vibe-acp`), separate from the Mistral API provider.
 * Multi-profile isolation (`VIBE_HOME` + `VIBE_TOKEN_STORE=file` + `VIBE_TEST_DISABLE_KEYRING=1` +
 * isolated XDG dirs inside private `0o700` profile dirs) with D12 zero-output same-turn 429 failover.
 */
import { getConfigDir } from "../../config/paths";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { markProxyError } from "../../lib/client-error-body";
import { requiresToolCall, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { selectPoolAccount, type AccountPoolStrategy } from "../../providers/account-pool/selector";
import { VIBE_ACP_IDENTITY_URL, vibeAcpFailure } from "./acp";
import { VIBE_ACP_INSTALL_HINT, readVibeAcpExecutable, resolveVibeAcpBinary } from "./binary";
import { vibeAcpPolicyRefusal } from "./policy";
import {
  DEFAULT_VIBE_MAX_FAILOVERS,
  buildVibePoolAccounts,
  getVibePoolCursors,
  hasPendingToolResultWait,
  isVibeD12FailoverAllowed,
  isVibeProfileNeedsLogin,
  listEligibleVibePoolProfiles,
  recordVibeProfile429,
  vibeSelectedProfile,
} from "./pool";
import {
  VibeProfileError,
  isCurrentVibeProfile,
  launchForVibeProfile,
  listVibeProfileNames,
  vibeProfileRoot,
  type VibeProfileLaunchSpec,
} from "./profiles";
import {
  createVibeTurnWorkspace,
  defaultVibeAcpSpawn,
  reapVibeProcessTree,
  type VibeAcpChild,
  type VibeAcpSpawn,
  type VibeTurnWorkspace,
} from "./process";
import { readVibeAcpSettings } from "./settings";
import { driveVibeTurnAttempt, type VibeAttemptResult } from "./turn-driver";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

export interface VibeAcpDeps {
  spawn?: VibeAcpSpawn;
  resolveBinary?: () => string | undefined;
  createWorkspace?: () => Promise<VibeTurnWorkspace>;
  reap?: (child: VibeAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  turnTimeoutMs?: number;
  local?: boolean;
  restrictToLocalInteractive?: boolean;
  configDir?: string;
  profileRoot?: string;
  poolStrategy?: AccountPoolStrategy;
  pinnedProfile?: string;
  maxFailovers?: number;
  now?: () => number;
}

interface VibeRuntime {
  provider: OcxProviderConfig;
  deps: VibeAcpDeps;
  spawnChild: VibeAcpSpawn;
  resolveBinary: () => string | undefined;
  resolveConfigDir: () => string;
  makeWorkspace: () => Promise<VibeTurnWorkspace>;
  reap: (child: VibeAcpChild) => Promise<void>;
  turnTimeoutMs: number;
  nowFn: () => number;
}

interface VibePoolPlan {
  configDir: string;
  profileRoot: string;
  strategy: AccountPoolStrategy;
  manualSelection: number;
  maxFailovers: number;
  pendingToolResult: boolean;
  initialId: string;
  selectBackup: (primary: string, tried: readonly string[]) => string | undefined;
}

function buildVibePoolPlan(
  rt: VibeRuntime,
  configDir: string,
  parsed: OcxParsedRequest,
  emit: (event: AdapterEvent) => void,
): VibePoolPlan | undefined {
  const profileRoot = rt.deps.profileRoot ?? vibeProfileRoot();
  const settings = readVibeAcpSettings(configDir);
  const strategy = rt.deps.poolStrategy ?? settings.poolStrategy;
  const now = rt.nowFn();
  const allProfileNames = listVibeProfileNames(profileRoot);
  const { poolProfiles } = listEligibleVibePoolProfiles({ profileRoot, configDir, now });
  const cursors = getVibePoolCursors(configDir);
  const selectedName = vibeSelectedProfile(configDir, settings);

  let pinnedAccountId: string | undefined;
  let availableNames: string[];
  if (strategy === "pinned") {
    pinnedAccountId = rt.deps.pinnedProfile ?? settings.pinnedProfile ?? selectedName;
    if (!allProfileNames.includes(pinnedAccountId)) {
      emit(vibeAcpFailure("vibe_acp_unavailable", "pinned profile is unavailable"));
      return undefined;
    }
    availableNames = [pinnedAccountId];
  } else {
    const poolNamesSet = new Set<string>(poolProfiles);
    if (
      strategy === "sticky-cache"
      && selectedName !== "default"
      && allProfileNames.includes(selectedName)
      && !poolNamesSet.has(selectedName)
      && (!cursors.stickyAccountId || cursors.stickyAccountId === selectedName)
      && !isVibeProfileNeedsLogin(selectedName, now, configDir)
    ) {
      poolNamesSet.add(selectedName);
    }
    availableNames = [...poolNamesSet];
  }

  const stickyAccountId = cursors.stickyAccountId && availableNames.includes(cursors.stickyAccountId)
    ? cursors.stickyAccountId
    : (availableNames.includes(selectedName) ? selectedName : "default");
  const maxFailovers = rt.deps.maxFailovers ?? DEFAULT_VIBE_MAX_FAILOVERS;
  const select = (names: string[], at: number, attempts: readonly string[]) => selectPoolAccount({
    strategy, now: at, accounts: buildVibePoolAccounts(names, configDir, at),
    current: pinnedAccountId ?? stickyAccountId, previous: cursors.lastAccountId, tried: [...attempts],
  });
  const pendingToolResult = hasPendingToolResultWait(parsed);
  const initial = select(availableNames, now, []);
  if (!initial.ok) {
    emit(vibeAcpFailure(initial.reason === "needs_login" ? "vibe_acp_auth_required" : "vibe_acp_allowance_exhausted"));
    return undefined;
  }

  const selectBackup = (primary: string, tried: readonly string[]): string | undefined => {
    if (strategy === "pinned" || pendingToolResult || tried.length >= maxFailovers) return undefined;
    const at = rt.nowFn();
    const { poolProfiles: currentProfiles } = listEligibleVibePoolProfiles({ profileRoot, configDir, now: at });
    if (!currentProfiles.includes(primary)) currentProfiles.push(primary);
    const next = select(currentProfiles, at, [...tried, primary]);
    return next.ok ? next.id : undefined;
  };

  return {
    configDir, profileRoot, strategy, manualSelection: cursors.manualSelection,
    maxFailovers, pendingToolResult, initialId: initial.id, selectBackup,
  };
}

function reserveFailoverBackupPermit(
  incoming: IncomingMeta,
  nextAccountId: string,
  earlyReserved: { accountId: string; permit?: SingleUseDispatchPermit } | undefined,
  releaseEarly: () => void,
): { ok: true; permit?: SingleUseDispatchPermit } | { ok: false } {
  if (earlyReserved && earlyReserved.accountId === nextAccountId) {
    return { ok: true, permit: earlyReserved.permit };
  }
  releaseEarly();
  if (!incoming.sendBudget) return { ok: true };
  const budgetDecision = incoming.sendBudget.reserveDispatch({
    sendClass: "account-failover",
    targetKey: `${VIBE_ACP_IDENTITY_URL}#${nextAccountId}`,
    replaySafe: true,
  });
  if (!budgetDecision.allowed) {
    incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
    return { ok: false };
  }
  return { ok: true, permit: budgetDecision.permit };
}

function createEarlyFailoverReserver(
  plan: VibePoolPlan,
  launchSpec: VibeProfileLaunchSpec,
  profileName: string,
  tried: readonly string[],
  incoming: IncomingMeta,
) {
  let reserved: { accountId: string; permit?: SingleUseDispatchPermit } | undefined;
  const release = (): void => { reserved?.permit?.release(); reserved = undefined; };
  const tryReserve = (): boolean => {
    if (reserved) return true;
    if (!isCurrentVibeProfile(launchSpec)) return false;
    const nextCandidate = plan.selectBackup(profileName, tried);
    if (!nextCandidate) return false;
    if (!incoming.sendBudget) { reserved = { accountId: nextCandidate }; return true; }
    const decision = incoming.sendBudget.reserveDispatch({
      sendClass: "account-failover", targetKey: `${VIBE_ACP_IDENTITY_URL}#${nextCandidate}`, replaySafe: true,
    });
    if (!decision.allowed) return false;
    reserved = { accountId: nextCandidate, permit: decision.permit };
    return true;
  };
  const takeFor = (nextAccountId: string) => {
    const picked = reserveFailoverBackupPermit(incoming, nextAccountId, reserved, release);
    if (reserved?.accountId === nextAccountId) reserved = undefined;
    return picked;
  };
  return { release, tryReserve, takeFor };
}

async function executeVibeFailoverLoop(
  rt: VibeRuntime,
  plan: VibePoolPlan,
  executable: string,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<void> {
  const tried: string[] = [];
  let physicalSendOrdinal = 0;
  let preReservedFailoverPermit: SingleUseDispatchPermit | undefined;
  let profileName = plan.initialId;

  while (true) {
    let launchSpec: VibeProfileLaunchSpec;
    try {
      launchSpec = launchForVibeProfile(profileName, { root: plan.profileRoot, requireSignedIn: tried.length > 0 });
    } catch (error) {
      preReservedFailoverPermit?.release();
      if (error instanceof VibeProfileError) { emit(vibeAcpFailure("vibe_acp_unavailable", "selected profile is unavailable")); return; }
      throw error;
    }

    let workspace: VibeTurnWorkspace;
    try { workspace = await rt.makeWorkspace(); } catch {
      preReservedFailoverPermit?.release();
      if (!incoming.abortSignal?.aborted) emit(vibeAcpFailure("vibe_acp_unavailable", "no private workspace could be created"));
      return;
    }

    const early = createEarlyFailoverReserver(plan, launchSpec, profileName, tried, incoming);
    const attemptPermit = preReservedFailoverPermit;
    preReservedFailoverPermit = undefined;
    let attempt: VibeAttemptResult;
    try {
      attempt = await driveVibeTurnAttempt({
        provider: rt.provider, hostEnv: rt.deps.hostEnv ?? process.env,
        clientVersion: rt.deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
        turnTimeoutMs: rt.turnTimeoutMs, nowFn: rt.nowFn, customSpawn: Boolean(rt.deps.spawn),
        spawnChild: rt.spawnChild, reap: rt.reap, binary: executable, workspace, launchSpec,
        configDir: plan.configDir, parsed, incoming, emit, manualSelection: plan.manualSelection,
        isFailoverAttempt: tried.length > 0, preReservedPermit: attemptPermit,
        canEarlyFailoverOnRateLimit: early.tryReserve, nextPhysicalOrdinal: () => ++physicalSendOrdinal,
      });
    } catch (error) { early.release(); throw error; }

    if (attempt.error) { early.release(); throw attempt.error; }
    if (!isCurrentVibeProfile(launchSpec)) { early.release(); if (attempt.terminalEvent) emit(attempt.terminalEvent); return; }

    const canFailover = attempt.allowanceExhausted && attempt.cleanupConfirmed && !attempt.cancelled
      && isVibeD12FailoverAllowed({
        emittedOutput: attempt.emittedOutput, hasPendingToolResult: plan.pendingToolResult,
        sawPermissionRequest: attempt.sawPermissionRequest, sawToolActivity: attempt.sawToolActivity,
      });
    if (canFailover) {
      recordVibeProfile429(profileName, { now: rt.nowFn(), resetAtMs: attempt.resetAtMs, configDir: plan.configDir });
      const next = plan.selectBackup(profileName, tried);
      if (next && !incoming.abortSignal?.aborted) {
        const reserved = early.takeFor(next);
        if (!reserved.ok) { if (attempt.terminalEvent) emit(attempt.terminalEvent); return; }
        preReservedFailoverPermit = reserved.permit;
        tried.push(profileName);
        profileName = next;
        continue;
      }
      early.release();
      if (attempt.terminalEvent) emit(attempt.terminalEvent);
      return;
    }

    early.release();
    if (attempt.allowanceExhausted) {
      recordVibeProfile429(profileName, { now: rt.nowFn(), resetAtMs: attempt.resetAtMs, configDir: plan.configDir });
    }
    if (attempt.terminalEvent) emit(attempt.terminalEvent);
    return;
  }
}

async function runVibeTurn(
  rt: VibeRuntime,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<void> {
  if (incoming.abortSignal?.aborted) return;
  const configDir = rt.resolveConfigDir();
  const refusal = vibeAcpPolicyRefusal({
    headers: incoming.headers, body: parsed._rawBody, inboundTransport: incoming.inboundTransport,
    unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn, comboAttempt: incoming.comboAttempt,
    subagentFallback: incoming.subagentFallback, internalDecisionCall: incoming.internalDecisionCall,
    env: rt.deps.hostEnv, configDir,
    restrictToLocalInteractive: rt.deps.restrictToLocalInteractive ?? (rt.provider.restrictToLocalInteractive || undefined),
    ...(rt.deps.local !== undefined ? { local: rt.deps.local } : {}),
  });
  if (refusal) {
    emit(markProxyError<AdapterEvent>({ type: "error", ...refusal, retryable: false }, undefined, refusal.code));
    return;
  }
  if (requiresToolCall(parsed.options.toolChoice)) {
    emit(vibeAcpFailure("vibe_acp_tool_catalog", "Forced tool_choice is unsupported. Use auto or none."));
    return;
  }
  const binary = rt.resolveBinary();
  const executable = binary ? readVibeAcpExecutable(binary) : undefined;
  if (!executable) { emit(vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT)); return; }
  const plan = buildVibePoolPlan(rt, configDir, parsed, emit);
  if (!plan) return;
  await executeVibeFailoverLoop(rt, plan, executable, parsed, incoming, emit);
}

export function createVibeAcpAdapter(provider: OcxProviderConfig, deps: VibeAcpDeps = {}): ProviderAdapter {
  const resolveConfigDir = () => deps.configDir ?? getConfigDir();
  const rt: VibeRuntime = {
    provider,
    deps,
    spawnChild: deps.spawn ?? defaultVibeAcpSpawn,
    resolveBinary: deps.resolveBinary ?? (() => resolveVibeAcpBinary(deps.hostEnv ?? process.env)),
    resolveConfigDir,
    makeWorkspace: deps.createWorkspace ?? (() => createVibeTurnWorkspace(resolveConfigDir())),
    reap: child => (deps.reap ? deps.reap(child) : reapVibeProcessTree(child, KILL_GRACE_MS, REAP_TIMEOUT_MS)),
    turnTimeoutMs: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
    nowFn: deps.now ?? Date.now,
  };

  return {
    name: "vibe-acp",
    reportsPhysicalSends: true,
    buildRequest: () => ({ url: provider.baseUrl || VIBE_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" }),
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield vibeAcpFailure("vibe_acp_protocol", "runTurn only");
    },
    runTurn: (parsed, incoming, emit) => runVibeTurn(rt, parsed, incoming, emit),
  };
}
