/**
 * 1st-class multi-profile `Grok Build (ACP)` adapter (`grok-acp`).
 *
 * Built on `src/adapters/acp-core/`:
 * - Shared ACP v1 NDJSON framing with streaming UTF-8 decoding, bounded stdout ceilings,
 *   prompt/usage projection, and complete stop-reason mapping.
 * - Bounded POSIX PGID / Windows process-tree reaping + synchronous exit-time process registry.
 * - Named private `GROK_HOME` multi-profile isolation (`grok-acp/profiles.ts`) with egress-bound
 *   session keys.
 * - Supervised parked/live session reuse via `createAcpSessionPool` (capped parked buffer,
 *   immediate close/error supervision, 4-invariant prefix validation, fail-closed model proof)
 *   and capture-only client-tool hook surface (`AcpCaptureHooks`).
 * - Clean error classification (`needs_login`, `not_eligible`, `quota_exhausted`, `unavailable`,
 *   `protocol`).
 */
import { getConfigDir } from "../../config/paths";
import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type {
  AdapterEvent,
  OcxAssistantContentPart,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxUsage,
} from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  UnsupportedAcpMediaError,
  acpSessionUpdateToEvents,
  acpSystemPromptText,
  buildAcpPromptBlocks,
  buildInitializeFrame,
  buildJsonRpcResultFrame,
  buildMethodNotFoundFrame,
  buildPermissionCancelledFrame,
  buildSessionCancelFrame,
  buildSessionLoadFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  buildSessionResumeFrame,
  buildSetConfigOptionFrame,
  classifyAcpStopReason,
  currentAcpSelection,
  detectAcpSystemPromptSupport,
  findAcpConfigSelector,
  mapAcpUsage,
  mapAcpUsageUpdate,
  matchAcpSelectValue,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type ClassifiedAcpFrame,
  type JsonRpcFrame,
  type JsonRpcId,
} from "../acp-core/framing";
import { EXIT_DRAIN_MS, killOrphanedGroup } from "../coding-agent/turn";
import { InvalidProviderEgressError } from "../acp-core/env";
import {
  AcpCleanupError,
  acpSpawnCreatedNoProcess,
  createPrivateTurnWorkspace,
  defaultAcpSpawn,
  reapAcpProcessTree,
  runBoundedCliCommand,
  type AcpChildProcess,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
} from "../acp-core/process";
import { AcpProfileError } from "../acp-core/profiles";
import {
  AcpToolDigestError,
  canonicalSystemPromptHash,
  canonicalToolsDigest,
  createAcpSessionPool,
  type AcpCaptureHooks,
  type AcpLiveChildHandle,
  type AcpResumeCandidate,
  type AcpSessionPool,
} from "../acp-core/session";
import {
  GROK_ACP_DEFAULT_ARGS,
  GROK_ACP_INSTALL_HINT,
  grokInitializeRefusal,
  grokProcessRegistry,
  probeGrokVersion,
  readGrokExecutable,
  resolveGrokBinary,
  trackGrokProcess,
  type GrokVersionProbe,
} from "./binary";
import { grokAcpNetworkEnv, grokAcpProbeEnv } from "./env";
import { GROK_ACP_DISPLAY_NAME, GROK_ACP_IDENTITY_URL, GROK_ACP_PROVIDER_ID } from "./metadata";
import { grokProfileStore, launchForGrokProfile, type GrokProfileLaunchSpec } from "./profiles";
import {
  GROK_NEEDS_LOGIN_MESSAGE,
  GROK_NOT_ELIGIBLE_MESSAGE,
  GROK_QUOTA_EXHAUSTED_MESSAGE,
  classifyGrokAcpError,
} from "./quota";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const CANCEL_SETTLE_MS = 3_000;
const REAP_TIMEOUT_MS = 5_000;
/** Hard cap on stdout bytes buffered while a child is parked idle between turns. */
const MAX_PARKED_TAIL_BYTES = 1 * 1024 * 1024;

export type GrokAcpFailureCode =
  | "grok_acp_needs_login"
  | "grok_acp_not_eligible"
  | "grok_acp_quota_exhausted"
  | "grok_acp_unavailable"
  | "grok_acp_protocol"
  | "grok_acp_cancelled"
  | "grok_acp_turn_limit"
  | "grok_acp_model_not_offered"
  | "grok_acp_model_unproven"
  | "grok_acp_model_switched"
  | "grok_acp_invalid_proxy"
  | "grok_acp_tool_catalog"
  | "unsupported_input_modality";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const defaultSessionPool = createAcpSessionPool({
  shutdownKey: "grok-acp-sessions",
  onShutdownIncomplete: () => grokProcessRegistry.killAll(),
});

