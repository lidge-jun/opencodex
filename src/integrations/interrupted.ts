/**
 * Settle interrupted client changes without waiting for the next change to the same client.
 *
 * `ocx start` runs this once per boot, and `ocx uninstall` runs it before it reads which clients opencodex owns: a
 * process killed between the client file and the ownership record left a block no record names.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { guardAsideProfileIO, listAsideProfiles } from "../clients/aside-profiles";
import type { OcxConfig } from "../types";
import { asideRootStore, listAsideProfileStores } from "./aside-profile-context";
import { clinePendingPath } from "./cline-io";
import { hermesProfileBoundary, hermesRootDir, listHermesProfileStores } from "./hermes-profiles";
import { pendingOperationKey } from "./journal";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "./registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "./store";
import { recoverIntegrationCoordinated, type CoordinatedIntegrationOptions } from "./writer";

export interface InterruptedRecoveryInput {
  /** Read only when there is something to recover. */
  config: () => OcxConfig;
  env?: NodeJS.ProcessEnv;
  home?: string;
  store?: IntegrationStateStore;
}

export interface UnsettledIntegration {
  readonly client: IntegrationClientId;
  readonly reason: string;
  /** The client's directory is missing. The change is settled when it comes back, and until then no file is in doubt. */
  readonly away?: boolean;
}

interface InterruptedChange {
  clientId: IntegrationClientId;
  store: IntegrationStateStore;
  /** The pending file, or Cline's marker. */
  file: string;
  /** Null when the content of the pending file does not say. Its name still tells, by {@link pendingOperationKey}. */
  configPath: string | null;
  key: string;
  /** The named Hermes profile a store belongs to. */
  profile?: string;
}

function changesIn(store: IntegrationStateStore, profile?: string): InterruptedChange[] {
  return store.listPendingOperations().map(({ clientId, content, key, path }) => ({
    clientId, store, key, file: path, ...(profile === undefined ? {} : { profile }),
    configPath: content.kind === "operation" ? content.operation.entry.configPath : null,
  }));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every interrupted change. A profile storage that cannot be read is a failure of its own client only. */
function interruptedChanges(
  root: IntegrationStateStore,
  input: InterruptedRecoveryInput,
  failures: Map<IntegrationClientId, string>,
): InterruptedChange[] {
  const changes = changesIn(root);
  const profileStores: Array<[IntegrationClientId, () => InterruptedChange[]]> = [
    ["aside", () => listAsideProfileStores(root).flatMap(child => changesIn(child.store))],
    ["hermes", () => listHermesProfileStores(root).flatMap(child => changesIn(child.store, child.name))],
  ];
  for (const [clientId, list] of profileStores) {
    try { changes.push(...list()); } catch (error) { failures.set(clientId, messageOf(error)); }
  }
  const cline = INTEGRATION_CLIENTS.cline.configPath(input.env, input.home);
  const marker = clinePendingPath(root, cline);
  if (existsSync(marker)) {
    changes.push({ clientId: "cline", store: root, configPath: cline, key: pendingOperationKey(cline), file: marker });
  }
  return changes;
}

async function settle(change: InterruptedChange, input: InterruptedRecoveryInput): Promise<string | null> {
  const { clientId, key, profile } = change;
  const config = input.config();
  const bound = {
    clientId, config, port: config.port, models: [], store: change.store,
    ...(input.env ? { env: input.env } : {}), ...(input.home ? { home: input.home } : {}),
  };
  let options: CoordinatedIntegrationOptions | undefined;
  let target: Partial<Parameters<typeof recoverIntegrationCoordinated>[0]> = {};
  if (clientId === "aside") {
    // The same guards as an ordinary profile change: the registered account directory, never through a link.
    const profiles = listAsideProfiles(input.env, input.home);
    const registered = profiles.find(candidate => pendingOperationKey(candidate.configPath) === key);
    if (!registered) return "its Aside profile is not registered";
    const store = asideRootStore({ config, port: config.port, models: [], store: change.store });
    target = {
      store, resolvedPaths: { configPath: registered.configPath, detectDir: registered.detectDir },
      io: guardAsideProfileIO(registered, {
        ...store.io(),
        appendJournal: entry => store.appendJournal(entry),
        putRecord: record => store.putRecord(record),
        dropRecord: id => store.dropRecord(id),
      }, profiles),
    };
  } else if (profile !== undefined) {
    const configPath = change.configPath ?? join(hermesRootDir(input.env, input.home), "profiles", profile, "config.yaml");
    const home = dirname(configPath);
    if (pendingOperationKey(configPath) !== key || basename(configPath) !== "config.yaml" || basename(home) !== profile
      || basename(dirname(home)) !== "profiles") return "its Hermes profile cannot be identified";
    const holds = hermesProfileBoundary({ name: profile, home, configPath }, change.store);
    options = { guard: () => { holds(); return null; } };
    target = { resolvedPaths: { configPath, detectDir: home } };
  }
  const refused = await recoverIntegrationCoordinated({ ...bound, ...target }, options);
  return refused === null ? null : refused.message;
}

/**
 * Settle every interrupted change of every store, and name what could not be settled.
 *
 * One client never blocks another. What a missing client directory means is the caller's decision: a start can wait for
 * it, while an uninstall would delete the only record of the block that comes back with it.
 */
export async function recoverInterruptedIntegrations(input: InterruptedRecoveryInput): Promise<UnsettledIntegration[]> {
  const root = input.store ?? createIntegrationStateStore();
  const failures = new Map<IntegrationClientId, string>();
  const seen = new Set<string>();
  const away: UnsettledIntegration[] = [];
  const isAway = ({ configPath }: InterruptedChange) => configPath !== null && !existsSync(dirname(configPath));
  for (const change of interruptedChanges(root, input, failures)) {
    if (isAway(change)) {
      const directory = dirname(change.configPath!);
      away.push({ client: change.clientId, away: true, reason: `${directory} is missing. If it is gone for good, delete ${change.file}` });
      continue;
    }
    // One call settles every pending file of a client in its store.
    const key = `${change.store.root}\0${change.clientId}`;
    if (seen.has(key) && change.clientId !== "aside") continue;
    seen.add(key);
    try {
      const reason = await settle(change, input);
      if (reason !== null) failures.set(change.clientId, reason);
    } catch (error) {
      failures.set(change.clientId, messageOf(error));
    }
  }
  for (const change of seen.size === 0 ? [] : interruptedChanges(root, input, failures)) {
    if (failures.has(change.clientId) || isAway(change)) continue;
    failures.set(change.clientId, "its client file is not one this configuration names, or its directory accepts no new file");
  }
  return [...[...failures].map(([client, reason]) => ({ client, reason })), ...away];
}
