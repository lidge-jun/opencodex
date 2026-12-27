/**
 * Meta Muse (MSP 1.4 / `@muse-code/sdk` 1.4.6) read-only 0-turn probe runtime, environment
 * hygiene, and live MSP subscription usage store.
 *
 * Reuses `src/adapters/acp-core/` (`framing.ts`, `process.ts`) for NDJSON decoding, bounded
 * process-tree reaping (always reaping POSIX process groups so background descendants never
 * outlive the probe), and private workspace creation.
 *
 * Preserves existing Meta Muse OAuth (`D0-1`) 100% intact. CLI probe results are stored under the
 * separate `"muse-cli"` identity and never attributed to an unverified OAuth account.
 */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getConfigDir } from "../config/paths";
import { InvalidProviderEgressError, resolveProviderEgress } from "../lib/provider-egress";
import type { OcxProviderConfig } from "../types";
import {
  MAX_ACP_LINE_BYTES,
  MAX_ACP_TOTAL_BYTES,
  NdjsonLineDecoder,
  type ClassifiedAcpFrame,
  type JsonRpcId,
} from "../adapters/acp-core/framing";
import {
  AcpCleanupError,
  createAcpProcessRegistry,
  createPrivateTurnWorkspace,
  defaultAcpSpawn,
  reapAcpProcessTree,
  runBoundedCliCommand,
  trackAcpChild,
  type AcpChildProcess,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
  type BoundedCliResult,
} from "../adapters/acp-core/process";
import {
  MUSE_MSP_MAX_CLOCK_SKEW_MS,
  buildMuseInitializeFrame,
  buildMuseInitializedNotification,
  buildMuseMethodNotFoundFrame,
  buildMuseModelListFrame,
  classifyMuseMspFailure,
  classifyMuseMspRpcError,
  museMspFailureMessage,
  parseMuseModelListResult,
  parseMuseMspSubscriptionUsage,
  validateMuseInitializeResult,
  type MuseMspFailureClass,
  type MuseMspModelEntry,
} from "./muse-msp-wire";
import type { ProviderQuota } from "./quota-types";

export const MUSE_CLI_BIN_ENV = "OPENCODEX_MUSE_BIN";
export const MUSE_CLI_COMMAND = "muse";
export const MUSE_CLI_ACCOUNT_KEY = "muse-cli";

const MUSE_LABEL = "Meta Muse (MSP)";
const MUSE_VERSION_TIMEOUT_MS = 4_000;
const MUSE_VERSION_MAX_BYTES = 64 * 1024;
const MUSE_PROBE_INIT_TIMEOUT_MS = 4_000;
const MUSE_MODEL_LIST_TIMEOUT_MS = 4_000;
const MUSE_TOTAL_PROBE_BUDGET_MS = 8_000;
const MUSE_CLEAN_EXIT_DRAIN_MS = 1_500;
const MUSE_KILL_GRACE_MS = 2_000;
const MUSE_REAP_TIMEOUT_MS = 5_000;
const MUSE_MAX_STDERR_BYTES = 64 * 1024;
const EGRESS_PROBE_URL = "https://api.meta.ai/v1";

/** Read-only `muse serve` probe arguments (no shell, no file writes, no session log). */
export function museServeProbeArgs(): string[] {
  return ["serve", "--disable-shell", "--disable-write", "--no-session-log"];
}

const INHERITED_KEYS = [
  "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USERNAME",
  "SYSTEMROOT", "SYSTEMDRIVE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMSPEC", "PATHEXT",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
] as const;

const PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

/**
 * Deny list for Muse MSP child environment:
 * - Always strips `META_API_KEY` (case-insensitive) and `META_*`
 * - Strips unrelated provider credentials (`OPENAI_*`, `ANTHROPIC_*`, `GEMINI_*`, `XAI_*`,
 *   `MISTRAL_*`, `OPENCODEX_*`, `OCX_*`, `*API_KEY`, `*TOKEN`, `*SECRET`, `*PASSWORD`, `*CREDENTIALS?`)
 * - Never inherits `MUSE_API_KEY` blindly from host env.
 */
