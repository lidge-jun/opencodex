import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import { parseAcpAgentCapabilities } from "../acp-core/framing";
import { createRawLinePump, writeJsonRpcFrame } from "../acp-core/turn-io";
import { agyAcpNetworkEnv, agyAcpProbeEnv } from "./env";
import { ACP_AUTH_REQUIRED, classifyFrame, initializeFrame, methodNotFoundFrame, permissionCancelledFrame, sessionNewFrame, setConfigOptionFrame } from "./acp";
import { AGY_ACP_MIN_VERSION, probeAgyVersion, readAgyExecutable, resolveAgyBinary, type AgyVersionProbe } from "./binary";
import { currentSelection, findSelector, isGeminiValue, matchValue, normalizeLabel, parseConfigOptions, proveModel, readThoughtLevels, type AcpConfigOption, type AgyThoughtLevels } from "./options";
import { AgyAcpCleanupError, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn } from "./process";
import { agyCatalogSelection, launchForProfile } from "./profiles";
import { runAgyCommand } from "./usage";

type AgyModalities = Array<"text" | "image" | "audio">;
type DiscoveredModel = { id: string; agyThoughtLevels: AgyThoughtLevels; inputModalities: AgyModalities };
type AgyDiscoveryResult =
  | { ok: true; models: DiscoveredModel[]; allowsEmbeddedContext?: boolean }
  | { ok: false; reason: "provider" | "network" | "invalid_response"; error: string };
type AgyDiscoveryProviderEgress = Pick<OcxProviderConfig, "proxy" | "noProxy">;
interface AgyDiscoveryDeps {
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, env: Record<string, string>, cwd: string) => Promise<AgyVersionProbe>;
  spawn?: AgyAcpSpawn;
  reap?: (child: AgyAcpChild) => Promise<void>;
  hostEnv?: NodeJS.ProcessEnv;
}
const flights = new Map<string, Promise<AgyDiscoveryResult>>();

/** Publish only IDs that the adapter can subsequently request from this selector. */
export function catalogIds(options: unknown): string[] {
  const state = parseConfigOptions(options);
  const selector = state && findSelector(state, "model");
  if (!selector?.ok || !currentSelection(selector.selector)) return [];
  const choices = selector.selector.values.filter(isGeminiValue);
  const ids = new Set<string>();
  for (const item of choices) {
    if (selector.selector.values.filter(option => option.value === item.value).length !== 1) continue;
    // Some ACP versions use opaque wire values. Advertise a label only if the
    // turn adapter resolves it unambiguously back to this specific option.
    for (const id of [item.value, normalizeLabel(item.name)]) {
      if (!/^(?:gemini|claude)[-.][a-z0-9][a-z0-9.-]{0,126}$/i.test(id)) continue;
      const match = matchValue(choices, [id]);
      if (match.ok && match.value === item) {
        ids.add(id);
        break;
      }
    }
  }
  return [...ids];
}

const MAX_CATALOG_MODEL_PROBES = 64;
type CatalogTimings = { stepMs: number; loopMs: number; outerMs: number; cleanupMs: number };
// Reserve five seconds of the 60-second discovery cap for process-tree reaping.
const defaultTimings: CatalogTimings = { stepMs: 10_000, loopMs: 45_000, outerMs: 55_000, cleanupMs: 2_000 };

interface CatalogProbeCtx {
  child: AgyAcpChild;
  cwd: string;
  timings: CatalogTimings;
  expected: number;
  sessionId: string;
  ids: string[];
  state?: AcpConfigOption[];
  pendingId: string;
  waitingUpdate: boolean;
  sawFrame: boolean;
  done: boolean;
  finishing: boolean;
  deleteSupported: boolean;
  inputModalities: AgyModalities;
  allowsEmbeddedContext?: boolean;
  stepTimer?: ReturnType<typeof setTimeout>;
  loopTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  timer?: ReturnType<typeof setTimeout>;
  nextIndex: number;
  finalResult?: AgyDiscoveryResult;
  confirmed: Map<string, AgyThoughtLevels>;
  skipped: Set<string>;
  resolve: (result: AgyDiscoveryResult) => void;
}

const INVALID_CATALOG_RESULT: AgyDiscoveryResult = {
  ok: false, reason: "invalid_response", error: "Antigravity ACP returned an invalid model catalog.",
};

