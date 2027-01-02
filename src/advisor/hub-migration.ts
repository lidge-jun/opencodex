import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { readHubRecoveryFile, syncHubRecoveryFileFromDb } from "../hub/recovery-file";
import {
  canonicalHubJson, createHubItem, deleteHubTarget, getHubItem, getHubItemByKindAndName, listHubTargets, upsertHubTarget,
} from "../hub/store";
import type { HubItemRecord, HubTargetRecord, HubTargetState } from "../hub/types";
import { editableText } from "../lib/editable-text";
import { withWriteTransaction, type OcxDbHandle } from "../state/db/connection";
import { ocxDbPathForHome, openOcxDb, probeOcxDbVersion } from "../state/db/open";
import { ADVISOR_SKILL_MARKER, contentSha256 } from "./client-mcp-artifacts";
import { isPlainObject, readJsonObject, type JsonObj } from "./client-mcp-ownership";
import {
  ADVISOR_MCP_SERVER_NAME, CLIENT_SPECS, advisorClientEnv, canonicalClientPath,
  resolveOpencodeConfigDir, resolveSafeHome, type AdvisorMcpSyncOptions,
} from "./client-mcp-specs";
import { CODEX_ADVISOR_MARKER, inspectCodexAdvisorRegistration } from "./codex-mcp-config";
import { ADVISOR_MCP_CLIENT_IDS, isAdvisorMcpClientId, type AdvisorMcpClientId } from "./settings";

const ADVISOR_HUB_MCP_ITEM_ID = "sys_opencodex_advisor_mcp";
const ADVISOR_HUB_SKILL_ITEM_ID = "sys_opencodex_advisor_skill";
const ADVISOR_HUB_MCP_KIND = "mcp_server";
const ADVISOR_HUB_SKILL_KIND = "skill";
const ADVISOR_HUB_MIGRATION_META_KEY = "hub_migration_advisor_v1";
const ADVISOR_MCP_OWNERSHIP_FILE = "advisor-mcp-entries.json";
const ADVISOR_ARTIFACT_OWNERSHIP_FILE = "advisor-hook-registrations.json";
const ADVISOR_PENDING_CLEANUP_FILE = "advisor-pending-cleanup.json";
const MAX_LEGACY_LEDGER_BYTES = 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_PATH_RE = /^(?:[A-Za-z]:\/|\/\/)/;
const OPEN_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

type AdvisorHubOrigin = "system" | "user";
interface AdvisorHubMigrationOptions extends AdvisorMcpSyncOptions { readonly nowUnixMs?: number; readonly force?: boolean; }
interface AdvisorHubMigrationResult {
  readonly ok: boolean; readonly ran: boolean; readonly alreadyMigrated: boolean;
  readonly migratedMcpClients: AdvisorMcpClientId[]; readonly migratedSkillClients: AdvisorMcpClientId[];
  readonly foreignClients: AdvisorMcpClientId[]; readonly preservedUserItems: string[]; readonly error?: string;
}
export interface AdvisorHubStatus {
  readonly migrated: boolean; readonly mcpOrigin?: AdvisorHubOrigin; readonly skillOrigin?: AdvisorHubOrigin;
  readonly mcpTargets: number; readonly skillTargets: number;
}
interface LegacyTargetEntry { readonly clientId: AdvisorMcpClientId; readonly targetPath: string; readonly writtenSha256: string; }
interface LegacyLedgers {
  readonly mcp: Map<AdvisorMcpClientId, LegacyTargetEntry>; readonly skills: Map<AdvisorMcpClientId, LegacyTargetEntry>;
  readonly pendingMcp: Map<AdvisorMcpClientId, LegacyTargetEntry>; readonly pendingSkills: Map<AdvisorMcpClientId, LegacyTargetEntry>;
}
interface DiskObservation { readonly exists: boolean; readonly observedSha256: string | null; readonly unreadable: boolean; }
interface TargetKindAdapter {
  readonly active: ReadonlyMap<AdvisorMcpClientId, LegacyTargetEntry>;
  readonly pending: ReadonlyMap<AdvisorMcpClientId, LegacyTargetEntry>;
  readonly targetKey: (clientId: AdvisorMcpClientId) => string;
  readonly preserveLabel: (clientId: AdvisorMcpClientId) => string;
  readonly fenceMarker: (clientId: AdvisorMcpClientId) => string | null;
  readonly resolveScanPath: (clientId: AdvisorMcpClientId, home: string, env: NodeJS.ProcessEnv, explicitHome: boolean) => string | null;
  readonly allowLeafSymlink: (clientId: AdvisorMcpClientId) => boolean;
  readonly observe: (clientId: AdvisorMcpClientId, targetPath: string) => DiskObservation;
}

