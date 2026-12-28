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
import { listClineMarkers } from "./cline-io";
import { hermesProfileBoundary, hermesRootDir, listHermesProfileStores } from "./hermes-profiles";
import { pendingOperationKey } from "./journal";
import type { IntegrationClientId } from "./registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "./store";
import { recoverIntegrationCoordinated, type CoordinatedIntegrationOptions } from "./writer";
import { defaultIntegrationWriterLockSeams, type IntegrationWriterLockSeams } from "./writer-lock";

export interface InterruptedRecoveryInput {
  /** Read only when there is something to recover. */
  config: () => OcxConfig;
  env?: NodeJS.ProcessEnv;
  home?: string;
  store?: IntegrationStateStore;
  /** For a start, which other things wait for. What does not fit in the limits stays for the next change or start. */
  bounded?: boolean;
  lockSeams?: IntegrationWriterLockSeams;
}

/** All lock waits of a bounded recovery together. After that every lock gets one attempt, so a busy client costs the others nothing. */
const BOUNDED_LOCK_WAIT_MS = 2_000;
/** A bounded recovery begins no further change after this. Securing the store on Windows can take long for each one. */
const BOUNDED_BEGIN_MS = 5_000;

export interface UnsettledIntegration {
  /** The name of an integration, which can be one that only a newer version has. */
  readonly client: string;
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

const isAway = ({ configPath }: Pick<InterruptedChange, "configPath">) => configPath !== null && !existsSync(dirname(configPath));

/** Why recovery left a change alone without refusing it: no lock could be taken for its file. */
export function unreachableReason({ configPath, file }: Pick<InterruptedChange, "configPath" | "file">): string {
  return isAway({ configPath })
    ? `${dirname(configPath!)} is missing. If it is gone for good, delete ${file}`
    : `${configPath ?? "its client file"} is not a file this configuration names, or its directory accepts no new file. Its record is ${file}`;
}

/** The interrupted changes one store holds for one client. */
export function interruptedChangesOf(store: IntegrationStateStore, clientId: IntegrationClientId): Array<Pick<InterruptedChange, "configPath" | "file">> {
  return [
    ...changesIn(store).filter(change => change.clientId === clientId),
    ...(clientId === "cline" ? listClineMarkers(store).map(({ path, configPath }) => ({ file: path, configPath })) : []),
  ];
}

/** Every interrupted change. A profile storage that cannot be read is a failure of its own client only. */
function interruptedChanges(
  root: IntegrationStateStore,
  failures: Map<IntegrationClientId, string>,
): InterruptedChange[] {
  const changes = changesIn(root);
  const others: Array<[IntegrationClientId, () => InterruptedChange[]]> = [
    ["aside", () => listAsideProfileStores(root).flatMap(child => changesIn(child.store))],
    ["hermes", () => listHermesProfileStores(root).flatMap(child => changesIn(child.store, child.name))],
    ["cline", () => listClineMarkers(root).map(({ path, key, configPath }) => ({ clientId: "cline", store: root, file: path, key, configPath }))],
  ];
  for (const [clientId, list] of others) {
    try { changes.push(...list()); } catch (error) { failures.set(clientId, messageOf(error)); }
  }
  return changes;
}

/** What a newer version left for clients this one does not have. The profile storages are the ones {@link interruptedChanges} reads. */
function unknownChanges(root: IntegrationStateStore): UnsettledIntegration[] {
  const stores = [root];
  for (const list of [listAsideProfileStores, listHermesProfileStores]) {
    // A storage that cannot be read is a failure of its own client already.
    try { stores.push(...list(root).map(child => child.store)); } catch { /* see above */ }
  }
  return stores.flatMap(store => store.listUnknownPendingOperations()).map(({ clientId, path }) => ({
    client: clientId,
    reason: `a newer opencodex version began it, and only that version can finish it. Its record is ${path}`,
  }));
}

async function settle(
  change: InterruptedChange, input: InterruptedRecoveryInput, lockSeams: IntegrationWriterLockSeams,
): Promise<string | null> {
  const { clientId, key, profile } = change;
  const config = input.config();
  const bound = {
    clientId, config, port: config.port, models: [], store: change.store,
    ...(input.env ? { env: input.env } : {}), ...(input.home ? { home: input.home } : {}),
  };
  let options: CoordinatedIntegrationOptions = { lockSeams };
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
    options = { lockSeams, guard: () => { holds(); return null; } };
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
  const seams = input.lockSeams ?? defaultIntegrationWriterLockSeams;
  const startedAt = seams.now();
  const elapsed = () => seams.now() - startedAt;
  const lockSeams = input.bounded ? { ...seams, waitLeftMs: () => BOUNDED_LOCK_WAIT_MS - elapsed() } : seams;
  const found = interruptedChanges(root, failures);
  for (const change of found) {
    if (isAway(change)) continue;
    // One call settles every pending file of a client in its store.
    const key = `${change.store.root}\0${change.clientId}`;
    if (seen.has(key) && change.clientId !== "aside") continue;
    seen.add(key);
    if (input.bounded && elapsed() >= BOUNDED_BEGIN_MS) {
      if (!failures.has(change.clientId)) failures.set(change.clientId, "there was no time left for it; the next change to this client or the next start settles it");
      continue;
    }
    try {
      const reason = await settle(change, input, lockSeams);
      if (reason !== null) failures.set(change.clientId, reason);
    } catch (error) {
      failures.set(change.clientId, messageOf(error));
    }
  }
  // Judged by what is left at the end: a directory can disappear while its change is being settled.
  const away: UnsettledIntegration[] = [];
  for (const change of found.length === 0 ? [] : interruptedChanges(root, failures)) {
    if (isAway(change)) {
      away.push({ client: change.clientId, away: true, reason: unreachableReason(change) });
    } else if (!failures.has(change.clientId)) {
      failures.set(change.clientId, unreachableReason(change));
    }
  }
  return [...[...failures].map(([client, reason]) => ({ client, reason })), ...unknownChanges(root), ...away];
}
