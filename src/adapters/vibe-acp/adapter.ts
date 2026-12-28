/**
 * Mistral Vibe over the Agent Client Protocol (`vibe-acp`), separate from the Mistral API provider.
 *
 * - D7 Default-Open Delegation + Opt-Out (`restrictToLocalInteractive` + 3-state
 *   `OCX_VIBE_ACP_DELEGATION`), while keeping built-in tool, auto-approve, connector, and MCP
 *   server lockdown enforced via `VIBE_ACP_LOCKDOWN_ENV`, empty `clientCapabilities`, empty
 *   `mcpServers`, and unconditional `session/request_permission` cancellation.
 * - Multi-profile isolation (`VIBE_HOME` + `VIBE_TOKEN_STORE=file` + `VIBE_TEST_DISABLE_KEYRING=1`
 *   + isolated XDG dirs inside private `0o700` profile dirs) with D18 optional labels (`account-2`,
 *   `account-3`, ...) and CLI-reported identity capture.
 * - Unified pool selection (`sticky-cache` default / `round-robin` / `least-used` / `pinned`) +
 *   strict D12 zero-output same-turn 429 failover (never switches mid-stream, after any tool
 *   activity, after a permission request, or during a pending `toolResult` wait, and never falls
 *   back to the Mistral API).
 */
import { getConfigDir } from "../../config/paths";
import { debugProviderDiagnostic } from "../../lib/debug";
import type { SingleUseDispatchPermit } from "../../lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  VIBE_RETRYING_NOTIFICATION_METHOD,
  buildVibePrompt,
  classifyVibeError,
  extractVibe429ResetAtMs,
  extractVibeIdentity,
  initializeFrame,
  isVibeToolActivityUpdate,
  methodNotFoundFrame,
  parseVibeRetryingNotification,
  permissionCancelledFrame,
  sessionCancelFrame,
  sessionNewFrame,
  sessionPromptFrame,
  sessionUpdateEvent,
  type ClassifiedFrame,
  type JsonRpcId,
} from "./acp";
import { VIBE_ACP_INSTALL_HINT, readVibeAcpExecutable, resolveVibeAcpBinary } from "./binary";
import { InvalidProviderEgressError, vibeAcpEnv } from "./env";
import { vibeAcpPolicyRefusal } from "./policy";
import {
  DEFAULT_VIBE_MAX_FAILOVERS,
  buildVibePoolAccounts,
  getVibePoolCursors,
  hasPendingToolResultWait,
  isVibeD12FailoverAllowed,
  isVibeProfileNeedsLogin,
  listEligibleVibePoolProfiles,
  noteVibePoolSelection,
  vibeSelectedProfile,
  recordVibeProfile429,
  recordVibeProfileAuthRequired,
  recordVibeProfileSuccess,
} from "./pool";
import {
  VibeProfileError,
  isCurrentVibeProfile,
  launchForVibeProfile,
  listVibeProfileNames,
  recordVibeProfileIdentity,
  vibeProfileRoot,
  type VibeProfileLaunchSpec,
} from "./profiles";
import {
  createVibeTurnWorkspace,
  defaultVibeAcpSpawn,
  ensureVibeExitHook,
  reapVibeProcessTree,
  trackVibeAcpChild,
  vibeProcessRegistry,
  type VibeAcpChild,
  type VibeAcpSpawn,
  type VibeTurnWorkspace,
} from "./process";
import { selectPoolAccount, type AccountPoolStrategy } from "../../providers/account-pool/selector";
import { readVibeAcpSettings } from "./settings";

/** Identity URL only: the transport is stdio and this URL is never fetched. */
export const VIBE_ACP_IDENTITY_URL = "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 2_000;
const CANCEL_SETTLE_MS = 3_000;
const REAP_TIMEOUT_MS = 5_000;
const MAX_STDERR_BYTES = 64 * 1024;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;
export type VibeAcpFailureCode =
  | "vibe_acp_unavailable" | "vibe_acp_auth_required" | "vibe_acp_allowance_exhausted"
  | "vibe_acp_protocol" | "vibe_acp_refused" | "vibe_acp_turn_limit" | "vibe_acp_timeout" | "vibe_acp_invalid_proxy";