const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const hashAdvisorMcpEntry = (entry: unknown): string => sha256Text(canonicalHubJson(entry));
const advisorMcpTargetKey = (clientId: AdvisorMcpClientId): string => `${CLIENT_SPECS[clientId].mcpContainer}.${ADVISOR_MCP_SERVER_NAME}`;

function normalizePathForCompare(rawPath: string): string {
  const norm = posix.normalize(rawPath.replaceAll("\\", "/"));
  const stripped = norm === "/" || /^[A-Za-z]:\/$/.test(norm) ? norm : norm.replace(/\/+$/, "");
  return process.platform === "win32" || WINDOWS_PATH_RE.test(stripped) ? stripped.toLowerCase() : stripped;
}

const locationKey = (targetPath: string, targetKey: string): string => `${normalizePathForCompare(targetPath)}\0${targetKey}`;

// Canonicalize only the parent directory for non-Codex files so OS parent symlinks normalize
// while leaf symlinks remain symlinks and are rejected by O_NOFOLLOW / lstatSync.
function canonicalTargetPath(rawPath: string, allowLeafSymlink: boolean): string {
  return allowLeafSymlink ? canonicalClientPath(rawPath) : join(canonicalClientPath(dirname(rawPath)), basename(rawPath));
}

function parseAbsoluteTargetPath(value: unknown, allowLeafSymlink: boolean): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && isAbsolute(trimmed) ? canonicalTargetPath(trimmed, allowLeafSymlink) : null;
}

function readHubItemOrigin(item: Pick<HubItemRecord, "specJson">): AdvisorHubOrigin {
  try {
    const parsed: unknown = JSON.parse(item.specJson);
    if (isPlainObject(parsed) && parsed.origin === "system") return "system";
  } catch { /* Malformed spec defaults to user ownership so migration never hijacks it. */ }
  return "user";
}

function readRegularFileNoFollow(
  filePath: string,
  requireSingleLink: boolean,
): { state: "missing" } | { state: "ok"; text: string } | { state: "error"; code: string } {
  try {
    // lstatSync rejects symlinks on Windows (no O_NOFOLLOW) and non-regular files/FIFOs before open.
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) return { state: "error", code: "unsafe_file" };
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? { state: "missing" } : { state: "error", code: "unreadable" };
  }
  let fd: number;
  try {
    // O_NOFOLLOW closes the lstat-to-open symlink swap TOCTOU window on POSIX.
    fd = openSync(filePath, OPEN_NOFOLLOW);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return { state: "missing" };
    return { state: "error", code: code === "ELOOP" || code === "ENOTDIR" ? "unsafe_file" : "unreadable" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (requireSingleLink && stat.nlink !== 1)) return { state: "error", code: "unsafe_file" };
    if (requireSingleLink && process.platform !== "win32" && stat.uid !== process.getuid!()) return { state: "error", code: "foreign_owner" };
    if (stat.size > MAX_LEGACY_LEDGER_BYTES) return { state: "error", code: "too_large" };
    return { state: "ok", text: editableText(readFileSync(fd), filePath) };
  } catch {
    return { state: "error", code: "corrupt_text" };
  } finally {
    closeSync(fd);
  }
}

function readPrivateJsonFile(filePath: string): { present: boolean; parsed?: unknown; error?: string } {
  const res = readRegularFileNoFollow(filePath, true);
  if (res.state === "missing") return { present: false };
  if (res.state === "error") return { present: true, error: `ledger_${res.code}` };
  try { return { present: true, parsed: JSON.parse(res.text) as unknown }; }
  catch { return { present: true, error: "ledger_corrupt_json" }; }
}

function parseLegacyMcpHash(clientId: AdvisorMcpClientId, rawEntry: string): string | null {
  if (clientId === "codex") return SHA256_HEX_RE.test(rawEntry) ? rawEntry : null;
  try {
    const parsed: unknown = JSON.parse(rawEntry);
    return isPlainObject(parsed) ? hashAdvisorMcpEntry(parsed) : null;
  } catch { return null; }
}

