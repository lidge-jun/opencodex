import { getConfigDir } from "../../config/paths";
import type { OcxProviderConfig } from "../../types";
import { agyAcpNetworkEnv, agyAcpProbeEnv } from "./env";
import { ACP_AUTH_REQUIRED, classifyFrame, initializeFrame, methodNotFoundFrame, permissionCancelledFrame, sessionNewFrame, setConfigOptionFrame } from "./acp";
import { AGY_ACP_MIN_VERSION, probeAgyVersion, readAgyExecutable, resolveAgyBinary, type AgyVersionProbe } from "./binary";
import { currentSelection, findSelector, isGeminiValue, matchValue, normalizeLabel, parseConfigOptions, proveModel, readThoughtLevels, type AcpConfigOption, type AgyThoughtLevels } from "./options";
import { AgyAcpCleanupError, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn } from "./process";
import { agyCatalogSelection, launchForProfile } from "./profiles";
import { runAgyCommand } from "./usage";

type DiscoveredModel = { id: string; agyThoughtLevels: AgyThoughtLevels };
export type AgyDiscoveryResult =
  | { ok: true; models: DiscoveredModel[] }
  | { ok: false; reason: "provider" | "network" | "invalid_response"; error: string };
export type AgyDiscoveryProviderEgress = Pick<OcxProviderConfig, "proxy" | "noProxy">;
export interface AgyDiscoveryDeps {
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

export const MAX_CATALOG_MODEL_PROBES = 64;
type CatalogTimings = { stepMs: number; loopMs: number; outerMs: number; cleanupMs: number };
// Reserve five seconds of the 60-second discovery cap for process-tree reaping.
const defaultTimings: CatalogTimings = { stepMs: 10_000, loopMs: 45_000, outerMs: 55_000, cleanupMs: 2_000 };

/** Publish only verified selections; failed or unfinished probes are omitted. */
export function readAgyCatalog(child: AgyAcpChild, cwd: string, timings: CatalogTimings = defaultTimings): Promise<AgyDiscoveryResult> {
  return new Promise(resolve => {
    let expected = 1;
    let sessionId = "";
    let ids: string[] = [];
    let state: AcpConfigOption[] | undefined;
    let pendingId = "";
    let waitingUpdate = false;
    let sawFrame = false;
    let buffer = "";
    let bytes = 0;
    let done = false;
    let finishing = false;
    let deleteSupported = true;
    let stepTimer: ReturnType<typeof setTimeout> | undefined;
    let loopTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let nextIndex = 0;
    let finalResult: AgyDiscoveryResult | undefined;
    const confirmed = new Map<string, AgyThoughtLevels>();

    const send = (frame: object) => child.stdin?.write(JSON.stringify(frame) + "\n");
    const settle = () => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(stepTimer); clearTimeout(loopTimer); clearTimeout(cleanupTimer);
      resolve(finalResult!);
    };
    const finish = (result: AgyDiscoveryResult) => {
      if (done || finishing) return;
      finishing = true;
      finalResult = result;
      clearTimeout(stepTimer); clearTimeout(loopTimer);
      if (!sessionId || !deleteSupported) return settle();
      cleanupTimer = setTimeout(settle, timings.cleanupMs);
      send({ jsonrpc: "2.0", id: ++expected, method: "session/delete", params: { sessionId } });
    };
    const invalid = () => finish({ ok: false, reason: "invalid_response", error: "Antigravity ACP returned an invalid model catalog." });
    const timer = setTimeout(() => {
      if (finishing) return settle();
      finish({ ok: false, reason: "network", error: "Antigravity ACP model discovery timed out." });
      settle();
    }, timings.outerMs);
    // Zero verified models stays a failure so a slow or broken CLI never replaces a good catalog with an empty one.
    const snapshot = (): AgyDiscoveryResult => {
      const models = ids.filter(id => confirmed.has(id)).map(id => ({ id, agyThoughtLevels: confirmed.get(id)! }));
      return models.length ? { ok: true, models } : { ok: false, reason: "invalid_response", error: "Antigravity ACP returned an invalid model catalog." };
    };
    /** Models whose switch failed or timed out: a later update selecting one of them is a late answer. */
    const skipped = new Set<string>();
    const advance = (verified = false) => {
      clearTimeout(stepTimer);
      if (verified && pendingId && state) confirmed.set(pendingId, readThoughtLevels(state));
      else if (pendingId) skipped.add(pendingId);
      pendingId = "";
      while (nextIndex < ids.length && confirmed.has(ids[nextIndex]!)) nextIndex++;
      const next = ids[nextIndex++];
      if (!next) return finish(snapshot());
      const proof = state && proveModel(state, "initial", next);
      if (!proof?.ok || !proof.target) return advance();
      pendingId = next;
      waitingUpdate = false;
      stepTimer = setTimeout(() => advance(), timings.stepMs);
      send(setConfigOptionFrame(++expected, sessionId, proof.selector.id, proof.target.value));
    };
    const onLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || done) return;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch {
        if (sawFrame || line.startsWith("{")) invalid();
        return;
      }
      sawFrame = true;
      try {
        const frame = classifyFrame(raw);
        if (frame.kind === "invalid") return invalid();
        if (finishing) {
          if (frame.kind === "response" && frame.id === expected) settle();
          return;
        }
        if (frame.kind === "notification") {
          const p = frame.params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; configOptions?: unknown } } | undefined;
          if (frame.method === "session/update" && sessionId && p?.sessionId === sessionId && p.update?.sessionUpdate === "config_option_update") {
            state = parseConfigOptions(p.update.configOptions);
            if (!state) return invalid();
            if (waitingUpdate) {
              if (proveModel(state, "selected", pendingId).ok) advance(true);
              // A late update for a skipped model says nothing about the pending one: keep waiting,
              // bounded by the step timer. Any other unproven selection skips the pending model.
              else if (![...skipped].some(id => proveModel(state!, "selected", id).ok)) advance();
            }
          }
          return;
        }
        if (frame.kind === "request") {
          send(frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
          return;
        }
        if (frame.id !== expected) { if (typeof frame.id === "number" && frame.id > 2 && frame.id < expected) return; return invalid(); }
        if (frame.error) {
          if (expected > 2) return advance();
          return finish({
            ok: false,
            reason: "provider",
            error: (frame.error.code === ACP_AUTH_REQUIRED || frame.error.signInRequired) ? "Sign in first with `agy acp --login`." : "Antigravity ACP refused model discovery.",
          });
        }
        const result = frame.result as { protocolVersion?: unknown; configOptions?: unknown; sessionId?: unknown; agentCapabilities?: { sessionCapabilities?: { delete?: unknown } } } | null;
        if (expected === 1) {
          if (result?.protocolVersion !== 1) return invalid();
          const capability = result.agentCapabilities?.sessionCapabilities?.delete;
          if (capability === false) deleteSupported = false;
          send(sessionNewFrame(++expected, cwd));
          return;
        }
        if (expected === 2) {
          if (typeof result?.sessionId !== "string" || !result.sessionId) return invalid();
          sessionId = result.sessionId;
          state = parseConfigOptions(result.configOptions);
          const available = catalogIds(result.configOptions);
          if (!state || !available.length) return invalid();
          const current = available.find(id => proveModel(state!, "selected", id).ok);
          ids = available.slice(0, MAX_CATALOG_MODEL_PROBES);
          if (current && !ids.includes(current)) ids[ids.length - 1] = current;
          pendingId = current ?? "";
          loopTimer = setTimeout(() => finish(snapshot()), timings.loopMs);
          advance(true);
          return;
        }
        if (result?.configOptions !== undefined) {
          state = parseConfigOptions(result.configOptions);
          if (!state) return invalid();
        }
        if (!state || !proveModel(state, "selected", pendingId).ok) {
          if (result?.configOptions !== undefined) return advance();
          waitingUpdate = true;
          return;
        }
        advance(true);
      } catch { invalid(); }
    };
    const onEnd = () => {
      if (finishing) return settle();
      if (buffer) { const tail = buffer; buffer = ""; onLine(tail); }
      finish(sawFrame
        ? { ok: false, reason: "invalid_response", error: "`agy acp` closed during model discovery." }
        : { ok: false, reason: "provider", error: "`agy acp` exited before answering." });
    };

    child.once("error", () => finish({ ok: false, reason: "provider", error: "Failed to start `agy acp`." }));
    child.once("close", onEnd);
    child.stderr?.resume();
    child.stdin?.on("error", () => finish({ ok: false, reason: "provider", error: "`agy acp` closed stdin." }));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 512 * 1024) return invalid();
      buffer += chunk;
      let end: number;
      while (!done && (end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        onLine(line);
      }
    });
    send(initializeFrame(1, "1"));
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
