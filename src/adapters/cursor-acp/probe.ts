/**
 * Cursor CLI probe parsers and live model discovery (`--version`, `status`, `--list-models`,
 * and auth error classification). Mirrors GOAT2 `goat2-engine-cursor/src/probe.rs` and `flavor.rs`.
 */
import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import {
  CURSOR_ACP_INSTALL_HINT,
  probeCursorVersion,
  readCursorExecutable,
  resolveCursorBinary,
  sharesGrokBuildBinary,
  type CursorVersionProbe,
} from "./binary";
import { cursorAcpNetworkEnv, cursorAcpProbeEnv, prepareCursorConfigDir } from "./env";
import {
  CursorAcpTreeCleanupError,
  createCursorTurnWorkspace,
  cursorSpawnCreatedNoProcess,
  defaultCursorAcpSpawn,
  reapCursorProcessTree,
  type CursorAcpChild,
  type CursorAcpSpawn,
  type CursorTurnWorkspace,
} from "./process";
import { trackCursorChild } from "./shutdown";

export const CURSOR_SIGN_IN_HINT =
  "Sign in with Cursor (`cursor-agent login`) or add CURSOR_API_KEY in provider settings.";

const MAX_PROBE_STDOUT_BYTES = 1024 * 1024;
const VERSION_TIMEOUT_MS = 15_000;
const STATUS_TIMEOUT_MS = 15_000;
const MODELS_TIMEOUT_MS = 20_000;
const REAP_TIMEOUT_MS = 5_000;

export type CursorAuthStatus = "authenticated" | "unauthenticated" | "unknown";

export interface CursorStatusResult {
  status: CursorAuthStatus;
  email?: string;
}

/**
 * Parse human-readable `cursor-agent status` output.
 * Unknown text is never treated as proof of authentication.
 */
export function parseCursorStatus(output: string): CursorStatusResult {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const lower = line.toLowerCase();
    if (
      lower.includes("not logged in")
      || lower.includes("not signed in")
      || lower.includes("logged out")
    ) {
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

export interface CursorCliModel {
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
        if (suffix === "(default)") {
          isDefault = true;
          end -= 9;
          continue;
        }
        if (suffix === "(current)") {
          isCurrent = true;
          end -= 9;
          continue;
        }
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

/**
 * Classify a Cursor ACP / CLI error into an actionable sign-in hint when it represents an
 * authentication failure (`401`, `-32000`, `not logged in`, `authentication`, etc.).
 */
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
  const spawnChild = options.spawn ?? defaultCursorAcpSpawn;
  const maxBytes = options.maxBytes ?? MAX_PROBE_STDOUT_BYTES;
  let child: CursorAcpChild | undefined;
  let releaseTracking: (() => void) | undefined;
  let spawnFailed = false;
  let stdout = "";
  let overflowed = false;
  try {
    child = spawnChild(binary, args, { cwd: options.cwd, env: options.env });
    if (!options.spawn && child.pid !== undefined) {
      releaseTracking = trackCursorChild(child);
    }
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish(undefined);
      const timer = setTimeout(onAbort, options.timeoutMs);
      child!.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = cursorSpawnCreatedNoProcess(child!, error);
        finish(undefined);
      });
      child!.once("close", finish);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) return onAbort();
      const { stdin, stdout: out, stderr } = child!;
      if (!stdin || !out || !stderr) return;
      out.setEncoding("utf8");
      let bytes = 0;
      out.on("data", (chunk: string) => {
        if (overflowed) return;
        const next = bytes + Buffer.byteLength(chunk, "utf8");
        if (next > maxBytes) {
          overflowed = true;
          return;
        }
        bytes = next;
        stdout += chunk;
      });
      stderr.on("data", () => {});
      stdin.on("error", () => {});
      stdin.end();
    });
    if (!spawnFailed && child) {
      try {
        if (options.reap) await options.reap(child);
        else await reapCursorProcessTree(child, { graceMs: 500, reapTimeoutMs: REAP_TIMEOUT_MS });
        releaseTracking?.();
      } catch (error) {
        if (!(error instanceof CursorAcpTreeCleanupError) || error.platform !== "win32") return undefined;
      } finally {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
      }
    }
    if (options.signal?.aborted || overflowed || exitCode === undefined) return undefined;
    return { ok: exitCode === 0, stdout };
  } catch {
    return undefined;
  }
}

export type CursorDiscoveryResult =
  | { ok: true; version: string; models: CursorCliModel[]; auth: CursorStatusResult }
  | { ok: false; reason: "provider" | "network" | "invalid_response"; error: string };

export interface CursorDiscoveryDeps {
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, run: (path: string) => Promise<string | undefined>) => Promise<CursorVersionProbe>;
  createWorkspace?: () => Promise<CursorTurnWorkspace>;
  spawn?: CursorAcpSpawn;
  reap?: (child: CursorAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
  profileHome?: string;
}

/**
 * Discover Cursor CLI installation, version (with Grok Build refusal), auth status, and live
 * models via `cursor-agent --version`, `status`, and `--list-models`.
 */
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
        cwd: workspace!.dir,
        env: probeEnv,
        timeoutMs: VERSION_TIMEOUT_MS,
        maxBytes: 4096,
        spawn: deps.spawn,
        reap: deps.reap,
      });
      return res?.ok ? res.stdout : undefined;
    };
    const version = deps.probeVersion
      ? await deps.probeVersion(executable.path, runVersion)
      : await probeCursorVersion(executable.path, runVersion, path => sharesGrokBuildBinary(path, probeEnv));
    if (!version.ok) {
      return { ok: false, reason: "provider", error: version.message };
    }
    const networkEnv = cursorAcpNetworkEnv(workspace, provider, { hostEnv: deps.hostEnv, configDir });
    const hasApiKey = Boolean(networkEnv.CURSOR_API_KEY || networkEnv.CURSOR_AUTH_TOKEN);
    const statusRes = await runCursorCliCommand(executable.path, ["status"], {
      cwd: workspace.dir,
      env: networkEnv,
      timeoutMs: STATUS_TIMEOUT_MS,
      spawn: deps.spawn,
      reap: deps.reap,
    });
    const auth: CursorStatusResult = hasApiKey
      ? { status: "authenticated" }
      : statusRes ? parseCursorStatus(statusRes.stdout) : { status: "unknown" };
    if (auth.status === "unauthenticated") {
      return { ok: false, reason: "provider", error: CURSOR_SIGN_IN_HINT };
    }
    const modelsRes = await runCursorCliCommand(executable.path, ["--list-models"], {
      cwd: workspace.dir,
      env: networkEnv,
      timeoutMs: MODELS_TIMEOUT_MS,
      spawn: deps.spawn,
      reap: deps.reap,
    });
    const models = modelsRes?.ok ? parseCursorListModels(modelsRes.stdout) : [];
    if (models.length === 0) {
      return { ok: false, reason: "invalid_response", error: "Cursor CLI model discovery returned no models." };
    }
    return { ok: true, version: version.version, models, auth };
  } catch (error) {
    return {
      ok: false,
      reason: "provider",
      error: error instanceof Error ? error.message : "Cursor CLI probe failed.",
    };
  } finally {
    await workspace?.remove().catch(() => {});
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