function readStrictLegacyLedgers(configDir: string): { ok: true; ledgers: LegacyLedgers } | { ok: false; error: string } {
  const mcp = new Map<AdvisorMcpClientId, LegacyTargetEntry>();
  const skills = new Map<AdvisorMcpClientId, LegacyTargetEntry>();
  const pendingMcp = new Map<AdvisorMcpClientId, LegacyTargetEntry>();
  const pendingSkills = new Map<AdvisorMcpClientId, LegacyTargetEntry>();

  const mcpFile = readPrivateJsonFile(join(configDir, ADVISOR_MCP_OWNERSHIP_FILE));
  if (mcpFile.error) return { ok: false, error: `mcp_${mcpFile.error}` };
  if (mcpFile.present) {
    if (!isPlainObject(mcpFile.parsed)) return { ok: false, error: "mcp_ledger_not_object" };
    for (const [clientId, value] of Object.entries(mcpFile.parsed)) {
      if (!isAdvisorMcpClientId(clientId)) continue;
      if (!isPlainObject(value) || typeof value.entry !== "string") return { ok: false, error: "mcp_ledger_malformed_entry" };
      const targetPath = parseAbsoluteTargetPath(value.configPath, clientId === "codex");
      const writtenSha256 = parseLegacyMcpHash(clientId, value.entry);
      if (!targetPath || !writtenSha256) return { ok: false, error: "mcp_ledger_invalid_entry" };
      mcp.set(clientId, { clientId, targetPath, writtenSha256 });
    }
  }

  const artFile = readPrivateJsonFile(join(configDir, ADVISOR_ARTIFACT_OWNERSHIP_FILE));
  if (artFile.error) return { ok: false, error: `artifact_${artFile.error}` };
  if (artFile.present) {
    if (!isPlainObject(artFile.parsed)) return { ok: false, error: "artifact_ledger_not_object" };
    for (const [clientId, value] of Object.entries(artFile.parsed)) {
      if (!isAdvisorMcpClientId(clientId)) continue;
      if (!isPlainObject(value)) return { ok: false, error: "artifact_ledger_malformed_entry" };
      if (value.skillPath === undefined && value.skillSha256 === undefined) continue;
      const targetPath = parseAbsoluteTargetPath(value.skillPath, false);
      if (!targetPath || typeof value.skillSha256 !== "string" || !SHA256_HEX_RE.test(value.skillSha256)) {
        return { ok: false, error: "artifact_ledger_invalid_skill" };
      }
      skills.set(clientId, { clientId, targetPath, writtenSha256: value.skillSha256 });
    }
  }

  const pendingFile = readPrivateJsonFile(join(configDir, ADVISOR_PENDING_CLEANUP_FILE));
  if (pendingFile.error) return { ok: false, error: `pending_${pendingFile.error}` };
  if (pendingFile.present) {
    if (!Array.isArray(pendingFile.parsed)) return { ok: false, error: "pending_ledger_not_array" };
    for (const raw of pendingFile.parsed) {
      if (!isPlainObject(raw) || typeof raw.clientId !== "string" || !isAdvisorMcpClientId(raw.clientId)) continue;
      if (raw.kind === "mcp") {
        const targetPath = parseAbsoluteTargetPath(raw.configPath, raw.clientId === "codex");
        const writtenSha256 = typeof raw.entry === "string" ? parseLegacyMcpHash(raw.clientId, raw.entry) : null;
        if (!targetPath || !writtenSha256) return { ok: false, error: "pending_ledger_invalid_mcp" };
        if (!pendingMcp.has(raw.clientId)) pendingMcp.set(raw.clientId, { clientId: raw.clientId, targetPath, writtenSha256 });
      } else if (raw.kind === "file" && raw.marker === "skill") {
        const targetPath = parseAbsoluteTargetPath(raw.path, false);
        if (!targetPath || typeof raw.sha256 !== "string" || !SHA256_HEX_RE.test(raw.sha256)) {
          return { ok: false, error: "pending_ledger_invalid_skill" };
        }
        if (!pendingSkills.has(raw.clientId)) pendingSkills.set(raw.clientId, { clientId: raw.clientId, targetPath, writtenSha256: raw.sha256 });
      }
    }
  }
  return { ok: true, ledgers: { mcp, skills, pendingMcp, pendingSkills } };
}