export function isDeniedMuseEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper === "META_API_KEY"
    || upper === "MUSE_API_KEY"
    || upper.startsWith("META_")
    || upper.startsWith("OPENAI_")
    || upper.startsWith("ANTHROPIC_")
    || upper.startsWith("GEMINI_")
    || upper.startsWith("XAI_")
    || upper.startsWith("MISTRAL_")
    || upper.startsWith("OPENCODEX_")
    || upper.startsWith("OCX_")
    || /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/.test(upper);
}

function noProxyList(...values: Array<string | string[] | undefined>): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    for (const entry of (Array.isArray(value) ? value : value ? [value] : []).flatMap(item => item.split(","))) {
      const trimmed = entry.trim();
      if (trimmed && !seen.has(trimmed.toLowerCase())) { seen.add(trimmed.toLowerCase()); out.push(trimmed); }
    }
  }
  return out.length ? out.join(",") : undefined;
}

export function buildMuseMspEnv(
  workspace: { tmp: string },
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const route = resolveProviderEgress({ providerName: "meta-muse", provider: { proxy: provider?.proxy }, url: EGRESS_PROBE_URL });
  if (provider?.noProxy !== undefined) {
    resolveProviderEgress({ providerName: "meta-muse", provider: { noProxy: provider.noProxy }, url: EGRESS_PROBE_URL });
  }
  const env: Record<string, string> = {};
  const inherit = (key: string): void => {
    const value = hostEnv[key];
    if (typeof value === "string" && value.length > 0 && !isDeniedMuseEnvKey(key)) env[key] = value;
  };
  for (const key of INHERITED_KEYS) inherit(key);
  const providerNoProxy = provider?.noProxy as string | string[] | undefined;
  if (route.kind === "proxy") {
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]) env[key] = route.proxyUrl;
    if (route.transport === "socks5") { env.ALL_PROXY = route.proxyUrl; env.all_proxy = route.proxyUrl; }
    const bypass = noProxyList(providerNoProxy, [...LOOPBACK_NO_PROXY]);
    if (bypass) { env.NO_PROXY = bypass; env.no_proxy = bypass; }
  } else if (route.kind === "inherit") {
    for (const key of PROXY_KEYS) inherit(key);
    const bypass = noProxyList(hostEnv.NO_PROXY, hostEnv.no_proxy, providerNoProxy);
    if (bypass) for (const key of NO_PROXY_KEYS) env[key] = bypass;
  }
  env.TMPDIR = workspace.tmp;
  env.TEMP = workspace.tmp;
  env.TMP = workspace.tmp;
  env.NO_COLOR = "1";
  env.MUSE_NO_AUTO_UPDATE = "1";
  return env;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveMuseCliBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = env[MUSE_CLI_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;
  const onPath = which(MUSE_CLI_COMMAND);
  if (onPath) return onPath;
  if (platform === "win32") return undefined;
  const envHome = env.HOME?.trim();
  const home = envHome && isAbsolute(envHome) ? envHome : homedir();
  const candidates = [
    ...(isAbsolute(home) ? [join(home, ".local", "bin", MUSE_CLI_COMMAND)] : []),
    `/usr/local/bin/${MUSE_CLI_COMMAND}`,
    `/opt/homebrew/bin/${MUSE_CLI_COMMAND}`,
  ];
  return candidates.find(isExecutableFile);
}