const MESSAGES: Record<VibeAcpFailureCode, string> = {
  vibe_acp_unavailable: "Mistral Vibe (vibe-acp) could not be started.",
  vibe_acp_auth_required: "Mistral Vibe is not signed in. Run `vibe` on the proxy host to sign in, then retry.",
  vibe_acp_allowance_exhausted: "Mistral Vibe reported that its usage allowance is exhausted. OpenCodex does not retry this turn with a Mistral API key; select the Mistral API provider for a separate conversation if you want API billing.",
  vibe_acp_protocol: "Mistral Vibe (ACP) ended the turn without a valid ACP answer.",
  vibe_acp_refused: "Mistral Vibe declined to answer this turn.",
  vibe_acp_turn_limit: "Mistral Vibe stopped at its turn request limit before finishing.",
  vibe_acp_timeout: "Mistral Vibe did not finish the turn in time.",
  vibe_acp_invalid_proxy: "The Mistral Vibe (ACP) provider proxy configuration is invalid.",
};

export function vibeAcpFailure(code: VibeAcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("vibe-acp", "failure", { code });
  const message = detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code];
  if (code === "vibe_acp_auth_required") return { type: "error", status: 401, errorType: "authentication_error", code, message, retryable: false };
  if (code === "vibe_acp_allowance_exhausted") return { type: "error", status: 429, errorType: "rate_limit_error", code, message, retryable: false };
  if (code === "vibe_acp_refused" || code === "vibe_acp_invalid_proxy") return { type: "error", status: 400, errorType: "invalid_request_error", code, message, retryable: false };
  const status = code === "vibe_acp_unavailable" ? 503 : 502;
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message, retryable: false };
}

