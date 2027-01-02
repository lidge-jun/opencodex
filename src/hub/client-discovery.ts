import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { HubItemKind } from "./types";

export interface HubImportCandidate {
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description?: string | null;
  readonly sourceClient?: string;
  readonly sourcePath?: string;
  readonly spec: Record<string, unknown>;
  readonly envSecrets?: Readonly<Record<string, string>>;
  readonly headerSecrets?: Readonly<Record<string, string>>;
  readonly envKeys?: readonly string[];
  readonly headerKeys?: readonly string[];
}

export interface ClientImportSource {
  readonly clientId: string;
  readonly format: "json-mcp" | "toml-mcp" | "skill-dir" | "prompt-file";
  readonly path: string;
  readonly containerKey?: "mcpServers" | "mcp";
  readonly promptName?: string;
}

export interface DiscoverClientCandidatesOptions {
  readonly sources?: readonly ClientImportSource[];
  readonly homeDir?: string;
  readonly clientIds?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortedUniqueStrings(values: Iterable<string>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return [...set].sort();
}

function readRegularFileOrNull(filePath: string): string | null {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function extractStringRecord(value: unknown): Record<string, string> {
  if (!isPlainObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    if (typeof entry === "string") out[trimmedKey] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") out[trimmedKey] = String(entry);
  }
  return out;
}

function parseMcpEntryCandidate(
  name: string,
  raw: Record<string, unknown>,
  sourceClient: string,
  sourcePath: string,
): HubImportCandidate | null {
  const command = typeof raw.command === "string" && raw.command.trim().length > 0 ? raw.command.trim() : undefined;
  const url = typeof raw.url === "string" && raw.url.trim().length > 0 ? raw.url.trim() : undefined;
  const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === "string") : undefined;
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim().length > 0 ? raw.cwd.trim() : undefined;
  if (!command && !url) return null;

  const rawEnv = extractStringRecord(raw.env);
  const rawHeaders = {
    ...extractStringRecord(raw.headers),
    ...extractStringRecord(raw.http_headers),
  };
  const transport = typeof raw.type === "string" && raw.type.trim().length > 0
    ? raw.type.trim()
    : typeof raw.transport === "string" && raw.transport.trim().length > 0
      ? raw.transport.trim()
      : url ? "http" : "stdio";

  const spec: Record<string, unknown> = { transport };
  if (command) spec.command = command;
  if (args && args.length > 0) spec.args = args;
  if (cwd) spec.cwd = cwd;
  if (url) spec.url = url;

  const envSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawEnv)) if (v.length > 0) envSecrets[k] = v;
  const headerSecrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) if (v.length > 0) headerSecrets[k] = v;

  return {
    kind: "mcp",
    name,
    sourceClient,
    sourcePath,
    spec,
    envSecrets,
    headerSecrets,
    envKeys: sortedUniqueStrings(Object.keys(rawEnv)),
    headerKeys: sortedUniqueStrings(Object.keys(rawHeaders)),
  };
}