export function readMuseCliExecutable(binary: string): string | undefined {
  try {
    const path = realpathSync(binary);
    if (!statSync(path).isFile()) return undefined;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

export const museProcessRegistry = createAcpProcessRegistry();
let museExitHookInstalled = false;

function ensureMuseExitHook(): void {
  if (museExitHookInstalled) return;
  museExitHookInstalled = true;
  process.once("exit", () => {
    museProcessRegistry.killAll();
  });
}

// ---------------------------------------------------------------------------
// Live MSP 1.4 observation & CLI probe state store (keyed by configDir + accountKey)
// ---------------------------------------------------------------------------

export interface StoredMuseMspObservation {
  accountKey: string;
  observedAtMs: number;
  quota: ProviderQuota;
}

export interface StoredMuseMspCliProbeState {
  status: MuseMspProbeResult["status"];
  checkedAtMs: number;
  version?: string;
  schemaFingerprint?: string;
  models: MuseMspModelEntry[];
  quota?: ProviderQuota;
}

const mspObservationsByConfigDir = new Map<string, Map<string, StoredMuseMspObservation>>();
const cliProbeStateByConfigDir = new Map<string, StoredMuseMspCliProbeState>();
// Only the newest probe for this home may publish. In particular, an old route
// finishing after a proxy edit or an explicit reset cannot replace the new reading.
const latestProbe = new Map<string, symbol>();
const inFlightProbeByKey = new Map<string, { ticket: symbol; promise: Promise<MuseMspProbeResult> }>();

export function recordMuseMspUsageObservation(
  accountKey: string,
  quota: ProviderQuota,
  observedAtMs = quota.updatedAt,
  configDir = getConfigDir(),
  nowMs = Date.now(),
): boolean {
  if (!accountKey || !Number.isFinite(observedAtMs) || observedAtMs <= 0) return false;
  // Reject far-future timestamps so a skewed/malicious reading can never permanently block newer data.
  if (observedAtMs > nowMs + MUSE_MSP_MAX_CLOCK_SKEW_MS) return false;
  let bucket = mspObservationsByConfigDir.get(configDir);
  if (!bucket) {
    bucket = new Map();
    mspObservationsByConfigDir.set(configDir, bucket);
  }
  const prev = bucket.get(accountKey);
  if (prev && prev.observedAtMs > observedAtMs) return false;
  bucket.set(accountKey, { accountKey, observedAtMs, quota });
  return true;
}

export function getMuseMspUsageObservation(
  accountKey: string,
  configDir = getConfigDir(),
): StoredMuseMspObservation | undefined {
  return mspObservationsByConfigDir.get(configDir)?.get(accountKey);
}

export function getMuseMspCliProbeState(
  configDir = getConfigDir(),
): StoredMuseMspCliProbeState | undefined {
  return cliProbeStateByConfigDir.get(configDir);
}

export function resetMuseMspUsageObservations(configDir?: string): void {
  if (configDir) {
    mspObservationsByConfigDir.delete(configDir);
    cliProbeStateByConfigDir.delete(configDir);
    latestProbe.delete(configDir);
    for (const key of inFlightProbeByKey.keys()) {
      if (key.startsWith(configDir + "\u0000")) inFlightProbeByKey.delete(key);
    }
  } else {
    mspObservationsByConfigDir.clear();
    cliProbeStateByConfigDir.clear();
    latestProbe.clear();
    inFlightProbeByKey.clear();
  }
}

// ---------------------------------------------------------------------------
// 0-Turn Model Catalog Probe (`muse --version` -> `muse serve --disable-shell --disable-write --no-session-log`)
// ---------------------------------------------------------------------------

export interface MuseMspProbeResult {
  status: "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";
  version?: string;
  schemaFingerprint?: string;
  models: MuseMspModelEntry[];
  quota?: ProviderQuota;
  failureClass?: MuseMspFailureClass;
  detail?: string;
}

export interface MuseMspProbeDeps {
  binary?: string;
  configDir?: string;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  hostEnv?: NodeJS.ProcessEnv;
  clientVersion?: string;
  signal?: AbortSignal;
  totalBudgetMs?: number;
  versionTimeoutMs?: number;
  initTimeoutMs?: number;
  modelListTimeoutMs?: number;
  cleanExitDrainMs?: number;
  createWorkspace?: () => Promise<AcpTurnWorkspace>;
  spawn?: AcpSpawnFn;
  reap?: (child: AcpChildProcess) => Promise<void>;
  runCli?: (
    binary: string,
    args: string[],
    options: { cwd: string; env: Record<string, string>; timeoutMs: number; maxStdoutBytes: number; signal?: AbortSignal },
  ) => Promise<BoundedCliResult>;
}

function waitForCleanExit(child: AcpChildProcess, drainMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  if (drainMs <= 0) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    let done = false;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), drainMs);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

/**
 * Shared single-flight 0-turn MSP 1.4 probe for the local `muse` CLI.
 * Stores results strictly under the separate `"muse-cli"` identity (never overwriting OAuth accounts).
 */
export function probeMuseMspModels(deps: MuseMspProbeDeps = {}): Promise<MuseMspProbeResult> {
  const configDir = deps.configDir ?? getConfigDir();
  const binary = deps.binary ?? resolveMuseCliBinary(deps.hostEnv);
  const proxyKey = JSON.stringify({ proxy: deps.provider?.proxy, noProxy: deps.provider?.noProxy });
  const key = `${configDir}\u0000${binary ?? ""}\u0000${proxyKey}`;
  // Share concurrent probes for the same binary/configDir/proxy unless caller passed custom test seams.
  const canShare = !deps.spawn && !deps.runCli && !deps.createWorkspace && !deps.signal && !deps.reap && !deps.hostEnv;
  if (canShare) {
    const existing = inFlightProbeByKey.get(key);
    if (existing) {
      // A route may become current again before its original probe settles.
      latestProbe.set(configDir, existing.ticket);
      return existing.promise;
    }
  }
  const ticket = Symbol();
  latestProbe.set(configDir, ticket);
  const promise = runMuseMspProbe(deps, configDir, binary).then(result => {
    // Stop accepting joiners before deciding whether to publish this result.
    if (inFlightProbeByKey.get(key)?.ticket === ticket) inFlightProbeByKey.delete(key);
    if (latestProbe.get(configDir) !== ticket) return result;
    latestProbe.delete(configDir);
    const now = Date.now();
    cliProbeStateByConfigDir.set(configDir, {
      status: result.status,
      checkedAtMs: now,
      ...(result.version ? { version: result.version } : {}),
      ...(result.schemaFingerprint ? { schemaFingerprint: result.schemaFingerprint } : {}),
      models: result.models,
      ...(result.quota ? { quota: result.quota } : {}),
    });
    if (result.quota) {
      recordMuseMspUsageObservation(MUSE_CLI_ACCOUNT_KEY, result.quota, result.quota.updatedAt, configDir, now);
    }
    return result;
  }, error => {
    if (inFlightProbeByKey.get(key)?.ticket === ticket) inFlightProbeByKey.delete(key);
    if (latestProbe.get(configDir) === ticket) latestProbe.delete(configDir);
    throw error;
  });
  if (canShare) inFlightProbeByKey.set(key, { ticket, promise });
  return promise;
}

async function runMuseMspProbe(
  deps: MuseMspProbeDeps,
  configDir: string,
  binary: string | undefined,
): Promise<MuseMspProbeResult> {
  const startedAt = Date.now();
  const totalBudgetMs = deps.totalBudgetMs ?? MUSE_TOTAL_PROBE_BUDGET_MS;
  const remainingBudgetMs = () => Math.max(0, totalBudgetMs - (Date.now() - startedAt));

  const executable = binary ? readMuseCliExecutable(binary) : undefined;
  if (!executable) {
    return { status: "unavailable", models: [], detail: "Meta Muse CLI (`muse`) is unavailable." };
  }

  let workspace: AcpTurnWorkspace | undefined;
  let retainWorkspace = false;
  try {
    workspace = await (deps.createWorkspace ?? (() => createPrivateTurnWorkspace({
      home: configDir,
      prefix: "ocx-muse-msp-",
      label: MUSE_LABEL,
    })))();

    let env: Record<string, string>;
    try {
      env = buildMuseMspEnv(workspace, deps.provider, deps.hostEnv);
    } catch (error) {
      if (error instanceof InvalidProviderEgressError) {
        return { status: "error", models: [], detail: "Meta Muse proxy configuration is invalid." };
      }
      throw error;
    }

    const runCli = deps.runCli ?? ((bin, args, opts) => {
      ensureMuseExitHook();
      return runBoundedCliCommand(bin, args, {
        label: MUSE_LABEL,
        cwd: opts.cwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs,
        maxStdoutBytes: opts.maxStdoutBytes,
        maxStderrBytes: MUSE_MAX_STDERR_BYTES,
        signal: opts.signal,
        spawn: deps.spawn,
        reap: deps.reap,
        registry: deps.spawn ? undefined : museProcessRegistry,
      });
    });

    const versionTimeout = Math.min(deps.versionTimeoutMs ?? MUSE_VERSION_TIMEOUT_MS, Math.max(1, remainingBudgetMs()));
    const versionRes = await runCli(executable, ["--version"], {
      cwd: workspace.dir,
      env,
      timeoutMs: versionTimeout,
      maxStdoutBytes: MUSE_VERSION_MAX_BYTES,
      signal: deps.signal,
    });
    if (versionRes.spawnFailed || versionRes.timedOut || versionRes.aborted || !versionRes.ok) {
      const failure = classifyMuseMspFailure(`${versionRes.stdout}\n${versionRes.stderr}`);
      return {
        status: failure === "auth" ? "needs_login" : failure === "billing" ? "not_eligible" : "unavailable",
        models: [],
        ...(failure ? { failureClass: failure, detail: museMspFailureMessage(failure) } : { detail: "Meta Muse CLI version probe failed." }),
      };
    }
    const version = versionRes.stdout.trim().split(/\r?\n/)[0]?.trim().slice(0, 128);
    if (remainingBudgetMs() <= 0 || deps.signal?.aborted) {
      return { status: "unavailable", version, models: [], detail: "Meta Muse MSP probe timed out." };
    }

    const spawnChild = deps.spawn ?? defaultAcpSpawn;
    if (!deps.spawn) ensureMuseExitHook();
    const child = spawnChild(executable, museServeProbeArgs(), { cwd: workspace.dir, env });
    // Absorb broken-pipe writes cleanly so a dying child never emits an uncaught EPIPE.
    child.stdin?.on("error", () => {});
    const releaseTracked = deps.spawn ? () => {} : trackAcpChild(child, museProcessRegistry);
    const reap = deps.reap ?? ((c: AcpChildProcess) => reapAcpProcessTree(c, {
      label: MUSE_LABEL,
      graceMs: MUSE_KILL_GRACE_MS,
      reapTimeoutMs: MUSE_REAP_TIMEOUT_MS,
      warnTreeFailure: () => {},
    }));

    const decoder = new NdjsonLineDecoder({
      maxLineBytes: MAX_ACP_LINE_BYTES,
      maxTotalBytes: MAX_ACP_TOTAL_BYTES,
      allowLeadingBanners: false,
    });
    const initTimeoutMs = Math.min(deps.initTimeoutMs ?? MUSE_PROBE_INIT_TIMEOUT_MS, Math.max(1, remainingBudgetMs()));
    const modelListTimeoutMs = deps.modelListTimeoutMs ?? MUSE_MODEL_LIST_TIMEOUT_MS;
    const cleanExitDrainMs = deps.cleanExitDrainMs ?? MUSE_CLEAN_EXIT_DRAIN_MS;

    let phase: "initialize" | "model/list" | "done" = "initialize";
    let schemaFingerprint: string | undefined;
    let observedQuota: ProviderQuota | undefined;
    let stderrBuf = "";
    let settled = false;
    let probeOutcome: MuseMspProbeResult | undefined;
    let resolveProbe!: () => void;
    const finished = new Promise<void>(resolve => { resolveProbe = resolve; });
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;

    const clearPhaseTimer = () => {
      if (phaseTimer !== undefined) {
        clearTimeout(phaseTimer);
        phaseTimer = undefined;
      }
    };
    const settle = (res: MuseMspProbeResult) => {
      if (settled) return;
      settled = true;
      phase = "done";
      clearPhaseTimer();
      probeOutcome = res;
      resolveProbe();
    };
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
    const armTimer = (ms: number, detail: string) => {
      clearPhaseTimer();
      phaseTimer = setTimeout(() => settle({ status: "unavailable", version, models: [], detail }), Math.max(1, ms));
    };

    const captureUsageNotification = (frame: ClassifiedAcpFrame) => {
      if (frame.kind !== "notification") return;
      if (frame.method === "subscription/usage" || frame.method === "response.subscription_usage" || frame.method === "usage/updated") {
        const parsed = parseMuseMspSubscriptionUsage(frame.params);
        if (parsed) {
          observedQuota = parsed.quota;
          if (probeOutcome && probeOutcome.status === "ok") {
            probeOutcome = { ...probeOutcome, quota: parsed.quota };
          }
        }
      }
    };

    const handleFrame = (frame: ClassifiedAcpFrame) => {
      if (frame.kind === "notification") {
        // Keep capturing usage notifications even during the stdin-close drain after model/list.
        captureUsageNotification(frame);
        return;
      }
      if (settled) return;
      if (frame.kind === "invalid") {
        settle({ status: "error", version, models: [], detail: "Meta Muse MSP probe received an invalid JSON-RPC frame." });
        return;
      }
      if (frame.kind === "request") {
        // Probe refuses all unexpected server-initiated requests with methodNotFound.
        write(buildMuseMethodNotFoundFrame(frame.id));
        return;
      }
      if (phase === "initialize" && frame.id === 1) {
        if (frame.error) {
          const verdict = classifyMuseMspRpcError(frame.error);
          const kind = verdict.failureClass;
          settle({
            status: kind === "auth"
              ? "needs_login"
              : kind === "billing"
                ? "not_eligible"
                : verdict.nothingAdmitted
                  ? "unavailable"
                  : "error",
            version,
            models: [],
            ...(kind
              ? { failureClass: kind, detail: museMspFailureMessage(kind) }
              : {
                  detail: verdict.admissionRefusal
                    ? "Meta Muse MSP initialize was refused before admission."
                    : "Meta Muse MSP initialize failed.",
                }),
          });
          return;
        }
        const validated = validateMuseInitializeResult(frame.result);
        if (!validated) {
          settle({ status: "error", version, models: [], detail: "Meta Muse MSP initialize returned an incompatible schema." });
          return;
        }
        schemaFingerprint = validated.fingerprint;
        if (!write(buildMuseInitializedNotification())) {
          settle({ status: "error", version, models: [], detail: "Meta Muse MSP stdin closed during handshake." });
          return;
        }
        phase = "model/list";
        armTimer(Math.min(modelListTimeoutMs, remainingBudgetMs()), "Meta Muse MSP model/list timed out.");
        if (!write(buildMuseModelListFrame(2))) {
          settle({ status: "error", version, models: [], detail: "Meta Muse MSP stdin closed before model/list." });
        }
        return;
      }
      if (phase === "model/list" && frame.id === 2) {
        if (frame.error) {
          const verdict = classifyMuseMspRpcError(frame.error);
          const kind = verdict.failureClass;
          settle({
            status: kind === "auth"
              ? "needs_login"
              : kind === "billing"
                ? "not_eligible"
                : verdict.nothingAdmitted
                  ? "unavailable"
                  : "error",
            version,
            schemaFingerprint,
            models: [],
            ...(kind
              ? { failureClass: kind, detail: museMspFailureMessage(kind) }
              : {
                  detail: verdict.admissionRefusal
                    ? "Meta Muse MSP model/list was refused before admission."
                    : "Meta Muse MSP model/list failed.",
                }),
          });
          return;
        }
        const models = parseMuseModelListResult(frame.result);
        settle({
          status: "ok",
          version,
          schemaFingerprint,
          models,
          ...(observedQuota ? { quota: observedQuota } : {}),
        });
      }
    };

    const onAbort = () => settle({ status: "unavailable", version, models: [], detail: "Meta Muse MSP probe was aborted." });
    deps.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: string | Buffer) => {
      const batch = decoder.push(chunk);
      if (batch.overflow) {
        if (!settled) settle({ status: "error", version, models: [], detail: "Meta Muse MSP probe output exceeded limit." });
        return;
      }
      for (const [index, frame] of batch.frames.entries()) {
        if (index === batch.firstInvalidAt) break;
        handleFrame(frame);
      }
      if (!settled && batch.invalidLines > 0) {
        settle({ status: "error", version, models: [], detail: "Meta Muse MSP probe received non-JSON output." });
      }
    });
    child.stderr?.on("data", (chunk: string | Buffer) => {
      if (stderrBuf.length < MUSE_MAX_STDERR_BYTES) {
        stderrBuf += (typeof chunk === "string" ? chunk : chunk.toString("utf8")).slice(0, MUSE_MAX_STDERR_BYTES - stderrBuf.length);
      }
    });
    child.on("error", () => settle({ status: "unavailable", version, models: [], detail: "Meta Muse CLI could not be started." }));
    child.on("exit", () => {
      if (settled) return;
      const failure = classifyMuseMspFailure(stderrBuf);
      settle({
        status: failure === "auth" ? "needs_login" : failure === "billing" ? "not_eligible" : "error",
        version,
        models: [],
        ...(failure ? { failureClass: failure, detail: museMspFailureMessage(failure) } : { detail: "Meta Muse MSP process exited unexpectedly." }),
      });
    });

    armTimer(initTimeoutMs, "Meta Muse MSP initialize timed out.");
    const clientVersion = deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0";
    if (!write(buildMuseInitializeFrame(1 as JsonRpcId, clientVersion, []))) {
      settle({ status: "error", version, models: [], detail: "Meta Muse MSP stdin unavailable." });
    }

    await finished;
    deps.signal?.removeEventListener("abort", onAbort);
    clearPhaseTimer();

    // Clean shutdown: close stdin, drain bounded by remaining probe budget (capturing any trailing
    // usage notifications), then always reap the POSIX process group so detached descendants exit.
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch { /* ignore */ }
    const drainBudget = Math.min(cleanExitDrainMs, remainingBudgetMs());
    const exitedCleanly = await waitForCleanExit(child, drainBudget);
    try {
      if (child.pid !== undefined && (process.platform !== "win32" || !exitedCleanly)) {
        await reap(child);
      }
    } catch {
      retainWorkspace = true;
      return { status: "error", models: [], detail: "Meta Muse MSP process cleanup failed." };
    } finally {
      releaseTracked();
    }

    return probeOutcome ?? { status: "error", version, models: [], detail: "Meta Muse MSP probe did not complete." };
  } catch (error) {
    if (error instanceof AcpCleanupError) retainWorkspace = true;
    return { status: "error", models: [], detail: "Meta Muse MSP probe failed." };
  } finally {
    if (workspace && !retainWorkspace) {
      try {
        await workspace.remove();
      } catch {
        return { status: "error", models: [], detail: "Meta Muse MSP workspace cleanup failed." };
      }
    }
  }
}
