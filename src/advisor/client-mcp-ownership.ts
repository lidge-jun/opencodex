import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { fingerprint, integrationsDir, readRecords, writeRecord, type OwnershipRecord } from "../integrations/ownership";
import { editableText } from "../lib/editable-text";
import { canonicalClientPath, CLIENT_SPECS } from "./client-mcp-specs";
import type { AdvisorMcpClientId } from "./settings";

export type JsonObj = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObj {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function readJsonObject(path: string): { text: string | null; doc: JsonObj | null; parseError: boolean } {
  if (!existsSync(path)) return { text: null, doc: {}, parseError: false };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return { text: null, doc: null, parseError: true };
    const text = editableText(readFileSync(path), path);
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return { text, doc: null, parseError: true };
    return { text, doc: parsed, parseError: false };
  } catch {
    return { text: null, doc: null, parseError: true };
  }
}

export function backupOnceBeforeEdit(configDir: string, clientId: AdvisorMcpClientId, targetPath: string, text: string | null): void {
  if (text === null) return;
  const backupDir = join(configDir, "advisor-mcp-backups", clientId);
  const backupPath = join(backupDir, `${basename(targetPath)}.bak`);
  if (existsSync(backupPath)) return;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(backupPath, text);
}

export function syncOwnershipFingerprintIfClean(
  configDir: string,
  clientId: AdvisorMcpClientId,
  configPath: string,
  beforeText: string | null,
  afterText: string,
): void {
  if (beforeText === null) return;
  const dir = integrationsDir(configDir);
  const records = readRecords(dir);
  const record = records[clientId as keyof typeof records] as OwnershipRecord | undefined;
  if (!record || record.configPath !== configPath) return;
  const beforeFp = fingerprint(beforeText);
  if (record.fileFingerprint !== beforeFp) return;
  const afterFp = fingerprint(afterText);
  // Routing follows Advisor's edit. Undo must still detect drift before restoring the old snapshot.
  writeRecord({ ...record, fileFingerprint: afterFp }, dir);
}

export function readRoutedClientSet(configDir: string): Set<string> {
  const records = readRecords(integrationsDir(configDir));
  return new Set(Object.keys(records));
}

const ADVISOR_ARTIFACT_OWNERSHIP_FILE = "advisor-hook-registrations.json";
export interface OwnedArtifacts {
  hookConfigPath?: string;
  command?: string;
  hookScriptPath?: string;
  hookScriptSha256?: string;
  // This config may run the script even if the user owns the registration.
  scriptHookConfigPath?: string;
  skillPath?: string;
  skillSha256?: string;
}
export type OwnedArtifactRecords = Record<string, OwnedArtifacts>;
const ARTIFACT_FIELDS = ["hookConfigPath", "command", "hookScriptPath", "hookScriptSha256", "scriptHookConfigPath", "skillPath", "skillSha256"] as const;

const ADVISOR_MCP_OWNERSHIP_FILE = "advisor-mcp-entries.json";
type OwnedAdvisorEntries = Record<string, { configPath: string; entry: string }>;

function readRecordsFile<T>(configDir: string, file: string, decode: (value: JsonObj) => T | undefined): Record<string, T> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir, file), "utf8"));
    if (!isPlainObject(parsed)) return {};
    const records: Record<string, T> = {};
    for (const [clientId, value] of Object.entries(parsed)) {
      if (!isPlainObject(value)) continue;
      const record = decode(value);
      if (record !== undefined) records[clientId] = record;
    }
    return records;
  } catch {
    return {};
  }
}

export function readOwnedArtifacts(configDir: string): OwnedArtifactRecords {
  return readRecordsFile(configDir, ADVISOR_ARTIFACT_OWNERSHIP_FILE, value => {
    const record: OwnedArtifacts = {};
    for (const key of ARTIFACT_FIELDS) if (typeof value[key] === "string") record[key] = value[key];
    return record;
  });
}

export function readOwnedAdvisorEntries(configDir: string): OwnedAdvisorEntries {
  return readRecordsFile(configDir, ADVISOR_MCP_OWNERSHIP_FILE, value => {
    if (typeof value.configPath === "string" && typeof value.entry === "string") {
      return { configPath: value.configPath, entry: value.entry };
    }
  });
}

export function writeOwnedArtifacts(configDir: string, owned: OwnedArtifactRecords): void {
  const kept = Object.fromEntries(Object.entries(owned).filter(([, record]) => Object.keys(record).length > 0));
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(join(configDir, ADVISOR_ARTIFACT_OWNERSHIP_FILE), `${JSON.stringify(kept, null, 2)}\n`);
}

export function writeOwnedAdvisorEntries(configDir: string, owned: OwnedAdvisorEntries): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(join(configDir, ADVISOR_MCP_OWNERSHIP_FILE), `${JSON.stringify(owned, null, 2)}\n`);
}

// A shared slot also requires identical entry formats. Matching bytes alone never confer ownership.
export function ownsAdvisorEntry(
  owned: OwnedAdvisorEntries, clientId: string, configPath: string, currentText: string,
  sharesEntryWith?: (otherClient: string) => boolean,
): boolean {
  const slot = CLIENT_SPECS[clientId as AdvisorMcpClientId]?.mcpContainer;
  return Object.entries(owned).some(([recordClient, record]) =>
    (recordClient === clientId
      || (!!sharesEntryWith && CLIENT_SPECS[recordClient as AdvisorMcpClientId]?.mcpContainer === slot && sharesEntryWith(recordClient)))
    && canonicalClientPath(record.configPath) === canonicalClientPath(configPath) && record.entry === currentText);
}

// Clients sharing a file must retain ownership of the entry they still use after a rewrite.
export function recordSharedEntry(
  configDir: string, clientId: AdvisorMcpClientId, record: OwnedAdvisorEntries[string], currentText: string,
): void {
  const target = canonicalClientPath(record.configPath);
  const next: OwnedAdvisorEntries = { ...readOwnedAdvisorEntries(configDir), [clientId]: record };
  for (const [otherId, other] of Object.entries(next)) {
    if (otherId !== clientId && canonicalClientPath(other.configPath) === target && other.entry === currentText) {
      next[otherId] = { ...other, entry: record.entry };
    }
  }
  if (JSON.stringify(next) !== JSON.stringify(readOwnedAdvisorEntries(configDir))) writeOwnedAdvisorEntries(configDir, next);
}