function errorEvent(code: GrokAcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic(GROK_ACP_PROVIDER_ID, "failure", { code });
  if (code === "grok_acp_needs_login") {
    return {
      type: "error",
      status: 401,
      errorType: "authentication_error",
      code,
      message: detail || GROK_NEEDS_LOGIN_MESSAGE,
    };
  }
  if (code === "grok_acp_not_eligible") {
    return {
      type: "error",
      status: 403,
      errorType: "permission_error",
      code,
      message: detail || GROK_NOT_ELIGIBLE_MESSAGE,
    };
  }
  if (code === "grok_acp_quota_exhausted") {
    return {
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code,
      message: detail || GROK_QUOTA_EXHAUSTED_MESSAGE,
    };
  }
  if (
    code === "grok_acp_model_not_offered"
    || code === "grok_acp_invalid_proxy"
    || code === "grok_acp_tool_catalog"
    || code === "unsupported_input_modality"
  ) {
    return {
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code,
      message: detail || "Invalid Grok Build (ACP) request.",
    };
  }
  const status = code === "grok_acp_unavailable" ? 503 : 502;
  const fallback: Record<string, string> = {
    grok_acp_unavailable: "Grok Build (ACP) CLI could not be started.",
    grok_acp_protocol: "Grok Build (ACP) ended the turn without a valid ACP answer.",
    grok_acp_cancelled: "Grok Build (ACP) cancelled the turn.",
    grok_acp_turn_limit: "Grok Build (ACP) stopped at its turn request limit.",
    grok_acp_model_unproven: "Grok Build (ACP) did not confirm the requested model.",
    grok_acp_model_switched: "Grok Build (ACP) switched away from the requested model during the turn.",
  };
  return {
    type: "error",
    status,
    errorType: status === 503 ? "api_error" : "upstream_error",
    code,
    message: detail || fallback[code] || fallback.grok_acp_protocol!,
  };
}

function wireModelId(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
}

function effectiveProfileKey(
  baseKey: string,
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">,
): string {
  const noProxy = Array.isArray(provider.noProxy) ? provider.noProxy.join(",") : (provider.noProxy ?? "");
  return JSON.stringify([baseKey, provider.proxy ?? null, noProxy]);
}

export interface GrokAcpDeps {
  spawn?: AcpSpawnFn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<GrokVersionProbe>;
  createWorkspace?: () => Promise<AcpTurnWorkspace>;
  reap?: (child: AcpChildProcess) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  configDir?: string;
  profileName?: string;
  profileRoot?: string;
  requireSignedInProfile?: boolean;
  /** Permit turns when the ACP agent does not advertise a `model` selector (default: false, fail-closed). */
  allowUnprovenModel?: boolean;
  launchArgs?: readonly string[];
  clientVersion?: string;
  turnTimeoutMs?: number;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  sessionPool?: AcpSessionPool;
  captureHooks?: AcpCaptureHooks;
}

/**
 * CLIs whose group has had its last signal. After that it is only asked whether it still exists. Shared by all adapters,
 * like the pool of kept CLIs.
 */
const swept = new WeakSet<AcpChildProcess>();