function discoverJsonMcpCandidates(source: ClientImportSource): HubImportCandidate[] {
  const rawText = readRegularFileOrNull(source.path);
  if (rawText === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed)) return [];
  const containerKey = source.containerKey ?? (isPlainObject(parsed.mcpServers) ? "mcpServers" : "mcp");
  const table = parsed[containerKey];
  if (!isPlainObject(table)) return [];
  const candidates: HubImportCandidate[] = [];
  for (const name of Object.keys(table).sort()) {
    const entry = table[name];
    if (!isPlainObject(entry)) continue;
    const candidate = parseMcpEntryCandidate(name, entry, source.clientId, source.path);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function discoverTomlMcpCandidates(source: ClientImportSource): HubImportCandidate[] {
  const rawText = readRegularFileOrNull(source.path);
  if (rawText === null) return [];
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(rawText);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.mcp_servers)) return [];
  const table = parsed.mcp_servers;
  const candidates: HubImportCandidate[] = [];
  for (const name of Object.keys(table).sort()) {
    const entry = table[name];
    if (!isPlainObject(entry)) continue;
    const candidate = parseMcpEntryCandidate(name, entry, source.clientId, source.path);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function extractSkillFrontmatterDescription(markdown: string): string | null {
  if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) return null;
  const endIndex = markdown.indexOf("\n---", 3);
  if (endIndex < 0) return null;
  const match = /^description:\s*(.+)$/m.exec(markdown.slice(4, endIndex));
  return match ? match[1]!.trim().replace(/^["']|["']$/g, "") : null;
}

function discoverSkillCandidates(source: ClientImportSource): HubImportCandidate[] {
  let entries;
  try {
    const stat = lstatSync(source.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return [];
    entries = readdirSync(source.path, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: HubImportCandidate[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const skillFile = join(source.path, entry.name, "SKILL.md");
    const content = readRegularFileOrNull(skillFile);
    if (content === null) continue;
    candidates.push({
      kind: "skill",
      name: entry.name,
      description: extractSkillFrontmatterDescription(content),
      sourceClient: source.clientId,
      sourcePath: skillFile,
      spec: { format: "skill-md", content },
    });
  }
  return candidates;
}

function discoverPromptCandidate(source: ClientImportSource): HubImportCandidate[] {
  const content = readRegularFileOrNull(source.path);
  if (content === null) return [];
  const name = source.promptName ?? `${source.clientId}-${basename(source.path, ".md").toLowerCase()}`;
  return [{
    kind: "prompt",
    name,
    sourceClient: source.clientId,
    sourcePath: source.path,
    spec: { format: "markdown", filename: basename(source.path), content },
  }];
}

export function defaultClientImportSources(
  homeDir: string,
  env: NodeJS.ProcessEnv = {},
  clientIds?: readonly string[],
): ClientImportSource[] {
  const filter = clientIds && clientIds.length > 0 ? new Set(clientIds) : null;
  const include = (clientId: string) => filter === null || filter.has(clientId);
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() ? resolve(homeDir, env.CLAUDE_CONFIG_DIR.trim()) : join(homeDir, ".claude");
  const claudeJson = env.CLAUDE_CONFIG_DIR?.trim() ? join(claudeDir, ".claude.json") : join(homeDir, ".claude.json");
  const codexDir = env.CODEX_HOME?.trim() ? resolve(homeDir, env.CODEX_HOME.trim()) : join(homeDir, ".codex");
  const cursorDir = join(homeDir, ".cursor");
  const xdg = env.XDG_CONFIG_HOME?.trim() ? resolve(homeDir, env.XDG_CONFIG_HOME.trim()) : join(homeDir, ".config");
  const opencodeDir = join(xdg, "opencode");
  const clineDir = env.CLINE_DIR?.trim() ? resolve(homeDir, env.CLINE_DIR.trim()) : join(homeDir, ".cline");

  const sources: ClientImportSource[] = [];
  if (include("claude")) {
    sources.push(
      { clientId: "claude", format: "json-mcp", path: claudeJson, containerKey: "mcpServers" },
      { clientId: "claude", format: "skill-dir", path: join(claudeDir, "skills") },
      { clientId: "claude", format: "prompt-file", path: join(claudeDir, "CLAUDE.md"), promptName: "claude-md" },
    );
  }
  if (include("codex")) {
    sources.push(
      { clientId: "codex", format: "toml-mcp", path: join(codexDir, "config.toml") },
      { clientId: "codex", format: "skill-dir", path: join(codexDir, "skills") },
      { clientId: "codex", format: "prompt-file", path: join(codexDir, "AGENTS.md"), promptName: "codex-agents-md" },
    );
  }
  if (include("cursor")) {
    sources.push({ clientId: "cursor", format: "json-mcp", path: join(cursorDir, "mcp.json"), containerKey: "mcpServers" });
  }
  if (include("opencode")) {
    sources.push(
      { clientId: "opencode", format: "json-mcp", path: join(opencodeDir, "opencode.json"), containerKey: "mcp" },
      { clientId: "opencode", format: "skill-dir", path: join(opencodeDir, "skills") },
    );
  }
  if (include("cline")) {
    sources.push({
      clientId: "cline",
      format: "json-mcp",
      path: join(clineDir, "data", "settings", "cline_mcp_settings.json"),
      containerKey: "mcpServers",
    });
  }
  return sources;
}

export function discoverClientHubCandidates(options: DiscoverClientCandidatesOptions): HubImportCandidate[] {
  const sources = options.sources
    ?? (options.homeDir ? defaultClientImportSources(options.homeDir, options.env, options.clientIds) : []);
  const results: HubImportCandidate[] = [];
  for (const source of sources) {
    if (source.format === "json-mcp") results.push(...discoverJsonMcpCandidates(source));
    else if (source.format === "toml-mcp") results.push(...discoverTomlMcpCandidates(source));
    else if (source.format === "skill-dir") results.push(...discoverSkillCandidates(source));
    else if (source.format === "prompt-file") results.push(...discoverPromptCandidate(source));
  }
  return results;
}
