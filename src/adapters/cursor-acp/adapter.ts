/**
 * Official Cursor CLI over the Agent Client Protocol (`cursor-agent --disable-auto-update acp`).
 *
 * Keeps the existing Connect/protobuf `src/adapters/cursor/` adapter completely untouched while
 * providing a GOAT2-grade ACP transport with:
 * - Grok Build unified-binary refusal (version probe + ACP `initialize` `agentInfo`),
 * - Scoped env (`NO_COLOR=1`, credential scrubbing keeping only `CURSOR_API_KEY` /
 *   `CURSOR_AUTH_TOKEN`, private 0700 `CURSOR_CONFIG_DIR` with symlink refusal),
 * - Parameterized model picker & subagent `_meta` capabilities (no unserved fs/terminal caps),
 * - Cursor ACP extension handling (`cursor/update_todos`, `cursor/ask_question`, `cursor/create_plan`),
 * - MCP identity normalization (`rawInput: { providerIdentifier, toolName, args }`) + capture-only
 *   MCP client tool bridge with 37-char `call_<32hex>` IDs,
 * - Persistent live child reuse (15m live / 30m resume TTL, 8 live / 64 kept) + `session/resume`
 *   with strict canonical history prefix guard for zero prompt-cache breakage,
 * - POSIX PGID / Windows tree reaping + `optional-shutdown-hooks.ts` async cleanup.
 */
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { getConfigDir } from "../../config/paths";
import { debugProviderDiagnostic } from "../../lib/debug";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import type { AdapterEvent, OcxAssistantContentPart, OcxMessage, OcxParsedRequest, OcxProviderConfig, OcxUsage } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  UnsupportedCursorAcpMedia,
  acpSystemText,
  acpTerminal,
  acpUpdateToEvents,
  buildCursorAcpPromptBlocks,
  classifyFrame,
  currentSelection,
  detectAcpSystemPromptSupport,
  extResultFrame,
  initializeFrame,
  mapCursorAcpUsage,
  mapCursorAcpUsageUpdate,
  methodNotFoundFrame,
  parseConfigOptions,
  parseCursorModes,
  permissionCancelledFrame,
  proveCursorModel,
  selectCursorSessionMode,
  sessionCancelFrame,
  sessionLoadFrame,
  sessionNewFrame,
  sessionPromptFrame,
  sessionResumeFrame,
  sessionSetModeFrame,
  setConfigOptionFrame,
  type AcpConfigOption,
  type CursorAcpFailureCode,
  type CursorSessionMode,
  type JsonRpcId,
} from "./acp";
import {
  CURSOR_ACP_DEFAULT_ARGS,
  CURSOR_ACP_INSTALL_HINT,
  cursorInitializeRefusal,
  probeCursorVersion,
  readCursorExecutable,
  resolveCursorBinary,
  sharesGrokBuildBinary,
  type CursorVersionProbe,
} from "./binary";
import {
  CursorToolCatalogError,
  canonicalToolsKey,
  stageCursorClientTools,
  type StagedCursorTools,
} from "./client-tools";
import {
  CursorConfigDirError,
  CursorCredentialReferenceError,
  InvalidProviderEgressError,
  cursorAcpNetworkEnv,
  cursorAcpProbeEnv,
  prepareCursorConfigDir,
  resolveCursorConfiguredApiKey,
} from "./env";
import { CursorTodoTracker, handleCursorExtNotification, handleCursorExtRequest } from "./ext";
import {
  CURSOR_SIGN_IN_HINT,
  classifyCursorAuthError,
  runCursorCliCommand,
} from "./probe";
import {
  CursorAcpCleanupError,
  createCursorTurnWorkspace,
  cursorSpawnCreatedNoProcess,
  defaultCursorAcpSpawn,
  reapCursorProcessTree,
  type CursorAcpChild,
  type CursorAcpSpawn,
  type CursorTurnWorkspace,
} from "./process";
import {
  keepCursorSession,
  systemPromptKey,
  takeKeptCursorSession,
  type CursorResumeCandidate,
  type LiveCursorChild,
} from "./session-cache";
import { trackCursorChild } from "./shutdown";

/** Identity URL only: the transport is stdio. Never fetched over HTTP. */
export const CURSOR_ACP_IDENTITY_URL = "https://cursor.com/cli";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const CANCEL_GRACE_MS = 1_500;
const CANCEL_SETTLE_MS = 3_000;
const REAP_TIMEOUT_MS = 5_000;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const FAILURE_MESSAGES: Record<Exclude<CursorAcpFailureCode, "cursor_acp_auth_required">, string> = {
  cursor_acp_grok_binary: "This program is Grok Build, not the Cursor CLI. Point the Cursor ACP provider at cursor-agent.",
  cursor_acp_unavailable: "Cursor CLI (cursor-agent) could not be started.",
  cursor_acp_protocol: "Cursor CLI (ACP) ended the turn without a valid ACP answer.",
  cursor_acp_cancelled: "Cursor CLI (ACP) cancelled the turn.",
  cursor_acp_turn_limit: "Cursor CLI (ACP) stopped at its turn request limit before finishing.",
  cursor_acp_model_unproven: "Cursor CLI (ACP) did not confirm the requested model.",
  cursor_acp_model_switched: "Cursor CLI (ACP) switched away from the requested model during the turn.",
};

function failure(code: CursorAcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("cursor-acp", "failure", { code });
  if (code === "cursor_acp_auth_required") {
    return {
      type: "error",
      status: 401,
      errorType: "authentication_error",
      code,
      message: detail || CURSOR_SIGN_IN_HINT,
    };
  }
  const status = code === "cursor_acp_unavailable" || code === "cursor_acp_grok_binary" ? 503 : 502;
  const message = code === "cursor_acp_grok_binary" && detail
    ? detail
    : detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  return {
    type: "error",
    status,
    errorType: status === 503 ? "api_error" : "upstream_error",
    code,
    message,
  };
}

function invalidRequest(
  code: "cursor_acp_model_not_offered" | "cursor_acp_tool_catalog" | "cursor_acp_invalid_proxy" | "unsupported_input_modality",
  message: string,
): ErrorEvent {
  debugProviderDiagnostic("cursor-acp", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message };
}

function wireModelId(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
}

