import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import path, { dirname, join, resolve } from "node:path";
import { expandUserPath } from "../config";
import { defaultCodexHome } from "./home";
import { readBoundedCodexConfig } from "./inject/bounded-config-reader";
import { readRootTomlString } from "./paths";
import { truncateRetainedUtf8 } from "../lib/admission";

const OCX_SECTION_MARKER = "# Auto-injected by opencodex";
const DIAGNOSTICS_CACHE_TTL_MS = 30_000;
const MAX_DIAGNOSTIC_VALUE_BYTES = 8 * 1024;
const MAX_PROJECT_CONFIG_BYTES = 1024 * 1024;

export function readBoundedProjectConfig(filePath: string): string | null {
  let fd: number | undefined;
  try {
    // A candidate can become a FIFO after discovery; opening must not wait for a writer.
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_PROJECT_CONFIG_BYTES) return null;

    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
      if (count === 0) break;
      bytesRead += count;
    }
    // Reject a file that changed while it was read, including a same-size rewrite.
    const after = fstatSync(fd);
    if (bytesRead !== stat.size || after.size !== stat.size
      || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return null;
    return buffer.toString("utf-8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function resolveCodexConfigPath(): string {
  const raw = process.env.CODEX_HOME?.trim();
  const home = raw ? resolve(expandUserPath(raw)) : defaultCodexHome();
  return join(home, "config.toml");
}

export type ProjectCodexConfigIssueCode = "model_providers_table" | "profile_selector" | "model_provider_root"
  | "global_config_unreadable";

export interface ProjectCodexConfigWarning {
  path: string;
  code: ProjectCodexConfigIssueCode;
  /** Effective provider id that bypasses OpenCodex. */
  detail: string;
  /** Profile name when the bypass is selected via profile = "…". */
  profileName?: string;
  message: string;
}

interface TomlDocument {
  root: Record<string, string>;
  sections: Map<string, Record<string, string>>;
}

type TomlMultilineDelimiter = '"""' | "'''";

let diagnosticsCache: { at: number; warnings: ProjectCodexConfigWarning[] } | null = null;

function hasInjectedOpenaiBaseUrl(content: string): boolean {
  const lines = content.split("\n");
  const firstTable = lines.findIndex(l => /^\s*\[/.test(l));
  const rootEnd = firstTable === -1 ? lines.length : firstTable;
  for (let i = 1; i < rootEnd; i++) {
    if (/^\s*openai_base_url\s*=/.test(lines[i]) && lines[i - 1].includes(OCX_SECTION_MARKER)) return true;
  }
  return false;
}

function parseTomlString(raw: string): string {
  if (raw.startsWith("\"")) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return raw.slice(1, -1);
    }
  }
  return raw.slice(1, -1);
}

function multilineCloseIndex(
  line: string,
  delimiter: TomlMultilineDelimiter,
  from: number,
): number {
  let index = line.indexOf(delimiter, from);
  while (index >= 0 && delimiter === '"""') {
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && line[cursor] === "\\"; cursor -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) break;
    // An escaped quote can overlap the real terminator (backslash plus four quotes).
    // Keep overlapping candidates instead of skipping the entire rejected delimiter.
    index = line.indexOf(delimiter, index + 1);
  }
  return index;
}

/**
 * Find a multiline TOML string that starts outside a comment or single-line string.
 *
 * This parser intentionally understands only the root/table subset needed by Codex
 * diagnostics. It still has to skip multiline string bodies lexically: prose in
 * `developer_instructions` can contain key-shaped examples or `[table]` snippets, and
 * treating those examples as configuration changes the diagnostic's meaning.
 */
function multilineStateAfterLine(
  line: string,
  active: TomlMultilineDelimiter | null,
): { active: TomlMultilineDelimiter | null; consumed: boolean } {
  if (active) {
    const close = multilineCloseIndex(line, active, 0);
    if (close < 0) return { active, consumed: true };
    const tail = multilineStateAfterLine(line.slice(close + active.length), null);
    return {
      active: tail.active,
      consumed: true,
    };
  }

  let quote: '"' | "'" | null = null;
  let escaped = false;
  let consumed = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (quote === "'") {
      if (character === quote) quote = null;
      continue;
    }
    if (character === "#") return { active: null, consumed };

    const delimiter: TomlMultilineDelimiter | null = line.startsWith('"""', index)
      ? '"""'
      : line.startsWith("'''", index)
        ? "'''"
        : null;
    if (delimiter) {
      consumed = true;
      const close = multilineCloseIndex(line, delimiter, index + delimiter.length);
      if (close < 0) return { active: delimiter, consumed: true };
      index = close + delimiter.length - 1;
      continue;
    }
    if (character === '"' || character === "'") quote = character;
  }
  return { active: null, consumed };
}

