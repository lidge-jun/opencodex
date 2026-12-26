/**
 * Fan a catalog sync out to enabled native clients and owned file integrations.
 */
import { isDeepStrictEqual } from "node:util";
import { loadConfig } from "../../config";
import { siblingOfLivePort } from "../../codex/sibling-start";
import type { IntegrationClientId } from "../../integrations/registry";
import type { OcxConfig } from "../../types";
import type { ManagementContext } from "./context";
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { nativeContextLimits } from "../../codex/catalog";
import { captureDesktopAppliedMarker, commitDesktopAppliedMarker } from "../../claude/desktop-applied-marker";
import { fetchAllModels } from "../management-api";

interface ClientIntegrationSyncOutcome {
  readonly client: "grok" | "claude-desktop" | IntegrationClientId;
  readonly ok: boolean;
  readonly changed?: boolean;
  readonly reason?: string;
  readonly profileId?: number;
}

/** Only the Desktop write's own applied markers may change during a background projection. */
function clientProjectionConfig(config: OcxConfig): OcxConfig {
  const snapshot = structuredClone(config);
  const profile = snapshot.claudeCode?.desktopProfile;
  if (profile) {
    delete profile.appliedFingerprint;
    delete profile.appliedAt;
  }
  return snapshot;
}

/**
 * Re-inject native clients that are switched ON and every file integration whose
 * OpenCodex ownership record is the operator's durable opt-in.
 *
 * Only Codex used to run here, so a catalog change reached Codex and nothing else: a Grok
 * fence or a written Desktop profile kept the context windows it was created with until the
 * next `ocx start`. The startup path already gates each client on its own toggle
 * (`src/cli/index.ts`), and this is that same fan-out for the on-demand command.
 *
 * File integrations use the catalog-refresh coordinator so owned blocks are
 * updated without claiming unowned files. Aside remains on its multi-profile
 * server-owned path inside that coordinator.
 *
 * A client that is OFF or never connected is omitted from the result rather than reported as skipped — the
 * caller has to be able to tell "not touched" from "tried and failed". A client that fails
 * does not fail the sync: Codex is the one that matters for routing, and a broken Grok file
 * should surface as a warning, not as a 500 on a command that did its main job.
 */
