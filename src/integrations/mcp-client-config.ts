/**
 * Where the coding clients keep their MCP servers and what an entry looks like in each of them.
 *
 * Shared by everything that registers an OpenCodex MCP server with a client: the Advisor
 * (`src/advisor/client-mcp.ts`) and Google Colab (`src/colab/client-connect.ts`). Each of them keeps
 * its own ownership records; this module holds the facts about the clients and writes nothing but
 * the routing fingerprint that follows such a write.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../config/paths";
import { selfLaunchArgv } from "../lib/self-launch-argv";
import { isBunTestFileProcess } from "../lib/test-home-guard";
import { fingerprint, integrationsDir, readRecords, writeRecord, type OwnershipRecord } from "./ownership";

/** The clients that keep their MCP servers in a JSON file. */
export type JsonMcpClientId = keyof typeof MCP_CLIENTS;
export type JsonObj = Record<string, unknown>;

export interface McpClientOptions {
  homeDir?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  isStandaloneExecutable?: boolean;
  execPath?: string;
  sourceEntrypoint?: string;
}

export interface McpClientLocation {
  rootDir: string;
  mcpConfigPath: string;
  /** Routing keeps an ownership record of the same file. */
  sharedWithRouting: boolean;
}

export interface McpClientFacts<Id extends string = JsonMcpClientId> {
  id: Id;
  label: string;
  mcpContainer: "mcpServers" | "mcp";
  entryFormat: "workbuddy" | "qoder" | "commandcode" | "cline" | "opencode" | "claude";
  locate: (home: string, env: NodeJS.ProcessEnv) => McpClientLocation;
}

export const MCP_CALL_TIMEOUT_MS = 900_000;
const LONG_MCP_WAIT_MS = "240000";
const NO_PROXY_LOCAL = "localhost,127.0.0.1,::1,*.local";

export function isPlainObject(value: unknown): value is JsonObj {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function canonicalClientPath(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(current), ...missing); }
    catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function folder(home: string, override: string | undefined, fallback: string): string {
  const value = override?.trim();
  return value ? resolve(home, value) : join(home, fallback);
}

function workbuddy(id: "workbuddy" | "workbuddy-ai", home: string, env: NodeJS.ProcessEnv): McpClientLocation {
  const rootDir = folder(home, env.WORKBUDDY_CONFIG_DIR?.trim() || env.CODEBUDDY_CONFIG_DIR, `.${id}`);
  return { rootDir, mcpConfigPath: join(rootDir, "mcp.json"), sharedWithRouting: false };
}

function qoder(rootDir: string): McpClientLocation {
  return { rootDir, mcpConfigPath: join(rootDir, "settings.json"), sharedWithRouting: true };
}

// Keep the JSON registry independent of features that also support native TOML clients.
function jsonClients<Id extends string>(clients: { [K in Id]: McpClientFacts<K> }) {
  return clients;
}

export const MCP_CLIENTS = jsonClients({
  workbuddy: {
    id: "workbuddy", label: "WorkBuddy (CN)", mcpContainer: "mcpServers", entryFormat: "workbuddy",
    locate: (home, env) => workbuddy("workbuddy", home, env),
  },
  "workbuddy-ai": {
    id: "workbuddy-ai", label: "WorkBuddy AI", mcpContainer: "mcpServers", entryFormat: "workbuddy",
    locate: (home, env) => workbuddy("workbuddy-ai", home, env),
  },
  qoder: {
    id: "qoder", label: "Qoder", mcpContainer: "mcpServers", entryFormat: "qoder",
    locate: (home, env) => qoder(folder(home, env.QODER_CONFIG_DIR, ".qoder")),
  },
  "qoder-cn": {
    id: "qoder-cn", label: "Qoder CN", mcpContainer: "mcpServers", entryFormat: "qoder",
    locate: (home, env) => qoder(folder(home, env.QODERCN_CONFIG_DIR, ".qoder-cn")),
  },
  commandcode: {
    id: "commandcode", label: "Command Code", mcpContainer: "mcpServers", entryFormat: "commandcode",
    locate: (home, env) => {
      const rootDir = folder(home, env.COMMANDCODE_CONFIG_DIR, ".commandcode");
      return { rootDir, mcpConfigPath: join(rootDir, "mcp.json"), sharedWithRouting: false };
    },
  },
  cline: {
    id: "cline", label: "Cline CLI", mcpContainer: "mcpServers", entryFormat: "cline",
    locate: (home, env) => {
      const rootDir = folder(home, env.CLINE_DIR, ".cline");
      return { rootDir, mcpConfigPath: join(rootDir, "data", "settings", "cline_mcp_settings.json"), sharedWithRouting: false };
    },
  },
  opencode: {
    id: "opencode", label: "OpenCode", mcpContainer: "mcp", entryFormat: "opencode",
    locate: (home, env) => {
      const rootDir = join(folder(home, env.XDG_CONFIG_HOME, ".config"), "opencode");
      return { rootDir, mcpConfigPath: join(rootDir, "opencode.json"), sharedWithRouting: true };
    },
  },
  claude: {
    id: "claude", label: "Claude Code", mcpContainer: "mcpServers", entryFormat: "claude",
    locate: (home, env) => {
      const rootDir = folder(home, env.CLAUDE_CONFIG_DIR, ".claude");
      return { rootDir, mcpConfigPath: join(env.CLAUDE_CONFIG_DIR?.trim() ? rootDir : home, ".claude.json"), sharedWithRouting: false };
    },
  },
});