function settleCatalog(ctx: CatalogProbeCtx): void {
  if (ctx.done) return;
  ctx.done = true;
  clearTimeout(ctx.timer); clearTimeout(ctx.stepTimer); clearTimeout(ctx.loopTimer); clearTimeout(ctx.cleanupTimer);
  ctx.resolve(ctx.finalResult!);
}

function finishCatalog(ctx: CatalogProbeCtx, result: AgyDiscoveryResult): void {
  if (ctx.done || ctx.finishing) return;
  ctx.finishing = true;
  ctx.finalResult = result;
  clearTimeout(ctx.stepTimer); clearTimeout(ctx.loopTimer);
  if (!ctx.sessionId || !ctx.deleteSupported) return settleCatalog(ctx);
  ctx.cleanupTimer = setTimeout(() => settleCatalog(ctx), ctx.timings.cleanupMs);
  writeJsonRpcFrame(ctx.child, { jsonrpc: "2.0", id: ++ctx.expected, method: "session/delete", params: { sessionId: ctx.sessionId } });
}

function snapshotCatalog(ctx: CatalogProbeCtx): AgyDiscoveryResult {
  // Zero verified models stays a failure so a slow or broken CLI never replaces a good catalog with an empty one.
  const models = ctx.ids.filter(id => ctx.confirmed.has(id)).map(id => ({
    id, agyThoughtLevels: ctx.confirmed.get(id)!,
    inputModalities: [...ctx.inputModalities],
  }));
  return models.length ? { ok: true, models, ...(ctx.allowsEmbeddedContext ? { allowsEmbeddedContext: true } : {}) } : INVALID_CATALOG_RESULT;
}

function advanceCatalogProbe(ctx: CatalogProbeCtx, verified = false): void {
  clearTimeout(ctx.stepTimer);
  if (verified && ctx.pendingId && ctx.state) ctx.confirmed.set(ctx.pendingId, readThoughtLevels(ctx.state));
  else if (ctx.pendingId) ctx.skipped.add(ctx.pendingId);
  ctx.pendingId = "";
  while (ctx.nextIndex < ctx.ids.length && ctx.confirmed.has(ctx.ids[ctx.nextIndex]!)) ctx.nextIndex++;
  const next = ctx.ids[ctx.nextIndex++];
  if (!next) return finishCatalog(ctx, snapshotCatalog(ctx));
  const proof = ctx.state && proveModel(ctx.state, "initial", next);
  if (!proof?.ok || !proof.target) return advanceCatalogProbe(ctx);
  ctx.pendingId = next;
  ctx.waitingUpdate = false;
  ctx.stepTimer = setTimeout(() => advanceCatalogProbe(ctx), ctx.timings.stepMs);
  writeJsonRpcFrame(ctx.child, setConfigOptionFrame(++ctx.expected, ctx.sessionId, proof.selector.id, proof.target.value));
}

function handleCatalogFrame(ctx: CatalogProbeCtx, raw: unknown): void {
  ctx.sawFrame = true;
  const frame = classifyFrame(raw);
  if (frame.kind === "invalid") return finishCatalog(ctx, INVALID_CATALOG_RESULT);
  if (ctx.finishing) {
    if (frame.kind === "response" && frame.id === ctx.expected) settleCatalog(ctx);
    return;
  }
  if (frame.kind === "notification") {
    const p = frame.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; configOptions?: unknown } } | undefined;
    if (frame.method === "session/update" && ctx.sessionId && p?.sessionId === ctx.sessionId && p.update?.sessionUpdate === "config_option_update") {
      ctx.state = parseConfigOptions(p.update.configOptions);
      if (!ctx.state) return finishCatalog(ctx, INVALID_CATALOG_RESULT);
      if (ctx.waitingUpdate) {
        if (proveModel(ctx.state, "selected", ctx.pendingId).ok) advanceCatalogProbe(ctx, true);
        // Late update for a skipped model says nothing about the pending one; keep waiting within stepMs.
        else if (![...ctx.skipped].some(id => proveModel(ctx.state!, "selected", id).ok)) advanceCatalogProbe(ctx);
      }
    }
    return;
  }
  if (frame.kind === "request") {
    writeJsonRpcFrame(ctx.child, frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
    return;
  }
  if (frame.id !== ctx.expected) {
    if (typeof frame.id === "number" && frame.id > 2 && frame.id < ctx.expected) return;
    return finishCatalog(ctx, INVALID_CATALOG_RESULT);
  }
  if (frame.error) {
    if (ctx.expected > 2) return advanceCatalogProbe(ctx);
    return finishCatalog(ctx, {
      ok: false, reason: "provider",
      error: (frame.error.code === ACP_AUTH_REQUIRED || frame.error.signInRequired) ? "Sign in first with `agy acp --login`." : "Antigravity ACP refused model discovery.",
    });
  }
  handleCatalogResult(ctx, frame.result);
}

