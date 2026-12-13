/**
 * One build of the Desktop 3P alias registry from the startup discovery inputs.
 *
 * Startup builds the registry asynchronously so a slow provider cannot hold the proxy closed. A
 * consumer that needs decodable aliases before that build finishes — the Claude Code CLI picker,
 * whose catalog the CLI then caches for an hour — awaits the same in-flight build instead of
 * starting a second one, or starts it when none ran. Inputs match `/v1/models` (entitlement-admitted
 * native slugs plus catalog-visible routes), so both paths install the same registry.
 */
import type { CatalogModel } from "../codex/catalog";
import type { CodexModelEntitlementSnapshot } from "../codex/model-entitlements";
import type { OcxClaudeCodeConfig, OcxConfig } from "../types";
import { resolveAlias } from "./alias";
import { stripOneMillionMarker } from "./context-windows";
import {
  buildDesktop3pRegistry,
  desktop3pRegistrySize,
  isUnresolvedDesktop3pAlias,
  resolveDesktop3pAlias,
} from "./desktop-3p";
import {
  desktopProfileRouteForAlias,
  desktopProfileWireAlias,
  validDateAlias,
} from "./desktop-profile";

let pending: Promise<boolean> | null = null;
let lastUnproductiveAt = -Infinity;
let lastUnproductivePartialAt = -Infinity;
/** After a build fails or leaves requested aliases missing, on-demand callers wait this long before retrying. */
export const DESKTOP_3P_REGISTRY_RETRY_MS = 30_000;
/** Bound on Messages ingress miss-recovery so a slow provider cannot stall inbound requests. */
export const DESKTOP_3P_RECOVERY_WAIT_MS = 2_500;

const HASH_DESKTOP_ALIAS_RE = /^claude-opus-4-(?:8-)?[a-z][a-z0-9]{2}$/;

export interface InitDesktop3pRegistryDeps {
  fetchAllModels?: (config: OcxConfig) => Promise<CatalogModel[]>;
  resolveEntitlements?: (config: OcxConfig) => Promise<CodexModelEntitlementSnapshot>;
  desktopNativeCandidates?: (config: OcxConfig) => readonly string[];
}

export interface EnsureDesktop3pRegistryOptions {
  /** Specific unresolved Desktop alias that triggered recovery. */
  missingAlias?: string;
  deps?: InitDesktop3pRegistryDeps;
}

/** Test-only reset for cooldown timestamps so isolated cases do not leak retry state. */
export function resetDesktop3pRegistryRecoveryStateForTests(): void {
  lastUnproductiveAt = -Infinity;
  lastUnproductivePartialAt = -Infinity;
}

/**
 * Configured desktopProfile routes whose wire alias is absent from (or mapped differently in)
 * the currently installed registry. Excludes real Anthropic IDs, disabled routes, disabled
 * providers, and routes whose provider is no longer configured.
 */
export function missingDesktopProfileRoutes(config: OcxConfig): string[] {
  const profile = config.claudeCode?.desktopProfile;
  if (!profile?.assignments) return [];
  const disabled = new Set(config.disabledModels ?? []);
  const missing: string[] = [];
  for (const [route, assignment] of Object.entries(profile.assignments)) {
    if (!assignment || typeof assignment.alias !== "string") continue;
    const slash = route.indexOf("/");
    if (slash <= 0) continue;
    const provider = route.slice(0, slash);
    const modelId = route.slice(slash + 1);
    if (provider === "anthropic" && modelId.startsWith("claude-")) continue;
    if (disabled.has(route) || (provider === "native" && disabled.has(modelId))) continue;
    if (provider === "native") {
      if (config.claudeCode?.desktopNativeModels === false) continue;
    } else {
      const providerConfig = config.providers?.[provider];
      if (!providerConfig || providerConfig.disabled === true) continue;
    }
    const wire = desktopProfileWireAlias(assignment.alias);
    if (resolveDesktop3pAlias(wire) !== route) missing.push(route);
  }
  return missing;
}

