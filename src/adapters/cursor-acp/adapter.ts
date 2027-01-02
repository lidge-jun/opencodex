/**
 * Official Cursor CLI over the Agent Client Protocol (`cursor-agent --disable-auto-update acp`).
 * Keeps the existing Connect/protobuf `src/adapters/cursor/` adapter untouched while delegating
 * shared ACP framing, process/workspace lifecycle, scoped env, and session caching to `acp-core`.
 */
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { getConfigDir } from "../../config/paths";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { resolveAcpPromptBudgetBytes } from "../acp-core/budget";
import { wireModelId } from "../acp-core/framing";
import { CURSOR_ACP_IDENTITY_URL, cursorFailure, cursorInvalidRequest, type CursorSessionMode } from "./acp";
import {
  CURSOR_ACP_INSTALL_HINT,
  probeCursorVersion,
  readCursorExecutable,
  resolveCursorBinary,
  sharesGrokBuildBinary,
  type CursorExecutable,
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
import { CURSOR_SIGN_IN_HINT, runCursorCliCommand } from "./probe";
import {
  CursorAcpCleanupError,
  createCursorTurnWorkspace,
  defaultCursorAcpSpawn,
  reapCursorProcessTree,
  type CursorAcpChild,
  type CursorAcpSpawn,
  type CursorTurnWorkspace,
} from "./process";
import { systemPromptKey, takeKeptCursorSession, type CursorResumeCandidate } from "./session-cache";
import { trackCursorChild } from "./shutdown";
import { driveCursorTurn } from "./turn-driver";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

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

interface CursorRuntime {
  provider: OcxProviderConfig;
  deps: CursorAcpDeps;
  desiredMode: CursorSessionMode;
  turnTimeoutMs: number;
  resolveBinary: () => string | undefined;
  makeWorkspace: () => Promise<CursorTurnWorkspace>;
  spawnChild: CursorAcpSpawn;
  reap: (child: CursorAcpChild, immediate?: boolean) => Promise<void>;
  cleanup: (workspace: CursorTurnWorkspace, child?: CursorAcpChild) => Promise<void>;
}

function buildCursorProfileKey(
  provider: OcxProviderConfig,
  desiredMode: CursorSessionMode,
  configDir: string | undefined,
  resolvedApiKey: string | undefined,
  hostEnv: NodeJS.ProcessEnv,
): string {
  const effectiveConfigDir = configDir ?? hostEnv.CURSOR_CONFIG_DIR?.trim() ?? null;
  const effectiveCred = resolvedApiKey
    || hostEnv.CURSOR_API_KEY?.trim()
    || hostEnv.CURSOR_AUTH_TOKEN?.trim()
    || "";
  const credDigest = createHash("sha256").update(effectiveCred).digest("hex");
  return JSON.stringify([effectiveConfigDir, desiredMode, provider.proxy ?? null, provider.noProxy ?? null, credDigest]);
}

async function resolveCursorVersion(
  rt: CursorRuntime,
  executablePath: string,
  configDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ version: CursorVersionProbe; probeWorkspaceFailed: boolean }> {
  let probeWorkspaceFailed = false;
  const runVersion = async (path: string): Promise<string | undefined> => {
    let probeWs: CursorTurnWorkspace | undefined;
    try {
      try { probeWs = await rt.makeWorkspace(); } catch { probeWorkspaceFailed = true; return undefined; }
      const probeEnv = cursorAcpProbeEnv(probeWs, { hostEnv: rt.deps.hostEnv, configDir });
      const res = await runCursorCliCommand(path, ["--version"], {
        cwd: probeWs.dir, env: probeEnv, timeoutMs: VERSION_TIMEOUT_MS, maxBytes: 4096,
        signal, spawn: rt.spawnChild, reap: rt.reap,
      });
      return res?.ok ? res.stdout : undefined;
    } finally {
      await probeWs?.remove().catch(() => { /* best-effort workspace removal */ });
    }
  };
  const version = rt.deps.probeVersion
    ? await rt.deps.probeVersion(executablePath, signal)
    : await probeCursorVersion(executablePath, runVersion, path => sharesGrokBuildBinary(path, rt.deps.hostEnv));
  return { version, probeWorkspaceFailed };
}

interface PreparedCursorPreflight {
  executable: CursorExecutable;
  configDir: string | undefined;
  resolvedApiKey: string | undefined;
  toolsKey: string;
  systemKey: string;
  profileKey: string;
}

async function prepareCursorPreflight(
  rt: CursorRuntime,
  parsed: OcxParsedRequest,
  requested: string,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<PreparedCursorPreflight | undefined> {
  const binary = rt.resolveBinary();
  const executable = binary ? readCursorExecutable(binary) : undefined;
  if (!executable) {
    emit(cursorFailure("cursor_acp_unavailable", CURSOR_ACP_INSTALL_HINT));
    return undefined;
  }
  let configDir: string | undefined;
  try {
    configDir = await prepareCursorConfigDir(rt.deps.profileHome);
  } catch (error) {
    emit(cursorFailure("cursor_acp_unavailable", error instanceof CursorConfigDirError ? error.message : "config dir error"));
    return undefined;
  }
  const { version, probeWorkspaceFailed } = await resolveCursorVersion(rt, executable.path, configDir, incoming.abortSignal);
  if (incoming.abortSignal?.aborted) return undefined;
  if (!version.ok) {
    const msg = probeWorkspaceFailed ? "no private workspace could be created" : version.message;
    const code = !probeWorkspaceFailed && (version.reason === "grok_unified" || version.reason === "grok_binary")
      ? "cursor_acp_grok_binary" : "cursor_acp_unavailable";
    emit(cursorFailure(code, msg));
    return undefined;
  }
  let resolvedApiKey: string | undefined;
  try {
    resolvedApiKey = resolveCursorConfiguredApiKey(rt.provider.apiKey);
  } catch (error) {
    emit(cursorFailure("cursor_acp_auth_required", error instanceof CursorCredentialReferenceError ? error.message : CURSOR_SIGN_IN_HINT));
    return undefined;
  }
  let toolsKey: string;
  try {
    toolsKey = canonicalToolsKey(parsed);
  } catch (error) {
    emit(cursorInvalidRequest("cursor_acp_tool_catalog", error instanceof CursorToolCatalogError ? error.message : "The client tool catalog could not be prepared."));
    return undefined;
  }
  const systemKey = systemPromptKey(parsed);
  const profileKey = buildCursorProfileKey(rt.provider, rt.desiredMode, configDir, resolvedApiKey, rt.deps.hostEnv ?? process.env);
  return { executable, configDir, resolvedApiKey, toolsKey, systemKey, profileKey };
}

async function claimKeptForTurn(
  parsed: OcxParsedRequest,
  requested: string,
  preflight: PreparedCursorPreflight,
): Promise<CursorResumeCandidate | undefined> {
  let kept = takeKeptCursorSession(parsed, requested, preflight.profileKey, preflight.executable.identity);
  if (kept?.reaping) {
    try { await kept.reaping; } catch { kept = undefined; }
  }
  if (kept?.live && (kept.live.toolsKey !== preflight.toolsKey || kept.live.executableIdentity !== preflight.executable.identity)) {
    const reaping = kept.live.release();
    kept.live = undefined;
    kept.liveTail = undefined;
    try { await reaping; } catch { kept = undefined; }
  }
  return kept;
}

async function runCursorTurn(
  rt: CursorRuntime,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<void> {
  if (incoming.abortSignal?.aborted) return;
  const requested = wireModelId(parsed.modelId);
  const preflight = await prepareCursorPreflight(rt, parsed, requested, incoming, emit);
  if (!preflight) return;

  const kept = await claimKeptForTurn(parsed, requested, preflight);
  let workspace: CursorTurnWorkspace;
  try {
    workspace = kept?.workspace ?? await rt.makeWorkspace();
  } catch {
    emit(cursorFailure("cursor_acp_unavailable", "no private workspace could be created"));
    return;
  }

  let networkEnv: Record<string, string>;
  try {
    networkEnv = cursorAcpNetworkEnv(workspace, rt.provider, {
      hostEnv: rt.deps.hostEnv, configDir: preflight.configDir, apiKey: preflight.resolvedApiKey,
    });
  } catch (error) {
    if (kept?.live) await kept.live.release().catch(() => { /* best-effort live child release */ });
    await rt.cleanup(workspace);
    if (error instanceof InvalidProviderEgressError) {
      emit(cursorInvalidRequest("cursor_acp_invalid_proxy", "The Cursor ACP provider proxy configuration is invalid."));
      return;
    }
    throw error;
  }

  let tools: StagedCursorTools;
  try {
    const writeCatalog = !kept?.live;
    const toolDir = writeCatalog && kept && parsed.context.tools?.length
      ? await mkdtemp(join(workspace.tmp, "turn-"))
      : workspace.tmp;
    tools = await stageCursorClientTools(parsed, toolDir, { writeCatalog });
  } catch (error) {
    if (kept?.live) await kept.live.release().catch(() => { /* best-effort live child release */ });
    await rt.cleanup(workspace);
    emit(cursorInvalidRequest("cursor_acp_tool_catalog", error instanceof CursorToolCatalogError ? error.message : "The client tool catalog could not be prepared."));
    return;
  }

  try {
    await driveCursorTurn({
      binary: preflight.executable.path, executableIdentity: preflight.executable.identity,
      networkEnv, workspace, tools, parsed, incoming, emit, requested, budgetBytes: resolveAcpPromptBudgetBytes(rt.provider, requested),
      systemKey: preflight.systemKey, toolsKey: preflight.toolsKey, profileKey: preflight.profileKey,
      desiredMode: rt.desiredMode,
      clientVersion: rt.deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0",
      turnTimeoutMs: rt.turnTimeoutMs, liveTtlMs: rt.deps.liveTtlMs, resumeTtlMs: rt.deps.resumeTtlMs,
      spawnChild: rt.spawnChild, reap: rt.reap, cleanup: rt.cleanup, resumeFrom: kept,
    });
  } catch (error) {
    if (!(error instanceof CursorAcpCleanupError)) throw error;
    emit(cursorFailure("cursor_acp_protocol", error.message));
  }
}

export function createCursorAcpAdapter(provider: OcxProviderConfig, deps: CursorAcpDeps = {}): ProviderAdapter {
  const tracked = new WeakMap<CursorAcpChild, () => void>();
  const spawnChild: CursorAcpSpawn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultCursorAcpSpawn)(binary, args, options);
    if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackCursorChild(child));
    return child;
  };
  const reap = async (child: CursorAcpChild, immediate = false): Promise<void> => {
    await (deps.reap
      ? deps.reap(child)
      : reapCursorProcessTree(child, { graceMs: immediate ? 0 : KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS }));
    tracked.get(child)?.();
    tracked.delete(child);
  };
  const rt: CursorRuntime = {
    provider,
    deps,
    desiredMode: deps.sessionMode ?? "agent",
    turnTimeoutMs: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
    resolveBinary: deps.resolveBinary ?? (() => resolveCursorBinary(deps.hostEnv)),
    makeWorkspace: deps.createWorkspace ?? (() => createCursorTurnWorkspace(getConfigDir())),
    spawnChild,
    reap,
    cleanup: async (workspace, child) => {
      if (child) await reap(child);
      await workspace.remove();
    },
  };

  return {
    name: "cursor-acp",
    reportsPhysicalSends: true,
    buildRequest: () => ({ url: provider.baseUrl || CURSOR_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" }),
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield cursorFailure("cursor_acp_protocol", "runTurn only");
    },
    runTurn: (parsed, incoming, emit) => runCursorTurn(rt, parsed, incoming, emit),
  };
}
