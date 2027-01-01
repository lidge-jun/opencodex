import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { ClientPathError } from "../clients/client-path";
import type { IntegrationIO } from "./config-io";
import { boundIntegrationConfigPath, INTEGRATION_CLIENTS, type IntegrationClientId, type ResolvedIntegrationPaths } from "./registry";
import type { IntegrationStateStore } from "./store";
import { resolveIntegrationTarget } from "./target";
import { mayShareFile } from "./writer-lock";

interface TargetInput {
  clientId: IntegrationClientId;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function readTargetOwnership({ clientId, env, home }: TargetInput, store: IntegrationStateStore) {
  const records = store.readRecords();
  const record = records[clientId] ?? null;
  const spec = INTEGRATION_CLIENTS[clientId];
  const peer = spec.sharedConfigPeer;
  const belongsToHome = (path: string) => path === spec.configPath(env, home) || path === spec.currentStore?.path(env, home);
  function missingSiblingProfile(recorded: string, target: string) {
    if (!peer || target !== spec.currentStore?.path(env, home)
      || recorded !== INTEGRATION_CLIENTS[peer].currentStore?.path(env, home)) return false;
    try {
      return lstatSync(dirname(target)).isDirectory()
        && lstatSync(dirname(recorded), { throwIfNoEntry: false }) === undefined;
    } catch {
      return false;
    }
  }
  function ownerAt(path: string) {
    if (!peer) return null;
    // Even a missing block needs its owner's journaled Disable before the slot can be reused.
    const peerRecord = records[peer];
    if (peerRecord?.clientId === peer && mayShareFile(peerRecord.configPath, path) && !missingSiblingProfile(peerRecord.configPath, path)) return peer;
    let pending;
    try { pending = store.listPendingOperations(); }
    catch { throw new ClientPathError(`Cannot verify interrupted changes for ${peer} at ${path}`); }
    if (pending.some(file => file.clientId === clientId &&
      (file.content.kind !== "operation" || !belongsToHome(file.content.operation.entry.configPath)))) {
      throw new ClientPathError(`Finish the interrupted ${clientId} change under its original DSH_HOME before changing homes.`);
    }
    // A pending filename identifies a spelling, so it cannot rule out an alias of this directory.
    const blocked = pending.some(file => file.clientId === peer &&
      (file.content.kind !== "operation" || mayShareFile(file.content.operation.entry.configPath, path)));
    return blocked ? peer : null;
  }
  function resolve(io: IntegrationIO, paths: ResolvedIntegrationPaths) {
    if (peer && record && !belongsToHome(record.configPath)) {
      throw new ClientPathError(`Restore the original DSH_HOME and disable ${clientId} at ${record.configPath} before changing homes.`);
    }
    const configPath = boundIntegrationConfigPath({
      clientId, record, resolvedPath: paths.configPath, statKind: io.statKind, env, home,
    });
    const effective = resolveIntegrationTarget({ clientId, configPath, io, record, env, home, resolvedPaths: paths });
    return { record, effective, sharedOwner: ownerAt(effective.configPath) };
  }
  return { record, ownerAt, resolve };
}

export function restoreOwnershipCollision(input: TargetInput, store: IntegrationStateStore, journaledPath: string): string | null {
  const { clientId, env, home } = input;
  const { record, ownerAt } = readTargetOwnership(input, store);
  let peer;
  try { peer = ownerAt(journaledPath); }
  catch (error) {
    if (error instanceof ClientPathError) return error.message;
    throw error;
  }
  if (peer) return `that operation was recorded for ${journaledPath}, which the ${peer} integration currently owns`;
  if (!record || record.clientId !== clientId || record.configPath === journaledPath) return null;
  // Restoring another legal candidate must not orphan the block that owns the single record now.
  const { currentStore, bindsDriftedRecord: binds } = INTEGRATION_CLIENTS[clientId];
  if (currentStore || (binds?.(journaledPath, env, home) && binds(record.configPath, env, home))) {
    return `that operation was recorded for ${journaledPath}, but ${record.configPath} currently owns this integration`;
  }
  return null;
}
