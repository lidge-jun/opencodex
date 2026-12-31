import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { clientWriteRefusal } from "../features/kill-switches";
import {
  canonicalClientPath, isPlainObject, mcpClientEnv as advisorClientEnv, readJsonObject,
  resolveOpencodeConfigDir, resolveSafeHome, type JsonObj,
} from "../integrations/mcp-client-config";
import { setJsonMember } from "../integrations/mcp-json-edit";
import type { OcxConfig } from "../types";
import {
  ADVISOR_HOOK_MARKER, ADVISOR_SKILL_MARKER, advisorHookCommand, artifactWriteRefusal, buildNoticeHookScript,
  mountHooksAndSkill, shellQuote,
} from "./client-mcp-artifacts";
import {
  queuePendingCleanup, queueRecordedArtifacts, readPendingCleanup, reconcilePendingCleanup, type ProtectedClientPaths,
} from "./client-mcp-cleanup";
import {
  backupOnceBeforeEdit, ownsAdvisorEntry, publishClientJson, readOwnedAdvisorEntries, readOwnedArtifacts,
  readRoutedClientSet, recordSharedEntry, writeOwnedAdvisorEntries,
} from "./client-mcp-ownership";
import {
  ADVISOR_MCP_SERVER_NAME, CLIENT_SPECS, advisorCommandArgs, buildMcpEntry,
  type AdvisorMcpSyncOptions, type ResolvedClientPaths,
} from "./client-mcp-specs";
import { inspectAdvisorMcpClientStatus, listAdvisorMcpClientStatuses, type AdvisorMcpClientStatus } from "./client-mcp-status";
import { inspectCodexAdvisorRegistration, syncCodexAdvisorRegistrationWithRecord } from "./codex-mcp-config";
import {
  ADVISOR_MCP_CLIENT_IDS, advisorRunnable, isAdvisorMcpClientId, resolveAdvisorSettings, type AdvisorMcpClientId,
} from "./settings";

export {
  ADVISOR_HOOK_MARKER, ADVISOR_MCP_SERVER_NAME, ADVISOR_SKILL_MARKER, advisorCommandArgs, advisorHookCommand,
  buildNoticeHookScript, inspectAdvisorMcpClientStatus, isAdvisorMcpClientId, listAdvisorMcpClientStatuses, shellQuote,
};

export interface AdvisorMcpSyncResult {
  mounted: AdvisorMcpClientId[];
  unmounted: AdvisorMcpClientId[];
  errors: Array<{ clientId: AdvisorMcpClientId; message: string }>;
  statuses: AdvisorMcpClientStatus[];
}

function mountCodexAdvisor(
  paths: ResolvedClientPaths, configDir: string, options: AdvisorMcpSyncOptions | undefined,
  protectionForCleanup: () => ProtectedClientPaths,
): ReturnType<typeof mountAdvisorMcpForClient> {
  const clientId = "codex";
  const { record, ...result } = syncCodexAdvisorRegistrationWithRecord(
    paths.mcpConfigPath, ADVISOR_MCP_SERVER_NAME, configDir, advisorCommandArgs(configDir, options),
  );
  if (!result.ok && !result.changed) return result;
  const status = inspectAdvisorMcpClientStatus(clientId, {}, options);
  // A failed verification or status read does not undo the confirmed rename.
  if (!result.ok && !record) return { ...result, status };
  try {
    // Only hand off a previous home after the new destination accepted the registration.
    // An equivalent operator entry is usable but must never acquire an ownership record.
    queueRecordedArtifacts(CLIENT_SPECS.codex, paths, configDir, !!record);
    if (record) {
      const owned = readOwnedAdvisorEntries(configDir);
      if (owned.codex?.configPath !== record.configPath || owned.codex.entry !== record.entry) {
        writeOwnedAdvisorEntries(configDir, { ...owned, codex: record });
      }
    }
    if (!result.ok) return { ...result, status };
    const protection = protectionForCleanup();
    const cleanup = reconcilePendingCleanup(configDir, protection, clientId);
    const changed = result.changed || cleanup.changed;
    if (cleanup.errors.length) return { ok: false, changed, error: cleanup.errors[0]!.message, status };
    return { ok: true, changed, status };
  } catch (error) {
    return { ok: false, changed: result.changed, error: error instanceof Error ? error.message : String(error), status };
  }
}

