import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { canonicalClientPath, isPlainObject, readJsonObject, type JsonObj } from "../integrations/mcp-client-config";
import { removeJsonMember } from "../integrations/mcp-json-edit";
import {
  advisorHookCommand, contentSha256, hookStillRegistered, inspectPlainTextFile, locateHookCommand,
} from "./client-mcp-artifacts";
import {
  backupOnceBeforeEdit, publishClientJson, readOwnedAdvisorEntries, readOwnedArtifacts,
  writeOwnedAdvisorEntries, writeOwnedArtifacts, type OwnedArtifacts,
} from "./client-mcp-ownership";
import { ADVISOR_MCP_SERVER_NAME, type ClientSpec, type ResolvedClientPaths } from "./client-mcp-specs";
import { syncCodexAdvisorRegistration } from "./codex-mcp-config";
import type { AdvisorMcpClientId } from "./settings";

export interface ProtectedClientPaths {
  mcpPaths: Set<string>;
  hookConfigPaths: Set<string>;
  hookScriptPaths: Set<string>;
  skillPaths: Set<string>;
}

const ADVISOR_PENDING_CLEANUP_FILE = "advisor-pending-cleanup.json";
type PendingCleanup =
  | { kind: "mcp"; clientId: string; container: string; configPath: string; entry: string; routingShared?: boolean }
  | { kind: "hook"; clientId: string; hookConfigPath: string; command: string; routingShared?: boolean }
  | { kind: "file"; clientId: string; path: string; marker: "hook" | "skill"; sha256?: string; hookConfigPath?: string; command?: string };

function pendingKey(item: PendingCleanup): string {
  if (item.kind === "mcp") return `mcp:${canonicalClientPath(item.configPath)}:${item.entry}`;
  if (item.kind === "hook") return `hook:${canonicalClientPath(item.hookConfigPath)}:${item.command}`;
  return `file:${canonicalClientPath(item.path)}`;
}

export function readPendingCleanup(configDir: string): PendingCleanup[] {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, ADVISOR_PENDING_CLEANUP_FILE), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingCleanup => isPlainObject(item) && typeof item.clientId === "string" && (
      (item.kind === "mcp" && typeof item.configPath === "string" && typeof item.entry === "string" && typeof item.container === "string")
      || (item.kind === "hook" && typeof item.hookConfigPath === "string" && typeof item.command === "string")
      || (item.kind === "file" && typeof item.path === "string" && (item.marker === "hook" || item.marker === "skill"))));
  } catch {
    return [];
  }
}

function writePendingCleanup(configDir: string, items: readonly PendingCleanup[]): void {
  if (items.length === 0 && !existsSync(join(configDir, ADVISOR_PENDING_CLEANUP_FILE))) return;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(join(configDir, ADVISOR_PENDING_CLEANUP_FILE), `${JSON.stringify(items, null, 2)}\n`);
}

export function queuePendingCleanup(configDir: string, items: readonly PendingCleanup[]): void {
  if (items.length === 0) return;
  const merged = new Map(readPendingCleanup(configDir).map(item => [pendingKey(item), item]));
  for (const item of items) merged.set(pendingKey(item), item);
  writePendingCleanup(configDir, [...merged.values()]);
}