export function createGrokAcpAdapter(provider: OcxProviderConfig, deps: GrokAcpDeps = {}): ProviderAdapter {
  const tracked = new WeakMap<AcpChildProcess, () => void>();
  const pool = deps.sessionPool ?? defaultSessionPool;
  const configDir = deps.configDir ?? getConfigDir();
  const spawnChild: AcpSpawnFn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultAcpSpawn)(binary, args, options);
    const { pid } = child;
    if (!deps.spawn && pid !== undefined) {
      tracked.set(child, trackGrokProcess(child));
      // What the CLI leaves in its group ends with it. A reap can come later, when the group's id may be in use again.
      if (process.platform !== "win32") {
        child.once("exit", () => {
          swept.add(child);
          killOrphanedGroup(pid);
        });
      }
    }
    return child;
  };
  const resolveBinary = deps.resolveBinary ?? (() => resolveGrokBinary(deps.hostEnv));
  const makeWorkspace = deps.createWorkspace ?? (() => createPrivateTurnWorkspace({
    home: configDir,
    prefix: "ocx-grok-acp-",
    label: GROK_ACP_DISPLAY_NAME,
  }));
  const reap = async (child: AcpChildProcess, immediate = false): Promise<void> => {
    try {
      await (deps.reap
        ? deps.reap(child)
        : reapAcpProcessTree(child, {
            label: GROK_ACP_DISPLAY_NAME,
            graceMs: immediate ? 0 : KILL_GRACE_MS,
            reapTimeoutMs: REAP_TIMEOUT_MS,
            signalGroup: (pid, signal) => { process.kill(-pid, swept.has(child) ? 0 : signal); },
          }));
    } finally {
      // A helper outside of the group would keep these pipes open for as long as it lives.
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.stderr?.destroy(); } catch { /* already closed */ }
    }
    tracked.get(child)?.();
    tracked.delete(child);
  };
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;
  const launchArgs = deps.launchArgs ? [...deps.launchArgs] : [...GROK_ACP_DEFAULT_ARGS];

  return {
    name: GROK_ACP_PROVIDER_ID,
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || GROK_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield errorEvent("grok_acp_protocol", "Grok Build (ACP) is a runTurn-only adapter.");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;

      const requestedModel = wireModelId(parsed.modelId);
      const binary = resolveBinary();
      if (!binary) {
        emit(errorEvent("grok_acp_unavailable", GROK_ACP_INSTALL_HINT));
        return;
      }
      const executable = readGrokExecutable(binary);
      if (!executable) {
        emit(errorEvent("grok_acp_unavailable", GROK_ACP_INSTALL_HINT));
        return;
      }

      let profile: GrokProfileLaunchSpec;
      try {
        const selected = deps.profileName ?? grokProfileStore.selectedName(configDir);
        profile = launchForGrokProfile(selected, {
          root: deps.profileRoot,
          requireSignedIn: deps.requireSignedInProfile ?? true,
        });
      } catch (error) {
        const msg = error instanceof AcpProfileError ? error.message : GROK_NEEDS_LOGIN_MESSAGE;
        emit(errorEvent("grok_acp_needs_login", msg));
        return;
      }

      const sessionProfileKey = effectiveProfileKey(profile.profileKey, provider);

      let probeWorkspaceFailed = false;
      const runVersion = async (path: string): Promise<string | undefined> => {
        let probeWs: AcpTurnWorkspace | undefined;
        try {
          try {
            probeWs = await makeWorkspace();
          } catch {
            probeWorkspaceFailed = true;
            return undefined;
          }
          const env = grokAcpProbeEnv(probeWs, { hostEnv: deps.hostEnv, profileDir: profile.profileDir });
          const res = await runBoundedCliCommand(path, ["--version"], {
            label: GROK_ACP_DISPLAY_NAME,
            cwd: probeWs.dir,
            env,
            timeoutMs: VERSION_TIMEOUT_MS,
            maxStdoutBytes: 4096,
            signal: incoming.abortSignal,
            spawn: spawnChild,
            reap: child => reap(child),
          });
          return res.ok ? res.stdout : undefined;
        } finally {
          await probeWs?.remove().catch(() => {});
        }
      };

      const version = deps.probeVersion
        ? await deps.probeVersion(executable.path, incoming.abortSignal)
        : await probeGrokVersion(executable.path, runVersion);
      if (incoming.abortSignal?.aborted) return;
      if (!version.ok) {
        emit(errorEvent("grok_acp_unavailable", probeWorkspaceFailed ? "Could not create a private Grok workspace." : version.message));
        return;
      }

      let toolsKey: string;
      try {
        toolsKey = canonicalToolsDigest(parsed);
      } catch (error) {
        emit(errorEvent(
          "grok_acp_tool_catalog",
          error instanceof AcpToolDigestError ? error.message : "The client tool catalog could not be hashed.",
        ));
        return;
      }

      const systemKey = canonicalSystemPromptHash(parsed);
      const owner = parsed._acpResumeOwner;
      let resumed: AcpResumeCandidate | undefined = owner
        ? pool.take({
            owner,
            parsed,
            model: requestedModel,
            systemKey,
            toolsKey,
            profileKey: sessionProfileKey,
            executableIdentity: executable.identity,
          })
        : undefined;

      if (resumed?.reaping) {
        try {
          await resumed.reaping;
        } catch {
          // Previous live child's tree reap was unconfirmed: keep its workspace on disk and start fresh.
          resumed = undefined;
        }
      }
      if (incoming.abortSignal?.aborted) {
        if (resumed?.live) await resumed.live.release().catch(() => {});
        if (resumed) await resumed.workspace.remove().catch(() => {});
        return;
      }

      let workspace: AcpTurnWorkspace;
      if (resumed) {
        workspace = resumed.workspace;
      } else {
        try {
          workspace = await makeWorkspace();
        } catch {
          emit(errorEvent("grok_acp_unavailable", "Could not create a private Grok workspace."));
          return;
        }
      }
      if (incoming.abortSignal?.aborted) {
        if (resumed?.live) await resumed.live.release().catch(() => {});
        await workspace.remove().catch(() => {});
        return;
      }

      let childEnv: Record<string, string>;
      try {
        childEnv = grokAcpNetworkEnv(workspace, provider, {
          hostEnv: deps.hostEnv,
          profileDir: profile.profileDir,
        });
      } catch (error) {
        if (resumed?.live) {
          await resumed.live.release().catch(() => {});
        }
        await workspace.remove().catch(() => {});
        emit(errorEvent(
          "grok_acp_invalid_proxy",
          error instanceof InvalidProviderEgressError ? error.message : "Invalid proxy configuration for Grok Build (ACP).",
        ));
        return;
      }
      if (incoming.abortSignal?.aborted) {
        if (resumed?.live) await resumed.live.release().catch(() => {});
        await workspace.remove().catch(() => {});
        return;
      }

      const live = resumed?.live;
      let child: AcpChildProcess;
      if (live) {
        child = live.child;
      } else {
        const effectiveArgs = profile.leaderSocket && !deps.launchArgs
          ? [...launchArgs, "--leader-socket", profile.leaderSocket]
          : launchArgs;
        try {
          child = spawnChild(executable.path, effectiveArgs, {
            cwd: workspace.dir,
            env: childEnv,
          });
        } catch {
          await workspace.remove().catch(() => {});
          emit(errorEvent("grok_acp_unavailable", GROK_ACP_INSTALL_HINT));
          return;
        }
      }

      await runGrokAcpTurn({
        child,
        workspace,
        parsed,
        incoming,
        emit,
        requestedModel,
        systemKey,
        toolsKey,
        sessionProfileKey,
        executableIdentity: executable.identity,
        resumed,
        allowUnprovenModel: deps.allowUnprovenModel ?? false,
        clientVersion: deps.clientVersion ?? "2.100.0",
        turnTimeoutMs,
        liveTtlMs: deps.liveTtlMs,
        resumeTtlMs: deps.resumeTtlMs,
        pool,
        captureHooks: deps.captureHooks,
        reap,
      });
    },
  };
}

