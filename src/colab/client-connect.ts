/**
 * Connect the user's coding agents to Google Colab: register `ocx colab mcp` as an MCP server in the
 * same clients the Advisor serves, and in Codex.
 *
 * `colab-client-entries.json` records the entry written per client. Only one that still starts the
 * server as recorded is ever renewed or removed; another one of the same name is refused. The first
 * edit of a file keeps one backup of it. Nothing here runs unless the user connects, disconnects or
 * uninstalls.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveCodexHomeDir } from "../codex/home";
import {
  assertConfigWriteDestination, configDigest, configWriteLockFailureMessage, publishConfigWrite, recordPublishedConfigDigest,
  withConfigWriteLock, type LockHandle,
} from "../codex/config-write-lock";
import { atomicWriteFile, isMissingPathError, type AtomicWriteHooks } from "../config/atomic-write";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../config/mutation-lock";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import {
  buildClientMcpEntry, canonicalClientPath, isPlainObject, JSON_MCP_CLIENT_IDS, MCP_CLIENTS, mcpClientEnv, ocxMcpCommand, resolveOpencodeConfigDir,
  resolveSafeHome, syncOwnershipFingerprintIfClean, type JsonMcpClientId, type McpClientOptions,
} from "../integrations/mcp-client-config";
import {
  COLAB_MCP_SERVER_NAME, codexEntryFormat, codexEntryText, jsonEntryFormat, UneditableConfigError, type AddedAround, type EntryFormat, type FoundEntry,
} from "./client-entry-files";

export { COLAB_MCP_SERVER_NAME } from "./client-entry-files";

export const COLAB_CLIENT_IDS = ["codex", ...JSON_MCP_CLIENT_IDS] as const;
export type ColabClientId = (typeof COLAB_CLIENT_IDS)[number];

export function isColabClientId(value: string): value is ColabClientId {
  return (COLAB_CLIENT_IDS as readonly string[]).includes(value);
}

export type ColabClientState =
  | "connected"
  /** Written by OpenCodex, but for another installation or folder. Connecting again renews it. */
  | "outdated"
  | "not_connected"
  /** An entry of this name that OpenCodex did not write, or that starts something else by now. */
  | "foreign_entry"
  | "unreadable";

export interface ColabClientStatus {
  id: ColabClientId;
  label: string;
  /** The client keeps a configuration on this computer. */
  detected: boolean;
  state: ColabClientState;
  /** OpenCodex wrote an entry for this client and has not taken it back, whatever its state is now. */
  recorded: boolean;
  configPath: string;
  /** Folders the server may read and write, when they were named on connecting. */
  roots: string[];
  /** What the user still has to do in the client itself. */
  note: string;
}

export type ColabClientErrorCode = "client_not_found" | "foreign_entry" | "config_unreadable" | "config_busy" | "config_not_saved";

const HTTP_STATUS: Readonly<Record<ColabClientErrorCode, 404 | 409 | 500>> = {
  client_not_found: 404, foreign_entry: 409, config_unreadable: 409, config_busy: 409, config_not_saved: 500,
};

export class ColabClientError extends Error {
  readonly httpStatus: 404 | 409 | 500;

  constructor(readonly code: ColabClientErrorCode, message: string) {
    super(message);
    this.name = "ColabClientError";
    this.httpStatus = HTTP_STATUS[code];
  }
}

export interface ColabConnectOptions extends McpClientOptions {
  /** Folders the server may use instead of the ones the client offers. Kept on a later connect. */
  roots?: readonly string[];
}

const NOTES: Readonly<Record<ColabClientId, string>> = {
  codex: "Open a new Codex session to load it. The Codex app has to be restarted.",
  claude: "Open a new Claude Code session to load it.",
  workbuddy: "Click Trust once for opencodex-colab in WorkBuddy's MCP manager.",
  "workbuddy-ai": "Click Trust once for opencodex-colab in WorkBuddy AI's MCP manager.",
  qoder: "Check in Qoder Settings -> MCP that it is enabled.",
  "qoder-cn": "Check in Qoder CN Settings -> MCP that it is enabled.",
  commandcode: "Restart Command Code and allow opencodex-colab when it asks.",
  cline: "Restart Cline and allow the colab tools when it asks.",
  opencode: "Restart OpenCode to load it.",
};