export function queueRecordedArtifacts(spec: ClientSpec, paths: ResolvedClientPaths, configDir: string, keepCurrent: boolean): void {
  const same = (recorded: string | undefined, current: string | undefined) =>
    !!recorded && !!current && canonicalClientPath(recorded) === canonicalClientPath(current);
  const items: PendingCleanup[] = [];
  const mcpRecords = readOwnedAdvisorEntries(configDir);
  const mcpRecord = mcpRecords[spec.id];
  const releaseMcp = !!mcpRecord && !(keepCurrent && same(mcpRecord.configPath, paths.mcpConfigPath));
  if (mcpRecord && releaseMcp) {
    items.push({
      kind: "mcp", clientId: spec.id, container: spec.mcpContainer, configPath: mcpRecord.configPath, entry: mcpRecord.entry,
      routingShared: !!paths.sharedWithRouting && same(mcpRecord.configPath, paths.mcpConfigPath),
    });
  }
  const artifacts = readOwnedArtifacts(configDir);
  const record: OwnedArtifacts = { ...(artifacts[spec.id] ?? {}) };
  const hookMoved = !!record.hookConfigPath && !(keepCurrent && same(record.hookConfigPath, paths.hookConfigPath));
  if (hookMoved && record.hookConfigPath && record.command) {
    items.push({
      kind: "hook", clientId: spec.id, hookConfigPath: record.hookConfigPath, command: record.command,
      routingShared: !!paths.sharedWithRouting && same(record.hookConfigPath, paths.hookConfigPath) && paths.hookConfigPath === paths.mcpConfigPath,
    });
  }
  if (record.hookScriptPath && !(keepCurrent && same(record.hookScriptPath, paths.hookScriptPath))) {
    // The script stays while any hook in the config that may run it still does, whoever registered that hook.
    const scriptConfig = record.scriptHookConfigPath ?? record.hookConfigPath;
    items.push({ kind: "file", clientId: spec.id, path: record.hookScriptPath, marker: "hook",
      ...(record.hookScriptSha256 ? { sha256: record.hookScriptSha256 } : {}),
      ...(scriptConfig ? { hookConfigPath: scriptConfig, command: advisorHookCommand(record.hookScriptPath) } : {}) });
    delete record.hookScriptPath;
    delete record.hookScriptSha256;
    delete record.scriptHookConfigPath;
  }
  if (record.skillPath && !(keepCurrent && same(record.skillPath, paths.skillPath))) {
    items.push({ kind: "file", clientId: spec.id, path: record.skillPath, marker: "skill",
      ...(record.skillSha256 ? { sha256: record.skillSha256 } : {}) });
    delete record.skillPath;
    delete record.skillSha256;
  }
  if (hookMoved) {
    delete record.hookConfigPath;
    delete record.command;
  }
  // Persist intent first. An interrupted handoff leaves ownership in place for the next pass.
  queuePendingCleanup(configDir, items);
  if (releaseMcp) {
    const { [spec.id]: _queued, ...rest } = readOwnedAdvisorEntries(configDir);
    writeOwnedAdvisorEntries(configDir, rest);
  }
  if (JSON.stringify(record) !== JSON.stringify(artifacts[spec.id] ?? {})) {
    writeOwnedArtifacts(configDir, { ...readOwnedArtifacts(configDir), [spec.id]: record });
  }
}

function unlinkOwnedFile(item: Extract<PendingCleanup, { kind: "file" }>): boolean {
  try {
    unlinkSync(item.path);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    return false;
  }
  if (item.marker === "skill") {
    const skillDir = dirname(item.path);
    try {
      const dirStat = lstatSync(skillDir);
      if (dirStat.isDirectory() && !dirStat.isSymbolicLink() && readdirSync(skillDir).length === 0) rmdirSync(skillDir);
    } catch {
      // Leave the directory when it is not empty or changed concurrently.
    }
  }
  return true;
}

