// Cursor CLI probe parsers and live model discovery (`--version`, `status`, `--list-models`, and auth
// error classification).
import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import { NdjsonLineDecoder, parseAcpAgentCapabilities } from "../acp-core/framing";
import { writeJsonRpcFrame } from "../acp-core/turn-io";
import { AcpCleanupError, acpSpawnCreatedNoProcess, runBoundedCliCommand } from "../acp-core/process";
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
import { initializeFrame } from "./acp";
import { CURSOR_SIGN_IN_HINT, cursorAcpNetworkEnv, cursorAcpProbeEnv, prepareCursorConfigDir } from "./env";
import {
  CursorAcpTreeCleanupError,
  createCursorTurnWorkspace,
  defaultCursorAcpSpawn,
  reapCursorProcessTree,
  type CursorAcpChild,
  type CursorAcpSpawn,
  type CursorTurnWorkspace,
} from "./process";
import { trackCursorChild } from "./shutdown";

export { CURSOR_SIGN_IN_HINT };

const MAX_PROBE_STDOUT_BYTES = 1024 * 1024;
const VERSION_TIMEOUT_MS = 15_000;
const STATUS_TIMEOUT_MS = 15_000;
const MODELS_TIMEOUT_MS = 20_000;
const REAP_TIMEOUT_MS = 5_000;

type CursorAuthStatus = "authenticated" | "unauthenticated" | "unknown";

interface CursorStatusResult {
  status: CursorAuthStatus;
  email?: string;
}

/** Parse human-readable `cursor-agent status` output. */
export function parseCursorStatus(output: string): CursorStatusResult {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const lower = line.toLowerCase();
    if (lower.includes("not logged in") || lower.includes("not signed in") || lower.includes("logged out")) {
      return { status: "unauthenticated" };
    }
    for (const marker of ["logged in as ", "signed in as "]) {
      const idx = lower.indexOf(marker);
      if (idx >= 0) {
        const account = line.slice(idx + marker.length).trim();
        return account ? { status: "authenticated", email: account } : { status: "authenticated" };
      }
    }
  }
  return { status: "unknown" };
}

interface CursorCliModel {
  id: string;
  name: string;
  isDefault: boolean;
  isCurrent: boolean;
}

/**
 * Parse `cursor-agent --list-models` rows of shape `<id> - <label>`, ignoring headings and
 * stripping trailing `(default)` / `(current)` markers while recording them.
 */
export function parseCursorListModels(output: string): CursorCliModel[] {
  const models: CursorCliModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const sep = trimmed.indexOf(" - ");
    if (sep < 0) continue;
    const id = trimmed.slice(0, sep).trim();
    const rawLabel = trimmed.slice(sep + 3).trim();
    if (!id || /\s/.test(id) || !rawLabel) continue;
    let isDefault = false;
    let isCurrent = false;
    let end = rawLabel.length;
    while (end > 0) {
      while (end > 0 && /\s/.test(rawLabel[end - 1]!)) end--;
      if (end >= 9) {
        const suffix = rawLabel.slice(end - 9, end).toLowerCase();
        if (suffix === "(default)") { isDefault = true; end -= 9; continue; }
        if (suffix === "(current)") { isCurrent = true; end -= 9; continue; }
      }
      break;
    }
    const label = rawLabel.slice(0, end);
    if (!label || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: label, isDefault, isCurrent });
  }
  return models;
}

/** Classify a Cursor ACP / CLI error into an actionable sign-in hint on auth failures. */
export function classifyCursorAuthError(error: { code?: unknown; message?: unknown } | undefined): string | undefined {
  if (!error) return undefined;
  if (error.code === 401 || error.code === -32000) return CURSOR_SIGN_IN_HINT;
  const message = typeof error.message === "string" ? error.message.toLowerCase() : "";
  if (
    message.includes("401")
    || message.includes("not logged in")
    || message.includes("not signed in")
    || message.includes("authentication")
    || message.includes("unauthorized")
    || message.includes("auth required")
  ) {
    return CURSOR_SIGN_IN_HINT;
  }
  return undefined;
}

