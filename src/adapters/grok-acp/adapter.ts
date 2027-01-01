/**
 * 1st-class multi-profile `Grok Build (ACP)` adapter (`grok-acp`). Bounded POSIX PGID / Windows
 * process-tree reaping + synchronous exit-time process registry, supervised parked/live session
 * reuse via `createAcpSessionPool`, and capture-only client-tool hook surface (`AcpCaptureHooks`).
 */
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { resolveAcpPromptBudgetBytes } from "../acp-core/budget";
import { stageCursorClientTools, type StagedCursorTools } from "../cursor-acp/client-tools";
import { getConfigDir } from "../../config/paths";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { wireModelId } from "../acp-core/framing";
import { killOrphanedGroup } from "../coding-agent/turn";
import { InvalidProviderEgressError } from "../acp-core/env";
import {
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
  type AcpResumeCandidate,
  type AcpSessionPool,
} from "../acp-core/session";
import {
  GROK_ACP_DEFAULT_ARGS,
  GROK_ACP_INSTALL_HINT,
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
import { GROK_NEEDS_LOGIN_MESSAGE } from "./quota";
import { grokErrorEvent } from "./errors";
import { runGrokAcpTurn } from "./turn-driver";

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const REAP_TIMEOUT_MS = 5_000;

const defaultSessionPool = createAcpSessionPool({
  shutdownKey: "grok-acp-sessions",
  includeToolCallsAnchor: true,
  onShutdownIncomplete: () => grokProcessRegistry.killAll(),
});

/** CLIs whose group has had its last signal. */
const swept = new WeakSet<AcpChildProcess>();

function effectiveProfileKey(
  baseKey: string,
  provider: Pick<OcxProviderConfig, "proxy" | "noProxy">,
): string {
  const noProxy = Array.isArray(provider.noProxy) ? provider.noProxy.join(",") : (provider.noProxy ?? "");
  return JSON.stringify([baseKey, provider.proxy ?? null, noProxy]);
}

interface GrokAcpDeps {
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

interface GrokRuntime {
  provider: OcxProviderConfig;
  deps: GrokAcpDeps;
  pool: AcpSessionPool;
  configDir: string;
  turnTimeoutMs: number;
  launchArgs: string[];
  resolveBinary: () => string | undefined;
  makeWorkspace: () => Promise<AcpTurnWorkspace>;
  spawnChild: AcpSpawnFn;
  reap: (child: AcpChildProcess, immediate?: boolean) => Promise<void>;
}

async function resolveGrokVersion(
  rt: GrokRuntime,
  executablePath: string,
  profileDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<{ version: GrokVersionProbe; probeWorkspaceFailed: boolean }> {
  let probeWorkspaceFailed = false;
  const runVersion = async (path: string): Promise<string | undefined> => {
    let probeWs: AcpTurnWorkspace | undefined;
    try {
      try { probeWs = await rt.makeWorkspace(); } catch { probeWorkspaceFailed = true; return undefined; }
      const env = grokAcpProbeEnv(probeWs, { hostEnv: rt.deps.hostEnv, profileDir });
      const res = await runBoundedCliCommand(path, ["--version"], {
        label: GROK_ACP_DISPLAY_NAME, cwd: probeWs.dir, env, timeoutMs: VERSION_TIMEOUT_MS,
        maxStdoutBytes: 4096, signal, spawn: rt.spawnChild, reap: child => rt.reap(child),
      });
      return res.ok ? res.stdout : undefined;
    } finally {
      await probeWs?.remove().catch(() => { /* best-effort workspace removal */ });
    }
  };
  const version = rt.deps.probeVersion
    ? await rt.deps.probeVersion(executablePath, signal)
    : await probeGrokVersion(executablePath, runVersion);
  return { version, probeWorkspaceFailed };
}

async function releaseAbortedResume(
  resumed: AcpResumeCandidate | undefined,
  workspace?: AcpTurnWorkspace,
): Promise<void> {
  if (resumed?.live) {
    try { await resumed.live.release(); } catch { return; }
  }
  const ws = workspace ?? resumed?.workspace;
  if (ws) await ws.remove().catch(() => { /* best-effort workspace removal */ });
}

async function prepareGrokExecution(
  rt: GrokRuntime,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
  profile: GrokProfileLaunchSpec,
  resumed: AcpResumeCandidate | undefined,
): Promise<{ workspace: AcpTurnWorkspace; childEnv: Record<string, string>; tools: StagedCursorTools } | undefined> {
  let workspace: AcpTurnWorkspace;
  if (resumed) {
    workspace = resumed.workspace;
  } else {
    try { workspace = await rt.makeWorkspace(); } catch {
      emit(grokErrorEvent("grok_acp_unavailable", "Could not create a private Grok workspace."));
      return undefined;
    }
  }
  if (incoming.abortSignal?.aborted) { await releaseAbortedResume(resumed, workspace); return undefined; }

  let childEnv: Record<string, string>;
  try {
    childEnv = grokAcpNetworkEnv(workspace, rt.provider, { hostEnv: rt.deps.hostEnv, profileDir: profile.profileDir });
  } catch (error) {
    await releaseAbortedResume(resumed, workspace);
    emit(grokErrorEvent("grok_acp_invalid_proxy", error instanceof InvalidProviderEgressError ? error.message : "Invalid proxy configuration for Grok Build (ACP)."));
    return undefined;
  }
  if (incoming.abortSignal?.aborted) { await releaseAbortedResume(resumed, workspace); return undefined; }
  let tools: StagedCursorTools;
  try {
    const writeCatalog = !resumed?.live;
    const tmp = writeCatalog && resumed && parsed.context.tools?.length && parsed.options.toolChoice !== "none"
      ? await mkdtemp(join(workspace.tmp, "turn-")) : workspace.tmp;
    tools = await stageCursorClientTools(parsed, tmp, { writeCatalog, providerLabel: GROK_ACP_DISPLAY_NAME });
  } catch {
    await releaseAbortedResume(resumed, workspace);
    emit(grokErrorEvent("grok_acp_tool_catalog", "The client tool catalog could not be prepared for Grok Build (ACP)."));
    return undefined;
  }
  if (incoming.abortSignal?.aborted) { await releaseAbortedResume(resumed, workspace); return undefined; }
  return { workspace, childEnv, tools };
}

async function runGrokTurn(
  rt: GrokRuntime,
  parsed: OcxParsedRequest,
  incoming: IncomingMeta,
  emit: (event: AdapterEvent) => void,
): Promise<void> {
  if (incoming.abortSignal?.aborted) return;
  const requestedModel = wireModelId(parsed.modelId);
  const binary = rt.resolveBinary();
  const executable = binary ? readGrokExecutable(binary) : undefined;
  if (!executable) { emit(grokErrorEvent("grok_acp_unavailable", GROK_ACP_INSTALL_HINT)); return; }

  let profile: GrokProfileLaunchSpec;
  try {
    const selected = rt.deps.profileName ?? grokProfileStore.selectedName(rt.configDir);
    profile = launchForGrokProfile(selected, { root: rt.deps.profileRoot, requireSignedIn: rt.deps.requireSignedInProfile ?? true });
  } catch (error) {
    emit(grokErrorEvent("grok_acp_needs_login", error instanceof AcpProfileError ? error.message : GROK_NEEDS_LOGIN_MESSAGE));
    return;
  }

  const sessionProfileKey = effectiveProfileKey(profile.profileKey, rt.provider);
  const { version, probeWorkspaceFailed } = await resolveGrokVersion(rt, executable.path, profile.profileDir, incoming.abortSignal);
  if (incoming.abortSignal?.aborted) return;
  if (!version.ok) {
    emit(grokErrorEvent("grok_acp_unavailable", probeWorkspaceFailed ? "Could not create a private Grok workspace." : version.message));
    return;
  }

  let toolsKey: string;
  try { toolsKey = canonicalToolsDigest(parsed); } catch (error) {
    emit(grokErrorEvent("grok_acp_tool_catalog", error instanceof AcpToolDigestError ? error.message : "The client tool catalog could not be hashed."));
    return;
  }
  const systemKey = canonicalSystemPromptHash(parsed);
  const owner = parsed._acpResumeOwner;
  let resumed: AcpResumeCandidate | undefined = owner
    ? rt.pool.take({ owner, parsed, model: requestedModel, systemKey, toolsKey, profileKey: sessionProfileKey, executableIdentity: executable.identity })
    : undefined;
  if (resumed?.reaping) { try { await resumed.reaping; } catch { resumed = undefined; } }
  if (incoming.abortSignal?.aborted) { await releaseAbortedResume(resumed); return; }

  const prepared = await prepareGrokExecution(rt, parsed, incoming, emit, profile, resumed);
  if (!prepared) return;

  let child: AcpChildProcess;
  if (resumed?.live) {
    child = resumed.live.child;
  } else {
    const effectiveArgs = profile.leaderSocket && !rt.deps.launchArgs
      ? [...rt.launchArgs, "--leader-socket", profile.leaderSocket]
      : rt.launchArgs;
    try {
      child = rt.spawnChild(executable.path, effectiveArgs, { cwd: prepared.workspace.dir, env: prepared.childEnv });
    } catch {
      await prepared.workspace.remove().catch(() => { /* best-effort workspace removal */ });
      emit(grokErrorEvent("grok_acp_unavailable", GROK_ACP_INSTALL_HINT));
      return;
    }
  }

  await runGrokAcpTurn({
    child, workspace: prepared.workspace, parsed, incoming, emit, requestedModel, systemKey, toolsKey, sessionProfileKey,
    executableIdentity: executable.identity, resumed, allowUnprovenModel: rt.deps.allowUnprovenModel ?? false,
    clientVersion: rt.deps.clientVersion ?? "2.100.0", turnTimeoutMs: rt.turnTimeoutMs,
    liveTtlMs: rt.deps.liveTtlMs, resumeTtlMs: rt.deps.resumeTtlMs,
    tools: prepared.tools, budgetBytes: resolveAcpPromptBudgetBytes(rt.provider, requestedModel),
    pool: rt.pool, captureHooks: rt.deps.captureHooks, reap: rt.reap,
  });
}

export function createGrokAcpAdapter(provider: OcxProviderConfig, deps: GrokAcpDeps = {}): ProviderAdapter {
  const tracked = new WeakMap<AcpChildProcess, () => void>();
  const configDir = deps.configDir ?? getConfigDir();
  const spawnChild: AcpSpawnFn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultAcpSpawn)(binary, args, options);
    const { pid } = child;
    if (!deps.spawn && pid !== undefined) {
      tracked.set(child, trackGrokProcess(child));
      // What the CLI leaves in its group ends with it; a later reap must not signal a recycled PGID.
      if (process.platform !== "win32") {
        child.once("exit", () => {
          swept.add(child);
          killOrphanedGroup(pid);
        });
      }
    }
    return child;
  };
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
      try { child.stdout?.destroy(); } catch { /* already closed */ }
      try { child.stderr?.destroy(); } catch { /* already closed */ }
    }
    tracked.get(child)?.();
    tracked.delete(child);
  };

  const rt: GrokRuntime = {
    provider,
    deps,
    pool: deps.sessionPool ?? defaultSessionPool,
    configDir,
    turnTimeoutMs: deps.turnTimeoutMs ?? TURN_TIMEOUT_MS,
    launchArgs: deps.launchArgs ? [...deps.launchArgs] : [...GROK_ACP_DEFAULT_ARGS],
    resolveBinary: deps.resolveBinary ?? (() => resolveGrokBinary(deps.hostEnv)),
    makeWorkspace: deps.createWorkspace ?? (() => createPrivateTurnWorkspace({
      home: configDir, prefix: "ocx-grok-acp-", label: GROK_ACP_DISPLAY_NAME,
    })),
    spawnChild,
    reap,
  };

  return {
    name: GROK_ACP_PROVIDER_ID,
    reportsPhysicalSends: true,
    buildRequest: () => ({ url: provider.baseUrl || GROK_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" }),
    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield grokErrorEvent("grok_acp_protocol", "Grok Build (ACP) is a runTurn-only adapter.");
    },
    runTurn: (parsed, incoming, emit) => runGrokTurn(rt, parsed, incoming, emit),
  };
}
