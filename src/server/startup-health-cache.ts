import { execFile } from "node:child_process";
import { join } from "node:path";
import { codexAutoStartEnabled } from "../config";
import { deriveStartupHealth, startupHealthProbeBudgetMs, type StartupHealth } from "../codex/autostart-health";
import { getCodexRoutingKind } from "../codex/inject";
import { diagnoseCodexShim } from "../codex/shim";
import { durableBunChildEnv, durableBunPath } from "../lib/bun-runtime";
import { selfLaunchArgv } from "../lib/self-launch-argv";
import { desktopStartupOwnership } from "../service/desktop-startup";
import type { OcxConfig } from "../types";
import { truncateRetainedUtf8 } from "../lib/admission";
import { isPassiveRead } from "../lib/passive-read";

const CACHE_TTL_MS = 30_000;
// Windows service queries can exceed the usual five seconds and make a protected host look at risk.
const PROBE_TIMEOUT_MS = startupHealthProbeBudgetMs();
const INITIAL_PROBE_WAIT_MS = PROBE_TIMEOUT_MS + 500;
const MAX_DIAGNOSTIC_VALUE_BYTES = 8 * 1024;

let cached: { timestamp: number; value: StartupHealth } | null = null;
/**
 * Last completed reading, kept across invalidation. Invalidation only means "no longer
 * fresh": a settings write clears `cached` so the next fresh read re-probes, but answering
 * the snapshot with the synthetic not-installed fallback meanwhile turned a healthy service
 * into `at-risk` on the dashboard until the probe finished (up to 15s on Windows). The
 * fallback is kept for a process that has never completed a reading.
 */
let lastReading: StartupHealth | null = null;
/**
 * When a diagnostic last ended without a fresh reading or outlasted a reader's wait. Until one
 * answers, a reader within five minutes of that is answered at once instead of waiting again.
 */
let unansweredAt: number | null = null;
const UNANSWERED_MEMORY_MS = 5 * 60_000;
let inflight: Promise<StartupHealth> | null = null;
let generation = 0;

interface StartupHealthCacheDeps {
  now?: () => number;
  probe?: (config: Pick<OcxConfig, "codexAutoStart">) => Promise<StartupHealth>;
  waitForProbe?: (
    probe: Promise<StartupHealth>,
    timeoutMs: number,
  ) => Promise<StartupHealth | null>;
}

/**
 * Return the last completed probe immediately and refresh it in the background.
 *
 * Settings are consumed by several dashboard controls. They must not block on a
 * Windows service-manager probe; the dedicated /api/startup-health route owns
 * the fresh, bounded diagnostic read.
 */
export function getStartupHealthSnapshot(
  config: Pick<OcxConfig, "codexAutoStart">,
  deps: StartupHealthCacheDeps = {},
): StartupHealth {
  const now = deps.now ?? Date.now;
  if (cached && now() - cached.timestamp < CACHE_TTL_MS) return cached.value;
  // A passive read (a Remote Link Child's, #6959) starts no diagnostic process on this machine.
  if (isPassiveRead()) return staleOrFallback(config);
  refreshInBackground(config, deps);
  return staleOrFallback(config);
}

function staleOrFallback(config: Pick<OcxConfig, "codexAutoStart">): StartupHealth {
  return lastReading ? markStartupHealthDiagnosticStale(lastReading) : conservativeFallback(config);
}

function markStartupHealthDiagnosticStale(value: StartupHealth): StartupHealth {
  if (!value.localRoutingDependency) return { ...value, diagnosticStale: true };
  return {
    ...value,
    status: "at-risk",
    rebootSafe: false,
    protection: "none",
    diagnosticStale: true,
    // Mirror deriveStartupHealth's choice: an already-registered service is refreshed in
    // place. Hardcoding installService here silently undid that for every stale-cache
    // read, which is the path the dashboard hits while a probe is revalidating.
    recommendedAction: value.desktop ? "Reopen OpenCodex and check Start at Login." : value.recommendedAction,
    recommendedCommand: value.routingKind === "opencodex-local" && value.desktop !== undefined
      ? null
      : value.routingKind === "custom-local" || value.routingKind === "unknown"
      ? value.commands.restoreNative
      : value.serviceInstalled && !value.serviceConflict
        ? value.commands.repairService
        : value.commands.installService,
  };
}

function conservativeFallback(config: Pick<OcxConfig, "codexAutoStart">): StartupHealth {
  const shim = diagnoseCodexShim();
  return deriveStartupHealth({
    desktop: desktopStartupOwnership(),
    routingKind: getCodexRoutingKind(),
    autostartEnabled: codexAutoStartEnabled(config),
    serviceInstalled: false,
    serviceViable: false,
    serviceEnabled: false,
    serviceRunning: false,
    serviceStale: false,
    serviceConflict: false,
    serviceSupported: process.platform === "win32" || process.platform === "darwin" || process.platform === "linux",
    shimInstalled: shim.installed,
    shimHealthy: shim.healthy,
    ...(shim.activationPending ? { shimActivationPending: true } : {}),
    platform: process.platform,
    diagnosticStale: true,
  });
}