interface TurnExecParams {
  child: AcpChildProcess;
  workspace: AcpTurnWorkspace;
  parsed: OcxParsedRequest;
  incoming: IncomingMeta;
  emit: (event: AdapterEvent) => void;
  requestedModel: string;
  systemKey: string;
  toolsKey: string;
  sessionProfileKey: string;
  executableIdentity: string;
  resumed?: AcpResumeCandidate;
  allowUnprovenModel: boolean;
  clientVersion: string;
  turnTimeoutMs: number;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  pool: AcpSessionPool;
  captureHooks?: AcpCaptureHooks;
  reap: (child: AcpChildProcess, immediate?: boolean) => Promise<void>;
}

async function runGrokAcpTurn(params: TurnExecParams): Promise<void> {
  const {
    child, workspace, parsed, incoming, emit, requestedModel, systemKey, toolsKey,
    sessionProfileKey, executableIdentity, resumed, allowUnprovenModel, clientVersion,
    turnTimeoutMs, pool, captureHooks, reap,
  } = params;

  const live = resumed?.live;
  // Cleared whenever resume/load is unavailable or rejected so `session/new` sends full history.
  let activeResumed: AcpResumeCandidate | undefined = resumed;
  let nextId = live?.nextId ?? 1;
  let sessionId = resumed?.sessionId;
  let allowsImage = live?.allowsImage ?? true;
  let supportsResume = live?.supportsResume ?? false;
  let supportsLoad = live?.supportsLoad ?? false;
  let supportsSystemPrompt = false;
  let configOptions: AcpConfigOption[] | undefined = live?.configOptions;
  let provenModelValue: string | undefined;
  let parkedLiveHandle: AcpLiveChildHandle | undefined;
  let latestUsage: OcxUsage | undefined;
  const seenToolCalls = live?.seenToolCalls ?? new Set<string>();
  const emittedToolCallIds: string[] = [];
  const assistantParts: OcxAssistantContentPart[] = [];
  let textBuffer = "";
  let stderrTail = "";
  let spawnFailed = false;
  let parked = false;
  let promptSent = false;
  let cancelled = false;
  let aborted = Boolean(incoming.abortSignal?.aborted);
  let settled = false;
  let thrownError: unknown;

  const decoder = new NdjsonLineDecoder({
    maxLineBytes: MAX_ACP_LINE_BYTES,
    maxTotalBytes: MAX_ACP_TOTAL_BYTES,
    allowLeadingBanners: !live,
    initialTail: resumed?.liveTail ?? "",
    utf8Decoder: live?.utf8Decoder,
  });

  type Stage =
    | { name: "initialize"; id: JsonRpcId }
    | { name: "session_start"; id: JsonRpcId; via: "new" | "resume" | "load" }
    | { name: "set_model"; id: JsonRpcId; selectorId: string; targetValue: string }
    | { name: "prompt"; id: JsonRpcId }
    | { name: "done" };

  let stage: Stage = { name: "done" };

  const writeFrame = (frame: JsonRpcFrame): boolean => {
    if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  let resolveTurn!: () => void;
  const donePromise = new Promise<void>(resolve => {
    resolveTurn = resolve;
  });

  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  const onStdinError = (): void => {
    /* Handled via writeFrame failure / close; prevents unhandled EPIPE crash. */
  };

  const detachListeners = (): void => {
    clearTimeout(turnTimer);
    clearTimeout(cancelTimer);
    clearTimeout(exitTimer);
    incoming.abortSignal?.removeEventListener("abort", onAbort);
    child.stdin?.off("error", onStdinError);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    child.off("error", onChildError);
    child.off("exit", onChildExit);
    child.off("close", onChildClose);
  };

  const refuse = (error: unknown): void => {
    if (settled) return;
    settled = true;
    thrownError = error;
    detachListeners();
    resolveTurn();
  };

  const fail = (code: GrokAcpFailureCode, detail?: string): void => {
    if (settled) return;
    settled = true;
    detachListeners();
    emit(errorEvent(code, detail));
    resolveTurn();
  };

  const failFromRpcError = (err: { code?: unknown; message?: unknown; data?: unknown }): void => {
    const kind = classifyGrokAcpError({ ...err, stderr: stderrTail });
    if (kind === "not_eligible") return fail("grok_acp_not_eligible", GROK_NOT_ELIGIBLE_MESSAGE);
    if (kind === "needs_login") return fail("grok_acp_needs_login", GROK_NEEDS_LOGIN_MESSAGE);
    if (kind === "quota_exhausted") return fail("grok_acp_quota_exhausted", GROK_QUOTA_EXHAUSTED_MESSAGE);
    return fail("grok_acp_protocol");
  };

  const finishRefusal = (): void => {
    if (settled) return;
    settled = true;
    detachListeners();
    emit({
      type: "incomplete",
      reason: "content_filter",
      retryable: false,
      ...(latestUsage ? { usage: latestUsage } : {}),
    });
    resolveTurn();
  };

  const finishDone = (stopReason?: "max_tokens" | "tool_use"): void => {
    if (settled) return;
    settled = true;
    if (textBuffer.length > 0) {
      assistantParts.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }

    const owner = parsed._acpResumeOwner;
    if (
      owner
      && !owner.signal.aborted
      && sessionId
      && child.exitCode === null
      && child.signalCode === null
    ) {
      detachListeners();
      let parkedTail = decoder.tail();
      let parkedBytes = Buffer.byteLength(parkedTail, "utf8");
      let claimed = false;
      let unexpectedExitCb: (() => void) | undefined;
      const sharedUtf8 = decoder.utf8Decoder();
      let liveConfigOptions = configOptions;

      const triggerDead = (): void => {
        if (claimed) return;
        detachParkedListeners();
        unexpectedExitCb?.();
      };

      const parkData = (chunk: string | Buffer): void => {
        if (claimed) return;
        const len = typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
        parkedBytes += len;
        if (parkedBytes > MAX_PARKED_TAIL_BYTES) {
          triggerDead();
          return;
        }
        const text = typeof chunk === "string" ? chunk : sharedUtf8.write(chunk);
        parkedTail += text;
        // Inspect complete lines while parked so mid-idle `config_option_update` is never missed.
        let nl = parkedTail.indexOf("\n");
        while (nl >= 0) {
          const line = parkedTail.slice(0, nl).trim();
          parkedTail = parkedTail.slice(nl + 1);
          parkedBytes = Buffer.byteLength(parkedTail, "utf8");
          if (line.length > 0) {
            try {
              const raw = JSON.parse(line) as Record<string, unknown>;
              if (raw.method === "session/update" && raw.params && typeof raw.params === "object") {
                const p = raw.params as { sessionId?: unknown; update?: Record<string, unknown> };
                if (p.sessionId === sessionId && p.update?.sessionUpdate === "config_option_update") {
                  const updated = parseAcpConfigOptions(p.update.configOptions);
                  if (updated) liveConfigOptions = updated;
                }
              }
            } catch {
              /* Ignore non-JSON while idle; oversized/malformed traffic triggers death cap above. */
            }
          }
          nl = parkedTail.indexOf("\n");
        }
      };

      const onParkedDead = (): void => triggerDead();
      const onParkedStdinError = (): void => { /* prevent unhandled EPIPE while idle */ };
      const detachParkedListeners = (): void => {
        child.stdin?.off("error", onParkedStdinError);
        child.stdout?.off("data", parkData);
        child.off("exit", onParkedDead);
        child.off("close", onParkedDead);
        child.off("error", onParkedDead);
      };

      child.stdin?.on("error", onParkedStdinError);
      child.stdout?.on("data", parkData);
      child.once("exit", onParkedDead);
      child.once("close", onParkedDead);
      child.once("error", onParkedDead);

      const liveHandle: AcpLiveChildHandle = {
        child,
        nextId,
        get configOptions() {
          return liveConfigOptions;
        },
        set configOptions(value: AcpConfigOption[] | undefined) {
          liveConfigOptions = value;
        },
        modes: undefined,
        allowsImage,
        supportsResume,
        supportsLoad,
        toolsKey,
        executableIdentity,
        profileKey: sessionProfileKey,
        seenToolCalls,
        utf8Decoder: sharedUtf8,
        onUnexpectedExit: cb => {
          unexpectedExitCb = cb;
        },
        claim: () => {
          claimed = true;
          detachParkedListeners();
          return parkedTail;
        },
        release: async () => {
          claimed = true;
          detachParkedListeners();
          // Do NOT swallow reap errors: `session.ts` retains the workspace when tree reap is unconfirmed.
          await reap(child, true);
        },
      };

      const nextPrefix: OcxMessage[] = [
        ...parsed.context.messages,
        ...(assistantParts.length > 0
          ? [{ role: "assistant" as const, content: assistantParts, timestamp: Date.now() }]
          : []),
      ];

      parked = pool.keep({
        owner,
        sessionId,
        workspace,
        model: requestedModel,
        systemKey,
        toolsKey,
        profileKey: sessionProfileKey,
        executableIdentity,
        prefixMessages: nextPrefix,
        lastToolCallIds: emittedToolCallIds,
        supportsResume,
        supportsLoad,
        live: liveHandle,
        liveTtlMs: params.liveTtlMs,
        resumeTtlMs: params.resumeTtlMs,
      });
      if (parked) {
        parkedLiveHandle = liveHandle;
      } else {
        detachParkedListeners();
      }
    } else {
      detachListeners();
    }

    const effectiveStopReason = stopReason ?? (emittedToolCallIds.length > 0 ? "tool_use" : undefined);
    emit({
      type: "done",
      ...(latestUsage ? { usage: latestUsage } : {}),
      ...(effectiveStopReason ? { stopReason: effectiveStopReason } : {}),
    });
    resolveTurn();
  };

  const sendPrompt = (): void => {
    if (settled || !sessionId) return fail("grok_acp_protocol");
    let blocks;
    try {
      const requestForPrompt = activeResumed ? activeResumed.delta : parsed;
      blocks = buildAcpPromptBlocks(requestForPrompt, {
        includeSystem: !activeResumed && !supportsSystemPrompt,
        allowImages: allowsImage,
      });
    } catch (error) {
      if (error instanceof UnsupportedAcpMediaError) {
        return fail("unsupported_input_modality", error.message);
      }
      return fail("grok_acp_protocol");
    }

    const id = nextId++;
    const promptFrame = buildSessionPromptFrame(id, sessionId, blocks);
    if (Buffer.byteLength(`${JSON.stringify(promptFrame)}\n`, "utf8") > MAX_ACP_LINE_BYTES) {
      return fail("unsupported_input_modality", "The Grok Build (ACP) prompt exceeds the maximum frame size.");
    }

    const decision = incoming.sendBudget?.reserveDispatch({
      sendClass: "transient",
      targetKey: GROK_ACP_IDENTITY_URL,
    });
    if (decision && !decision.allowed) {
      return refuse(new SendBudgetExhaustedError());
    }
    const permit = decision?.permit;

    const dispatch = async (): Promise<void> => {
      try {
        await Promise.resolve();
        if (settled) return;
        if (incoming.abortSignal?.aborted) return onAbort();
        if (provenModelValue !== undefined && configOptions) {
          const sel = findAcpConfigSelector(configOptions, "model");
          if (!sel.ok || currentAcpSelection(sel.selector)?.value !== provenModelValue) {
            return fail("grok_acp_model_switched");
          }
        }
        incoming.beforeCredentialSend?.();
        incoming.beforePhysicalSend?.();
        if (permit && !permit.use()) {
          return refuse(new SendBudgetExhaustedError());
        }
        promptSent = true;
        incoming.onPhysicalSend?.({ ordinal: 1 });
        stage = { name: "prompt", id };
        if (!writeFrame(promptFrame)) {
          fail("grok_acp_protocol", "Could not write ACP prompt frame to Grok Build.");
        }
      } catch (error) {
        refuse(error);
      }
    };

    const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
    void sending.catch(refuse).finally(() => permit?.release());
  };

  const applyModelOrPrompt = (fallbackToFreshOnMissingSelector = false): void => {
    if (!configOptions) {
      if (requestedModel === "auto" || allowUnprovenModel) {
        sendPrompt();
        return;
      }
      if (fallbackToFreshOnMissingSelector) {
        startFreshSession();
        return;
      }
      return fail("grok_acp_model_unproven");
    }
    const modelSel = findAcpConfigSelector(configOptions, "model");
    if (!modelSel.ok) {
      if (modelSel.reason === "missing" && (requestedModel === "auto" || allowUnprovenModel)) {
        sendPrompt();
        return;
      }
      if (modelSel.reason === "missing" && fallbackToFreshOnMissingSelector) {
        startFreshSession();
        return;
      }
      return fail("grok_acp_model_unproven");
    }
    const selector = modelSel.selector;
    const matched = matchAcpSelectValue(selector.values, [requestedModel]);
    if (!matched.ok) {
      if (requestedModel === "auto" && matched.reason === "none") {
        sendPrompt();
        return;
      }
      return fail("grok_acp_model_not_offered", `Model "${requestedModel}" is not offered by this Grok Build session.`);
    }
    const current = currentAcpSelection(selector);
    if (current?.value === matched.value.value) {
      provenModelValue = matched.value.value;
      sendPrompt();
      return;
    }
    if (!sessionId) return fail("grok_acp_protocol");
    const id = nextId++;
    stage = { name: "set_model", id, selectorId: selector.id, targetValue: matched.value.value };
    if (!writeFrame(buildSetConfigOptionFrame(id, sessionId, selector.id, matched.value.value))) {
      fail("grok_acp_protocol");
    }
  };

  const startFreshSession = (): void => {
    // Clear resume state so `sendPrompt` delivers the full conversation and system instructions.
    activeResumed = undefined;
    sessionId = undefined;
    const id = nextId++;
    stage = { name: "session_start", id, via: "new" };
    const sysPrompt = supportsSystemPrompt ? acpSystemPromptText(parsed) : undefined;
    if (!writeFrame(buildSessionNewFrame(id, workspace.dir, { systemPrompt: sysPrompt }))) {
      fail("grok_acp_protocol");
    }
  };

  const handleFrame = (frame: ClassifiedAcpFrame): void => {
    if (settled) return;

    if (frame.kind === "notification") {
      if (frame.method === "session/update") {
        const p = frame.params && typeof frame.params === "object" ? frame.params as Record<string, unknown> : undefined;
        if (!p || (sessionId && p.sessionId !== sessionId)) return;
        const update = p.update && typeof p.update === "object" ? p.update as Record<string, unknown> : undefined;
        if (!update) return;

        if (update.sessionUpdate === "config_option_update") {
          const parsedOpts = parseAcpConfigOptions(update.configOptions);
          if (parsedOpts) {
            configOptions = parsedOpts;
            if (stage.name === "prompt" && provenModelValue !== undefined) {
              const sel = findAcpConfigSelector(parsedOpts, "model");
              const activeVal = sel.ok ? currentAcpSelection(sel.selector)?.value : undefined;
              if (activeVal !== provenModelValue) {
                return fail("grok_acp_model_switched");
              }
            }
          }
          return;
        }
        // Ignore replayed history chunks during `session/load` or idle periods before `session/prompt`.
        if (stage.name !== "prompt") return;

        if (update.sessionUpdate === "usage_update") {
          const mapped = mapAcpUsageUpdate(update, latestUsage);
          if (mapped) latestUsage = mapped;
          return;
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          const captured = captureHooks?.captureToolCall?.(update, false);
          if (captured && !seenToolCalls.has(captured.id)) {
            seenToolCalls.add(captured.id);
            emittedToolCallIds.push(captured.callId);
            if (textBuffer.length > 0) {
              assistantParts.push({ type: "text", text: textBuffer });
              textBuffer = "";
            }
            assistantParts.push({ type: "toolCall", id: captured.callId, name: captured.wireName, arguments: captured.args });
            for (const ev of captured.events) emit(ev);
          }
          return;
        }

        for (const ev of acpSessionUpdateToEvents(update)) {
          if (ev.type === "text_delta") textBuffer += ev.text;
          emit(ev);
        }
        return;
      }
      captureHooks?.onExtNotification?.(frame.method, frame.params);
      return;
    }

    if (frame.kind === "request") {
      if (frame.method === "session/request_permission") {
        if (stage.name === "prompt") {
          const captured = captureHooks?.captureToolCall?.(frame.params, false);
          if (captured && !seenToolCalls.has(captured.id)) {
            seenToolCalls.add(captured.id);
            emittedToolCallIds.push(captured.callId);
            if (textBuffer.length > 0) {
              assistantParts.push({ type: "text", text: textBuffer });
              textBuffer = "";
            }
            assistantParts.push({ type: "toolCall", id: captured.callId, name: captured.wireName, arguments: captured.args });
            for (const ev of captured.events) emit(ev);
          }
        }
        writeFrame(buildPermissionCancelledFrame(frame.id));
        return;
      }
      const extResult = captureHooks?.onExtRequest?.(frame.method, frame.params);
      if (extResult !== undefined) {
        writeFrame(buildJsonRpcResultFrame(frame.id, extResult));
        return;
      }
      writeFrame(buildMethodNotFoundFrame(frame.id));
      return;
    }

    if (frame.kind !== "response") return;
    if (stage.name === "done" || frame.id !== stage.id) return;

    if (frame.error) {
      if (stage.name === "session_start" && stage.via !== "new") {
        startFreshSession();
        return;
      }
      return failFromRpcError(frame.error);
    }

    const result = frame.result && typeof frame.result === "object" && !Array.isArray(frame.result)
      ? frame.result as Record<string, unknown>
      : {};

    if (stage.name === "initialize") {
      const refusal = grokInitializeRefusal(result);
      if (refusal) return fail("grok_acp_unavailable", refusal);
      const caps = result.agentCapabilities && typeof result.agentCapabilities === "object"
        ? result.agentCapabilities as Record<string, unknown>
        : undefined;
      supportsSystemPrompt = detectAcpSystemPromptSupport(caps);
      const promptCaps = caps?.promptCapabilities && typeof caps.promptCapabilities === "object"
        ? caps.promptCapabilities as Record<string, unknown>
        : undefined;
      if (promptCaps && promptCaps.image === false) allowsImage = false;
      const sessionCaps = caps?.sessionCapabilities && typeof caps.sessionCapabilities === "object"
        ? caps.sessionCapabilities as Record<string, unknown>
        : undefined;
      supportsResume = Boolean(sessionCaps?.resume);
      supportsLoad = Boolean(caps?.loadSession);

      if (activeResumed && activeResumed.supportsResume && supportsResume) {
        const id = nextId++;
        stage = { name: "session_start", id, via: "resume" };
        if (!writeFrame(buildSessionResumeFrame(id, activeResumed.sessionId, workspace.dir))) {
          return fail("grok_acp_protocol");
        }
      } else if (activeResumed && activeResumed.supportsLoad && supportsLoad) {
        const id = nextId++;
        stage = { name: "session_start", id, via: "load" };
        if (!writeFrame(buildSessionLoadFrame(id, activeResumed.sessionId, workspace.dir))) {
          return fail("grok_acp_protocol");
        }
      } else {
        startFreshSession();
      }
      return;
    }

    if (stage.name === "session_start") {
      const via = stage.via;
      const nextSessionId = typeof result.sessionId === "string" && result.sessionId
        ? result.sessionId
        : via !== "new" ? sessionId : undefined;
      if (!nextSessionId) return fail("grok_acp_protocol");
      sessionId = nextSessionId;
      const parsedOpts = parseAcpConfigOptions(result.configOptions);
      if (parsedOpts) configOptions = parsedOpts;
      applyModelOrPrompt(via !== "new");
      return;
    }

    if (stage.name === "set_model") {
      const { selectorId, targetValue } = stage;
      if (result.configOptions !== undefined) {
        const parsedOpts = parseAcpConfigOptions(result.configOptions);
        if (!parsedOpts) return fail("grok_acp_model_unproven");
        configOptions = parsedOpts;
        const sel = findAcpConfigSelector(configOptions, "model");
        if (!sel.ok || currentAcpSelection(sel.selector)?.value !== targetValue) {
          return fail("grok_acp_model_unproven");
        }
      } else if (configOptions) {
        // Server acknowledged `{}` without echoing configOptions; update local state so parked reuse stays accurate.
        configOptions = configOptions.map(opt =>
          opt.id === selectorId ? { ...opt, currentValue: targetValue } : opt,
        );
      }
      provenModelValue = targetValue;
      sendPrompt();
      return;
    }

    if (stage.name === "prompt") {
      const usage = mapAcpUsage(result.usage);
      if (usage) latestUsage = usage;
      const terminal = classifyAcpStopReason(result.stopReason, aborted);
      if (terminal.kind === "aborted") {
        settled = true;
        detachListeners();
        resolveTurn();
        return;
      }
      if (terminal.kind === "done") return finishDone(terminal.stopReason);
      if (terminal.kind === "refusal") return finishRefusal();
      if (terminal.kind === "cancelled" && emittedToolCallIds.length > 0) {
        return finishDone("tool_use");
      }
      if (terminal.kind === "turn_limit") return fail("grok_acp_turn_limit");
      if (terminal.kind === "cancelled") return fail("grok_acp_cancelled");
      return fail("grok_acp_protocol");
    }
  };

  const onStdout = (chunk: Buffer | string): void => {
    if (settled) return;
    const batch = decoder.push(chunk);
    if (batch.overflow) {
      return fail("grok_acp_protocol", "Grok Build (ACP) exceeded the stdout frame byte limit.");
    }
    if (batch.invalidLines > 0) {
      return fail("grok_acp_protocol", "Grok Build (ACP) emitted an invalid JSON-RPC frame.");
    }
    for (let i = 0; i < batch.frames.length; i++) {
      const frame = batch.frames[i]!;
      handleFrame(frame);
      if (settled) {
        // Apply any trailing `config_option_update` frames that arrived in the same stdout chunk as the prompt reply.
        if (parked && parkedLiveHandle) {
          for (let j = i + 1; j < batch.frames.length; j++) {
            const trailing = batch.frames[j]!;
            if (trailing.kind === "notification" && trailing.method === "session/update") {
              const p = trailing.params && typeof trailing.params === "object"
                ? trailing.params as { sessionId?: unknown; update?: Record<string, unknown> }
                : undefined;
              if (p && p.sessionId === sessionId && p.update?.sessionUpdate === "config_option_update") {
                const updated = parseAcpConfigOptions(p.update.configOptions);
                if (updated) parkedLiveHandle.configOptions = updated;
              }
            }
          }
        }
        break;
      }
    }
  };

  const onStderr = (chunk: Buffer | string): void => {
    if (stderrTail.length >= 8192) return;
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderrTail = (stderrTail + text).slice(0, 8192);
  };

  const onChildError = (error: NodeJS.ErrnoException): void => {
    spawnFailed = acpSpawnCreatedNoProcess(child, error);
    fail("grok_acp_unavailable", GROK_ACP_INSTALL_HINT);
  };

  const onChildClose = (): void => {
    if (settled) return;
    const flushed = decoder.flush();
    if (!flushed.overflow && flushed.invalidLines === 0) {
      for (const frame of flushed.frames) {
        handleFrame(frame);
        if (settled) return;
      }
    }
    if (aborted) {
      settled = true;
      detachListeners();
      resolveTurn();
      return;
    }
    const kind = classifyGrokAcpError({ stderr: stderrTail });
    if (kind === "not_eligible") return fail("grok_acp_not_eligible", GROK_NOT_ELIGIBLE_MESSAGE);
    if (kind === "needs_login") return fail("grok_acp_needs_login", GROK_NEEDS_LOGIN_MESSAGE);
    if (kind === "quota_exhausted") return fail("grok_acp_quota_exhausted", GROK_QUOTA_EXHAUSTED_MESSAGE);
    fail("grok_acp_protocol");
  };

  // "close" waits for everyone who holds stdout. Helpers in the CLI's group ended with it, but one that has left the
  // group can hold stdout for as long as it lives, and must not keep the turn open.
  const onChildExit = (): void => {
    if (!settled) exitTimer = setTimeout(onChildClose, EXIT_DRAIN_MS);
  };

  const onAbort = (): void => {
    aborted = true;
    if (settled) return;
    if (promptSent && sessionId && !cancelled) {
      cancelled = true;
      writeFrame(buildSessionCancelFrame(sessionId));
      cancelTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          detachListeners();
          resolveTurn();
        }
      }, CANCEL_SETTLE_MS);
      return;
    }
    settled = true;
    detachListeners();
    resolveTurn();
  };

  turnTimer = setTimeout(() => {
    fail("grok_acp_protocol", "Grok Build (ACP) turn timed out.");
  }, turnTimeoutMs);

  child.stdin?.on("error", onStdinError);
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);
  child.on("error", onChildError);
  child.once("exit", onChildExit);
  child.once("close", onChildClose);
  incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });

  if (aborted) {
    onAbort();
  } else if (live && sessionId) {
    applyModelOrPrompt();
  } else {
    const id = nextId++;
    stage = { name: "initialize", id };
    if (!writeFrame(buildInitializeFrame(id, clientVersion, {}))) {
      fail("grok_acp_unavailable", GROK_ACP_INSTALL_HINT);
    }
  }

  await donePromise;

  if (!parked) {
    let retainWorkspace = false;
    if (!spawnFailed) {
      try {
        await reap(child, aborted);
      } catch (error) {
        if (error instanceof AcpCleanupError) retainWorkspace = true;
      }
    }
    if (!retainWorkspace) {
      await workspace.remove().catch(() => {});
    }
  }

  if (thrownError !== undefined) {
    throw thrownError;
  }
}