function observeClientMcp(clientId: AdvisorMcpClientId, targetPath: string, configDir: string): DiskObservation {
  if (clientId === "codex") {
    const inspected = inspectCodexAdvisorRegistration(targetPath, ADVISOR_MCP_SERVER_NAME, configDir);
    if (inspected.unreadable) return { exists: true, observedSha256: null, unreadable: true };
    if (!inspected.mounted) return { exists: false, observedSha256: null, unreadable: false };
    const sha = inspected.registrationOwner === "opencodex" && inspected.record
      ? inspected.record.entry : sha256Text(`codex-operator:${canonicalClientPath(targetPath)}`);
    return { exists: true, observedSha256: sha, unreadable: false };
  }
  const read = readJsonObject(targetPath);
  if (read.parseError || !read.doc) return { exists: true, observedSha256: null, unreadable: true };
  if (read.text === null) return { exists: false, observedSha256: null, unreadable: false };
  const container = read.doc[CLIENT_SPECS[clientId].mcpContainer];
  if (!isPlainObject(container) || !Object.hasOwn(container, ADVISOR_MCP_SERVER_NAME)) {
    return { exists: false, observedSha256: null, unreadable: false };
  }
  return { exists: true, observedSha256: hashAdvisorMcpEntry((container as JsonObj)[ADVISOR_MCP_SERVER_NAME]), unreadable: false };
}

function observeClientSkill(skillPath: string): DiskObservation {
  const res = readRegularFileNoFollow(skillPath, false);
  if (res.state === "missing") return { exists: false, observedSha256: null, unreadable: false };
  return res.state === "error"
    ? { exists: true, observedSha256: null, unreadable: true }
    : { exists: true, observedSha256: contentSha256(res.text), unreadable: false };
}

function ensureSystemHubItem(
  handle: OcxDbHandle, kind: string, id: string, description: string,
  spec: Record<string, unknown>, nowUnixMs: number, preservedUserItems: string[],
): HubItemRecord | null {
  const markUserPreserved = () => {
    const label = `${kind}:${ADVISOR_MCP_SERVER_NAME}`;
    if (!preservedUserItems.includes(label)) preservedUserItems.push(label);
    return null;
  };
  const existing = getHubItemByKindAndName(handle, kind, ADVISOR_MCP_SERVER_NAME);
  if (existing) return readHubItemOrigin(existing) === "system" ? existing : markUserPreserved();
  const byId = getHubItem(handle, id);
  if (byId) return readHubItemOrigin(byId) === "system" && byId.kind === kind ? byId : markUserPreserved();
  try {
    return createHubItem(handle, {
      id, kind, name: ADVISOR_MCP_SERVER_NAME, description, enabled: true, spec, secretRefs: [], nowUnixMs, engine: "ts",
    });
  } catch (error) {
    if (!((error as { code?: string }).code ?? "").includes("CONSTRAINT")) throw error;
    const raced = getHubItemByKindAndName(handle, kind, ADVISOR_MCP_SERVER_NAME) ?? getHubItem(handle, id);
    if (!raced) throw error;
    return readHubItemOrigin(raced) === "system" && raced.kind === kind ? raced : markUserPreserved();
  }
}

function collectUserOwnedLocations(handle: OcxDbHandle, systemItemId: string): Set<string> {
  const owned = new Set<string>();
  const originCache = new Map<string, AdvisorHubOrigin>();
  for (const target of listHubTargets(handle)) {
    if (target.itemId === systemItemId) continue;
    let origin = originCache.get(target.itemId);
    if (origin === undefined) {
      const owner = getHubItem(handle, target.itemId);
      origin = owner ? readHubItemOrigin(owner) : "user";
      originCache.set(target.itemId, origin);
    }
    if (origin !== "system") {
      owned.add(locationKey(target.targetPath, target.targetKey));
      owned.add(locationKey(canonicalTargetPath(target.targetPath, target.clientId === "codex"), target.targetKey));
    }
  }
  return owned;
}

function classifyOwnedState(writtenSha256: string, obs: DiskObservation): { state: HubTargetState; lastError: string | null } {
  if (obs.unreadable) return { state: "drifted", lastError: "unreadable_client_config" };
  if (!obs.exists) return { state: "absent", lastError: null };
  return { state: obs.observedSha256 === writtenSha256 ? "applied" : "drifted", lastError: null };
}