/** Execute a short bounded `cursor-agent` subcommand (`--version`, `status`, `--list-models`). */
export async function runCursorCliCommand(
  binary: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    maxBytes?: number;
    signal?: AbortSignal;
    spawn?: CursorAcpSpawn;
    reap?: (child: CursorAcpChild) => Promise<void>;
  },
): Promise<{ ok: boolean; stdout: string } | undefined> {
  const baseSpawn = options.spawn ?? defaultCursorAcpSpawn;
  const tracked = new WeakMap<CursorAcpChild, () => void>();
  const spawnWithTrack: CursorAcpSpawn = (bin, argv, opts) => {
    const child = baseSpawn(bin, argv, opts);
    if (!options.spawn && child.pid !== undefined) tracked.set(child, trackCursorChild(child));
    return child;
  };
  try {
    const result = await runBoundedCliCommand(binary, args, {
      label: "Cursor ACP",
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs,
      maxStdoutBytes: options.maxBytes ?? MAX_PROBE_STDOUT_BYTES,
      signal: options.signal,
      spawn: spawnWithTrack,
      reap: async child => {
        try {
          if (options.reap) await options.reap(child);
          else await reapCursorProcessTree(child, { graceMs: 500, reapTimeoutMs: REAP_TIMEOUT_MS });
          tracked.get(child)?.();
          tracked.delete(child);
        } catch (error) {
          if (!(error instanceof CursorAcpTreeCleanupError) || error.platform !== "win32") throw error;
        }
      },
    });
    if (options.signal?.aborted || result.aborted || result.timedOut || result.overflowed || result.spawnFailed || result.exitCode === null) {
      return undefined;
    }
    return { ok: result.ok, stdout: result.stdout };
  } catch (error) {
    if (error instanceof AcpCleanupError) return undefined;
    return undefined;
  }
}

type CursorModalities = Array<"text" | "image" | "audio">;

type CursorDiscoveryResult =
  | { ok: true; version: string; models: Array<CursorCliModel & { inputModalities: CursorModalities }>; auth: CursorStatusResult }
  | { ok: false; reason: "provider" | "network" | "invalid_response"; error: string };

interface CursorDiscoveryDeps {
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, run: (path: string) => Promise<string | undefined>) => Promise<CursorVersionProbe>;
  createWorkspace?: () => Promise<CursorTurnWorkspace>;
  spawn?: CursorAcpSpawn;
  reap?: (child: CursorAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  profileHome?: string;
}