/** Lightweight TOML parse for root keys and [section] tables (Codex config shape). */
export function parseTomlDocument(content: string): TomlDocument {
  const root: Record<string, string> = {};
  const sections = new Map<string, Record<string, string>>();
  let current = root;
  let multiline: TomlMultilineDelimiter | null = null;

  // "." never matches "\r", so a trailing comment on a CRLF line would hide its table or key.
  for (const line of content.split(/\r?\n/)) {
    const wasMultiline = multiline !== null;
    const multilineState = multilineStateAfterLine(line, multiline);
    multiline = multilineState.active;
    if (multilineState.consumed) {
      // The declaration itself is still configuration even though its multiline VALUE must
      // not be scanned as keys/tables. A legacy root key using a multiline value therefore
      // remains visible to strict-config diagnostics; only the body is opaque.
      if (!wasMultiline) {
        const declaration = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(?:"""|''')/);
        if (declaration) current[declaration[1]!] = "";
      }
      continue;
    }

    const table = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (table) {
      const name = table[1]!.trim();
      const section = sections.get(name) ?? {};
      sections.set(name, section);
      current = section;
      continue;
    }
    // A single-line inline table without nesting (the provider table's capabilities line) is one value;
    // quoted keys and strings inside it, including ones holding '#', stay part of the value.
    const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*'|\{(?:[^{}#"']|"(?:\\.|[^"\\])*"|'[^']*')*\}|[^\s#]+)\s*(?:#.*)?$/);
    if (kv) current[kv[1]!] = parseTomlString(kv[2]!);
  }

  return { root, sections };
}

function profileSectionKeys(profileName: string): string[] {
  return [
    `profiles.${profileName}`,
    `profiles."${profileName}"`,
    `profiles.'${profileName}'`,
  ];
}

function readProfileModelProvider(sections: Map<string, Record<string, string>>, profileName: string): string | null {
  for (const key of profileSectionKeys(profileName)) {
    const provider = sections.get(key)?.model_provider;
    if (provider) return provider;
  }
  return null;
}

function hasModelProviderTable(sections: Map<string, Record<string, string>>, provider: string): boolean {
  return sections.has(`model_providers.${provider}`);
}

/** Built-in openai provider still routes through the proxy under Design B (marker-owned openai_base_url). */
function isProxyCompatibleProvider(provider: string): boolean {
  return provider === "opencodex" || provider === "openai";
}

export interface EffectiveProjectModelRouting {
  provider: string | null;
  profileName: string | null;
  via: "profile" | "root" | null;
}

/** Resolve the provider Codex would actually use from a project .codex/config.toml. */
export function resolveEffectiveProjectModelProvider(content: string): EffectiveProjectModelRouting {
  const { root, sections } = parseTomlDocument(content);
  const rootProfile = root.profile ?? null;
  const rootProvider = root.model_provider ?? null;

  if (rootProfile) {
    const fromProfile = readProfileModelProvider(sections, rootProfile);
    if (fromProfile) {
      return { provider: fromProfile, profileName: rootProfile, via: "profile" };
    }
    if (rootProvider) {
      return { provider: rootProvider, profileName: rootProfile, via: "root" };
    }
    return { provider: null, profileName: rootProfile, via: null };
  }

  if (rootProvider) {
    return { provider: rootProvider, profileName: null, via: "root" };
  }

  return { provider: null, profileName: null, via: null };
}

/** True when global Codex config routes through the opencodex proxy. */
export function isGlobalOpencodexRoutingActive(
  codexConfigPath: string = resolveCodexConfigPath(),
  content?: string | null,
): boolean {
  let text = content;
  if (text === undefined) {
    try {
      text = readBoundedCodexConfig(codexConfigPath) ?? undefined;
    } catch {
      return false;
    }
    if (text === undefined) return false;
  }
  if (text === null) return false;
  if (hasInjectedOpenaiBaseUrl(text)) return true;
  if (readRootTomlString(text, "model_provider") === "opencodex") return true;
  return false;
}

export function parseTrustedProjectPathsFromCodexConfig(content: string): string[] {
  const { sections } = parseTomlDocument(content);
  const paths: string[] = [];

  for (const [name, keys] of sections) {
    const quoted = name.match(/^projects\.(?:'([^']*)'|"([^"]*)")$/);
    if (!quoted) continue;
    const raw = (quoted[1] ?? quoted[2] ?? "").trim();
    if (!raw) continue;
    if ((keys.trust_level ?? "").toLowerCase() !== "trusted") continue;
    paths.push(raw);
  }

  return paths;
}

export function analyzeProjectCodexConfig(content: string, configPath: string): ProjectCodexConfigWarning[] {
  const { sections } = parseTomlDocument(content);
  const routing = resolveEffectiveProjectModelProvider(content);
  const provider = routing.provider;

  if (!provider || isProxyCompatibleProvider(provider)) return [];

  const rel = relPath(configPath);
  if (hasModelProviderTable(sections, provider)) {
    return [{
      path: configPath,
      code: "model_providers_table",
      detail: provider,
      profileName: routing.profileName ?? undefined,
      message:
        `Project Codex config selects provider "${provider}" via `
        + `${routing.via === "profile" ? `profile = "${routing.profileName}"` : "model_provider"} and defines `
        + `[model_providers.${provider}] (${rel}). That routes this trusted project away from the OpenCodex proxy.`,
    }];
  }

  if (routing.via === "profile" && routing.profileName) {
    return [{
      path: configPath,
      code: "profile_selector",
      detail: provider,
      profileName: routing.profileName,
      message:
        `Project Codex config profile "${routing.profileName}" sets model_provider = "${provider}" (${rel}). `
        + "That routes this trusted project away from the OpenCodex proxy.",
    }];
  }

  return [{
    path: configPath,
    code: "model_provider_root",
    detail: provider,
    message:
      `Project Codex config sets model_provider = "${provider}" (${rel}). `
      + "Use global ~/.codex/config.toml for OpenCodex routing instead of a project-local provider override.",
  }];
}

/** profile/model_provider that selects an already-flagged [model_providers.X] table is one bypass, not two. */
export function dedupeRelatedProjectCodexWarnings(
  warnings: ProjectCodexConfigWarning[],
): ProjectCodexConfigWarning[] {
  const providerTables = new Set(
    warnings.filter(w => w.code === "model_providers_table").map(w => w.detail),
  );
  if (providerTables.size === 0) return warnings;
  return warnings.filter(w => {
    if (w.code === "profile_selector" && providerTables.has(w.detail)) return false;
    if (w.code === "model_provider_root" && providerTables.has(w.detail)) return false;
    return true;
  });
}

/**
 * Render a path under the user's home as `~/...` for warning display.
 * Platform-correct containment (devlog 260715_cross_platform_audit/030): the old
 * lowercase prefix match had no component boundary (`C:\Users\bob2` rendered as
 * inside `~` for home `C:\Users\bob`) and case-folded on case-sensitive POSIX
 * filesystems. `relative()` carries the right case semantics per platform; reject
 * parent (`..`, `..\x`) and cross-drive (absolute) results.
 */
export function relPath(
  abs: string,
  pathApi: Pick<typeof path, "relative" | "sep" | "isAbsolute"> = path,
): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  if (!home) return abs;
  const rel = pathApi.relative(home, abs);
  if (rel === "") return "~";
  if (rel === ".." || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) return abs;
  return `~/${rel.replace(/\\/g, "/")}`;
}

export function discoverProjectCodexConfigPaths(options: {
  cwd?: string;
  codexConfigPath?: string;
  maxWalkParents?: number;
  /** Explicit null keeps an absent/unreadable observation; undefined permits a fresh read. */
  globalContent?: string | null;
} = {}): string[] {
  const found = new Set<string>();
  const codexConfigPath = options.codexConfigPath ?? resolveCodexConfigPath();
  // A parent walk can reach the user's home and rediscover this global file as
  // `$HOME/.codex/config.toml`; compare real paths so symlink aliases are excluded too.
  const normalizeExistingPath = (candidate: string): string | null => {
    if (!existsSync(candidate)) return null;
    let canonical: string;
    try {
      canonical = realpathSync.native(candidate);
    } catch {
      canonical = resolve(candidate);
    }
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  const globalConfigIdentity = normalizeExistingPath(codexConfigPath);
  const addIfExists = (projectRoot: string) => {
    const candidate = join(resolve(projectRoot), ".codex", "config.toml");
    try {
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.size > MAX_PROJECT_CONFIG_BYTES) return;
    } catch {
      return;
    }
    const candidateIdentity = normalizeExistingPath(candidate);
    if (candidateIdentity && candidateIdentity !== globalConfigIdentity) found.add(candidate);
  };

  let cwd = resolve(options.cwd ?? process.cwd());
  const maxWalk = options.maxWalkParents ?? 12;
  for (let depth = 0; depth < maxWalk; depth++) {
    addIfExists(cwd);
    const parent = dirname(cwd);
    if (parent === cwd) break;
    cwd = parent;
  }

  try {
    const global = options.globalContent === undefined
      ? readBoundedCodexConfig(codexConfigPath) : options.globalContent;
    if (global !== null) {
      for (const projectPath of parseTrustedProjectPathsFromCodexConfig(global)) {
        addIfExists(projectPath);
      }
    }
  } catch {
    /* ignore unreadable global config */
  }

  return [...found];
}

export function collectProjectCodexConfigWarnings(options: {
  cwd?: string;
  codexConfigPath?: string;
  requireOpencodexRouting?: boolean;
} = {}): ProjectCodexConfigWarning[] {
  const codexConfigPath = options.codexConfigPath ?? resolveCodexConfigPath();
  const requireRouting = options.requireOpencodexRouting ?? true;

  // The routing question has three answers: active, inactive, and unreadable. An oversized
  // or swapped-underneath global config must not silently collapse to "inactive" — that
  // would erase both project-bypass coverage and trusted-path discovery without a trace.
  let globalContent: string | null = null;
  let globalUnreadable = false;
  try {
    globalContent = readBoundedCodexConfig(codexConfigPath);
  } catch {
    globalUnreadable = true;
  }
  if (requireRouting && !globalUnreadable
    && !isGlobalOpencodexRoutingActive(codexConfigPath, globalContent)) {
    return [];
  }

  const warnings: ProjectCodexConfigWarning[] = [];
  if (globalUnreadable) {
    warnings.push({
      path: codexConfigPath,
      code: "global_config_unreadable",
      detail: "unreadable",
      message: "The global Codex config could not be read within the 1 MiB bound — whether it routes through OpenCodex, and which projects it declares trusted, is undetermined.",
    });
  }
  for (const path of discoverProjectCodexConfigPaths({ cwd: options.cwd, codexConfigPath, globalContent })) {
    const content = readBoundedProjectConfig(path);
    if (content !== null) warnings.push(...analyzeProjectCodexConfig(content, path));
  }
  return warnings;
}

export function invalidateProjectConfigDiagnosticsCache(): void {
  diagnosticsCache = null;
}

export function getCachedProjectConfigDiagnostics(): {
  warnings: ProjectCodexConfigWarning[];
  grouped: ProjectCodexConfigWarningGroup[];
} {
  const now = Date.now();
  if (!diagnosticsCache || now - diagnosticsCache.at > DIAGNOSTICS_CACHE_TTL_MS) {
    diagnosticsCache = {
      at: now,
      warnings: collectProjectCodexConfigWarnings().map(warning => ({
        ...warning,
        path: truncateRetainedUtf8(warning.path, MAX_DIAGNOSTIC_VALUE_BYTES),
        detail: truncateRetainedUtf8(warning.detail, MAX_DIAGNOSTIC_VALUE_BYTES),
        ...(warning.profileName === undefined ? {} : { profileName: truncateRetainedUtf8(warning.profileName, MAX_DIAGNOSTIC_VALUE_BYTES) }),
        message: truncateRetainedUtf8(warning.message, MAX_DIAGNOSTIC_VALUE_BYTES),
      })),
    };
  }
  const warnings = diagnosticsCache.warnings;
  return { warnings, grouped: groupProjectCodexConfigWarningsByPath(warnings) };
}

export function summarizeProjectCodexIssue(warning: ProjectCodexConfigWarning): string {
  switch (warning.code) {
    case "model_providers_table":
      return `[model_providers.${warning.detail}]`;
    case "profile_selector":
      return warning.profileName ? `profile="${warning.profileName}"` : `model_provider="${warning.detail}"`;
    case "model_provider_root":
      return `model_provider="${warning.detail}"`;
    case "global_config_unreadable":
      return "config.toml unreadable or oversized";
  }
}

function humanizeProviderDetail(detail: string): string {
  if (detail === "opencode_go") return "OpenCode Go";
  if (/^opencode(?:$|[-_.:/])/.test(detail)) return "OpenCode";
  if (detail === "opencodex") return "OpenCodex";
  return detail;
}

/** Short "why" line: what this project config overrides and where traffic goes instead. */
export function explainProjectConfigBypass(warnings: ProjectCodexConfigWarning[]): string {
  const targets = [...new Set(warnings.map(w => humanizeProviderDetail(w.detail)))];
  const via = targets.length === 1 ? targets[0]! : targets.join(" / ");
  return `Overrides OpenCodex — Codex uses ${via} for this repo instead of the proxy (~/.codex/config.toml).`;
}

export interface ProjectCodexConfigWarningGroup {
  path: string;
  issues: string[];
  bypass: string;
  /** True when the group is the global-config-unreadable caveat, not a project bypass. */
  globalUnreadable?: boolean;
}

export function groupProjectCodexConfigWarningsByPath(
  warnings: ProjectCodexConfigWarning[],
): ProjectCodexConfigWarningGroup[] {
  const grouped = new Map<string, ProjectCodexConfigWarning[]>();
  for (const warning of warnings) {
    const list = grouped.get(warning.path) ?? [];
    list.push(warning);
    grouped.set(warning.path, list);
  }
  return [...grouped.entries()].map(([path, pathWarnings]) => {
    const globalUnreadable = pathWarnings.every(warning => warning.code === "global_config_unreadable");
    return {
      path,
      issues: pathWarnings.map(summarizeProjectCodexIssue),
      bypass: globalUnreadable ? pathWarnings[0]!.message : explainProjectConfigBypass(pathWarnings),
      ...(globalUnreadable ? { globalUnreadable } : {}),
    };
  });
}

export function formatProjectCodexConfigWarningsForDoctor(warnings: ProjectCodexConfigWarning[]): string[] {
  const grouped = groupProjectCodexConfigWarningsByPath(warnings);
  if (grouped.length === 0) return [];
  const lines: string[] = [];
  let hasBypassEntries = false;
  for (const { path, issues, bypass, globalUnreadable } of grouped) {
    lines.push(`  --     ${relPath(path)} — ${issues.join(", ")}`);
    lines.push(`         ${bypass}`);
    if (globalUnreadable) {
      lines.push("       fix: keep the global config.toml a readable regular file within the 1 MiB bound");
    } else {
      hasBypassEntries = true;
    }
  }
  if (hasBypassEntries) {
    lines.push("       fix: remove those entries so OpenCodex proxy routing applies in this project");
  }
  return lines;
}

export function formatProjectCodexConfigWarningsForConsole(warnings: ProjectCodexConfigWarning[]): string[] {
  const grouped = groupProjectCodexConfigWarningsByPath(warnings);
  if (grouped.length === 0) return [];
  const lines = ["⚠️  Project Codex config bypasses OpenCodex:"];
  let hasBypassEntries = false;
  for (const { path, issues, bypass, globalUnreadable } of grouped) {
    lines.push(`    ${relPath(path)} — ${issues.join(", ")}`);
    lines.push(`    ${bypass}`);
    if (globalUnreadable) {
      lines.push("    fix: keep the global config.toml a readable regular file within the 1 MiB bound");
    } else {
      hasBypassEntries = true;
    }
  }
  if (hasBypassEntries) {
    lines.push("    fix: remove those entries so OpenCodex proxy routing applies in this project");
  }
  return lines;
}

export function printProjectCodexConfigWarnings(
  log?: Pick<Console, "log"> | null,
  options?: Parameters<typeof collectProjectCodexConfigWarnings>[0],
): ProjectCodexConfigWarning[] {
  const warnings = collectProjectCodexConfigWarnings(options);
  if (log) {
    for (const line of formatProjectCodexConfigWarningsForConsole(warnings)) {
      log.log(line);
    }
  }
  return warnings;
}