interface EntryRecord {
  configPath: string;
  entry: string;
  /** Set only while the file is being changed from this entry to `entry`. */
  previous?: string;
  roots: string[];
  added: AddedAround;
}
type EntryRecords = Partial<Record<ColabClientId, EntryRecord>>;

interface Target {
  id: ColabClientId;
  label: string;
  rootDir: string;
  configPath: string;
  sharedWithRouting: boolean;
  format: EntryFormat;
  desired: (roots: readonly string[]) => string;
}

interface Session {
  configDir: string;
  target: (id: ColabClientId) => Target;
}

function openSession(options: McpClientOptions | undefined): Session {
  const home = resolveSafeHome(options);
  if (!home) throw new Error("No home folder is available for the coding clients.");
  const env = mcpClientEnv(options);
  const configDir = resolveOpencodeConfigDir(options);
  const codexRoot = (): string => {
    // An explicitly supplied home is authoritative even when empty. WSL discovery and
    // host-relative tilde expansion belong to a normal session only.
    if (!options?.homeDir) return resolveCodexHomeDir({ env, homedir: () => home });
    const custom = env.CODEX_HOME?.trim();
    if (!custom) return join(home, ".codex");
    return custom === "~" ? resolve(home) : resolve(home, custom.replace(/^~[/\\]/, ""));
  };
  const command = (roots: readonly string[]) =>
    ocxMcpCommand(["colab", "mcp", ...roots.flatMap(root => ["--root", root])], configDir, options);
  return {
    configDir,
    target(id) {
      if (id === "codex") {
        const rootDir = codexRoot();
        return {
          id, label: "Codex", rootDir, configPath: join(rootDir, "config.toml"), sharedWithRouting: false,
          format: codexEntryFormat, desired: roots => codexEntryText(command(roots)),
        };
      }
      const client = MCP_CLIENTS[id];
      const { rootDir, mcpConfigPath: configPath, sharedWithRouting } = client.locate(home, env);
      return {
        id, label: client.label, rootDir, configPath, sharedWithRouting, format: jsonEntryFormat(client.mcpContainer),
        desired: roots => JSON.stringify(buildClientMcpEntry(client.entryFormat, command(roots), {
          waitVariable: "OCX_COLAB_MCP_WAIT_MS",
          description: "Google Colab through OpenCodex (run long or heavy work on a cloud machine)",
        })),
      };
    },
  };
}

function recordsPath(configDir: string): string {
  return join(configDir, "colab-client-entries.json");
}

/** Whether the user has ever connected a client or answered the question about it. */
export function colabClientsDecided(options?: McpClientOptions): boolean {
  return existsSync(recordsPath(resolveOpencodeConfigDir(options)));
}

/** Remember that the user was asked, so a later sign-in does not ask again. */
export function rememberColabClientsDecided(options?: McpClientOptions): void {
  const { configDir } = openSession(options);
  if (!existsSync(recordsPath(configDir))) writeRecords(configDir, {});
}

/** An unreadable record owns nothing: then every entry is treated as the user's, never the reverse. */
function readRecords(configDir: string): EntryRecords {
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(recordsPath(configDir), "utf8"));
  } catch {
    return {};
  }
  const records: EntryRecords = {};
  if (!isPlainObject(stored)) return records;
  for (const [id, value] of Object.entries(stored)) {
    if (!isColabClientId(id) || !isPlainObject(value) || typeof value.configPath !== "string" || typeof value.entry !== "string") continue;
    const added = isPlainObject(value.added) ? value.added : {};
    records[id] = {
      configPath: value.configPath,
      entry: value.entry,
      ...(typeof value.previous === "string" ? { previous: value.previous } : {}),
      roots: Array.isArray(value.roots) ? value.roots.filter((root): root is string => typeof root === "string") : [],
      added: {
        ...(added.file === true ? { file: true as const } : {}),
        ...(added.container === true ? { container: true as const } : {}),
        ...(typeof added.emptyWhitespace === "string" && /^\s*$/.test(added.emptyWhitespace) ? { emptyWhitespace: added.emptyWhitespace } : {}),
        ...(typeof added.blankFile === "string" && /^\s*$/.test(added.blankFile) ? { blankFile: added.blankFile } : {}),
        ...(typeof added.separator === "string" ? { separator: added.separator } : {}),
      },
    };
  }
  return records;
}