function readMigrationMeta(handle: OcxDbHandle): string | null {
  return handle.db.query<{ value: string }, [string]>("SELECT value FROM ocx_meta WHERE key = ?1").get(ADVISOR_HUB_MIGRATION_META_KEY)?.value ?? null;
}

function writeMigrationMeta(handle: OcxDbHandle, payload: Record<string, unknown>, nowUnixMs: number, force: boolean): void {
  const conflictClause = force
    ? "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms"
    : "ON CONFLICT(key) DO NOTHING";
  withWriteTransaction(handle, db => {
    db.query(`INSERT INTO ocx_meta (key, value, updated_at_ms) VALUES (?1, ?2, ?3) ${conflictClause}`)
      .run(ADVISOR_HUB_MIGRATION_META_KEY, JSON.stringify(payload), nowUnixMs);
  });
}

function syncTargetKind(
  handle: OcxDbHandle, item: HubItemRecord, adapter: TargetKindAdapter, home: string | undefined,
  env: NodeJS.ProcessEnv, explicitHome: boolean, nowUnixMs: number, reconcileRemoved: boolean,
  migratedClients: AdvisorMcpClientId[], foreignClients: AdvisorMcpClientId[], preservedUserItems: string[],
): void {
  const handled = new Set<AdvisorMcpClientId>();
  const claimedLocations = new Set<string>();
  const userLocations = collectUserOwnedLocations(handle, item.id);
  const existingTargets = new Map<string, HubTargetRecord>(listHubTargets(handle, { itemId: item.id }).map(t => [t.clientId, t]));

  const claimUserCheck = (clientId: AdvisorMcpClientId, targetPath: string, targetKey: string): boolean => {
    if (!userLocations.has(locationKey(targetPath, targetKey))) return false;
    preservedUserItems.push(adapter.preserveLabel(clientId));
    handled.add(clientId);
    if (reconcileRemoved && existingTargets.has(clientId)) deleteHubTarget(handle, { itemId: item.id, clientId });
    return true;
  };

  for (const [clientId, record] of adapter.active) {
    const targetKey = adapter.targetKey(clientId);
    if (claimUserCheck(clientId, record.targetPath, targetKey)) continue;
    const obs = adapter.observe(clientId, record.targetPath);
    const { state, lastError } = classifyOwnedState(record.writtenSha256, obs);
    const prev = existingTargets.get(clientId);
    const sameApplied = prev?.state === "applied" && prev.writtenSha256 === record.writtenSha256 && prev.targetPath === record.targetPath;
    upsertHubTarget(handle, {
      itemId: item.id, clientId, targetPath: record.targetPath, targetKey, desiredEnabled: true, state,
      writtenSha256: record.writtenSha256, observedSha256: obs.observedSha256, fenceMarker: adapter.fenceMarker(clientId),
      lastError, appliedAtMs: state === "applied" ? (sameApplied && prev.appliedAtMs !== null ? prev.appliedAtMs : nowUnixMs) : (prev?.appliedAtMs ?? null),
      nowUnixMs, engine: "ts",
    });
    handled.add(clientId);
    claimedLocations.add(locationKey(record.targetPath, targetKey));
    migratedClients.push(clientId);
  }

  for (const [clientId, pending] of adapter.pending) {
    if (handled.has(clientId)) continue;
    const targetKey = adapter.targetKey(clientId);
    if (claimUserCheck(clientId, pending.targetPath, targetKey)) continue;
    const obs = adapter.observe(clientId, pending.targetPath);
    upsertHubTarget(handle, {
      itemId: item.id, clientId, targetPath: pending.targetPath, targetKey, desiredEnabled: false, state: "recovering",
      writtenSha256: pending.writtenSha256, observedSha256: obs.observedSha256, fenceMarker: adapter.fenceMarker(clientId),
      lastError: obs.unreadable ? "unreadable_client_config" : null, nowUnixMs, engine: "ts",
    });
    handled.add(clientId);
    claimedLocations.add(locationKey(pending.targetPath, targetKey));
    migratedClients.push(clientId);
  }

  if (home) {
    for (const clientId of ADVISOR_MCP_CLIENT_IDS) {
      if (handled.has(clientId)) continue;
      const scanPath = adapter.resolveScanPath(clientId, home, env, explicitHome);
      if (!scanPath) continue;
      const targetPath = canonicalTargetPath(scanPath, adapter.allowLeafSymlink(clientId));
      const targetKey = adapter.targetKey(clientId);
      const loc = locationKey(targetPath, targetKey);
      if (userLocations.has(loc) || claimedLocations.has(loc)) continue;
      const obs = adapter.observe(clientId, targetPath);
      if (!obs.exists || obs.unreadable) continue;
      upsertHubTarget(handle, {
        itemId: item.id, clientId, targetPath, targetKey, desiredEnabled: false, state: "foreign",
        writtenSha256: null, observedSha256: obs.observedSha256, fenceMarker: null, lastError: null, nowUnixMs, engine: "ts",
      });
      handled.add(clientId);
      if (!foreignClients.includes(clientId)) foreignClients.push(clientId);
    }
  }

  if (!reconcileRemoved) return;
  for (const [clientId, prev] of existingTargets) {
    if (!isAdvisorMcpClientId(clientId) || handled.has(clientId)) continue;
    const loc = locationKey(prev.targetPath, prev.targetKey);
    if (userLocations.has(loc)) { deleteHubTarget(handle, { itemId: item.id, clientId }); continue; }
    if (claimedLocations.has(loc)) {
      upsertHubTarget(handle, {
        itemId: item.id, clientId, targetPath: prev.targetPath, targetKey: prev.targetKey, desiredEnabled: false,
        state: "absent", writtenSha256: null, observedSha256: null, fenceMarker: null, lastError: null, nowUnixMs, engine: "ts",
      });
      continue;
    }
    const obs = adapter.observe(clientId, prev.targetPath);
    const nextState: HubTargetState = obs.unreadable ? (prev.state === "foreign" ? "foreign" : "absent") : (obs.exists ? "foreign" : "absent");
    upsertHubTarget(handle, {
      itemId: item.id, clientId, targetPath: prev.targetPath, targetKey: prev.targetKey, desiredEnabled: false,
      state: nextState, writtenSha256: null, observedSha256: obs.exists ? obs.observedSha256 : null,
      fenceMarker: null, lastError: obs.unreadable ? "unreadable_client_config" : null, nowUnixMs, engine: "ts",
    });
  }
}