export function mountAdvisorMcpForClient(
  clientId: AdvisorMcpClientId,
  options?: AdvisorMcpSyncOptions,
  /** Paths no cleanup may touch; a batch sync passes every selected client's paths. Defaults to this client's own. */
  cleanupProtection?: ProtectedClientPaths,
): { ok: boolean; changed: boolean; error?: string; status?: AdvisorMcpClientStatus } {
  const home = resolveSafeHome(options);
  if (!home) return { ok: true, changed: false };
  const off = clientWriteRefusal();
  if (off) return { ok: false, changed: false, error: off };
  const spec = CLIENT_SPECS[clientId];
  const env = advisorClientEnv(options);
  const configDir = resolveOpencodeConfigDir(options);
  const explicitHome = options?.homeDir !== undefined;
  const paths = spec.resolvePaths(home, env, explicitHome);

  if (clientId === "codex") {
    return mountCodexAdvisor(paths, configDir, options, () => cleanupProtection ?? collectProtectedPaths([clientId], home, env, explicitHome));
  }

  const read = readJsonObject(paths.mcpConfigPath);
  if (read.parseError || !read.doc) {
    return { ok: false, changed: false, error: `Refused to overwrite invalid JSON in ${paths.mcpConfigPath}` };
  }
  if (read.doc[spec.mcpContainer] !== undefined && !isPlainObject(read.doc[spec.mcpContainer])) {
    return { ok: false, changed: false, error: `Invalid MCP container in ${paths.mcpConfigPath}` };
  }
  const refusal = artifactWriteRefusal(spec, paths, configDir, read.doc, options);
  if (refusal) return { ok: false, changed: false, error: refusal };

  const container = isPlainObject(read.doc[spec.mcpContainer]) ? { ...(read.doc[spec.mcpContainer] as JsonObj) } : {};
  const desired = buildMcpEntry(spec, configDir, options);
  const currentText = JSON.stringify(container[ADVISOR_MCP_SERVER_NAME] ?? null);
  const desiredText = JSON.stringify(desired);
  const changed = currentText !== desiredText;
  const owned = readOwnedAdvisorEntries(configDir);
  const sameEntryFormat = (otherClient: string) =>
    JSON.stringify(buildMcpEntry(CLIENT_SPECS[otherClient as AdvisorMcpClientId], configDir, options)) === desiredText;
  // A matching operator entry is usable but stays unrecorded.
  const userEntry = Object.hasOwn(container, ADVISOR_MCP_SERVER_NAME)
    && !ownsAdvisorEntry(owned, clientId, paths.mcpConfigPath, currentText, sameEntryFormat);
  if (userEntry && changed) {
    const writer = Object.entries(owned).find(([otherId, record]) => otherId !== clientId
      && canonicalClientPath(record.configPath) === canonicalClientPath(paths.mcpConfigPath) && record.entry === currentText)?.[0];
    const reason = writer ? `wrote it for ${writer}, whose entry differs` : "did not write it";
    return { ok: false, changed: false, error: `Refused to replace the ${ADVISOR_MCP_SERVER_NAME} MCP entry in ${paths.mcpConfigPath}: OpenCodex ${reason}` };
  }
  // Release the old location only after the destination passes all checks.
  queueRecordedArtifacts(spec, paths, configDir, true);

  let publicationError: string | undefined;
  if (changed) {
    backupOnceBeforeEdit(configDir, spec.id, paths.mcpConfigPath, read.text);
    container[ADVISOR_MCP_SERVER_NAME] = desired;
    const source = read.text ?? "{}\n";
    const nextText = read.doc[spec.mcpContainer] === undefined
      ? setJsonMember(source, [], spec.mcpContainer, container)
      : setJsonMember(source, [spec.mcpContainer], ADVISOR_MCP_SERVER_NAME, desired);
    mkdirSync(dirname(paths.mcpConfigPath), { recursive: true, mode: 0o700 });
    try {
      publicationError = publishClientJson(configDir, paths.mcpConfigPath, read.text, nextText,
        { ...read.doc, [spec.mcpContainer]: container }, paths.sharedWithRouting ? clientId : undefined);
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const record = { configPath: resolve(paths.mcpConfigPath), entry: desiredText };
  if (!userEntry) recordSharedEntry(configDir, clientId, record, currentText);

  if (publicationError) return { ok: false, changed, error: publicationError };
  const hookSkillRes = mountHooksAndSkill(spec, paths, configDir, options);
  if (hookSkillRes.error !== undefined) {
    return { ok: false, changed: changed || hookSkillRes.changed, error: hookSkillRes.error };
  }
  const cleanup = reconcilePendingCleanup(configDir, cleanupProtection ?? collectProtectedPaths([clientId], home, env, explicitHome), clientId);
  return { ok: true, changed: changed || hookSkillRes.changed || cleanup.changed, status: inspectAdvisorMcpClientStatus(clientId, {}, options) };
}

export function unmountAdvisorMcpForClient(
  clientId: AdvisorMcpClientId,
  options?: AdvisorMcpSyncOptions,
  protectedPaths?: ProtectedClientPaths,
): { ok: boolean; changed: boolean; error?: string } {
  const home = resolveSafeHome(options);
  if (!home) return { ok: true, changed: false };
  const spec = CLIENT_SPECS[clientId];
  const env = advisorClientEnv(options);
  const configDir = resolveOpencodeConfigDir(options);
  const paths = spec.resolvePaths(home, env, options?.homeDir !== undefined);

  queueRecordedArtifacts(spec, paths, configDir, false);
  let unreadable = false;
  if (clientId === "codex") {
    // A crash after publication can leave only the previous home in the ledger.
    // An existing receipt for this path must keep its original digest, however.
    const target = canonicalClientPath(paths.mcpConfigPath);
    const queued = readPendingCleanup(configDir).some(item =>
      item.clientId === clientId && item.kind === "mcp" && canonicalClientPath(item.configPath) === target);
    if (!queued && !protectedPaths?.mcpPaths.has(target)) {
      const registration = inspectCodexAdvisorRegistration(paths.mcpConfigPath, ADVISOR_MCP_SERVER_NAME, configDir);
      unreadable = registration.unreadable;
      if (registration.record) {
        queuePendingCleanup(configDir, [{ kind: "mcp", clientId, container: spec.mcpContainer, ...registration.record }]);
      }
    }
  }

  const cleanup = reconcilePendingCleanup(configDir, protectedPaths, clientId);
  if (cleanup.errors.length > 0) return { ok: false, changed: cleanup.changed, error: cleanup.errors[0]!.message };
  if (unreadable) {
    return { ok: false, changed: cleanup.changed, error: "Could not verify Advisor cleanup in Codex config.toml. Check the file and retry MCP sync." };
  }
  return { ok: true, changed: cleanup.changed };
}

function computeDesiredAdvisorMcpTargets(
  config: Pick<OcxConfig, "advisor">,
  routedSet: Set<string>,
): Set<AdvisorMcpClientId> {
  const settings = resolveAdvisorSettings(config);
  const desiredTargets = new Set<AdvisorMcpClientId>();
  if (!advisorRunnable(settings)) return desiredTargets;
  if (settings.mcpClients) {
    for (const id of settings.mcpClients) desiredTargets.add(id);
  } else if (settings.autoMountMcp) {
    for (const id of ADVISOR_MCP_CLIENT_IDS) {
      if (CLIENT_SPECS[id].defaultAutoMount && routedSet.has(id)) {
        desiredTargets.add(id);
      }
    }
  }
  return desiredTargets;
}

function collectProtectedPaths(
  targets: Iterable<AdvisorMcpClientId>,
  home: string,
  env: NodeJS.ProcessEnv,
  explicitHome: boolean,
): ProtectedClientPaths {
  const protectedPaths: ProtectedClientPaths = {
    mcpPaths: new Set(),
    hookConfigPaths: new Set(),
    hookScriptPaths: new Set(),
    skillPaths: new Set(),
  };
  for (const id of targets) {
    const paths = CLIENT_SPECS[id].resolvePaths(home, env, explicitHome);
    protectedPaths.mcpPaths.add(canonicalClientPath(paths.mcpConfigPath));
    if (paths.hookConfigPath) protectedPaths.hookConfigPaths.add(canonicalClientPath(paths.hookConfigPath));
    if (paths.hookScriptPath) protectedPaths.hookScriptPaths.add(canonicalClientPath(paths.hookScriptPath));
    if (paths.skillPath) protectedPaths.skillPaths.add(canonicalClientPath(paths.skillPath));
  }
  return protectedPaths;
}

export function reconcileAdvisorMcpForRoutedClient(
  clientId: AdvisorMcpClientId,
  routedEnabled: boolean,
  config: Pick<OcxConfig, "advisor">,
  options?: AdvisorMcpSyncOptions,
): { ok: boolean; changed: boolean; error?: string; status?: AdvisorMcpClientStatus } {
  const home = resolveSafeHome(options);
  if (!home) return { ok: true, changed: false };
  const settings = resolveAdvisorSettings(config);
  if (routedEnabled) {
    if (!advisorRunnable(settings)) return { ok: true, changed: false };
    const shouldMount = settings.mcpClients
      ? settings.mcpClients.includes(clientId)
      : settings.autoMountMcp && CLIENT_SPECS[clientId].defaultAutoMount;
    return shouldMount ? mountAdvisorMcpForClient(clientId, options) : { ok: true, changed: false };
  }
  if (!settings.autoMountMcp || settings.mcpClients !== undefined) {
    return { ok: true, changed: false };
  }
  const env = advisorClientEnv(options);
  const configDir = resolveOpencodeConfigDir(options);
  const routedSet = readRoutedClientSet(configDir);
  routedSet.delete(clientId);
  const remainingTargets = computeDesiredAdvisorMcpTargets(config, routedSet);
  const protectedPaths = collectProtectedPaths(remainingTargets, home, env, options?.homeDir !== undefined);
  return unmountAdvisorMcpForClient(clientId, options, protectedPaths);
}

function needsCleanup(
  id: AdvisorMcpClientId, configDir: string, paths: ResolvedClientPaths, status: AdvisorMcpClientStatus,
  protectedPaths: ProtectedClientPaths,
): boolean {
  const recordedPath = readOwnedAdvisorEntries(configDir)[id]?.configPath;
  const artifactRecord = readOwnedArtifacts(configDir)[id] ?? {};
  // Moved and unreadable files may still have ownership records even when no mount is visible.
  const unprotected = (path: string | undefined, protectedSet: Set<string>) =>
    !!path && !protectedSet.has(canonicalClientPath(path));
  const verifyCodexEntry = id === "codex" && status.trustStatus === "action_required";
  return unprotected(recordedPath, protectedPaths.mcpPaths)
    || unprotected(artifactRecord.hookConfigPath, protectedPaths.hookConfigPaths)
    || unprotected(artifactRecord.hookScriptPath, protectedPaths.hookScriptPaths)
    || unprotected(artifactRecord.skillPath, protectedPaths.skillPaths)
    || (id === "codex" && readPendingCleanup(configDir).some(item => item.clientId === id))
    || ((status.mounted || verifyCodexEntry) && !protectedPaths.mcpPaths.has(canonicalClientPath(paths.mcpConfigPath)))
    || (status.hooksMounted && (!paths.hookConfigPath || !protectedPaths.hookConfigPaths.has(canonicalClientPath(paths.hookConfigPath))))
    || (status.skillMounted && (!paths.skillPath || !protectedPaths.skillPaths.has(canonicalClientPath(paths.skillPath))));
}

export function syncAdvisorMcpClients(
  config: Pick<OcxConfig, "advisor">,
  options?: AdvisorMcpSyncOptions,
): AdvisorMcpSyncResult {
  const home = resolveSafeHome(options);
  if (!home) {
    return {
      mounted: [],
      unmounted: [],
      errors: [],
      statuses: listAdvisorMcpClientStatuses(config, options),
    };
  }
  const env = advisorClientEnv(options);
  const configDir = resolveOpencodeConfigDir(options);
  const routedSet = readRoutedClientSet(configDir);
  const desiredTargets = computeDesiredAdvisorMcpTargets(config, routedSet);
  const explicitHome = options?.homeDir !== undefined;
  const protectedPaths = collectProtectedPaths(desiredTargets, home, env, explicitHome);

  const mounted: AdvisorMcpClientId[] = [];
  const unmounted: AdvisorMcpClientId[] = [];
  const errors: Array<{ clientId: AdvisorMcpClientId; message: string }> = [];

  function reconcile(
    id: AdvisorMcpClientId, changes: AdvisorMcpClientId[], action: () => ReturnType<typeof unmountAdvisorMcpForClient> | undefined,
  ): void {
    try {
      const res = action();
      if (!res) return;
      if (!res.ok && res.error) errors.push({ clientId: id, message: res.error });
      else if (res.changed) changes.push(id);
    } catch (error) {
      errors.push({ clientId: id, message: error instanceof Error ? error.message : String(error) });
    }
  }

  for (const id of ADVISOR_MCP_CLIENT_IDS) {
    if (desiredTargets.has(id)) reconcile(id, mounted, () => mountAdvisorMcpForClient(id, options, protectedPaths));
  }

  for (const id of ADVISOR_MCP_CLIENT_IDS) {
    if (desiredTargets.has(id)) continue;
    reconcile(id, unmounted, () => {
      const paths = CLIENT_SPECS[id].resolvePaths(home, env, explicitHome);
      const status = inspectAdvisorMcpClientStatus(id, config, options, routedSet);
      if (needsCleanup(id, configDir, paths, status, protectedPaths)) return unmountAdvisorMcpForClient(id, options, protectedPaths);
    });
  }

  try {
    const cleanup = reconcilePendingCleanup(configDir, protectedPaths);
    for (const error of cleanup.errors) {
      if (!errors.some(existing => existing.message === error.message)) errors.push({ clientId: error.clientId as AdvisorMcpClientId, message: error.message });
    }
  } catch (error) {
    // The queue file itself could not be read or written; the items stay where they are for the next sync.
    errors.push({ clientId: ADVISOR_MCP_CLIENT_IDS[0], message: `Advisor cleanup queue could not be updated: ${error instanceof Error ? error.message : String(error)}` });
  }

  return {
    mounted,
    unmounted,
    errors,
    statuses: listAdvisorMcpClientStatuses(config, options),
  };
}