async function probeCursorCapabilities(
  binary: string,
  cwd: string,
  env: Record<string, string>,
  deps: CursorDiscoveryDeps,
): Promise<CursorModalities> {
  const child = (deps.spawn ?? defaultCursorAcpSpawn)(binary, [...CURSOR_ACP_DEFAULT_ARGS], { cwd, env });
  const release = !deps.spawn && child.pid !== undefined ? trackCursorChild(child) : undefined;
  let spawnFailed = false;
  try {
    const result = await new Promise<Record<string, unknown> | undefined>(resolve => {
      const decoder = new NdjsonLineDecoder({ allowLeadingBanners: true, maxTotalBytes: MAX_PROBE_STDOUT_BYTES });
      const timer = setTimeout(() => finish(), VERSION_TIMEOUT_MS);
      const finish = (reply?: Record<string, unknown>) => {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        resolve(reply);
      };
      const onData = (chunk: Buffer | string) => {
        const batch = decoder.push(chunk);
        if (batch.overflow || batch.invalidLines) return finish();
        for (const frame of batch.frames) {
          if (frame.kind !== "response" || frame.id !== 1) continue;
          const r = frame.result;
          return finish(r && typeof r === "object" && !Array.isArray(r) ? r as Record<string, unknown> : undefined);
        }
      };
      child.once("error", error => { spawnFailed = acpSpawnCreatedNoProcess(child, error); finish(); });
      child.once("close", () => finish());
      child.stdin?.on("error", () => finish());
      child.stderr?.resume();
      child.stdout?.on("data", onData);
      const init = initializeFrame(1, "1");
      if (!child.stdout || !writeJsonRpcFrame(child, init)) finish();
    });
    if (!result || result.protocolVersion !== 1) throw new Error("Cursor CLI did not confirm ACP capabilities.");
    const refusal = cursorInitializeRefusal(result);
    if (refusal) throw new Error(refusal);
    const caps = parseAcpAgentCapabilities(result.agentCapabilities);
    const modalities: CursorModalities = ["text"];
    if (caps.allowsImage) modalities.push("image");
    if (caps.allowsAudio) modalities.push("audio");
    return modalities;
  } finally {
    try {
      if (!spawnFailed) {
        if (deps.reap) await deps.reap(child);
        else await reapCursorProcessTree(child, { graceMs: 500, reapTimeoutMs: REAP_TIMEOUT_MS });
      }
      release?.();
    } finally {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }
}

/** Discover Cursor CLI installation, version (with Grok Build refusal), auth status, and live models. */
export async function discoverCursorAcpModels(
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy" | "apiKey">,
  deps: CursorDiscoveryDeps = {},
): Promise<CursorDiscoveryResult> {
  const binary = (deps.resolveBinary ?? (() => resolveCursorBinary(deps.hostEnv)))();
  const executable = binary ? readCursorExecutable(binary) : undefined;
  if (!executable) {
    return { ok: false, reason: "provider", error: CURSOR_ACP_INSTALL_HINT };
  }
  let workspace: CursorTurnWorkspace | undefined;
  try {
    workspace = await (deps.createWorkspace ?? (() => createCursorTurnWorkspace(getConfigDir())))();
    const configDir = await prepareCursorConfigDir(deps.profileHome);
    const probeEnv = cursorAcpProbeEnv(workspace, { hostEnv: deps.hostEnv, configDir });
    const runVersion = async (path: string): Promise<string | undefined> => {
      const res = await runCursorCliCommand(path, ["--version"], {
        cwd: workspace!.dir, env: probeEnv, timeoutMs: VERSION_TIMEOUT_MS, maxBytes: 4096,
        spawn: deps.spawn, reap: deps.reap,
      });
      return res?.ok ? res.stdout : undefined;
    };
    const version = deps.probeVersion
      ? await deps.probeVersion(executable.path, runVersion)
      : await probeCursorVersion(executable.path, runVersion, path => sharesGrokBuildBinary(path, probeEnv));
    if (!version.ok) return { ok: false, reason: "provider", error: version.message };

    const networkEnv = cursorAcpNetworkEnv(workspace, provider, { hostEnv: deps.hostEnv, configDir });
    const hasApiKey = Boolean(networkEnv.CURSOR_API_KEY || networkEnv.CURSOR_AUTH_TOKEN);
    const statusRes = await runCursorCliCommand(executable.path, ["status"], {
      cwd: workspace.dir, env: networkEnv, timeoutMs: STATUS_TIMEOUT_MS, spawn: deps.spawn, reap: deps.reap,
    });
    const auth: CursorStatusResult = hasApiKey
      ? { status: "authenticated" }
      : statusRes ? parseCursorStatus(statusRes.stdout) : { status: "unknown" };
    if (auth.status === "unauthenticated") return { ok: false, reason: "provider", error: CURSOR_SIGN_IN_HINT };

    const modelsRes = await runCursorCliCommand(executable.path, ["--list-models"], {
      cwd: workspace.dir, env: networkEnv, timeoutMs: MODELS_TIMEOUT_MS, spawn: deps.spawn, reap: deps.reap,
    });
    const models = modelsRes?.ok ? parseCursorListModels(modelsRes.stdout) : [];
    if (models.length === 0) {
      return { ok: false, reason: "invalid_response", error: "Cursor CLI model discovery returned no models." };
    }
    const inputModalities = await probeCursorCapabilities(executable.path, workspace.dir, networkEnv, deps);
    return { ok: true, version: version.version, models: models.map(model => ({ ...model, inputModalities })), auth };
  } catch (error) {
    return { ok: false, reason: "provider", error: error instanceof Error ? error.message : "Cursor CLI probe failed." };
  } finally {
    await workspace?.remove().catch(() => { /* best-effort workspace removal */ });
  }
}

export async function testCursorAcpProvider(
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy" | "apiKey">,
  deps?: CursorDiscoveryDeps,
) {
  const started = Date.now();
  const live = await discoverCursorAcpModels(provider, deps);
  const latencyMs = Date.now() - started;
  return live.ok
    ? { ok: true, latencyMs, models: live.models.length, message: `Connected (v${live.version}). ${live.models.length} models.` }
    : { ok: false, latencyMs, error: live.error };
}
