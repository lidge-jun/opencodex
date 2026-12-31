import { ClientPathError } from "../clients/client-path";
import type { IntegrationIO } from "./config-io";
import { boundIntegrationConfigPath, INTEGRATION_CLIENTS, type IntegrationClientId, type ResolvedIntegrationPaths } from "./registry";
import type { IntegrationStateStore } from "./store";
import { resolveIntegrationTarget } from "./target";
import { lockKey } from "./writer-lock";

interface TargetInput {
  clientId: IntegrationClientId;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export function readTargetOwnership({ clientId, env, home }: TargetInput, store: IntegrationStateStore) {
  const records = store.readRecords();
  const record = records[clientId] ?? null;
  const peer = INTEGRATION_CLIENTS[clientId].sharedConfigPeer;
  function ownerAt(path: string) {
    if (!peer) return null;
    const sameFile = (candidate: string) => candidate === path || lockKey(candidate) === lockKey(path);
    // Even a missing block needs its owner's journaled Disable before the slot can be reused.
    const peerRecord = records[peer];
    if (peerRecord?.clientId === peer && sameFile(peerRecord.configPath)) return peer;
    let pending;
    try { pending = store.listPendingOperations(); }
    catch { throw new ClientPathError(`Cannot verify interrupted changes for ${peer} at ${path}`); }
    // A pending filename identifies a spelling, so it cannot rule out an alias of this directory.
    const blocked = pending.some(file => file.clientId === peer &&
      (file.content.kind !== "operation" || sameFile(file.content.operation.entry.configPath)));
    return blocked ? peer : null;
  }
  function resolve(io: IntegrationIO, paths: ResolvedIntegrationPaths) {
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