function handleCatalogResult(ctx: CatalogProbeCtx, raw: unknown): void {
  const result = raw as { protocolVersion?: unknown; configOptions?: unknown; sessionId?: unknown; agentCapabilities?: { sessionCapabilities?: { delete?: unknown } } } | null;
  if (ctx.expected === 1) {
    if (result?.protocolVersion !== 1) return finishCatalog(ctx, INVALID_CATALOG_RESULT);
    const caps = parseAcpAgentCapabilities(result.agentCapabilities);
    if (caps.allowsImage) ctx.inputModalities.push("image");
    if (caps.allowsAudio) ctx.inputModalities.push("audio");
    ctx.allowsEmbeddedContext = caps.allowsEmbeddedContext;
    if (result.agentCapabilities?.sessionCapabilities?.delete === false) ctx.deleteSupported = false;
    writeJsonRpcFrame(ctx.child, sessionNewFrame(++ctx.expected, ctx.cwd));
    return;
  }
  if (ctx.expected === 2) {
    if (typeof result?.sessionId !== "string" || !result.sessionId) return finishCatalog(ctx, INVALID_CATALOG_RESULT);
    ctx.sessionId = result.sessionId;
    ctx.state = parseConfigOptions(result.configOptions);
    const available = catalogIds(result.configOptions);
    if (!ctx.state || !available.length) return finishCatalog(ctx, INVALID_CATALOG_RESULT);
    const current = available.find(id => proveModel(ctx.state!, "selected", id).ok);
    ctx.ids = available.slice(0, MAX_CATALOG_MODEL_PROBES);
    if (current && !ctx.ids.includes(current)) ctx.ids[ctx.ids.length - 1] = current;
    ctx.pendingId = current ?? "";
    ctx.loopTimer = setTimeout(() => finishCatalog(ctx, snapshotCatalog(ctx)), ctx.timings.loopMs);
    advanceCatalogProbe(ctx, true);
    return;
  }
  if (result?.configOptions !== undefined) {
    ctx.state = parseConfigOptions(result.configOptions);
    if (!ctx.state) return finishCatalog(ctx, INVALID_CATALOG_RESULT);
  }
  if (!ctx.state || !proveModel(ctx.state, "selected", ctx.pendingId).ok) {
    if (result?.configOptions !== undefined) return advanceCatalogProbe(ctx);
    ctx.waitingUpdate = true;
    return;
  }
  advanceCatalogProbe(ctx, true);
}

/** Publish only verified selections; failed or unfinished probes are omitted. */
export function readAgyCatalog(child: AgyAcpChild, cwd: string, timings: CatalogTimings = defaultTimings): Promise<AgyDiscoveryResult> {
  return new Promise(resolve => {
    const ctx: CatalogProbeCtx = {
      child, cwd, timings, inputModalities: ["text"], expected: 1, sessionId: "", ids: [], pendingId: "", waitingUpdate: false,
      sawFrame: false, done: false, finishing: false, deleteSupported: true, nextIndex: 0,
      confirmed: new Map(), skipped: new Set(), resolve,
    };
    const invalid = () => finishCatalog(ctx, INVALID_CATALOG_RESULT);
    ctx.timer = setTimeout(() => {
      if (ctx.finishing) return settleCatalog(ctx);
      finishCatalog(ctx, { ok: false, reason: "network", error: "Antigravity ACP model discovery timed out." });
      settleCatalog(ctx);
    }, timings.outerMs);

    const pump = createRawLinePump({
      maxLineBytes: 512 * 1024, maxTotalBytes: 512 * 1024,
      isSettled: () => ctx.done,
      onFrame: raw => handleCatalogFrame(ctx, raw),
      onMalformedLine: invalid,
      onLineLimit: invalid,
      onTotalLimit: invalid,
    });
    child.once("error", () => finishCatalog(ctx, { ok: false, reason: "provider", error: "Failed to start `agy acp`." }));
    child.once("close", () => {
      if (ctx.finishing) return settleCatalog(ctx);
      pump.flushTail();
      finishCatalog(ctx, ctx.sawFrame
        ? { ok: false, reason: "invalid_response", error: "`agy acp` closed during model discovery." }
        : { ok: false, reason: "provider", error: "`agy acp` exited before answering." });
    });
    child.stderr?.resume();
    child.stdin?.on("error", () => finishCatalog(ctx, { ok: false, reason: "provider", error: "`agy acp` closed stdin." }));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => pump.push(chunk));
    writeJsonRpcFrame(child, initializeFrame(1, "1"));
  });
}