function runAdvisorHubSync(options: AdvisorHubMigrationOptions | undefined, mode: "migrate" | "mirror"): AdvisorHubMigrationResult {
  const empty: AdvisorHubMigrationResult = {
    ok: false, ran: false, alreadyMigrated: false,
    migratedMcpClients: [], migratedSkillClients: [], foreignClients: [], preservedUserItems: [],
  };
  const configDir = resolveOpencodeConfigDir(options);
  const home = resolveSafeHome(options);
  const env = advisorClientEnv(options);
  const explicitHome = options?.homeDir !== undefined;
  const nowUnixMs = options?.nowUnixMs ?? Date.now();

  const legacy = readStrictLegacyLedgers(configDir);
  if (!legacy.ok) return { ...empty, error: legacy.error };

  const dbPath = ocxDbPathForHome(configDir);
  try {
    // Probe both stores before any write so forward-format files fail closed with zero mutations.
    probeOcxDbVersion(dbPath);
    readHubRecoveryFile(configDir);
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  }

  let handle: OcxDbHandle | undefined;
  try {
    handle = openOcxDb({ path: dbPath });
    const alreadyMigrated = readMigrationMeta(handle) !== null;
    if (mode === "migrate" && alreadyMigrated && !options?.force) return { ...empty, ok: true, ran: false, alreadyMigrated: true };

    const migratedMcpClients: AdvisorMcpClientId[] = [];
    const migratedSkillClients: AdvisorMcpClientId[] = [];
    const foreignClients: AdvisorMcpClientId[] = [];
    const preservedUserItems: string[] = [];

    const mcpItem = ensureSystemHubItem(
      handle, ADVISOR_HUB_MCP_KIND, ADVISOR_HUB_MCP_ITEM_ID, "System-managed OpenCodex Advisor MCP server",
      { origin: "system", managedBy: "advisor", serverName: ADVISOR_MCP_SERVER_NAME, transport: "stdio", schemaVersion: 1 },
      nowUnixMs, preservedUserItems,
    );
    const skillItem = ensureSystemHubItem(
      handle, ADVISOR_HUB_SKILL_KIND, ADVISOR_HUB_SKILL_ITEM_ID, "System-managed OpenCodex Advisor reminder skill",
      { origin: "system", managedBy: "advisor", skillName: ADVISOR_MCP_SERVER_NAME, marker: ADVISOR_SKILL_MARKER, schemaVersion: 1 },
      nowUnixMs, preservedUserItems,
    );

    const reconcileRemoved = mode === "mirror" || Boolean(options?.force);
    if (mcpItem) {
      syncTargetKind(handle, mcpItem, {
        active: legacy.ledgers.mcp, pending: legacy.ledgers.pendingMcp, targetKey: advisorMcpTargetKey,
        preserveLabel: clientId => `${clientId}:${advisorMcpTargetKey(clientId)}`,
        fenceMarker: clientId => (clientId === "codex" ? CODEX_ADVISOR_MARKER : null),
        resolveScanPath: (clientId, h, e, exp) => CLIENT_SPECS[clientId].resolvePaths(h, e, exp).mcpConfigPath,
        allowLeafSymlink: clientId => clientId === "codex",
        observe: (clientId, targetPath) => observeClientMcp(clientId, targetPath, configDir),
      }, home, env, explicitHome, nowUnixMs, reconcileRemoved, migratedMcpClients, foreignClients, preservedUserItems);
    }
    if (skillItem) {
      syncTargetKind(handle, skillItem, {
        active: legacy.ledgers.skills, pending: legacy.ledgers.pendingSkills, targetKey: () => ADVISOR_MCP_SERVER_NAME,
        preserveLabel: clientId => `${clientId}:skill:${ADVISOR_MCP_SERVER_NAME}`,
        fenceMarker: () => ADVISOR_SKILL_MARKER,
        resolveScanPath: (clientId, h, e, exp) =>
          CLIENT_SPECS[clientId].supportsSkills ? (CLIENT_SPECS[clientId].resolvePaths(h, e, exp).skillPath ?? null) : null,
        allowLeafSymlink: () => false,
        observe: (_clientId, targetPath) => observeClientSkill(targetPath),
      }, home, env, explicitHome, nowUnixMs, reconcileRemoved, migratedSkillClients, foreignClients, preservedUserItems);
    }

    syncHubRecoveryFileFromDb(handle, configDir, nowUnixMs);
    if (!alreadyMigrated || options?.force) {
      writeMigrationMeta(handle, {
        version: 1, completedAtMs: nowUnixMs, migratedMcpClients, migratedSkillClients, preservedUserItems,
      }, nowUnixMs, Boolean(options?.force));
    }

    return { ok: true, ran: true, alreadyMigrated, migratedMcpClients, migratedSkillClients, foreignClients, preservedUserItems };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  } finally {
    handle?.close();
  }
}