export function reconcilePendingCleanup(
  configDir: string,
  protectedPaths?: ProtectedClientPaths,
  onlyClient?: string,
): { changed: boolean; errors: Array<{ clientId: string; message: string }> } {
  const pending = readPendingCleanup(configDir);
  if (pending.length === 0) return { changed: false, errors: [] };
  const mcpRecords = readOwnedAdvisorEntries(configDir);
  const artifacts = readOwnedArtifacts(configDir);
  const keep: PendingCleanup[] = [];
  const errors: Array<{ clientId: string; message: string }> = [];
  let changed = false;
  // Registrations before files, so a hook script goes only after nothing runs it.
  const ordered = [...pending.filter(item => item.kind !== "file"), ...pending.filter(item => item.kind === "file")];

  function readRegistration(path: string, item: PendingCleanup) {
    if (!existsSync(path)) return;
    const read = readJsonObject(path);
    if (!read.parseError && read.doc) return { text: read.text, doc: read.doc };
    keep.push(item);
    errors.push({ clientId: item.clientId, message: `Refused to edit invalid JSON in ${path}; Advisor cleanup will retry` });
  }

  function cleanMcp(item: Extract<PendingCleanup, { kind: "mcp" }>): void {
    const clientId = item.clientId as AdvisorMcpClientId;
    const target = canonicalClientPath(item.configPath);
    // Another client still records this exact entry in this file: it is in use, not left over.
    if (Object.values(mcpRecords).some(record => canonicalClientPath(record.configPath) === target && record.entry === item.entry)) return;
    if (protectedPaths?.mcpPaths.has(target)) { keep.push(item); return; }
    if (clientId === "codex") {
      const result = syncCodexAdvisorRegistration(item.configPath, ADVISOR_MCP_SERVER_NAME, configDir, undefined, item.entry);
      changed ||= result.changed;
      if (!result.ok) throw new Error(`Could not verify Advisor cleanup in Codex config.toml. ${result.error}`);
      return;
    }
    const read = readRegistration(item.configPath, item);
    if (!read || !isPlainObject(read.doc[item.container])) return;
    const container = { ...(read.doc[item.container] as JsonObj) };
    if (!Object.hasOwn(container, ADVISOR_MCP_SERVER_NAME) || JSON.stringify(container[ADVISOR_MCP_SERVER_NAME]) !== item.entry) return;
    backupOnceBeforeEdit(configDir, clientId, item.configPath, read.text);
    delete container[ADVISOR_MCP_SERVER_NAME];
    const nextText = removeJsonMember(read.text!, [item.container], ADVISOR_MCP_SERVER_NAME);
    const error = publishClientJson(configDir, item.configPath, read.text, nextText,
      { ...read.doc, [item.container]: container }, item.routingShared ? clientId : undefined);
    changed = true;
    if (error) errors.push({ clientId, message: error });
  }

  function cleanHook(item: Extract<PendingCleanup, { kind: "hook" }>): void {
    const clientId = item.clientId as AdvisorMcpClientId;
    const target = canonicalClientPath(item.hookConfigPath);
    if (Object.values(artifacts).some(record => record.command === item.command && !!record.hookConfigPath
      && canonicalClientPath(record.hookConfigPath) === target)) return;
    if (protectedPaths?.hookConfigPaths.has(target)) { keep.push(item); return; }
    const read = readRegistration(item.hookConfigPath, item);
    if (!read) return;
    const hooks = isPlainObject(read.doc.hooks) ? { ...read.doc.hooks } : {};
    const list = Array.isArray(hooks.UserPromptSubmit) ? [...hooks.UserPromptSubmit] : [];
    const { exact, other } = locateHookCommand(list, item.command);
    if (exact.length === 0 && other === 0) return;
    // Only one group exactly as OpenCodex wrote it, and nothing else running the command, is provably ours.
    if (exact.length !== 1 || other !== 0) { keep.push(item); return; }
    list.splice(exact[0]!, 1);
    if (list.length === 0) delete hooks.UserPromptSubmit;
    else hooks.UserPromptSubmit = list;
    const nextDoc = { ...read.doc };
    if (Object.keys(hooks).length === 0) delete nextDoc.hooks;
    else nextDoc.hooks = hooks;
    const nextText = list.length > 0
      ? removeJsonMember(read.text!, ["hooks", "UserPromptSubmit"], exact[0]!)
      : Object.keys(hooks).length === 0
        ? removeJsonMember(read.text!, [], "hooks")
        : removeJsonMember(read.text!, ["hooks"], "UserPromptSubmit");
    backupOnceBeforeEdit(configDir, clientId, item.hookConfigPath, read.text);
    const error = publishClientJson(configDir, item.hookConfigPath, read.text, nextText, nextDoc,
      item.routingShared ? clientId : undefined);
    changed = true;
    if (error) errors.push({ clientId, message: error });
  }

  function cleanFile(item: Extract<PendingCleanup, { kind: "file" }>): void {
    const target = canonicalClientPath(item.path);
    if (Object.values(artifacts).some(record => [record.hookScriptPath, record.skillPath]
      .some(path => !!path && canonicalClientPath(path) === target))) return;
    const protectedSet = item.marker === "hook" ? protectedPaths?.hookScriptPaths : protectedPaths?.skillPaths;
    if (protectedSet?.has(target)) { keep.push(item); return; }
    const file = inspectPlainTextFile(item.path);
    if (file.state === "unreadable") {
      keep.push(item);
      errors.push({ clientId: item.clientId, message: `Could not read ${item.path} (${file.message}); Advisor cleanup will retry` });
      return;
    }
    if (file.state !== "text" || !item.sha256 || contentSha256(file.text) !== item.sha256) return;
    // An unreadable hook config cannot rule out another registration of this script.
    if (item.marker === "hook" && (!item.hookConfigPath || !item.command
      || hookStillRegistered(item.hookConfigPath, item.command))) {
      keep.push(item);
      return;
    }
    if (unlinkOwnedFile(item)) changed = true;
  }

  for (const item of ordered) {
    if (onlyClient !== undefined && item.clientId !== onlyClient) {
      keep.push(item);
      continue;
    }
    // One failing item (a write or unlink error) stays queued and is reported; the rest still run.
    try {
      if (item.kind === "mcp") cleanMcp(item);
      else if (item.kind === "hook") cleanHook(item);
      else cleanFile(item);
    } catch (error) {
      if (!keep.includes(item)) keep.push(item);
      const where = item.kind === "mcp" ? item.configPath : item.kind === "hook" ? item.hookConfigPath : item.path;
      errors.push({ clientId: item.clientId, message: `Advisor cleanup of ${where} failed and will retry: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  writePendingCleanup(configDir, keep);
  return { changed, errors };
}
