import { currentServingCommand, markDelegatedServiceReady, recordServingRuntime } from "../config/serving-runtimes";
import { packageVersion } from "../lib/package-version";
import { completeUpdateTeardownHandover } from "../update/teardown-handover";
import { loadConfig } from "../config";
import { isLikelyOcxProcess } from "../config/process-state";
import { installCrashGuards } from "../lib/crash-guard";
import { recordStateManifestAtStartup } from "../state/manifest";
import { isProcessAlive } from "../lib/process-control";
import { startTokenGuardian } from "../oauth/token-guardian";
import { scheduleCatalogPrewarm } from "./catalog-prewarm";
import { shouldSyncGrokOnStart, syncCodexOnStartIfEnabled } from "../codex/desired-state";
import { reconcileClientStartupBeforeReady, syncCodexBeforeCatalogObservation, syncClaudeAgentDefsAtProxyStartup } from "./claude-agent-startup-sync";
import { grokSyncFailureMessage } from "./ensure-desired-integrations";
import { refreshOwnedCatalogIntegrations } from "../integrations/catalog-refresh";
import { settleInterruptedIntegrations } from "./start-interrupted-integrations";
import type { BoundStart } from "./start-listener";

export function observeServingRuntime() {
  markDelegatedServiceReady();
  recordStateManifestAtStartup(packageVersion()); // the server holds the spend-ledger owner lock from here on
  recordServingRuntime({ command: currentServingCommand(), version: packageVersion(), servedAt: new Date().toISOString(), readsCompressedUsage: true });
  scheduleCatalogPrewarm();
  installCrashGuards();
  return startTokenGuardian();
}

export async function reconcileStartupClients({ config, port, readinessGate }: BoundStart, siblingStart: boolean,
  injected: boolean, observe: (start: () => { stop(): void }) => void) {
  const catalogHealerModule = siblingStart ? null : await import("../codex/catalog-self-heal");
  const startupSync = await reconcileClientStartupBeforeReady(
    readinessGate,
    gate => syncCodexBeforeCatalogObservation(gate,
      forwarding => syncCodexOnStartIfEnabled(port, config, undefined, forwarding),
      () => {
        if (catalogHealerModule) observe(() => catalogHealerModule.startCodexCatalogSelfHeal({ port }));
      }),
    () => injected
      ? Promise.resolve(null)
      : syncClaudeAgentDefsAtProxyStartup(config, port),
    async () => {
      const { initDesktop3pRegistry } = await import("../claude/desktop-3p-startup");
      await initDesktop3pRegistry(config);
    },
  );
  return startupSync;
}

async function finishStartupSync(config: BoundStart["config"], port: number, active: () => boolean) {
  if (shouldSyncGrokOnStart(config)) try {
    const { syncGrokConfig } = await import("../grok/sync");
    const r = await syncGrokConfig(port, config, {
      ...(config.hostname ? { hostname: config.hostname } : {}),
      admit: () => active() && shouldSyncGrokOnStart(loadConfig()),
    });
    if (r.changed) console.log("   + Grok Build config updated (~/.grok/config.toml)");
    else if (!r.ok) console.error(`⚠️  ${r.message}`);
  } catch (err) {
    console.error(`⚠️  ${grokSyncFailureMessage(err)}`);
  }
  console.log("Client startup work complete.");
}

export async function reportCatalogRefresh(refresh: () => ReturnType<typeof refreshOwnedCatalogIntegrations>) {
  try {
    const outcomes = await refresh();
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        console.error(`⚠️  Raycast integration was not refreshed: ${outcome.reason}`);
      }
    }
  } catch (error) {
    console.error(`⚠️  Raycast integration was not refreshed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type Stoppable = { stop(): void };
export type ServingContext = {
  siblingStart: boolean;
  ownerLive: boolean;
  supervisedServiceChild: boolean;
  restartParentPid: number | null;
  block?: boolean;
};

export async function reconcileStartupIntegrations(published: boolean | undefined) {
  if (published) completeUpdateTeardownHandover(pid => isProcessAlive(pid) && isLikelyOcxProcess(pid));
  await settleInterruptedIntegrations();
}

export async function finishStartup({ port, config }: BoundStart, context: ServingContext,
  state: () => { cleaned: boolean; shuttingDown: boolean }, observe: (start: () => Stoppable) => void) {
  const { siblingStart, ownerLive, supervisedServiceChild, restartParentPid } = context;
  const routing = siblingStart ? null : await import("../codex/routing-healer");
  if (routing) observe(() => routing.startCodexRoutingHealer({ port, config }));
  await finishStartupSync(config, port, () => !state().shuttingDown && !state().cleaned);
  const { maybeStartForegroundAdvisory } = await import("../service/foreground-advisory-process");
  return maybeStartForegroundAdvisory({ ...state(), siblingStart, ownerLive, supervisedServiceChild, restartParentPid,
    stderrIsTTY: process.stderr?.isTTY }, line => console.warn(line));
}

export async function holdForeground(): Promise<never> {
  setInterval(() => {}, 60_000);
  return new Promise<never>(() => {});
}
