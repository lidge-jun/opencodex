import { basename, dirname } from "node:path";
import type { ExportModel } from "../clients/config-export";
import { guardAsideProfileIO, listAsideProfiles } from "../clients/aside-profiles";
import { loadConfig } from "../config";
import { listAsideProfileStores } from "../integrations/aside-profile-context";
import { hermesProfileBoundary, listHermesProfileStores } from "../integrations/hermes-profiles";
import { recoverInterruptedIntegrations } from "../integrations/interrupted";
import { isIntegrationClientId, type IntegrationClientId } from "../integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../integrations/store";
import { disableIntegrationCoordinated, type CoordinatedIntegrationOptions, type WriteOutcome } from "../integrations/writer";
import { loadExportModels } from "../server/management/model-rows";
import type { OcxConfig } from "../types";

export interface UninstallIntegrationCleanupDeps {
  createStore: () => IntegrationStateStore;
  loadConfig: () => OcxConfig;
  loadModels: (config: OcxConfig) => Promise<ExportModel[]>;
  disable: (input: Parameters<typeof disableIntegrationCoordinated>[0], options?: CoordinatedIntegrationOptions) => Promise<WriteOutcome>;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

const defaults: UninstallIntegrationCleanupDeps = {
  createStore: () => createIntegrationStateStore(),
  loadConfig,
  loadModels: config => loadExportModels(config),
  disable: (input, options) => disableIntegrationCoordinated(input, options),
};

export interface UninstallIntegrationCleanupResult {
  attempted: number;
  changed: number;
}

/**
 * Remove every contribution we can still prove we own before uninstall deletes that proof.
 * A single refusal aborts config removal: preserving recovery state is safer than leaving an
 * external client pointed at a proxy that no longer exists.
 */
export async function cleanupOwnedIntegrationsBeforeUninstall(
  deps: UninstallIntegrationCleanupDeps = defaults,
): Promise<UninstallIntegrationCleanupResult> {
  const store = deps.createStore();
  // A change that died before it recorded its ownership left a block the records below do not name. That includes one of a
  // client only a newer version knows: deleting its pending file would delete the only trace of what it wrote.
  const [unsettled] = await recoverInterruptedIntegrations({
    config: deps.loadConfig, store, ...(deps.env ? { env: deps.env } : {}), ...(deps.home ? { home: deps.home } : {}),
  });
  if (unsettled) {
    throw new Error(`integration cleanup refused for ${unsettled.client}: an interrupted change could not be settled: ${unsettled.reason}`);
  }
  const records = store.readRecordsStrict();
  const rawIds = Object.keys(records);
  for (const id of rawIds) {
    if (!isIntegrationClientId(id)) {
      throw new Error(`integration cleanup refused: ownership names unknown client ${id}`);
    }
  }
  type CleanupTarget = Pick<Parameters<typeof disableIntegrationCoordinated>[0], "clientId" | "store" | "io" | "resolvedPaths">
    & { store: IntegrationStateStore; profileId?: number; guard?: CoordinatedIntegrationOptions["guard"] };
  const targets: CleanupTarget[] = (rawIds as IntegrationClientId[]).sort()
    .map(clientId => ({ clientId, store }));
  // Read every child before any mutation. A broken child must not look like no ownership.
  for (const child of listAsideProfileStores(store)) {
    const childRecords = child.store.readRecordsStrict();
    if (Object.keys(childRecords).some(id => id !== "aside")) {
      throw new Error("integration cleanup refused: Aside profile storage names another client");
    }
    if (childRecords.aside) targets.push({ clientId: "aside", ...child });
  }
  // Named Hermes profiles keep their own stores (#7674). The record names the file we wrote; it
  // must be that profile's config.yaml, so a record cannot aim this disable at any other file.
  for (const child of listHermesProfileStores(store)) {
    const childRecords = child.store.readRecordsStrict();
    if (Object.keys(childRecords).some(id => id !== "hermes")) {
      throw new Error("integration cleanup refused: Hermes profile storage names another client");
    }
    const configPath = childRecords.hermes?.configPath;
    if (configPath === undefined) continue;
    const profileHome = dirname(configPath);
    if (basename(configPath) !== "config.yaml" || basename(profileHome) !== child.name
      || basename(dirname(profileHome)) !== "profiles") {
      throw new Error("integration cleanup refused: Hermes profile ownership is mismatched");
    }
    // Pinned now, before any await, and checked again inside the disable itself: a profile or
    // `profiles` directory swapped for a link while models load cannot redirect this cleanup.
    let holds: () => void;
    try { holds = hermesProfileBoundary({ name: child.name, home: profileHome, configPath }, child.store); }
    catch (error) {
      throw new Error(`integration cleanup refused for Hermes profile ${child.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    targets.push({
      clientId: "hermes", store: child.store, resolvedPaths: { configPath, detectDir: profileHome },
      guard: () => {
        try { holds(); return null; }
        catch (error) {
          return { ok: false, reason: "unsafe", state: "unsafe", clientId: "hermes",
            message: error instanceof Error ? error.message : "Hermes profile cannot be changed safely" };
        }
      },
    });
  }
  if (targets.length === 0) return { attempted: 0, changed: 0 };

  const asideTargets = targets.filter(target => target.clientId === "aside");
  if (asideTargets.length > 0) {
    const profiles = listAsideProfiles(deps.env, deps.home);
    const claimedProfiles = new Set<number>();
    for (const target of asideTargets) {
      const record = target.store.readRecordsStrict().aside;
      const profile = profiles.find(candidate => candidate.configPath === record?.configPath
        && (target.profileId === undefined || target.profileId === candidate.id));
      if (!profile || claimedProfiles.has(profile.id)) {
        throw new Error("integration cleanup refused: Aside profile ownership is missing or mismatched");
      }
      claimedProfiles.add(profile.id);
      target.resolvedPaths = { configPath: profile.configPath, detectDir: profile.detectDir };
      // io() closes over the raw store; route bookkeeping back through its guarded facade.
      target.io = guardAsideProfileIO(profile, {
        ...target.store.io(),
        appendJournal: entry => target.store.appendJournal(entry),
        putRecord: record => target.store.putRecord(record),
        dropRecord: clientId => target.store.dropRecord(clientId),
      }, profiles);
    }
  }

  const config = deps.loadConfig();
  const models = await deps.loadModels(config);
  let changed = 0;
  for (const { clientId, store: targetStore, io, resolvedPaths, guard } of targets) {
    const result = await deps.disable({
      clientId,
      models,
      config,
      port: config.port,
      store: targetStore,
      ...(io ? { io } : {}),
      ...(resolvedPaths ? { resolvedPaths } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.home ? { home: deps.home } : {}),
    }, guard ? { guard } : undefined);
    if (!result.ok) {
      throw new Error(`integration cleanup refused for ${clientId}: ${result.message}`
        + (result.residual ? "; recovery did not complete; inspect the client file and retained snapshots before retrying" : ""));
    }
    const left = targetStore.readRecordsStrict()[clientId];
    if (left) {
      throw new Error(`integration cleanup did not retire ownership for ${clientId}: its record is for ${left.configPath}, and whether that file `
        + "still holds opencodex entries could not be checked. Put its directory back, or set the environment variable that selected it, and try again. "
        + "If the client is gone for good, an empty directory in its place is enough.");
    }
    if (result.changed) changed++;
  }
  // A profile can gain ownership while catalog loading or an earlier disable awaited its lock.
  if ([store, ...listAsideProfileStores(store).map(child => child.store), ...listHermesProfileStores(store).map(child => child.store)]
    .some(current => Object.keys(current.readRecordsStrict()).length > 0)) {
    throw new Error("integration cleanup refused: ownership changed before removal");
  }
  return { attempted: targets.length, changed };
}
