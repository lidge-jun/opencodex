import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWriteFile, isMissingPathError } from "../config/atomic-write";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import {
  canonicalClientPath, isPlainObject, syncOwnershipFingerprintIfClean, type JsonObj,
} from "../integrations/mcp-client-config";
import { integrationsDir, readRecords } from "../integrations/ownership";
import { CLIENT_SPECS } from "./client-mcp-specs";
import type { AdvisorMcpClientId } from "./settings";

export function backupOnceBeforeEdit(configDir: string, clientId: AdvisorMcpClientId, targetPath: string, text: string | null): void {
  if (text === null) return;
  const backupDir = join(configDir, "advisor-mcp-backups", clientId);
  const backupPath = join(backupDir, `${basename(targetPath)}.bak`);
  if (existsSync(backupPath)) return;
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(backupPath, text);
}

/** The client, Advisor and Colab can all edit this file. Do not publish a stale snapshot. */
export function publishClientJson(
  configDir: string, path: string, before: string | null, text: string, expected: JsonObj, routingClientId?: string,
): string | undefined {
  if (!isDeepStrictEqual(JSON.parse(text), expected)) throw new Error("Unexpected change to another client setting");
  const unchanged = (): void => {
    let current: Buffer | null = null;
    try {
      if (!lstatSync(path).isFile()) throw new Error("Expected a regular client configuration file");
      current = readFileSync(path);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    if (before === null ? current !== null : !current?.equals(Buffer.from(before))) {
      throw new Error("Client configuration changed during Advisor registration. Check the current file and retry.");
    }
  };
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  let published = false;
  try {
    withConfigMutationLockSync(() => {
      atomicWriteFile(path, text, undefined, {
        syncBeforeRename: true, validateBeforeRename: unchanged, afterRename: () => { published = true; },
      });
      if (routingClientId) syncOwnershipFingerprintIfClean(configDir, routingClientId, path, before, text);
    }, configDir);
  } catch (error) {
    if (!published) throw error;
    // A rollback cannot undo a rename. The caller still needs to record or retire ownership.
    return `Advisor changed the client file but could not finish updating its records: ${error instanceof Error ? error.message : String(error)}`;
  }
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