export function migrateAdvisorRegistrationsToHub(options?: AdvisorHubMigrationOptions): AdvisorHubMigrationResult {
  return runAdvisorHubSync(options, "migrate");
}

export function syncAdvisorHubMirror(options?: AdvisorHubMigrationOptions): AdvisorHubMigrationResult {
  return runAdvisorHubSync(options, "mirror");
}

export function readAdvisorHubStatus(configDir: string): AdvisorHubStatus | null {
  const dbPath = ocxDbPathForHome(configDir);
  let handle: OcxDbHandle | undefined;
  try {
    if (probeOcxDbVersion(dbPath).kind === "missing-or-empty") return null;
    handle = openOcxDb({ path: dbPath, readOnly: true });
    const migrated = readMigrationMeta(handle) !== null;
    const mcpItem = getHubItemByKindAndName(handle, ADVISOR_HUB_MCP_KIND, ADVISOR_MCP_SERVER_NAME);
    const skillItem = getHubItemByKindAndName(handle, ADVISOR_HUB_SKILL_KIND, ADVISOR_MCP_SERVER_NAME);
    const countOwned = (itemId: string) => listHubTargets(handle!, { itemId }).filter(t => t.writtenSha256 !== null).length;
    return {
      migrated,
      ...(mcpItem ? { mcpOrigin: readHubItemOrigin(mcpItem) } : {}),
      ...(skillItem ? { skillOrigin: readHubItemOrigin(skillItem) } : {}),
      mcpTargets: mcpItem ? countOwned(mcpItem.id) : 0,
      skillTargets: skillItem ? countOwned(skillItem.id) : 0,
    };
  } catch { return null; } finally { handle?.close(); }
}