export async function syncEnabledClientIntegrations(
  port: number | undefined,
  config: OcxConfig,
  deps: Pick<ManagementContext["deps"],
    "fetchAllModels" | "refreshOwnedCatalogIntegrations" | "writeDesktop3pConfig"> = {},
  options: { unattended?: { isCurrent: () => boolean } } = {},
): Promise<ClientIntegrationSyncOutcome[]> {
  // A sibling instance passes its OWN port here; the Grok fence and the Desktop gateway profile
  // stay on the live owner's (`src/codex/sibling-start.ts`).
  if (port === undefined || siblingOfLivePort() !== null) return [];
  const projectionConfig = options.unattended ? clientProjectionConfig(config) : undefined;
  const { claudeDesktopIntegrationEnabled, grokIntegrationEnabled, localClientSyncAllowed } = await import("../../codex/desired-state");
  const out: ClientIntegrationSyncOutcome[] = [];
  const unattended = options.unattended;
  const admit = () => {
    if (!unattended!.isCurrent()) return false;
    const fresh = loadConfig();
    return localClientSyncAllowed(fresh) && isDeepStrictEqual(clientProjectionConfig(fresh), projectionConfig);
  };
  const stale = () => unattended !== undefined && !admit();
  if (stale()) return out;
  const grok = unattended ? await import("../../grok/inject") : undefined;

  if (grokIntegrationEnabled(config) && (!grok || grok.grokManagedBlockPresent())) {
    try {
      const { syncGrokConfig } = await import("../../grok/sync");
      if (stale()) return out;
      const grokDeps = grok ? {
        fetchAllModels: deps.fetchAllModels ?? (await import("../management-api")).fetchAllModels,
        injectGrokConfig: ((...args: Parameters<typeof grok.injectGrokConfig>) =>
          admit() && grokIntegrationEnabled(loadConfig()) && grok.grokManagedBlockPresent()
            ? grok.injectGrokConfig(...args)
            : { ok: true, changed: false, message: "Grok refresh skipped" }),
      } : undefined;
      const r = unattended
        ? await syncGrokConfig(port, config, {
          ...config.hostname ? { hostname: config.hostname } : {},
          refreshOnly: { admit },
        }, grokDeps)
        : await syncGrokConfig(port, config, config.hostname ? { hostname: config.hostname } : {}, grokDeps);
      out.push(r.ok
        ? { client: "grok", ok: true, changed: r.changed === true }
        : { client: "grok", ok: false, reason: r.message });
    } catch (error) {
      out.push({ client: "grok", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { observeClaudeDesktopMode, resolveClaudeDesktopMode } = await import("../../claude/desktop-first-party");
  // A first-party Desktop must never get a gateway profile written and selected by a sync.
  if (claudeDesktopIntegrationEnabled(config) && resolveClaudeDesktopMode(config, observeClaudeDesktopMode(config)) !== "first-party"
    && (!unattended || !!config.claudeCode?.desktopProfile?.appliedFingerprint)) {
    try {
      const { writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const { desktopVisibleNativeSlugs, filterCatalogVisibleModels } = await import("../../codex/catalog");
      const models = await (deps.fetchAllModels ?? fetchAllModels)(config);
      // Serialized with Desktop mode transitions (picker lock): a first-party switch cannot interleave.
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      await runPickerTransition(config, () => settleConfigRoot(configRoot(), () => {
        // Discovery admits a concurrent OFF or settings edit. Re-read outside C:
        // the writer facade owns L and its final desired-state check under L→C.
        const latest = readConfigForAdmittedMutation();
        // Discovery awaited: the mode may have changed meanwhile. Re-resolve on the fresh read,
        // immediately before the writer, so a first-party switch during fetchAllModels still wins.
        if (stale()) return;
        if (claudeDesktopIntegrationEnabled(latest) && resolveClaudeDesktopMode(latest, observeClaudeDesktopMode(latest)) !== "first-party"
          && (!unattended || !!latest.claudeCode?.desktopProfile?.appliedFingerprint)) {
          const routed = filterCatalogVisibleModels(models, latest)
            .map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow }));
          const writtenProfile = latest.claudeCode?.desktopProfile;
          const markerBaseline = captureDesktopAppliedMarker(writtenProfile);
          // Keep the attended writer's argument count unchanged, including its lock test seam.
          const writeArgs: Parameters<typeof writeDesktop3pConfig> = [
            port,
            [...desktopVisibleNativeSlugs(latest)],
            routed,
            latest.apiKeys?.[0]?.key,
            "static",
            writtenProfile,
            nativeContextLimits(latest),
          ];
          if (unattended) {
            writeArgs[7] = undefined;
            writeArgs[8] = { appliedFingerprint: writtenProfile!.appliedFingerprint!, admit };
          }
          const r = (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(...writeArgs);
          if (unattended && r.reason === "desktop_refresh_only_skipped") return;
          if (!r.written || !r.fingerprint) {
            out.push({ client: "claude-desktop", ok: false, reason: r.reason ?? "Claude Desktop write failed" });
          } else {
            const marked = commitDesktopAppliedMarker(markerBaseline, r.fingerprint);
            out.push(marked.status === "unavailable"
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop applied marker was not saved (" + marked.reason + ")" }
              : marked.value === false
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop desired profile changed during sync; applied marker skipped" }
              : { client: "claude-desktop", ok: true, changed: true });
          }
        }
      }));
    } catch (error) {
      out.push({ client: "claude-desktop", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { catalogRefreshClientIds, refreshOwnedCatalogIntegrations } = await import("../../integrations/catalog-refresh");
  const refreshOwned = deps.refreshOwnedCatalogIntegrations ?? refreshOwnedCatalogIntegrations;
  out.push(...await refreshOwned({
    models: async () => {
      const { loadExportModels } = await import("./model-rows");
      return loadExportModels(config);
    },
    config,
    port,
  }, catalogRefreshClientIds(unattended ? "unattended" : "serverSync"),
  ...unattended ? [{ refreshOnly: true, admit }] as const : []));

  return out;
}


/** Serve validated settings and publish catalog-affecting changes after persistence. */