export const JSON_MCP_CLIENT_IDS = Object.keys(MCP_CLIENTS) as JsonMcpClientId[];

/** The home whose clients may be changed. A test that names none has none, so it cannot reach the real one. */
export function resolveSafeHome(options?: McpClientOptions): string | undefined {
  if (options?.homeDir) return options.homeDir;
  if (process.env.OCX_TEST_HOME_GUARD === "1" || isBunTestFileProcess()) return undefined;
  return homedir();
}

/**
 * Client config-directory overrides (QODER_CONFIG_DIR, WORKBUDDY_CONFIG_DIR, ...) come from the real environment only
 * when the caller also uses the real home. An explicit homeDir (tests, previews) without an explicit env never picks up
 * the host's overrides, so it cannot reach a real client configuration.
 */
export function mcpClientEnv(options?: McpClientOptions): NodeJS.ProcessEnv {
  return options?.env ?? (options?.homeDir ? {} : process.env);
}

export function resolveOpencodeConfigDir(options?: McpClientOptions): string {
  if (options?.configDir) return resolve(options.configDir);
  const envHome = options?.env?.OPENCODEX_HOME?.trim();
  if (envHome) {
    const baseHome = options?.homeDir ?? homedir();
    if (envHome === "~") return resolve(baseHome);
    if (envHome.startsWith("~/") || envHome.startsWith("~\\")) {
      return resolve(baseHome, envHome.slice(2));
    }
    return resolve(envHome);
  }
  if (options?.homeDir) return resolve(options.homeDir, ".opencodex");
  return resolve(getConfigDir());
}

export interface McpServerCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The command with which a client starts `ocx <args>`: absolute, so it needs no PATH and no shell. */
export function ocxMcpCommand(args: readonly string[], configDir: string, options?: McpClientOptions): McpServerCommand {
  const cliEntry = options?.sourceEntrypoint ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
  return {
    command: options?.execPath ?? process.execPath,
    args: selfLaunchArgv(args, {
      ...(options?.isStandaloneExecutable !== undefined ? { isStandaloneExecutable: options.isStandaloneExecutable } : {}),
      sourceEntrypoint: cliEntry,
    }),
    env: { OPENCODEX_HOME: configDir, NO_PROXY: NO_PROXY_LOCAL, no_proxy: NO_PROXY_LOCAL },
  };
}

/**
 * The entry in the form of one client. `waitVariable` names the server's wait setting: clients whose
 * entry carries a long timeout may wait longer per call. The key order is part of the recorded entry.
 */
export function buildClientMcpEntry(
  format: McpClientFacts["entryFormat"],
  { command, args, env }: McpServerCommand,
  server: { waitVariable: string; description: string },
): JsonObj {
  const patientEnv = { ...env, [server.waitVariable]: LONG_MCP_WAIT_MS };
  switch (format) {
    case "workbuddy":
      return { command, args, env: patientEnv, timeout: MCP_CALL_TIMEOUT_MS, description: server.description };
    case "qoder":
      return { transport: "stdio", command, args, env };
    case "commandcode":
      return { command, args, env };
    case "cline":
      return { command, args, env: patientEnv, timeout: MCP_CALL_TIMEOUT_MS / 1_000, disabled: false };
    case "opencode":
      return { type: "local", command: [command, ...args], environment: patientEnv, timeout: MCP_CALL_TIMEOUT_MS, enabled: true };
    case "claude":
      return { type: "stdio", command, args, env };
  }
}

export function readJsonObject(path: string): { text: string | null; doc: JsonObj | null; parseError: boolean } {
  if (!existsSync(path)) return { text: null, doc: {}, parseError: false };
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return { text: null, doc: null, parseError: true };
    const text = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return { text, doc: null, parseError: true };
    return { text, doc: parsed, parseError: false };
  } catch {
    return { text: null, doc: null, parseError: true };
  }
}

/**
 * When an MCP registration touches a JSON file already owned by OpenCodex Routing (Qoder/Qoder CN/OpenCode),
 * update the recorded fileFingerprint ONLY when no external edit occurred prior to our change so
 * the Routing dashboard stays in `current` instead of falsely warning about drift.
 */
export function syncOwnershipFingerprintIfClean(
  configDir: string,
  clientId: string,
  configPath: string,
  beforeText: string | null,
  afterText: string,
): void {
  // A pending cleanup can refer to a client outside this JSON registry.
  if (beforeText === null || !Object.hasOwn(MCP_CLIENTS, clientId)) return;
  const dir = integrationsDir(configDir);
  const records = readRecords(dir);
  const record = records[clientId as keyof typeof records] as OwnershipRecord | undefined;
  if (!record || record.configPath !== configPath) return;
  const beforeFp = fingerprint(beforeText);
  if (record.fileFingerprint !== beforeFp) return;
  const afterFp = fingerprint(afterText);
  // The ownership record follows the file, so Routing does not read this edit as a conflict. The Undo journal
  // deliberately does not: restoring the pre-routing snapshot would also remove the MCP entry (and Advisor's hooks),
  // so Undo must see this edit as drift and ask before replacing the file (it backs the current file up first).
  writeRecord({ ...record, fileFingerprint: afterFp }, dir);
}
