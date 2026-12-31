import { ClientPathError } from "../clients/client-path";
import type { IntegrationIO } from "./config-io";
import { pendingOperationKey } from "./journal";
import { boundIntegrationConfigPath, INTEGRATION_CLIENTS, type IntegrationClientId, type ResolvedIntegrationPaths } from "./registry";
import type { IntegrationStateStore } from "./store";
import { resolveIntegrationTarget } from "./target";
import { lockKey } from "./writer-lock";

interface TargetInput {
  clientId: IntegrationClientId;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

function targetOwnership(clientId: IntegrationClientId, store: IntegrationStateStore) {
  const records = store.readRecords();
  const peer = INTEGRATION_CLIENTS[clientId].sharedConfigPeer;
  function ownerAt(path: string) {
    if (!peer) return null;
    const sameFile = (candidate: string) => candidate === path || lockKey(candidate) === lockKey(path);
    // Even a missing block needs its owner's journaled Disable before the slot can be reused.
    const record = records[peer];
    if (record?.clientId === peer && sameFile(record.configPath)) return peer;
    let pending;
    try { pending = store.listPendingOperations(); }
    catch { throw new ClientPathError(`Cannot verify interrupted changes for ${peer} at ${path}`); }
    const blocked = pending.some(file => file.clientId === peer && (
      file.content.kind === "operation" ? sameFile(file.content.operation.entry.configPath) : file.key === pendingOperationKey(path)
    ));
    return blocked ? peer : null;
  }
  return { record: records[clientId] ?? null, ownerAt };
}

export function resolveOwnedTarget(input: TargetInput, io: IntegrationIO, store: IntegrationStateStore, paths: ResolvedIntegrationPaths) {
  const { clientId, env, home } = input;
  const { record, ownerAt } = targetOwnership(clientId, store);
  const configPath = boundIntegrationConfigPath({
    clientId, record, resolvedPath: paths.configPath, statKind: io.statKind, env, home,
  });
  const effective = resolveIntegrationTarget({ clientId, configPath, io, record, env, home, resolvedPaths: paths });
  return { record, effective, sharedOwner: ownerAt(effective.configPath) };
}

export function restoreOwnershipCollision(input: TargetInput, store: IntegrationStateStore, journaledPath: string): string | null {
  const { clientId, env, home } = input;
  const { record, ownerAt } = targetOwnership(clientId, store);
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