function writeRecords(configDir: string, records: EntryRecords): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(recordsPath(configDir), `${JSON.stringify(records, null, 2)}\n`);
}

const samePath = (left: string, right: string): boolean => canonicalClientPath(left) === canonicalClientPath(right);

/** Every text OpenCodex wrote into this file, also for another client that shares it. */
function writtenTexts(records: EntryRecords, configPath: string): string[] {
  return Object.values(records).filter(record => samePath(record.configPath, configPath))
    .flatMap(record => [record.entry, ...(record.previous === undefined ? [] : [record.previous])]);
}

function readConfig(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw new UneditableConfigError();
  }
}

class ConfigChangedError extends Error {}

interface OpenFile {
  text: string | null;
  readonly published: boolean;
  /** Publishes only while the file still holds `text`: the client may write it at any moment. */
  write(next: string): void;
  unlink(): void;
}

/** One lock order everywhere: Codex's file lock first, then the OpenCodex settings lock. `advice` is for a file that cannot be edited. */
function withClientFile<T>(session: Session, target: Pick<Target, "id" | "label" | "configPath">, advice: string, run: (file: OpenFile) => T): T {
  const { configPath, label } = target;
  const open = (held?: LockHandle): T => {
    const text = readConfig(configPath);
    let published = false;
    const unchanged = (path: string): void => {
      if (readConfig(path) !== text) throw new ConfigChangedError();
    };
    const publish = (path: string, next: string, hooks: AtomicWriteHooks): void => atomicWriteFile(path, next, undefined, {
      ...hooks,
      syncBeforeRename: true,
      afterRename: destination => { published = true; hooks.afterRename?.(destination); },
      validateBeforeRename: destination => { unchanged(destination); hooks.validateBeforeRename?.(destination); },
    });
    return run({
      text,
      get published() { return published; },
      write(next) {
        if (!held) {
          mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
          return publish(configPath, next, {});
        }
        publishConfigWrite(configPath, held, (destination, hooks) => publish(destination, next, {
          ...hooks,
          afterRename: path => { recordPublishedConfigDigest(held, configDigest(next)); hooks.afterRename?.(path); },
        }));
      },
      unlink() {
        if (held) assertConfigWriteDestination(configPath, held);
        unchanged(configPath);
        unlinkSync(configPath);
        published = true;
      },
    });
  };
  try {
    mkdirSync(session.configDir, { recursive: true, mode: 0o700 });
    const locked = <R>(action: () => R): R => withConfigMutationLockSync(action, session.configDir);
    // A Codex folder that is gone has no lock file either, and nothing left to protect.
    if (target.id !== "codex" || !existsSync(dirname(configPath))) return locked(open);
    const outcome = withConfigWriteLock(configPath, held => locked(() => open(held)));
    if (!outcome.ok) throw new ColabClientError("config_busy", configWriteLockFailureMessage(outcome));
    return outcome.value;
  } catch (error) {
    if (error instanceof ColabClientError) throw error;
    if (error instanceof UneditableConfigError) {
      throw new ColabClientError("config_unreadable", `${label} was not changed: ${configPath} cannot be read or safely edited, for example because of a fault or, in a JSON file, a comment. ${advice}`);
    }
    if (error instanceof ConfigMutationLockError || error instanceof ConfigChangedError) {
      throw new ColabClientError("config_busy", `${label} was not changed: its configuration is being written right now. Try again.`);
    }
    throw new ColabClientError("config_not_saved", `${label} could not be changed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function backupOnce(session: Session, target: Pick<Target, "id" | "configPath">, text: string | null): void {
  if (text === null) return;
  const backups = join(session.configDir, "colab-client-backups");
  const folder = join(backups, target.id);
  const path = join(folder, `${basename(target.configPath)}.bak`);
  if (existsSync(path)) return;
  // The whole folder, or the uninstall would leave the empty ones behind and call itself unfinished.
  recordOwnedConfigPath(session.configDir, backups);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  atomicWriteFile(path, text);
}

function followInRouting(session: Session, target: Target, before: string | null, after: string): void {
  if (target.id === "codex" || !target.sharedWithRouting) return;
  syncOwnershipFingerprintIfClean(session.configDir, target.id satisfies JsonMcpClientId, target.configPath, before, after);
}

function foreignEntry({ label, configPath }: Target): ColabClientError {
  return new ColabClientError("foreign_entry", `${label} was not changed: ${configPath} has an MCP server "opencodex-colab" that OpenCodex did not write, or that starts something else by now. Rename or remove that entry first.`);
}

function inspect(session: Session, records: EntryRecords, id: ColabClientId): ColabClientStatus {
  const target = session.target(id);
  const { label, configPath, rootDir } = target;
  const record = records[id];
  const roots = record?.roots ?? [];
  const status = (state: ColabClientState): ColabClientStatus => ({
    id, label, detected: existsSync(rootDir) || existsSync(configPath), state, recorded: record !== undefined, configPath, roots, note: NOTES[id],
  });
  let found: FoundEntry;
  const desired = target.desired(roots);
  try {
    found = target.format.find(readConfig(configPath), writtenTexts(records, configPath), desired);
  } catch (error) {
    if (error instanceof UneditableConfigError) return status("unreadable");
    throw error;
  }
  if (found.state === "ours") return status(record ? found.entry === desired ? "connected" : "outdated" : "not_connected");
  return status(found.state === "foreign" ? "foreign_entry" : "not_connected");
}

export function listColabClients(options?: McpClientOptions): ColabClientStatus[] {
  const session = openSession(options);
  const records = readRecords(session.configDir);
  return COLAB_CLIENT_IDS.map(id => inspect(session, records, id));
}

export interface ColabClientChange {
  changed: boolean;
  client: ColabClientStatus;
}

function connectionRoots(target: Target, records: EntryRecords, requested?: readonly string[]): string[] {
  if (requested !== undefined) return requested.map(root => resolve(root));
  const inherited = Object.entries(records)
    .filter(([id, record]) => id === target.id || samePath(record.configPath, target.configPath))
    .map(([, record]) => record.roots).filter(roots => roots.length > 0);
  const roots = inherited[0] ?? [];
  const allowed = new Set(roots);
  if (inherited.some(other => !isDeepStrictEqual(new Set(other), allowed))) {
    throw new ColabClientError("config_unreadable", `${target.label} has conflicting folder restrictions in a shared configuration. Specify the folders to use for both clients.`);
  }
  return roots;
}

export function connectColabClient(id: ColabClientId, options?: ColabConnectOptions): ColabClientChange {
  const session = openSession(options);
  const target = session.target(id);
  const initial = readRecords(session.configDir);
  const before = inspect(session, initial, id);
  if (!before.detected) throw new ColabClientError("client_not_found", `${target.label} was not found on this computer (looked for ${target.rootDir}).`);
  const prior = initial[id];
  if (prior && !samePath(prior.configPath, target.configPath)) {
    connectionRoots(target, initial, options?.roots); // Refuse conflicts before touching the old file.
    removeRecorded(session, id, prior, false);
  }

  const changed = withClientFile(session, target, "Check the file and try again.", file => {
    const records = readRecords(session.configDir);
    const own = records[id];
    const local = own && samePath(own.configPath, target.configPath) ? own : undefined;
    if (!local && !isDeepStrictEqual(own, prior)) throw new ConfigChangedError();
    const roots = connectionRoots(target, records, options?.roots);
    const desired = target.desired(roots);
    const found = target.format.find(file.text, writtenTexts(records, target.configPath), desired);
    // An identical entry of the user's works as it is, and stays theirs.
    if (found.state === "foreign") {
      if (found.same) return false;
      throw foreignEntry(target);
    }
    const current = found.state === "ours" ? found.entry : null;
    if (current === desired && local?.entry === desired) return false;
    // Whoever added the file or the servers object first, the entry removed last takes it away.
    const sharing = Object.entries(records).filter(([other, record]) => other !== id && samePath(record.configPath, target.configPath));
    const next = current === desired ? null : target.format.put(file.text, desired, current);
    const added = current === null ? next?.added ?? {} : local?.added ?? sharing[0]?.[1].added ?? {};
    const record: EntryRecord = { configPath: resolve(target.configPath), entry: desired, roots, added };
    // The record comes first: an entry without one would later count as the user's.
    writeRecords(session.configDir, { ...records, [id]: { ...record, ...(current !== null && current !== desired ? { previous: current } : {}) } });
    const shared = Object.fromEntries(sharing.map(([other, value]) => [other, { ...record, configPath: value.configPath }]));
    const committed = { ...records, ...shared, [id]: record };
    try {
      if (next) {
        backupOnce(session, target, file.text);
        file.write(next.text);
      }
    } catch (error) {
      writeRecords(session.configDir, file.published ? committed : records);
      throw error;
    }
    writeRecords(session.configDir, committed);
    if (next) followInRouting(session, target, file.text, next.text);
    return true;
  });
  return { changed, client: inspect(session, readRecords(session.configDir), id) };
}

/** Remove the recorded entry with everything the client keeps in it. `strict` refuses when it was changed; otherwise it is left to the user. */
function removeRecorded(session: Session, id: ColabClientId, record: EntryRecord, strict: boolean): void {
  const current = session.target(id);
  const target: Target = { ...current, configPath: record.configPath, sharedWithRouting: current.sharedWithRouting && samePath(record.configPath, current.configPath) };
  withClientFile(session, target, `Take the "${COLAB_MCP_SERVER_NAME}" entry out by hand, then try again.`, file => {
    const records = readRecords(session.configDir);
    if (!isDeepStrictEqual(records[id], record)) throw new ConfigChangedError();
    const others = { ...records };
    delete others[id];
    const shared = Object.values(others).some(other => samePath(other.configPath, record.configPath));
    // Without the name there is no entry, also in a file that cannot be parsed: the user has taken it out.
    const found: FoundEntry = file.text?.includes(COLAB_MCP_SERVER_NAME)
      ? target.format.find(file.text, writtenTexts(records, record.configPath), record.entry) : { state: "absent" };
    if (found.state === "foreign" && strict) throw foreignEntry(target);
    if (found.state === "ours" && !shared && file.text !== null) {
      const next = target.format.remove(file.text, record.added);
      backupOnce(session, target, file.text);
      try {
        if (next === null) file.unlink();
        else file.write(next);
      } finally {
        if (strict && file.published) writeRecords(session.configDir, others);
      }
      if (next !== null) followInRouting(session, target, file.text, next);
      return;
    }
    // Keep a moving client's roots until the destination has its own record, even across a failed retry.
    if (strict) writeRecords(session.configDir, others);
  });
}

export function disconnectColabClient(id: ColabClientId, options?: McpClientOptions): ColabClientChange {
  const session = openSession(options);
  const record = readRecords(session.configDir)[id];
  if (record) removeRecorded(session, id, record, true);
  const client = inspect(session, readRecords(session.configDir), id);
  if (!record && client.state === "foreign_entry") throw foreignEntry(session.target(id));
  return { changed: record !== undefined, client };
}

/**
 * For the uninstall, which deletes the records and the program the entries start. Every client is
 * tried. A refusal names the ones that are left, so that the records stay until they are dealt with.
 */
export function disconnectRecordedColabClients(options?: McpClientOptions): void {
  const records = readRecords(resolveOpencodeConfigDir(options));
  const refusals = COLAB_CLIENT_IDS.filter(id => records[id]).flatMap(id => {
    try {
      disconnectColabClient(id, options);
      return [];
    } catch (error) {
      if (error instanceof ColabClientError) return [error.message];
      throw error;
    }
  });
  if (refusals.length > 0) throw new Error(`Google Colab tools are still in a coding client. ${refusals.join(" ")}`);
}