/** Build and install the registry; concurrent callers share one build. Resolves false on failure. */
export function initDesktop3pRegistry(
  config: OcxConfig,
  now: () => number = Date.now,
  deps: InitDesktop3pRegistryDeps = {},
): Promise<boolean> {
  pending ??= (async () => {
    try {
      const { fetchAllModels } = await import("../server/management-api");
      const { desktopVisibleNativeSlugs } = await import("../codex/catalog");
      const { resolveAdmittedCodexModelEntitlements } = await import("../codex/model-entitlement-admission");
      const { buildDesktopDiscoveryInputs } = await import("./desktop-discovery-inputs");
      const [models, modelEntitlements] = await Promise.all([
        (deps.fetchAllModels ?? fetchAllModels)(config),
        deps.resolveEntitlements
          ? deps.resolveEntitlements(config)
          : resolveAdmittedCodexModelEntitlements(config, { clientVersion: null }),
      ]);
      const inputs = buildDesktopDiscoveryInputs({
        config, models, modelEntitlements,
        desktopNativeCandidates: (deps.desktopNativeCandidates ?? desktopVisibleNativeSlugs)(config),
      });
      buildDesktop3pRegistry(inputs.nativeSlugs, inputs.routedModels, config.claudeCode?.desktopProfile, inputs.nativeContextCap);
      if (desktop3pRegistrySize() === 0) lastUnproductiveAt = now();
      return true;
    } catch {
      lastUnproductiveAt = now();
      // Best-effort; model discovery can rebuild it. Never reflect credential or provider errors.
      console.warn("[opencodex] Claude Desktop model registry could not be initialized.");
      return false;
    } finally {
      pending = null;
    }
  })();
  return pending;
}

/**
 * Resolve once a build has installed the registry, starting one when empty or when a nonempty
 * partial registry is missing configured Desktop profile aliases (#9369). Unproductive builds
 * (failed, empty, or still missing the requested alias/routes) are cooldown-guarded so a broken
 * provider cannot turn every request into a fresh discovery and entitlement round.
 */
export async function ensureDesktop3pRegistry(
  readConfig: () => OcxConfig,
  now: () => number = Date.now,
  options: EnsureDesktop3pRegistryOptions = {},
): Promise<void> {
  if (pending) {
    await pending;
    return;
  }
  if (desktop3pRegistrySize() === 0) {
    if (now() - lastUnproductiveAt < DESKTOP_3P_REGISTRY_RETRY_MS) return;
    await initDesktop3pRegistry(readConfig(), now, options.deps);
    return;
  }
  const config = readConfig();
  const missingAlias = options.missingAlias
    ? (options.missingAlias.endsWith("--fast")
      ? options.missingAlias.slice(0, -"--fast".length)
      : options.missingAlias)
    : undefined;
  if (missingAlias !== undefined) {
    if (!isUnresolvedDesktop3pAlias(missingAlias)) return;
    if (config.claudeCode?.desktopProfile && desktopProfileRouteForAlias(config.claudeCode.desktopProfile, missingAlias) === null) {
      return;
    }
  } else if (missingDesktopProfileRoutes(config).length === 0) {
    return;
  }
  if (now() - lastUnproductivePartialAt < DESKTOP_3P_REGISTRY_RETRY_MS) return;
  const ok = await initDesktop3pRegistry(config, now, options.deps);
  const stillMissing = missingAlias !== undefined
    ? isUnresolvedDesktop3pAlias(missingAlias)
    : missingDesktopProfileRoutes(config).length > 0;
  if (!ok || stillMissing) lastUnproductivePartialAt = now();
}

/**
 * Bounded, single-flight, cooldown-guarded miss-recovery for Messages ingress (#9369).
 * Only fires when an inbound Desktop alias is absent from the registry AND authorized by the
 * current Desktop profile (or a hash-mode alias when no profile is configured). Never guesses
 * or synthesizes routes outside live discovery.
 */
export async function recoverDesktop3pAliasIfNeeded(
  rawModel: string,
  config: OcxConfig,
  cc?: OcxClaudeCodeConfig,
  options: { now?: () => number; waitMs?: number; deps?: InitDesktop3pRegistryDeps } = {},
): Promise<void> {
  const stripped = stripOneMillionMarker(rawModel);
  const base = stripped.endsWith("--fast") ? stripped.slice(0, -"--fast".length) : stripped;
  if (resolveAlias(base) || resolveDesktop3pAlias(base)) return;
  const exact = cc?.modelMap?.[stripped] ?? cc?.modelMap?.[base];
  if (typeof exact === "string" && exact.length > 0) return;
  if (!isUnresolvedDesktop3pAlias(base)) return;

  const profile = config.claudeCode?.desktopProfile;
  if (profile) {
    if (desktopProfileRouteForAlias(profile, base) === null) return;
  } else {
    if (validDateAlias(base)) return;
    if (desktop3pRegistrySize() > 0 && !HASH_DESKTOP_ALIAS_RE.test(base)) return;
  }

  const waitMs = options.waitMs ?? DESKTOP_3P_RECOVERY_WAIT_MS;
  const work = ensureDesktop3pRegistry(() => config, options.now ?? Date.now, {
    missingAlias: base,
    deps: options.deps,
  });
  if (waitMs <= 0) {
    await work;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