export interface CursorAcpDeps {
  spawn?: CursorAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<CursorVersionProbe>;
  createWorkspace?: () => Promise<CursorTurnWorkspace>;
  reap?: (child: CursorAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  profileHome?: string;
  sessionMode?: CursorSessionMode;
  clientVersion?: string;
  turnTimeoutMs?: number;
  liveTtlMs?: number;
  resumeTtlMs?: number;
}

export function createCursorAcpAdapter(provider: OcxProviderConfig, deps: CursorAcpDeps = {}): ProviderAdapter {
  const tracked = new WeakMap<CursorAcpChild, () => void>();
  const spawnChild: CursorAcpSpawn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultCursorAcpSpawn)(binary, args, options);
    if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackCursorChild(child));
    return child;
  };
  const resolveBinary = deps.resolveBinary ?? (() => resolveCursorBinary(deps.hostEnv));
  const makeWorkspace = deps.createWorkspace ?? (() => createCursorTurnWorkspace(getConfigDir()));
  const reap = async (child: CursorAcpChild, immediate = false): Promise<void> => {
    await (deps.reap
      ? deps.reap(child)
      : reapCursorProcessTree(child, { graceMs: immediate ? 0 : KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS }));
    tracked.get(child)?.();
    tracked.delete(child);
  };
  const cleanup = async (workspace: CursorTurnWorkspace, child?: CursorAcpChild): Promise<void> => {
    if (child) await reap(child);
    await workspace.remove();
  };
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;
  const desiredMode: CursorSessionMode = deps.sessionMode ?? "agent";

  return {
    name: "cursor-acp",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || CURSOR_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield failure("cursor_acp_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emit: (event: AdapterEvent) => void) {
      if (incoming.abortSignal?.aborted) return;

      const requested = wireModelId(parsed.modelId);
      const binary = resolveBinary();
      if (!binary) {
        emit(failure("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT));
        return;
      }
      const executable = readCursorExecutable(binary);
      if (!executable) {
        emit(failure("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT));
        return;
      }

      let configDir: string | undefined;
      try {
        configDir = await prepareCursorConfigDir(deps.profileHome);
      } catch (error) {
        emit(failure("cursor_acp_unavailable", error instanceof CursorConfigDirError ? error.message : "config dir error"));
        return;
      }

      // Probe `--version` (cached per executable identity) to reject Grok Build unified binaries early.
      let probeWorkspaceFailed = false;
      const runVersion = async (path: string): Promise<string | undefined> => {
        let probeWs: CursorTurnWorkspace | undefined;
        try {
          try {
            probeWs = await makeWorkspace();
          } catch {
            probeWorkspaceFailed = true;
            return undefined;
          }
          const probeEnv = cursorAcpProbeEnv(probeWs, { hostEnv: deps.hostEnv, configDir });
          const res = await runCursorCliCommand(path, ["--version"], {
            cwd: probeWs.dir,
            env: probeEnv,
            timeoutMs: VERSION_TIMEOUT_MS,
            maxBytes: 4096,
            signal: incoming.abortSignal,
            spawn: spawnChild,
            reap: child => reap(child),
          });
          return res?.ok ? res.stdout : undefined;
        } finally {
          await probeWs?.remove().catch(() => {});
        }
      };
      const version = deps.probeVersion
        ? await deps.probeVersion(executable.path, incoming.abortSignal)
        : await probeCursorVersion(executable.path, runVersion, path => sharesGrokBuildBinary(path, deps.hostEnv));
      if (incoming.abortSignal?.aborted) return;
      if (!version.ok) {
        if (probeWorkspaceFailed) {
          emit(failure("cursor_acp_unavailable", "no private workspace could be created"));
        } else if (version.reason === "grok_unified" || version.reason === "grok_binary") {
          emit(failure("cursor_acp_grok_binary", version.message));
        } else {
          emit(failure("cursor_acp_unavailable", version.message));
        }
        return;
      }

      let resolvedApiKey: string | undefined;
      try {
        resolvedApiKey = resolveCursorConfiguredApiKey(provider.apiKey);
      } catch (error) {
        emit(failure(
          "cursor_acp_auth_required",
          error instanceof CursorCredentialReferenceError ? error.message : CURSOR_SIGN_IN_HINT,
        ));
        return;
      }

      let toolsKey: string;
      try {
        toolsKey = canonicalToolsKey(parsed);
      } catch (error) {
        emit(invalidRequest(
          "cursor_acp_tool_catalog",
          error instanceof CursorToolCatalogError ? error.message : "The client tool catalog could not be prepared.",
        ));
        return;
      }
      const systemKey = systemPromptKey(parsed);
      const effectiveHostEnv = deps.hostEnv ?? process.env;
      const effectiveConfigDir = configDir ?? effectiveHostEnv.CURSOR_CONFIG_DIR?.trim() ?? null;
      const effectiveCred = resolvedApiKey
        || effectiveHostEnv.CURSOR_API_KEY?.trim()
        || effectiveHostEnv.CURSOR_AUTH_TOKEN?.trim()
        || "";
      const credDigest = createHash("sha256").update(effectiveCred).digest("hex");
      const profileKey = JSON.stringify([effectiveConfigDir, desiredMode, provider.proxy ?? null, provider.noProxy ?? null, credDigest]);

      let kept = takeKeptCursorSession(parsed, requested, profileKey, executable.identity);
      if (kept?.reaping) {
        try { await kept.reaping; } catch { kept = undefined; }
      }
      if (kept?.live && (kept.live.toolsKey !== toolsKey || kept.live.executableIdentity !== executable.identity)) {
        const reaping = kept.live.release();
        kept.live = undefined;
        kept.liveTail = undefined;
        try { await reaping; } catch { kept = undefined; }
      }

      let workspace: CursorTurnWorkspace;
      try {
        workspace = kept?.workspace ?? await makeWorkspace();
      } catch {
        emit(failure("cursor_acp_unavailable", "no private workspace could be created"));
        return;
      }

      let networkEnv: Record<string, string>;
      try {
        networkEnv = cursorAcpNetworkEnv(workspace, provider, { hostEnv: deps.hostEnv, configDir, apiKey: resolvedApiKey });
      } catch (error) {
        if (kept?.live) await kept.live.release().catch(() => {});
        await cleanup(workspace);
        if (error instanceof InvalidProviderEgressError) {
          emit(invalidRequest("cursor_acp_invalid_proxy", "The Cursor ACP provider proxy configuration is invalid."));
          return;
        }
        throw error;
      }

      let tools: StagedCursorTools;
      try {
        // Live child reuse never sends session/new or session/resume, so build only the in-memory
        // capture map without leaving an unused `turn-*/client-tools.json` copy on disk.
        const writeCatalog = !kept?.live;
        const toolDir = writeCatalog && kept && parsed.context.tools?.length
          ? await mkdtemp(join(workspace.tmp, "turn-"))
          : workspace.tmp;
        tools = await stageCursorClientTools(parsed, toolDir, { writeCatalog });
      } catch (error) {
        if (kept?.live) await kept.live.release().catch(() => {});
        await cleanup(workspace);
        emit(invalidRequest(
          "cursor_acp_tool_catalog",
          error instanceof CursorToolCatalogError ? error.message : "The client tool catalog could not be prepared.",
        ));
        return;
      }

      try {
        await driveTurn({
          binary: executable.path,
          executableIdentity: executable.identity,
          networkEnv,
          workspace,
          tools,
          parsed,
          incoming,
          emit,
          requested,
          systemKey,
          toolsKey,
          profileKey,
          resumeFrom: kept,
        });
      } catch (error) {
        if (!(error instanceof CursorAcpCleanupError)) throw error;
        emit({ type: "error", status: 502, errorType: "upstream_error", code: "cursor_acp_protocol", message: error.message });
      }
    },
  };

  async function driveTurn(turn: {
    binary: string;
    executableIdentity: string;
    networkEnv: Record<string, string>;
    workspace: CursorTurnWorkspace;
    tools: StagedCursorTools;
    parsed: OcxParsedRequest;
    incoming: IncomingMeta;
    emit: (event: AdapterEvent) => void;
    requested: string;
    systemKey: string;
    toolsKey: string;
    profileKey: string;
    resumeFrom?: CursorResumeCandidate;
  }): Promise<void> {
    const { tools, workspace, parsed, incoming, emit, requested, systemKey, toolsKey, profileKey } = turn;
    const owner = parsed._acpResumeOwner;
    let resumeFrom = turn.resumeFrom;
    const live = resumeFrom?.live;

    let child: CursorAcpChild;
    try {
      child = live?.child ?? spawnChild(turn.binary, [...CURSOR_ACP_DEFAULT_ARGS], {
        cwd: workspace.dir,
        env: turn.networkEnv,
      });
    } catch {
      await cleanup(workspace);
      emit(failure("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT));
      return;
    }

    type Pending = "initialize" | "session/new" | "session/resume" | "session/load" | "set_mode" | "set_model" | "prompt";
    const outstanding = new Map<JsonRpcId, Pending>();
    let nextId = live?.nextId ?? 1;
    let supportsResume = live?.supportsResume ?? false;
    let supportsLoad = live?.supportsLoad ?? false;
    let allowsImage = live?.allowsImage ?? false;
    let systemOnSession = false;
    let sessionId: string | undefined = live ? resumeFrom?.sessionId : undefined;
    let lastConfigOptions: unknown = live?.configOptions;
    let lastModes: unknown = live?.modes;
    let state: AcpConfigOption[] = parseConfigOptions(live?.configOptions) ?? [];
    let hasModelSelector = state.some(opt => opt.type === "select" && (opt.category === "model" || opt.id === "model"));
    let prompting = false;
    let promptReplied = false;
    let promptIdSent: JsonRpcId | undefined;
    let settled = false;
    let spawnFailed = false;
    let sawFrame = Boolean(live);
    let buffer = resumeFrom?.liveTail ?? "";
    let totalBytes = 0;
    let emittedText = "";
    let provisionalUsage: OcxUsage | undefined;
    let promptReplyUsage: OcxUsage | undefined;
    let contextCheckpoint: number | undefined;
    const withContextCheckpoint = (usage: OcxUsage | undefined): OcxUsage | undefined => {
      if (usage) {
        return contextCheckpoint !== undefined && usage.contextTotalTokens === undefined
          ? { ...usage, contextTotalTokens: contextCheckpoint }
          : usage;
      }
      return contextCheckpoint !== undefined
        ? { inputTokens: contextCheckpoint, outputTokens: 0, contextTotalTokens: contextCheckpoint }
        : undefined;
    };
    const todos = new CursorTodoTracker();

    type CapturedTool = NonNullable<ReturnType<StagedCursorTools["capture"]>>;
    let pendingTool: CapturedTool | undefined;
    let pendingToolSettleScheduled = false;
    const batchTools: CapturedTool[] = [];
    const batchIds = new Set<string>();
    const permissionCancelledCalls = new Set<string>();
    const rejectedToolCalls = new Set<string>(live?.seenToolCalls ?? []);
    let deferredPromptOutcome:
      | { kind: "done"; stopReason?: "max_tokens"; usage?: OcxUsage }
      | { kind: "cancelled" }
      | undefined;

    let detachTurn = (): void => {};
    let cancelWaitCleanup = (): void => {};
    let resolveTurn!: () => void;
    let rejectTurn!: (error: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const { stdin, stdout, stderr } = child;

    const send = (frame: Record<string, unknown>): void => {
      if (stdin && !stdin.destroyed) stdin.write(`${JSON.stringify(frame)}\n`);
    };
    const request = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
      const id = nextId++;
      outstanding.set(id, kind);
      send(build(id));
    };

    const turnTimer = setTimeout(() => finish(failure("cursor_acp_protocol", "timed out")), turnTimeoutMs);

    const onAbort = (): void => {
      if (settled) return;
      if (!sessionId || !prompting || promptReplied || !stdout) return finish(undefined, true);
      incoming.abortSignal?.removeEventListener("abort", onAbort);
      clearTimeout(turnTimer);
      detachTurn();
      let tail = buffer;
      let done = false;
      const settle = (): void => {
        if (done) return;
        done = true;
        cancelWaitCleanup();
        finish(undefined, true);
      };
      const onData = (chunk: string): void => {
        tail += chunk;
        for (let end = tail.indexOf("\n"); end >= 0; end = tail.indexOf("\n")) {
          const line = tail.slice(0, end);
          tail = tail.slice(end + 1);
          try {
            const frame = classifyFrame(JSON.parse(line));
            if (frame.kind === "response" && frame.id === promptIdSent) return settle();
          } catch { /* ignore */ }
        }
        if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
      };
      const timer = setTimeout(settle, CANCEL_GRACE_MS);
      cancelWaitCleanup = () => {
        clearTimeout(timer);
        stdout.off("data", onData);
        child.off("close", settle);
      };
      stdout.on("data", onData);
      child.once("close", settle);
      send(sessionCancelFrame(sessionId));
    };

    function goLive(pending: string): LiveCursorChild | undefined {
      if (
        !stdin || !stdout || stdin.destroyed || stdin.writableEnded
        || stdout.destroyed || stdout.readableEnded
        || child.exitCode !== null || child.signalCode !== null
      ) {
        return undefined;
      }
      detachTurn();
      buffer = "";
      const seenToolCalls = new Set<string>([...rejectedToolCalls, ...batchIds, ...permissionCancelledCalls]);
      if (pendingTool) seenToolCalls.add(pendingTool.id);
      let tail = "";
      let gone = false;
      let released: Promise<void> | undefined;
      const detach = (): void => {
        stdout.off("data", onIdle);
        child.off("close", onGone);
      };
      const liveHandle: LiveCursorChild = {
        child,
        nextId,
        configOptions: lastConfigOptions,
        modes: lastModes,
        allowsImage,
        supportsResume,
        supportsLoad,
        toolsKey,
        executableIdentity: turn.executableIdentity,
        profileKey,
        seenToolCalls,
        claim: () => {
          detach();
          if (
            gone || child.exitCode !== null || child.signalCode !== null
            || stdin.destroyed || stdin.writableEnded || stdout.destroyed || stdout.readableEnded
          ) {
            return undefined;
          }
          const handed = tail;
          tail = "";
          return handed;
        },
        release: () => {
          if (!released) {
            detach();
            const endInput = (): void => { try { stdin.end(); } catch { /* ignore */ } };
            // Windows confirms a tree only while its leader lives, so there EOF waits for the kill.
            if (process.platform !== "win32") endInput();
            try { stdout.destroy(); } catch { /* ignore */ }
            released = reap(child);
            if (process.platform === "win32") void released.then(endInput, endInput);
          }
          return released;
        },
      };
      const onIdle = (chunk: string): void => {
        tail += chunk;
        for (let i = tail.indexOf("\n"); i >= 0; i = tail.indexOf("\n")) {
          const line = tail.slice(0, i);
          tail = tail.slice(i + 1);
          try {
            const frame = JSON.parse(line) as {
              method?: unknown;
              params?: { sessionId?: unknown; update?: { sessionUpdate?: unknown; toolCallId?: unknown; configOptions?: unknown } };
            };
            const update = frame.params?.update;
            if (typeof update?.toolCallId === "string") seenToolCalls.add(update.toolCallId);
            if (
              frame.method === "session/update"
              && (frame.params?.sessionId === undefined || frame.params.sessionId === sessionId)
              && update?.sessionUpdate === "config_option_update"
            ) {
              if (!parseConfigOptions(update.configOptions)) {
                gone = true;
              } else {
                liveHandle.configOptions = update.configOptions;
              }
            }
          } catch { /* ignore */ }
        }
        if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
      };
      const onGone = (): void => { gone = true; };
      if (pending) onIdle(pending);
      stdout.on("data", onIdle);
      child.on("close", onGone);
      return liveHandle;
    }

    function buildAssistantPrefixMessage(emittedTools: readonly CapturedTool[]): OcxMessage {
      const parts: OcxAssistantContentPart[] = [];
      if (emittedText.trim()) parts.push({ type: "text", text: emittedText });
      for (const tool of emittedTools) {
        parts.push({ type: "toolCall", id: tool.callId, name: tool.wireName, arguments: tool.args });
      }
      return { role: "assistant", content: parts, timestamp: 0 };
    }

    async function keepAfterToolCancel(emittedTools: readonly CapturedTool[], terminal: AdapterEvent): Promise<void> {
      let tail = buffer;
      buffer = "";
      let replied = promptReplied;
      const reply = promptReplied ? undefined : await new Promise<Record<string, unknown> | undefined>(resolve => {
        const onEnd = (): void => done();
        const done = (value?: Record<string, unknown>): void => {
          clearTimeout(timer);
          incoming.abortSignal?.removeEventListener("abort", onCallerAbort);
          stdout?.off("data", onData);
          stdout?.off("end", onEnd);
          stdout?.off("close", onEnd);
          if (value) replied = true;
          resolve(value);
        };
        const timer = setTimeout(done, CANCEL_SETTLE_MS);
        const onCallerAbort = (): void => done();
        incoming.abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
        const onData = (chunk: string): void => {
          tail += chunk;
          for (let i = tail.indexOf("\n"); i >= 0; i = tail.indexOf("\n")) {
            const line = tail.slice(0, i);
            tail = tail.slice(i + 1);
            try {
              const frame = JSON.parse(line) as {
                id?: unknown;
                method?: unknown;
                result?: unknown;
                params?: { sessionId?: unknown; toolCall?: Record<string, unknown>; update?: Record<string, unknown> };
              };
              // Apply the same active tool-status & dedup rules during cancel-wait so failed
              // siblings never sneak in, while permission-cancelled siblings remain eligible.
              if (frame.method === "session/request_permission" && frame.id !== undefined) {
                send(permissionCancelledFrame(frame.id as JsonRpcId));
                const permCall = frame.params?.toolCall;
                const permId = typeof permCall?.toolCallId === "string" ? permCall.toolCallId : undefined;
                if (permId && !rejectedToolCalls.has(permId) && permId !== pendingTool?.id) {
                  permissionCancelledCalls.add(permId);
                  if (!batchIds.has(permId)) {
                    const sib = tools.capture(permCall, true);
                    if (sib) {
                      batchIds.add(permId);
                      batchTools.push(sib);
                    }
                  }
                }
                continue;
              }
              const u = frame.params?.sessionId === sessionId ? frame.params?.update : undefined;
              if (u?.sessionUpdate === "config_option_update" && parseConfigOptions(u.configOptions)) {
                lastConfigOptions = u.configOptions;
              }
              if (
                u && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")
                && typeof u.toolCallId === "string"
                && u.toolCallId !== pendingTool?.id
              ) {
                const callId = u.toolCallId;
                const status = u.status;
                if (status === "failed" || (status === "cancelled" && !permissionCancelledCalls.has(callId))) {
                  rejectedToolCalls.add(callId);
                  permissionCancelledCalls.delete(callId);
                  if (batchIds.delete(callId)) {
                    const idx = batchTools.findIndex(item => item.id === callId);
                    if (idx >= 0) batchTools.splice(idx, 1);
                  }
                } else if (!batchIds.has(callId) && !rejectedToolCalls.has(callId)) {
                  const sib = tools.capture(u, true);
                  if (sib) {
                    batchIds.add(callId);
                    batchTools.push(sib);
                  }
                }
              }
              if (frame.id === promptIdSent && frame.result && typeof frame.result === "object") {
                return done(frame.result as Record<string, unknown>);
              }
            } catch { /* ignore */ }
          }
          if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
        };
        stdout?.on("data", onData);
        stdout?.once("end", onEnd);
        stdout?.once("close", onEnd);
        send(sessionCancelFrame(sessionId!));
      });
      const replyUsage = withContextCheckpoint(reply ? mapCursorAcpUsage(reply.usage) : undefined);
      if (replyUsage && terminal.type === "done") terminal.usage = replyUsage;
      if (incoming.abortSignal?.aborted || !owner || owner.signal.aborted) {
        try { stdout?.destroy(); } catch { /* ignore */ }
        await reap(child, true);
        await workspace.remove().catch(() => {});
        return;
      }
      const allEmitted = [...emittedTools, ...batchTools.filter(b => !emittedTools.includes(b))];
      const prefixMessages = [...parsed.context.messages, buildAssistantPrefixMessage(allEmitted)];
      const lv = replied ? goLive(tail) : undefined;
      if (lv) {
        keepCursorSession({
          owner,
          sessionId: sessionId!,
          workspace,
          model: requested,
          systemKey,
          toolsKey,
          profileKey,
          executableIdentity: turn.executableIdentity,
          prefixMessages,
          lastToolCallIds: allEmitted.map(t => t.callId),
          supportsResume,
          supportsLoad,
          live: lv,
          liveTtlMs: deps.liveTtlMs,
          resumeTtlMs: deps.resumeTtlMs,
        });
        return;
      }
      try { stdout?.destroy(); } catch { /* ignore */ }
      await reap(child);
      if (supportsResume || supportsLoad) {
        keepCursorSession({
          owner,
          sessionId: sessionId!,
          workspace,
          model: requested,
          systemKey,
          toolsKey,
          profileKey,
          executableIdentity: turn.executableIdentity,
          prefixMessages,
          lastToolCallIds: allEmitted.map(t => t.callId),
          supportsResume,
          supportsLoad,
          liveTtlMs: deps.liveTtlMs,
          resumeTtlMs: deps.resumeTtlMs,
        });
      } else {
        await workspace.remove().catch(() => {});
      }
    }

    async function keepAfterEndTurn(): Promise<LiveCursorChild | undefined> {
      const lv = goLive(buffer);
      if (lv) return lv;
      try { stdout?.destroy(); } catch { /* ignore */ }
      await reap(child);
      return undefined;
    }

    function finish(terminal: AdapterEvent | undefined, aborted = false, refusal?: { error: unknown }): void {
      if (settled) return;
      settled = true;
      cancelWaitCleanup();
      clearTimeout(turnTimer);
      incoming.abortSignal?.removeEventListener("abort", onAbort);
      const isToolUse = terminal?.type === "done" && terminal.stopReason === "tool_use"
        && Boolean(pendingTool) && Boolean(sessionId) && !aborted && !incoming.abortSignal?.aborted;
      const keepTool = Boolean(owner) && isToolUse;
      const keepEndTurn = Boolean(owner) && !keepTool
        && terminal?.type === "done" && !terminal.stopReason && promptReplied
        && Boolean(sessionId) && !aborted && !incoming.abortSignal?.aborted;
      const initialTools = pendingTool ? [pendingTool, ...batchTools] : [];
      let endLive: LiveCursorChild | undefined;
      const reaped = (
        keepTool
          ? keepAfterToolCancel(initialTools, terminal!)
          : keepEndTurn
            ? keepAfterEndTurn().then(lv => { endLive = lv; })
            : aborted && !spawnFailed
              ? reap(child, true).then(() => workspace.remove())
              : cleanup(workspace, spawnFailed ? undefined : child)
      ).catch(error => {
        if (!refusal || !(error instanceof CursorAcpCleanupError)) throw error;
      });
      if (!keepTool && !keepEndTurn) {
        try { stdout?.destroy(); } catch { /* ignore */ }
      }
      void reaped.then(() => {
        if (keepEndTurn) {
          if (owner && !aborted && !incoming.abortSignal?.aborted && (endLive || supportsResume || supportsLoad)) {
            const prefixMessages = [...parsed.context.messages, buildAssistantPrefixMessage([])];
            keepCursorSession({
              owner,
              sessionId: sessionId!,
              workspace,
              model: requested,
              systemKey,
              toolsKey,
              profileKey,
              executableIdentity: turn.executableIdentity,
              prefixMessages,
              supportsResume,
              supportsLoad,
              ...(endLive ? { live: endLive } : {}),
              liveTtlMs: deps.liveTtlMs,
              resumeTtlMs: deps.resumeTtlMs,
            });
          } else {
            const release = endLive ? endLive.release() : Promise.resolve();
            void release.then(() => workspace.remove().catch(() => {}), () => {});
          }
        }
        if (!aborted && !incoming.abortSignal?.aborted && terminal) {
          if (terminal.type === "done" && terminal.stopReason === "tool_use") {
            for (const event of pendingTool?.events ?? []) emit(event);
            for (const sib of batchTools) {
              for (const event of sib.events) emit(event);
            }
          }
          emit(terminal);
        }
        if (refusal) rejectTurn(refusal.error);
        else resolveTurn();
      }).catch(rejectTurn);
    }

    const fail = (code: CursorAcpFailureCode, detail?: string): void => finish(failure(code, detail));

    let startNewSession = (): void => {};

    function checkModelBeforePrompt(): boolean {
      if (!hasModelSelector) {
        if (requested === "auto") return true;
        if (prompting && sessionId) send(sessionCancelFrame(sessionId));
        fail(prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
        return false;
      }
      if (requested === "auto") {
        const autoProof = proveCursorModel(state, "selected", "auto");
        if (autoProof.ok) return true;
        // If Cursor did not list "auto" explicitly, keep its default selected model.
        const initialAuto = proveCursorModel(state, "initial", "auto");
        if (!initialAuto.ok && initialAuto.reason === "requested_not_offered") return true;
        fail(prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
        return false;
      }
      const proof = proveCursorModel(state, "selected", requested);
      if (proof.ok) return true;
      if (prompting && sessionId) send(sessionCancelFrame(sessionId));
      fail(prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
      return false;
    }

    function sendPrompt(): void {
      if (settled) return;
      if (!checkModelBeforePrompt()) return;
      const refuse = (error: unknown): void => finish(undefined, false, { error });
      try {
        const promptBlocks = resumeFrom
          ? buildCursorAcpPromptBlocks(resumeFrom.delta, false)
          : buildCursorAcpPromptBlocks(parsed, !systemOnSession, systemOnSession ? undefined : tools.instruction);
        if (!allowsImage && promptBlocks.some(block => block.type === "image")) {
          return finish(invalidRequest("unsupported_input_modality", "This Cursor ACP session did not advertise image input."));
        }
        const promptId = nextId++;
        promptIdSent = promptId;
        const promptLine = `${JSON.stringify(sessionPromptFrame(promptId, sessionId!, promptBlocks))}\n`;
        if (Buffer.byteLength(promptLine, "utf8") > MAX_ACP_LINE_BYTES) {
          return finish(invalidRequest("unsupported_input_modality", "The Cursor ACP prompt exceeds the maximum frame size."));
        }
        const decision = incoming.sendBudget?.reserveDispatch({ sendClass: "transient", targetKey: CURSOR_ACP_IDENTITY_URL });
        if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
        const permit = decision?.permit;
        const dispatch = async (): Promise<void> => {
          try {
            await Promise.resolve();
            if (settled) return;
            if (incoming.abortSignal?.aborted) return onAbort();
            if (!checkModelBeforePrompt()) return;
            if (!stdin || stdin.destroyed || stdin.writableEnded) return fail("cursor_acp_protocol", "prompt pipe closed");
            incoming.beforePhysicalSend?.();
            if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
            prompting = true;
            incoming.onPhysicalSend?.({ ordinal: 1 });
            outstanding.set(promptId, "prompt");
            stdin.write(promptLine);
          } catch (error) {
            refuse(error);
          }
        };
        const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
        void sending.catch(refuse).finally(() => permit?.release());
      } catch (error) {
        if (error instanceof UnsupportedCursorAcpMedia) {
          return finish(invalidRequest("unsupported_input_modality", error.message));
        }
        refuse(error);
      }
    }

    function selectModelAndPrompt(): void {
      if (!hasModelSelector) {
        if (requested === "auto") {
          sendPrompt();
          return;
        }
        fail("cursor_acp_model_unproven");
        return;
      }
      const proof = proveCursorModel(state, "initial", requested);
      if (!proof.ok) {
        if (requested === "auto" && proof.reason === "requested_not_offered") {
          sendPrompt();
          return;
        }
        if (proof.reason === "requested_not_offered" || proof.reason === "requested_ambiguous") {
          finish(invalidRequest("cursor_acp_model_not_offered", `The requested model "${requested}" is not offered by Cursor CLI.`));
          return;
        }
        fail("cursor_acp_model_unproven");
        return;
      }
      if (currentSelection(proof.selector)?.value !== proof.target.value) {
        request("set_model", id => setConfigOptionFrame(id, sessionId!, proof.selector.id, proof.target.value));
        return;
      }
      sendPrompt();
    }

    function schedulePendingToolSettle(): void {
      if (pendingToolSettleScheduled) return;
      pendingToolSettleScheduled = true;
      queueMicrotask(() => {
        pendingToolSettleScheduled = false;
        if (settled || incoming.abortSignal?.aborted) return;
        if (pendingTool) {
          const toolUsage = withContextCheckpoint(promptReplyUsage ?? provisionalUsage);
          finish({ type: "done", stopReason: "tool_use", endTurn: false, ...(toolUsage ? { usage: toolUsage } : {}) });
          return;
        }
        const deferred = deferredPromptOutcome;
        deferredPromptOutcome = undefined;
        if (!deferred) return;
        if (deferred.kind === "cancelled") return fail("cursor_acp_cancelled");
        if (tools.required) return fail("cursor_acp_protocol", "required client tool was not called");
        const finalUsage = withContextCheckpoint(deferred.usage ?? provisionalUsage);
        finish({
          type: "done",
          ...(finalUsage ? { usage: finalUsage } : {}),
          ...(deferred.stopReason ? { stopReason: deferred.stopReason } : {}),
        });
      });
    }

    function captureClientCall(call: unknown, permission = false): boolean {
      if (!prompting || settled || incoming.abortSignal?.aborted) return false;
      const record = call && typeof call === "object" && !Array.isArray(call)
        ? call as Record<string, unknown>
        : undefined;
      const id = typeof record?.toolCallId === "string" ? record.toolCallId : undefined;
      const status = record?.status;
      if (id && rejectedToolCalls.has(id)) return true;
      if (id && pendingTool && id !== pendingTool.id) {
        if (status === "failed" || (status === "cancelled" && !permissionCancelledCalls.has(id))) {
          rejectedToolCalls.add(id);
          permissionCancelledCalls.delete(id);
          if (batchIds.delete(id)) {
            const idx = batchTools.findIndex(item => item.id === id);
            if (idx >= 0) batchTools.splice(idx, 1);
          }
          return true;
        }
        if (batchIds.has(id)) {
          if (permission) permissionCancelledCalls.add(id);
          return true;
        }
        if (promptReplied) return true;
        const sib = tools.capture(call, true);
        if (sib) {
          if (permission) permissionCancelledCalls.add(id);
          batchIds.add(id);
          batchTools.push(sib);
        }
        return true;
      }
      if (id && (status === "failed" || (status === "cancelled" && !permissionCancelledCalls.has(id)))) {
        rejectedToolCalls.add(id);
        permissionCancelledCalls.delete(id);
        if (pendingTool?.id === id) {
          pendingTool = batchTools.shift();
          if (pendingTool) {
            batchIds.delete(pendingTool.id);
            schedulePendingToolSettle();
          }
        }
        return true;
      }
      if (deferredPromptOutcome) return false;
      const captured = tools.capture(call);
      if (!captured) return false;
      if (permission && (!pendingTool || pendingTool.id === captured.id)) {
        permissionCancelledCalls.add(captured.id);
      }
      if (pendingTool) return true;
      pendingTool = captured;
      schedulePendingToolSettle();
      return true;
    }

    function onReply(kind: Pending, result: unknown, error: { code?: unknown; message?: string } | undefined): void {
      if (error) {
        const authHint = classifyCursorAuthError(error);
        if (authHint) return fail("cursor_acp_auth_required", authHint);
        if (kind === "session/resume" || kind === "session/load") {
          // Stale or unknown session ID: fall back cleanly to a fresh session with full prompt.
          resumeFrom = undefined;
          startNewSession();
          return;
        }
        const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
        return fail("cursor_acp_protocol", `${kind} failed${code !== undefined ? `, code ${code}` : ""}`);
      }

      const r = result && typeof result === "object" && !Array.isArray(result)
        ? result as Record<string, unknown>
        : {};

      if (kind === "initialize") {
        if (r.protocolVersion !== 1) return fail("cursor_acp_protocol", "initialize: unsupported protocol version");
        const grokRefusal = cursorInitializeRefusal(r);
        if (grokRefusal) return fail("cursor_acp_grok_binary", grokRefusal);
        const caps = r.agentCapabilities as {
          loadSession?: unknown;
          promptCapabilities?: { image?: boolean };
          sessionCapabilities?: { systemPrompt?: unknown; resume?: unknown };
        } | undefined;
        allowsImage = caps?.promptCapabilities?.image === true;
        const systemSupport = detectAcpSystemPromptSupport(r.agentCapabilities);
        const system = [acpSystemText(parsed), tools.instruction].filter(Boolean).join("\n\n");
        systemOnSession = Boolean(system) && systemSupport;
        const resumeCap = caps?.sessionCapabilities?.resume;
        supportsResume = resumeCap === true || (Boolean(resumeCap) && typeof resumeCap === "object" && !Array.isArray(resumeCap));
        supportsLoad = caps?.loadSession === true;

        startNewSession = () => request("session/new", id =>
          sessionNewFrame(id, workspace.dir, systemOnSession ? system : undefined, tools.servers),
        );
        if (resumeFrom && supportsResume) {
          request("session/resume", id => sessionResumeFrame(id, resumeFrom!.sessionId, workspace.dir, tools.servers));
        } else if (resumeFrom && supportsLoad) {
          request("session/load", id => sessionLoadFrame(id, resumeFrom!.sessionId, workspace.dir, tools.servers));
        } else {
          resumeFrom = undefined;
          startNewSession();
        }
        return;
      }

      if (kind === "session/new" || kind === "session/resume" || kind === "session/load") {
        const resolvedId = typeof r.sessionId === "string" && r.sessionId
          ? r.sessionId
          : (kind === "session/resume" || kind === "session/load") ? resumeFrom?.sessionId : undefined;
        if (!resolvedId) return fail("cursor_acp_protocol", `${kind}: missing sessionId`);
        sessionId = resolvedId;
        if (r.configOptions !== undefined) {
          const parsedOptions = parseConfigOptions(r.configOptions);
          if (!parsedOptions) return fail("cursor_acp_protocol", `${kind}: malformed configOptions`);
          state = parsedOptions;
          lastConfigOptions = r.configOptions;
          hasModelSelector = state.some(opt => opt.type === "select" && (opt.category === "model" || opt.id === "model"));
        }
        if (r.modes !== undefined) lastModes = r.modes;
        const parsedModes = parseCursorModes(lastModes);
        const targetMode = selectCursorSessionMode(desiredMode, parsedModes);
        if (targetMode && parsedModes?.currentModeId !== targetMode) {
          request("set_mode", id => sessionSetModeFrame(id, sessionId!, targetMode));
          return;
        }
        selectModelAndPrompt();
        return;
      }

      if (kind === "set_mode") {
        selectModelAndPrompt();
        return;
      }

      if (kind === "set_model") {
        if (r.configOptions !== undefined) {
          const parsedOptions = parseConfigOptions(r.configOptions);
          if (!parsedOptions) return fail("cursor_acp_model_unproven");
          state = parsedOptions;
          lastConfigOptions = r.configOptions;
        } else if (hasModelSelector) {
          // Some cursor-agent builds answer `{}` to set_config_option without echoing configOptions;
          // update both `state` and `lastConfigOptions` so a kept live child retains the selection.
          const proof = proveCursorModel(state, "initial", requested);
          if (proof.ok) {
            state = state.map(opt => opt.id === proof.selector.id ? { ...opt, currentValue: proof.target.value } : opt);
            if (Array.isArray(lastConfigOptions)) {
              lastConfigOptions = lastConfigOptions.map(rawOpt =>
                rawOpt && typeof rawOpt === "object" && !Array.isArray(rawOpt)
                && (rawOpt as Record<string, unknown>).id === proof.selector.id
                  ? { ...(rawOpt as Record<string, unknown>), currentValue: proof.target.value }
                  : rawOpt,
              );
            }
          }
        }
        sendPrompt();
        return;
      }

      // prompt reply
      promptReplied = true;
      promptReplyUsage = mapCursorAcpUsage(r.usage) ?? promptReplyUsage;
      const finalUsage = withContextCheckpoint(promptReplyUsage ?? provisionalUsage);
      const terminal = acpTerminal(r.stopReason, incoming.abortSignal?.aborted === true);
      if (terminal.kind === "aborted") return finish(undefined, true);
      if (terminal.kind === "error") {
        if (terminal.code === "cursor_acp_cancelled" && pendingTool && permissionCancelledCalls.has(pendingTool.id)) {
          deferredPromptOutcome = { kind: "cancelled" };
          return;
        }
        return fail(terminal.code);
      }
      if (terminal.kind === "refusal") {
        return finish({ type: "incomplete", reason: "content_filter", retryable: false, ...(finalUsage ? { usage: finalUsage } : {}) });
      }
      if (pendingTool) {
        deferredPromptOutcome = { kind: "done", stopReason: terminal.stopReason, usage: promptReplyUsage };
        return;
      }
      if (tools.required) return fail("cursor_acp_protocol", "required client tool was not called");
      finish({
        type: "done",
        ...(finalUsage ? { usage: finalUsage } : {}),
        ...(terminal.stopReason ? { stopReason: terminal.stopReason } : {}),
      });
    }

    function handle(raw: unknown): void {
      const frame = classifyFrame(raw);
      if (frame.kind === "invalid") return fail("cursor_acp_protocol", "malformed frame");
      if (frame.kind === "request") {
        if (frame.method === "session/request_permission") {
          send(permissionCancelledFrame(frame.id));
          const params = frame.params as { sessionId?: unknown; toolCall?: unknown } | undefined;
          if (sessionId && (params?.sessionId === undefined || params.sessionId === sessionId)) {
            captureClientCall(params?.toolCall, true);
          }
          return;
        }
        const extOutcome = handleCursorExtRequest(frame.method, frame.params, todos);
        if (extOutcome.handled) {
          send(extResultFrame(frame.id, extOutcome.response));
          if (prompting) emit({ type: "heartbeat" });
          return;
        }
        send(methodNotFoundFrame(frame.id));
        return;
      }
      if (frame.kind === "response") {
        const kind = outstanding.get(frame.id);
        if (!kind) return fail("cursor_acp_protocol", "unexpected reply");
        outstanding.delete(frame.id);
        return onReply(kind, frame.result, frame.error);
      }
      // Notification
      if (frame.method.startsWith("cursor/")) {
        handleCursorExtNotification(frame.method, frame.params, todos);
        if (prompting) emit({ type: "heartbeat" });
        return;
      }
      if (frame.method !== "session/update") return;
      todos.observeUpdate(frame.params);
      const params = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
      if (!sessionId) return;
      // Ignore child subagent session updates on the root output stream, keeping heartbeat alive.
      if (params?.sessionId !== undefined && params.sessionId !== sessionId) {
        if (prompting) emit({ type: "heartbeat" });
        return;
      }
      const update = params?.update;
      if (!update || typeof update !== "object" || Array.isArray(update)) return;
      if (update.sessionUpdate === "config_option_update") {
        const parsedOptions = parseConfigOptions(update.configOptions);
        if (!parsedOptions) {
          if (hasModelSelector) fail(prompting ? "cursor_acp_model_switched" : "cursor_acp_model_unproven");
          return;
        }
        state = parsedOptions;
        lastConfigOptions = update.configOptions;
        hasModelSelector = state.some(opt => opt.type === "select" && (opt.category === "model" || opt.id === "model"));
        if (prompting && !checkModelBeforePrompt()) return;
        if (prompting) emit({ type: "heartbeat" });
        return;
      }
      if (!prompting) return;
      if (update.sessionUpdate === "usage_update") {
        const nextUsage = mapCursorAcpUsageUpdate(update, provisionalUsage);
        if (nextUsage) {
          provisionalUsage = nextUsage;
          if (nextUsage.contextTotalTokens !== undefined) contextCheckpoint = nextUsage.contextTotalTokens;
        }
        emit({ type: "heartbeat" });
        return;
      }
      if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && captureClientCall(update)) {
        return;
      }
      for (const event of acpUpdateToEvents(update)) {
        if (event.type === "text_delta") emittedText += event.text;
        emit(event);
      }
    }

    function flush(rawLine: string): void {
      if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) {
        return fail("cursor_acp_protocol", "frame over line limit");
      }
      const line = rawLine.trim();
      if (!line || settled) return;
      let parsedFrame: unknown;
      try {
        parsedFrame = JSON.parse(line);
      } catch {
        if (sawFrame || line.startsWith("{")) fail("cursor_acp_protocol", "malformed frame");
        return;
      }
      sawFrame = true;
      try {
        handle(parsedFrame);
      } catch {
        fail("cursor_acp_protocol", "malformed frame");
      }
    }

    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    const onChildError = (error: NodeJS.ErrnoException): void => {
      spawnFailed = cursorSpawnCreatedNoProcess(child, error);
      fail("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT);
    };
    const onChildClose = (code: number | null): void => {
      if (settled) return;
      flush(buffer);
      buffer = "";
      if (settled) return;
      if (!stdin || !stdout || !stderr) return fail("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT);
      fail("cursor_acp_protocol", `exited before answering${typeof code === "number" ? `, exit code ${code}` : ""}`);
    };
    const onStdoutData = (chunk: string): void => {
      if (settled) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_ACP_TOTAL_BYTES) return fail("cursor_acp_protocol", "output over turn limit");
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        flush(line);
        if (settled) return;
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) {
        fail("cursor_acp_protocol", "frame over line limit");
      }
    };
    const onStdoutEnd = (): void => {
      const tail = buffer;
      buffer = "";
      flush(tail);
      if (!settled) fail("cursor_acp_protocol", "stdout ended before answering");
    };

    detachTurn = () => {
      child.off("error", onChildError);
      child.off("close", onChildClose);
      stdout?.off("data", onStdoutData);
      stdout?.off("end", onStdoutEnd);
    };

    child.on("error", onChildError);
    child.on("close", onChildClose);
    if (!stdin || !stdout || !stderr) return finished;
    if (!live) {
      child.on("error", () => {});
      stdin.on("error", () => {});
      stderr.on("data", () => {});
      stdout.setEncoding("utf8");
    }
    stdout.on("data", onStdoutData);
    stdout.on("end", onStdoutEnd);

    if (incoming.abortSignal?.aborted) {
      onAbort();
    } else if (live && resumeFrom) {
      // Already-initialized live process: skip initialize/session/new and go straight to prompt!
      selectModelAndPrompt();
    } else {
      request("initialize", id => initializeFrame(id, deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0"));
    }

    await finished;
  }
}