function runProbe(config: Pick<OcxConfig, "codexAutoStart">): Promise<StartupHealth> {
  const bun = durableBunPath();
  const cli = join(import.meta.dir, "..", "cli", "index.ts");
  return new Promise(resolve => {
    execFile(bun, selfLaunchArgv(["__startup-health"], { sourceEntrypoint: cli }), {
      encoding: "utf8",
      env: durableBunChildEnv(process.env),
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    }, (error, stdout) => {
      if (!error) {
        const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          try {
            const parsed = JSON.parse(lines[index]) as StartupHealth;
            if (["native", "protected", "at-risk"].includes(parsed.status) && typeof parsed.rebootSafe === "boolean") {
              resolve({
                ...parsed,
                recommendedCommand: parsed.recommendedCommand === null
                  ? null
                  : truncateRetainedUtf8(parsed.recommendedCommand, MAX_DIAGNOSTIC_VALUE_BYTES),
                commands: {
                  installService: truncateRetainedUtf8(parsed.commands.installService, MAX_DIAGNOSTIC_VALUE_BYTES),
                  repairService: truncateRetainedUtf8(parsed.commands.repairService, MAX_DIAGNOSTIC_VALUE_BYTES),
                  installShim: truncateRetainedUtf8(parsed.commands.installShim, MAX_DIAGNOSTIC_VALUE_BYTES),
                  restoreNative: truncateRetainedUtf8(parsed.commands.restoreNative, MAX_DIAGNOSTIC_VALUE_BYTES),
                },
                diagnosticStale: false,
              });
              return;
            }
          } catch { /* scan earlier output; config repair messages may precede JSON */ }
        }
      }
      resolve(staleOrFallback(config));
    });
  });
}

function refreshInBackground(
  config: Pick<OcxConfig, "codexAutoStart">,
  deps: StartupHealthCacheDeps,
): void {
  if (inflight) return;
  const startedGeneration = generation;
  const probe: Promise<StartupHealth> = Promise.resolve()
    .then(() => (deps.probe ?? runProbe)(config))
    .then(value => {
      if (startedGeneration === generation) {
        cached = { timestamp: (deps.now ?? Date.now)(), value };
        if (!value.diagnosticStale) lastReading = value;
        unansweredAt = value.diagnosticStale ? cached.timestamp : null;
      }
      return value;
    })
    .catch(() => staleOrFallback(config))
    .finally(() => {
      // An invalidated probe must never clear the newer generation's flight.
      if (inflight === probe) inflight = null;
    });
  inflight = probe;
}

/** Stale-while-revalidate: service-manager probes never hold open a model/UI request. */
export async function getCachedStartupHealth(
  config: Pick<OcxConfig, "codexAutoStart">,
  deps: StartupHealthCacheDeps = {},
): Promise<StartupHealth> {
  const now = deps.now ?? Date.now;
  if (cached && now() - cached.timestamp < CACHE_TTL_MS) return cached.value;
  if (isPassiveRead()) return staleOrFallback(config);
  refreshInBackground(config, deps);
  // An expired or empty read is an explicit protection check. Wait for the isolated probe
  // instead of presenting a synthetic failure while it is still running. The probe is
  // hard-capped by the platform deadline. Stale state is returned when it cannot settle,
  // and at once while the previous probe is remembered as unanswered.
  if (inflight && (unansweredAt === null || now() - unansweredAt >= UNANSWERED_MEMORY_MS)) {
    const readingBefore = lastReading;
    const settled = await (deps.waitForProbe
      ? deps.waitForProbe(inflight, INITIAL_PROBE_WAIT_MS)
      : Promise.race([
          inflight,
          new Promise<null>(resolve => setTimeout(() => resolve(null), INITIAL_PROBE_WAIT_MS)),
        ]));
    if (settled && !settled.diagnosticStale) return settled;
    // A fresh reading that landed during the wait already cleared the memory. Keep it cleared.
    if (lastReading === readingBefore) unansweredAt = now();
    if (settled) return settled;
  }
  return staleOrFallback(config);
}

export function invalidateStartupHealthCache(): void {
  generation += 1;
  cached = null;
  inflight = null;
}

/** Test-only: also forget the last reading, returning to the never-probed state. */
export function resetStartupHealthCacheForTests(): void {
  invalidateStartupHealthCache();
  lastReading = null;
  unansweredAt = null;
}