export interface VibeAcpDeps {
  spawn?: VibeAcpSpawn;
  resolveBinary?: () => string | undefined;
  createWorkspace?: () => Promise<VibeTurnWorkspace>;
  reap?: (child: VibeAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  turnTimeoutMs?: number;
  /** Override the request-scope locality for tests. */
  local?: boolean;
  /** Override D7 `restrictToLocalInteractive` when `OCX_VIBE_ACP_DELEGATION` is unset. */
  restrictToLocalInteractive?: boolean;
  /** Override OpenCodex config dir for tests. */
  configDir?: string;
  /** Override named Vibe profile root dir for tests. */
  profileRoot?: string;
  /** Override pool strategy for tests. */
  poolStrategy?: AccountPoolStrategy;
  /** Override pinned profile for tests. */
  pinnedProfile?: string;
  /** Override max same-turn 429 failovers for tests. */
  maxFailovers?: number;
  /** Override clock for deterministic pool tests. */
  now?: () => number;
}

interface AttemptResult {
  terminalEvent?: AdapterEvent;
  error?: unknown;
  emittedOutput: boolean;
  sawPermissionRequest: boolean;
  sawToolActivity: boolean;
  allowanceExhausted: boolean;
  cleanupConfirmed: boolean;
  resetAtMs?: number;
  cancelled: boolean;
}

export function createVibeAcpAdapter(provider: OcxProviderConfig, deps: VibeAcpDeps = {}): ProviderAdapter {
  const spawnChild = deps.spawn ?? defaultVibeAcpSpawn;
  const resolveBinary = deps.resolveBinary ?? (() => resolveVibeAcpBinary(deps.hostEnv ?? process.env));
  const resolveConfigDir = () => deps.configDir ?? getConfigDir();
  const makeWorkspace = deps.createWorkspace ?? (() => createVibeTurnWorkspace(resolveConfigDir()));
  const reap = (child: VibeAcpChild): Promise<void> => deps.reap ? deps.reap(child) : reapVibeProcessTree(child, KILL_GRACE_MS, REAP_TIMEOUT_MS);
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;
  const nowFn = deps.now ?? Date.now;

  return {
    name: "vibe-acp",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || VIBE_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield vibeAcpFailure("vibe_acp_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;
      const configDir = resolveConfigDir();
      const refusal = vibeAcpPolicyRefusal({
        headers: incoming.headers,
        body: parsed._rawBody,
        inboundTransport: incoming.inboundTransport,
        unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn,
        comboAttempt: incoming.comboAttempt,
        subagentFallback: incoming.subagentFallback,
        internalDecisionCall: incoming.internalDecisionCall,
        env: deps.hostEnv,
        configDir,
        restrictToLocalInteractive: deps.restrictToLocalInteractive ?? (provider.restrictToLocalInteractive || undefined),
        ...(deps.local !== undefined ? { local: deps.local } : {}),
      });
      if (refusal) {
        emit({ type: "error", status: refusal.status, errorType: refusal.errorType, code: refusal.code, message: refusal.message, retryable: false });
        return;
      }
      const binary = resolveBinary();
      const executable = binary ? readVibeAcpExecutable(binary) : undefined;
      if (!executable) {
        emit(vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT));
        return;
      }

      const profileRoot = deps.profileRoot ?? vibeProfileRoot();
      const settings = readVibeAcpSettings(configDir);
      const strategy = deps.poolStrategy ?? settings.poolStrategy;
      const now = nowFn();
      const allProfileNames = listVibeProfileNames(profileRoot);
      const { poolProfiles } = listEligibleVibePoolProfiles({ profileRoot, configDir, now });
      const cursors = getVibePoolCursors(configDir);
      const selectedName = vibeSelectedProfile(configDir, settings);

      // Pinned strategy fails closed when the pinned profile is missing/removed; never silently
      // falls back to `"default"` or another account.
      let pinnedAccountId: string | undefined;
      let availableNames: string[];
      if (strategy === "pinned") {
        pinnedAccountId = deps.pinnedProfile ?? settings.pinnedProfile ?? selectedName;
        if (!allProfileNames.includes(pinnedAccountId)) {
          emit(vibeAcpFailure("vibe_acp_unavailable", "pinned profile is unavailable"));
          return;
        }
        availableNames = [pinnedAccountId];
      } else {
        // Automatic pool rotation includes `"default"` plus signed-in named profiles only.
        // A signed-out named profile is admitted ONLY for a direct sticky selection (never for
        // `round-robin`, `least-used`, or automatic 429 failover).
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

      const maxFailovers = deps.maxFailovers ?? DEFAULT_VIBE_MAX_FAILOVERS;
      const tried: string[] = [];
      const select = (names: string[], at: number, attempts: string[]) => selectPoolAccount({
        strategy, now: at, accounts: buildVibePoolAccounts(names, configDir, at),
        current: pinnedAccountId ?? stickyAccountId, previous: cursors.lastAccountId, tried: attempts,
      });
      const pendingToolResult = hasPendingToolResultWait(parsed);
      const initial = select(availableNames, now, tried);
      if (!initial.ok) {
        emit(vibeAcpFailure(initial.reason === "needs_login" ? "vibe_acp_auth_required" : "vibe_acp_allowance_exhausted"));
        return;
      }

      // Both the cancellation preview and the post-cleanup decision need live health.
      // Include the primary in tried even if it was an explicit unsigned selection.
      const backup = (primary: string) => {
        if (strategy === "pinned" || pendingToolResult || tried.length >= maxFailovers) return undefined;
        const at = nowFn();
        const { poolProfiles } = listEligibleVibePoolProfiles({ profileRoot, configDir, now: at });
        if (!poolProfiles.includes(primary)) poolProfiles.push(primary);
        const next = select(poolProfiles, at, [...tried, primary]);
        return next.ok ? next.id : undefined;
      };

      let physicalSendOrdinal = 0;
      let preReservedFailoverPermit: SingleUseDispatchPermit | undefined;
      let profileName = initial.id;
      while (true) {
        let launchSpec: VibeProfileLaunchSpec;
        try {
          launchSpec = launchForVibeProfile(profileName, { root: profileRoot, requireSignedIn: tried.length > 0 });
        } catch (error) {
          preReservedFailoverPermit?.release();
          preReservedFailoverPermit = undefined;
          if (error instanceof VibeProfileError) {
            emit(vibeAcpFailure("vibe_acp_unavailable", "selected profile is unavailable"));
            return;
          }
          throw error;
        }

        let workspace: VibeTurnWorkspace;
        try {
          workspace = await makeWorkspace();
        } catch {
          preReservedFailoverPermit?.release();
          preReservedFailoverPermit = undefined;
          if (!incoming.abortSignal?.aborted) emit(vibeAcpFailure("vibe_acp_unavailable", "no private workspace could be created"));
          return;
        }

        // Confirm BOTH a usable sibling profile AND an available `account-failover` sendBudget
        // slot BEFORE allowing early cancellation on `_session/retrying` `rate_limited`, so a
        // recoverable turn is never cancelled when no backup send can actually be dispatched.
        let earlyReservedFailover: { accountId: string; permit?: SingleUseDispatchPermit } | undefined;
        const releaseEarlyReservedFailover = (): void => {
          earlyReservedFailover?.permit?.release();
          earlyReservedFailover = undefined;
        };
        const tryReserveEarlyFailover = (): boolean => {
          if (earlyReservedFailover) return true;
          if (!isCurrentVibeProfile(launchSpec)) return false;
          const nextCandidate = backup(profileName);
          if (!nextCandidate) return false;
          if (incoming.sendBudget) {
            const targetKey = `${VIBE_ACP_IDENTITY_URL}#${nextCandidate}`;
            const budgetDecision = incoming.sendBudget.reserveDispatch({
              sendClass: "account-failover",
              targetKey,
              replaySafe: true,
            });
            if (!budgetDecision.allowed) return false;
            earlyReservedFailover = { accountId: nextCandidate, permit: budgetDecision.permit };
            return true;
          }
          earlyReservedFailover = { accountId: nextCandidate };
          return true;
        };

        const attemptPermit = preReservedFailoverPermit;
        preReservedFailoverPermit = undefined;

        let attempt: AttemptResult;
        try {
          attempt = await driveTurnAttempt({
            binary: executable,
            workspace,
            launchSpec,
            configDir,
            parsed,
            incoming,
            emit,
            manualSelection: cursors.manualSelection,
            isFailoverAttempt: tried.length > 0,
            preReservedPermit: attemptPermit,
            canEarlyFailoverOnRateLimit: tryReserveEarlyFailover,
            nextPhysicalOrdinal: () => ++physicalSendOrdinal,
          });
        } catch (error) {
          releaseEarlyReservedFailover();
          throw error;
        }

        if (attempt.error) {
          releaseEarlyReservedFailover();
          throw attempt.error;
        }

        if (!isCurrentVibeProfile(launchSpec)) {
          releaseEarlyReservedFailover();
          if (attempt.terminalEvent) emit(attempt.terminalEvent);
          return;
        }

        // D12 strict zero-output same-turn 429 failover check.
        if (
          attempt.allowanceExhausted
          && attempt.cleanupConfirmed
          && !attempt.cancelled
          && isVibeD12FailoverAllowed({
            emittedOutput: attempt.emittedOutput,
            hasPendingToolResult: pendingToolResult,
            sawPermissionRequest: attempt.sawPermissionRequest,
            sawToolActivity: attempt.sawToolActivity,
          })
        ) {
          recordVibeProfile429(profileName, { now: nowFn(), resetAtMs: attempt.resetAtMs, configDir });
          const next = backup(profileName);
          if (next && !incoming.abortSignal?.aborted) {
            if (earlyReservedFailover && earlyReservedFailover.accountId === next) {
              // Reuse the permit already reserved before cancelling `_session/retrying`.
              preReservedFailoverPermit = earlyReservedFailover.permit;
              earlyReservedFailover = undefined;
            } else {
              releaseEarlyReservedFailover();
              // Reserve account-failover sendBudget BEFORE spawning the backup profile so budget
              // refusal never launches an unnecessary child process.
              if (incoming.sendBudget) {
                const targetKey = `${VIBE_ACP_IDENTITY_URL}#${next}`;
                const budgetDecision = incoming.sendBudget.reserveDispatch({
                  sendClass: "account-failover",
                  targetKey,
                  replaySafe: true,
                });
                if (!budgetDecision.allowed) {
                  incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
                  if (attempt.terminalEvent) emit(attempt.terminalEvent);
                  return;
                }
                preReservedFailoverPermit = budgetDecision.permit;
              }
            }
            tried.push(profileName);
            profileName = next;
            continue;
          }
          releaseEarlyReservedFailover();
          if (attempt.terminalEvent) emit(attempt.terminalEvent);
          return;
        }

        releaseEarlyReservedFailover();

        if (attempt.allowanceExhausted) {
          recordVibeProfile429(profileName, {
            now: nowFn(),
            resetAtMs: attempt.resetAtMs,
            configDir,
          });
        }

        if (attempt.terminalEvent) emit(attempt.terminalEvent);
        return;
      }
    },
  };

  // Cleanup controls whether another profile can run. It must never replace an
  // already settled answer, startup error, rate limit, or cancellation.
  async function cleanupAttempt(workspace: VibeTurnWorkspace, child?: VibeAcpChild): Promise<boolean> {
    let confirmed = true;
    if (child?.pid !== undefined) {
      // Windows taskkill needs a live leader. An exited PID cannot prove tree cleanup
      // and may already have been reused. POSIX can still reap the process group.
      if (process.platform === "win32" && (child.exitCode != null || child.signalCode != null)) {
        confirmed = false;
      } else {
        try { await reap(child); } catch { confirmed = false; }
      }
    }
    try { await workspace.remove(); } catch { confirmed = false; }
    if (!confirmed) console.warn("Mistral Vibe (ACP) cleanup could not be confirmed.");
    return confirmed;
  }

  async function driveTurnAttempt(ctx: {
    binary: string;
    workspace: VibeTurnWorkspace;
    launchSpec: VibeProfileLaunchSpec;
    configDir: string;
    parsed: OcxParsedRequest;
    incoming: IncomingMeta;
    emit: (event: AdapterEvent) => void;
    manualSelection: number;
    isFailoverAttempt: boolean;
    preReservedPermit?: SingleUseDispatchPermit;
    canEarlyFailoverOnRateLimit: () => boolean;
    nextPhysicalOrdinal: () => number;
  }): Promise<AttemptResult> {
    const {
      binary,
      workspace,
      launchSpec,
      configDir,
      parsed,
      incoming,
      emit,
      isFailoverAttempt,
      preReservedPermit,
      canEarlyFailoverOnRateLimit,
      nextPhysicalOrdinal,
    } = ctx;
    let permitConsumedOrOwnedByDispatch = false;
    const releaseUnusedPreReserved = (): void => {
      if (preReservedPermit && !permitConsumedOrOwnedByDispatch) {
        permitConsumedOrOwnedByDispatch = true;
        preReservedPermit.release();
      }
    };

    let childEnv: Record<string, string>;
    try {
      childEnv = vibeAcpEnv(workspace, provider, deps.hostEnv ?? process.env, {
        profileDir: launchSpec.profileDir,
      });
    } catch (error) {
      releaseUnusedPreReserved();
      const cleanupConfirmed = await cleanupAttempt(workspace);
      if (!(error instanceof InvalidProviderEgressError)) throw error;
      return {
        cleanupConfirmed,
        terminalEvent: vibeAcpFailure("vibe_acp_invalid_proxy"),
        emittedOutput: false,
        sawPermissionRequest: false,
        sawToolActivity: false,
        allowanceExhausted: false,
        cancelled: false,
      };
    }
    // Workspace creation yielded. A named home can now belong to another login.
    const cancelled = incoming.abortSignal?.aborted === true;
    if (cancelled || !isCurrentVibeProfile(launchSpec)) {
      releaseUnusedPreReserved();
      return {
        cleanupConfirmed: await cleanupAttempt(workspace),
        terminalEvent: cancelled ? undefined : vibeAcpFailure("vibe_acp_unavailable", "selected profile changed"),
        emittedOutput: false,
        sawPermissionRequest: false,
        sawToolActivity: false,
        allowanceExhausted: false,
        cancelled,
      };
    }
    let child: VibeAcpChild;
    try {
      if (!deps.spawn) ensureVibeExitHook();
      child = spawnChild(binary, [], { cwd: workspace.dir, env: childEnv });
    } catch {
      releaseUnusedPreReserved();
      return {
        cleanupConfirmed: await cleanupAttempt(workspace),
        terminalEvent: vibeAcpFailure("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT),
        emittedOutput: false,
        sawPermissionRequest: false,
        sawToolActivity: false,
        allowanceExhausted: false,
        cancelled: false,
      };
    }
    // Absorb broken-pipe writes safely so a dying child never triggers an uncaught EPIPE error.
    child.stdin?.on("error", () => {});
    const releaseTracked = deps.spawn ? () => {} : trackVibeAcpChild(child, vibeProcessRegistry);

    type Pending = "initialize" | "session/new" | "prompt";
    const outstanding = new Map<JsonRpcId, Pending>();
    const decoder = new NdjsonLineDecoder({
      maxLineBytes: MAX_ACP_LINE_BYTES,
      maxTotalBytes: MAX_ACP_TOTAL_BYTES,
      allowLeadingBanners: false,
    });
    let nextId = 1;
    let sessionId: string | undefined;
    let settled = false;
    let cancelling = false;
    let emittedOutput = false;
    let sawPermissionRequest = false;
    let sawToolActivity = false;
    let allowanceExhausted = false;
    let resetAtMs: number | undefined;
    let stderrBytes = 0;
    let outcome: { event?: AdapterEvent; error?: unknown } | undefined;
    let resolveTurn!: () => void;
    const finished = new Promise<void>(resolve => { resolveTurn = resolve; });
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (result: { event?: AdapterEvent; error?: unknown }): void => {
      if (settled) return;
      settled = true;
      outcome = result;
      resolveTurn();
    };
    const fail = (code: VibeAcpFailureCode, detail?: string): void => finish({ event: vibeAcpFailure(code, detail) });
    const write = (frame: object): boolean => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
      try {
        stdin.write(`${JSON.stringify(frame)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    const request = (kind: Pending, build: (id: JsonRpcId) => object): void => {
      const id = nextId++;
      outstanding.set(id, kind);
      if (!write(build(id))) fail("vibe_acp_protocol", "request pipe closed");
    };

    const onAbort = (): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (sessionId) write(sessionCancelFrame(sessionId));
      timers.push(setTimeout(() => finish({}), CANCEL_SETTLE_MS));
      if (!sessionId) finish({});
    };

    const sendPrompt = (): void => {
      if (settled || !sessionId) return;
      const promptId = nextId++;
      const line = `${JSON.stringify(sessionPromptFrame(promptId, sessionId, buildVibePrompt(parsed)))}\n`;
      if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) return fail("vibe_acp_protocol", "prompt exceeds the frame limit");
      const refuse = (error: unknown): void => finish({ error });
      const targetKey = `${VIBE_ACP_IDENTITY_URL}#${launchSpec.name}`;
      let permit = preReservedPermit;
      if (permit) {
        permitConsumedOrOwnedByDispatch = true;
      } else {
        const decision = isFailoverAttempt
          ? incoming.sendBudget?.reserveDispatch({ sendClass: "account-failover", targetKey, replaySafe: true })
          : incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey });
        if (decision && !decision.allowed) {
          if (isFailoverAttempt) {
            incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
            return fail("vibe_acp_allowance_exhausted");
          }
          return refuse(new SendBudgetExhaustedError());
        }
        permit = decision?.permit;
      }
      // Budget execution can yield, and send hooks can synchronously cancel
      // or replace a profile. Guard both the charge and the actual prompt write.
      const canDispatch = (): boolean => {
        if (settled || cancelling) return false;
        if (incoming.abortSignal?.aborted) {
          onAbort();
          return false;
        }
        if (isCurrentVibeProfile(launchSpec)) return true;
        fail("vibe_acp_unavailable", "selected profile changed");
        return false;
      };
      const dispatch = async (): Promise<void> => {
        try {
          await Promise.resolve();
          if (!canDispatch()) return;
          if (incoming.beforePhysicalSend) {
            incoming.beforePhysicalSend();
            if (!canDispatch()) return;
          }
          if (permit && !permit.use()) {
            if (isFailoverAttempt) {
              incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" });
              return fail("vibe_acp_allowance_exhausted");
            }
            return refuse(new SendBudgetExhaustedError());
          }
          incoming.onPhysicalSend?.({
            ordinal: nextPhysicalOrdinal(),
            ...(isFailoverAttempt ? { recovery: "rate-limit-429" as const } : {}),
          });
          if (!canDispatch()) return;
          noteVibePoolSelection(launchSpec.name, configDir, ctx.manualSelection);
          outstanding.set(promptId, "prompt");
          const stdin = child.stdin;
          if (!stdin || stdin.destroyed || stdin.writableEnded) return fail("vibe_acp_protocol", "prompt pipe closed");
          try {
            stdin.write(line);
          } catch {
            return fail("vibe_acp_protocol", "prompt pipe closed");
          }
        } catch (error) {
          refuse(error);
        }
      };
      const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
      void sending.catch(refuse).finally(() => permit?.release());
    };

    const onResponse = (id: JsonRpcId, result: unknown, error: { code?: unknown; message?: unknown; data?: unknown } | undefined): void => {
      const kind = outstanding.get(id);
      if (!kind) return;
      outstanding.delete(id);
      if (error) {
        if (kind === "prompt" && cancelling) return finish({});
        const failure = classifyVibeError(error);
        if (failure === "auth_required") {
          if (isCurrentVibeProfile(launchSpec)) recordVibeProfileAuthRequired(launchSpec.name, { now: nowFn(), configDir });
          return fail("vibe_acp_auth_required");
        }
        if (failure === "allowance_exhausted") {
          allowanceExhausted = true;
          resetAtMs = extractVibe429ResetAtMs(error, nowFn());
          return fail("vibe_acp_allowance_exhausted");
        }
        const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? `, code ${error.code}` : "";
        return fail("vibe_acp_protocol", `${kind} failed${code}`);
      }
      const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
      const reportedIdentity = extractVibeIdentity(r);
      if (reportedIdentity && isCurrentVibeProfile(launchSpec)) {
        recordVibeProfileIdentity(launchSpec.name, reportedIdentity, configDir, nowFn());
      }
      if (kind === "initialize") {
        if (r.protocolVersion !== 1) return fail("vibe_acp_protocol", "unsupported protocol version");
        return request("session/new", reqId => sessionNewFrame(reqId, workspace.dir));
      }
      if (kind === "session/new") {
        if (typeof r.sessionId !== "string" || r.sessionId.length === 0 || r.sessionId.length > 512) return fail("vibe_acp_protocol", "session/new returned no session");
        sessionId = r.sessionId;
        if (incoming.abortSignal?.aborted) return onAbort();
        return sendPrompt();
      }
      const stopReason = r.stopReason;
      if (stopReason === "end_turn") {
        if (isCurrentVibeProfile(launchSpec)) recordVibeProfileSuccess(launchSpec.name, { now: nowFn(), configDir });
        return finish({ event: { type: "done" } });
      }
      if (stopReason === "max_tokens") {
        if (isCurrentVibeProfile(launchSpec)) recordVibeProfileSuccess(launchSpec.name, { now: nowFn(), configDir });
        return finish({ event: { type: "done", stopReason: "max_tokens" } });
      }
      if (stopReason === "cancelled") return cancelling ? finish({}) : fail("vibe_acp_protocol", "the agent cancelled the turn");
      if (stopReason === "refusal") return fail("vibe_acp_refused");
      if (stopReason === "max_turn_requests") return fail("vibe_acp_turn_limit");
      return fail("vibe_acp_protocol", "unknown stop reason");
    };

    const handleFrame = (frame: ClassifiedFrame): void => {
      if (settled) return;
      if (frame.kind === "invalid") return fail("vibe_acp_protocol", "invalid frame");
      if (frame.kind === "response") return onResponse(frame.id, frame.result, frame.error);
      if (frame.kind === "request") {
        // Built-in tool/shell lockdown: every permission ask is declined; other requests rejected.
        if (frame.method === "session/request_permission") {
          sawPermissionRequest = true;
          write(permissionCancelledFrame(frame.id));
        } else {
          write(methodNotFoundFrame(frame.id));
        }
        return;
      }
      if (frame.method === VIBE_RETRYING_NOTIFICATION_METHOD && sessionId && !cancelling) {
        const retrying = parseVibeRetryingNotification(frame.params, sessionId);
        if (!retrying) return;
        debugProviderDiagnostic("vibe-acp", "retrying", {
          category: retrying.category,
        });
        // Mistral Vibe v2.25.5+ `_session/retrying` with `rate_limited` before any output or tool
        // activity: only cancel & fail over when a usable sibling profile actually exists right now;
        // otherwise let Vibe complete its own backoff/retry cleanly.
        if (
          retrying.category === "rate_limited"
          && !emittedOutput
          && !sawPermissionRequest
          && !sawToolActivity
          && canEarlyFailoverOnRateLimit()
        ) {
          allowanceExhausted = true;
          resetAtMs = extractVibe429ResetAtMs({ message: retrying.detail }, nowFn());
          write(sessionCancelFrame(sessionId));
          fail("vibe_acp_allowance_exhausted");
        }
        return;
      }
      if (frame.method === "session/update" && sessionId && !cancelling) {
        if (isVibeToolActivityUpdate(frame.params, sessionId)) {
          sawToolActivity = true;
          return;
        }
        const event = sessionUpdateEvent(frame.params, sessionId);
        if (event) {
          if (
            event.type === "text_delta"
            || event.type === "thinking_delta"
            || event.type === "tool_call_start"
            || event.type === "tool_call_delta"
            || event.type === "tool_call_end"
          ) {
            emittedOutput = true;
          }
          emit(event);
        }
      }
    };

    child.stdout?.on("data", (chunk: string | Buffer) => {
      if (settled) return;
      const batch = decoder.push(chunk);
      if (batch.overflow === "total") return fail("vibe_acp_protocol", "output limit exceeded");
      if (batch.overflow === "line") return fail("vibe_acp_protocol", "line limit exceeded");
      for (const [index, frame] of batch.frames.entries()) {
        if (index === batch.firstInvalidAt) return fail("vibe_acp_protocol", "non-JSON output");
        handleFrame(frame);
        if (settled) return;
      }
      if (batch.invalidLines > 0) return fail("vibe_acp_protocol", "non-JSON output");
    });
    // stderr is drained so the child never blocks, and never surfaced.
    child.stderr?.on("data", (chunk: string | Buffer) => { stderrBytes += chunk.length; if (stderrBytes > MAX_STDERR_BYTES) stderrBytes = MAX_STDERR_BYTES; });
    child.on("error", () => {
      fail("vibe_acp_unavailable", VIBE_ACP_INSTALL_HINT);
    });
    child.on("exit", () => {
      if (settled) return;
      if (cancelling) return finish({});
      fail(
        decoder.hasSeenFrame() ? "vibe_acp_protocol" : "vibe_acp_unavailable",
        decoder.hasSeenFrame() ? "vibe-acp exited before the turn finished" : VIBE_ACP_INSTALL_HINT,
      );
    });
    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    // A synchronous spawn hook can abort before the listener is installed.
    if (incoming.abortSignal?.aborted) onAbort();
    else {
      timers.push(setTimeout(() => fail("vibe_acp_timeout"), turnTimeoutMs));
      request("initialize", id => initializeFrame(id, deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0"));
    }
    await finished;

    releaseUnusedPreReserved();
    for (const timer of timers) clearTimeout(timer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    const cleanupConfirmed = await cleanupAttempt(workspace, child).finally(releaseTracked);
    const terminalEvent = outcome?.event && !(cancelling && outcome.event.type === "error") ? outcome.event : undefined;
    return {
      cleanupConfirmed,
      terminalEvent,
      error: outcome?.error,
      emittedOutput,
      sawPermissionRequest,
      sawToolActivity,
      allowanceExhausted,
      resetAtMs,
      cancelled: cancelling,
    };
  }
}