async function probe(configDir: string, name: string, provider?: AgyDiscoveryProviderEgress, deps: AgyDiscoveryDeps = {}): Promise<AgyDiscoveryResult> {
  const binary = (deps.resolveBinary ?? resolveAgyBinary)();
  const executable = binary && readAgyExecutable(binary);
  if (!executable) return { ok: false, reason: "provider", error: "Antigravity CLI (`agy`) was not found." };
  const workspace = await createTurnWorkspace(configDir);
  let child: AgyAcpChild | undefined;
  // A tree that could not be confirmed gone may still use the workspace.
  let retainWorkspace = false;
  const spawnChild = deps.spawn ?? defaultAgyAcpSpawn;
  const reap = deps.reap ?? ((target: AgyAcpChild) => reapProcessTree(target, { graceMs: 1000, reapTimeoutMs: 5000 }));
  try {
    const env = agyAcpProbeEnv(workspace, deps.hostEnv);
    const version = deps.probeVersion
      ? await deps.probeVersion(executable.path, env, workspace.dir)
      : await probeAgyVersion(executable.path, async path => {
        try {
          const result = await runAgyCommand(path, ["--version"], { cwd: workspace.dir, env, timeout: 5_000 },
            { spawn: spawnChild, reap, platform: process.platform });
          return result?.code === 0 ? result.stdout : undefined;
        } catch (error) {
          if (error instanceof AgyAcpCleanupError) retainWorkspace = true;
          throw error;
        }
      });
    if (!version.ok) {
      return { ok: false, reason: "provider", error: version.reason === "too_old" ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or later is required.` : "Antigravity CLI version check failed." };
    }
    if (readAgyExecutable(binary)?.identity !== executable.identity) {
      return { ok: false, reason: "provider", error: "Antigravity CLI binary changed during probe." };
    }
    const profile = launchForProfile(name, version.version);
    const networkEnv = agyAcpNetworkEnv(workspace, provider, deps.hostEnv);
    child = spawnChild(executable.path, ["acp", "--sandbox", ...profile.args], {
      cwd: workspace.dir, env: { ...networkEnv, ...profile.env },
    });
    return await readAgyCatalog(child, workspace.dir);
  } finally {
    try {
      if (child?.pid !== undefined) await reap(child);
      if (!retainWorkspace) await workspace.remove();
    } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
    }
  }
}

export function discoverAgyModels(
  configDir: string, selection: { name: string; authority: string },
  provider?: AgyDiscoveryProviderEgress, deps?: AgyDiscoveryDeps,
): Promise<AgyDiscoveryResult> {
  const { name, authority } = selection;
  if (deps) return probe(configDir, name, provider, deps).catch((): AgyDiscoveryResult => ({ ok: false, reason: "provider", error: "Antigravity ACP probe failed." }));
  const flightKey = JSON.stringify([
    authority,
    provider?.proxy === undefined ? "inherit" : provider.proxy,
    provider?.noProxy ?? null,
  ]);
  const pending = flights.get(flightKey);
  if (pending) return pending;
  const flight = probe(configDir, name, provider)
    .catch((): AgyDiscoveryResult => ({ ok: false, reason: "provider", error: "Antigravity ACP probe failed." }))
    .finally(() => flights.delete(flightKey));
  flights.set(flightKey, flight);
  return flight;
}

export async function testAgyProvider(provider?: AgyDiscoveryProviderEgress, configDir = getConfigDir()) {
  const started = Date.now();
  const selection = agyCatalogSelection(configDir);
  if (!selection) return { ok: false, latencyMs: 0, error: "Selected Antigravity account is unavailable." };
  const live = await discoverAgyModels(configDir, selection, provider);
  const latencyMs = Date.now() - started;
  return live.ok
    ? { ok: true, latencyMs, models: live.models.length, message: `Connected. ${live.models.length} models.` }
    : { ok: false, latencyMs, error: live.error };
}
