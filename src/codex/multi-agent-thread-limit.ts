import { rootAssignmentKey, sourceText, splitSourceLines } from "./toml-source-lines";
import { findTomlAssignment } from "./toml-value-scan";

export const AGENTS_THREAD_LIMIT_KEY = "max_concurrent_threads_per_session";
export const LEGACY_AGENTS_THREAD_LIMIT_KEY = "max_threads";

export type TomlEditOutcome = { next: string } | { error: string };

export function dominantEol(content: string): "\r\n" | "\n" {
  const crlf = (content.match(/\r\n/g) ?? []).length;
  if (crlf === 0) return "\n";
  const bareLf = (content.match(/\n/g) ?? []).length - crlf;
  return crlf >= bareLf ? "\r\n" : "\n";
}

export function applyEol(content: string, eol: "\r\n" | "\n"): string {
  const normalized = content.replace(/\r\n/g, "\n");
  return eol === "\n" ? normalized : normalized.replace(/\n/g, "\r\n");
}

function mergeTrailingComments(existing?: string, migrated?: string): string {
  if (!existing) return migrated ?? "";
  if (!migrated || existing.trim() === migrated.trim()) return existing;
  const migratedText = migrated.replace(/^\s*#\s*/, "");
  if (existing.replace(/^\s*#\s*/, "").split(";").map(part => part.trim()).includes(migratedText.trim())) return existing;
  return `${existing}; ${migratedText}`;
}

export function plainTomlRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parsedTomlTable(content: string, name: string): Record<string, unknown> | null {
  const toml = (globalThis as { Bun?: { TOML?: { parse(input: string): unknown } } }).Bun?.TOML;
  if (!toml) return null;
  try {
    const root = plainTomlRecord(toml.parse(content));
    if (root === null) return null;
    return plainTomlRecord(root[name]) ?? {};
  } catch {
    return null;
  }
}

export function tomlTableBody(content: string, header: string): string | null {
  const lines = content.split(/\r?\n/);
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = lines.findIndex(l => new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`).test(l));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => /^\s*\[/.test(l));
  return (end === -1 ? rest : rest.slice(0, end)).join("\n");
}

export function agentsThreadLimitEntries(content: string) {
  const lines = splitSourceLines(content);
  const headerIdx = lines.findIndex(line => line.structural && /^\s*\[agents\]\s*(?:#.*)?$/.test(line.text));
  const entries: Array<{ index: number; key: string; value: number | null; comment?: string; editable: boolean }> = [];
  if (headerIdx !== -1) {
    for (let index = headerIdx + 1; index < lines.length; index++) {
      const line = lines[index]!;
      if (!line.structural) continue;
      if (/^\s*\[/.test(line.text)) break;
      const key = rootAssignmentKey(line.text);
      if (key !== AGENTS_THREAD_LIMIT_KEY && key !== LEGACY_AGENTS_THREAD_LIMIT_KEY) continue;
      const assignment = findTomlAssignment(line.text, key);
      const editable = assignment !== null && (index + 1 === lines.length || lines[index + 1]!.structural);
      let value: unknown;
      try { value = (Bun.TOML.parse(line.text) as Record<string, unknown>)[key]; } catch {
        const integer = assignment && /^\d+$/.exec(line.text.slice(assignment.valueStart, assignment.valueEnd).trim());
        if (integer) value = Number(integer[0]);
      }
      entries.push({
        index, key, editable,
        value: typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null,
        comment: assignment ? line.text.slice(assignment.valueEnd).match(/\s*#.*$/)?.[0] : undefined,
      });
    }
  }
  return { lines, headerIdx, entries };
}

const TOML_INT_SOURCE = "(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[+-]?\\d[\\d_]*)";
const INLINE_MAX_THREADS_MATCH = new RegExp(`(?:^|,)\\s*max_concurrent_threads_per_session\\s*=\\s*(${TOML_INT_SOURCE})\\s*(?=,|$)`);
const INLINE_MAX_THREADS_REPLACE = new RegExp(`(^|,)\\s*max_concurrent_threads_per_session\\s*=\\s*${TOML_INT_SOURCE}\\s*(?=,|$)`);
const TABLE_MAX_THREADS_MATCH = new RegExp(`^(\\s*)max_concurrent_threads_per_session\\s*=\\s*(${TOML_INT_SOURCE})(\\s*#.*)?$`);
const INLINE_MAX_THREADS_REMOVE_HEAD = new RegExp(`^\\s*max_concurrent_threads_per_session\\s*=\\s*${TOML_INT_SOURCE}\\s*,?\\s*`);
const INLINE_MAX_THREADS_REMOVE_TAIL = new RegExp(`,\\s*max_concurrent_threads_per_session\\s*=\\s*${TOML_INT_SOURCE}\\s*(?=,|$)`);
const TABLE_MAX_THREADS_COMMENT = new RegExp(`^\\s*max_concurrent_threads_per_session\\s*=\\s*${TOML_INT_SOURCE}([ \\t]*#.*)$`, "m");

function parseTomlPositiveInt(raw: string): number | null {
  try {
    const parsed = Bun.TOML.parse(`v = ${raw}`) as { v?: unknown };
    if (typeof parsed.v === "number" && Number.isFinite(parsed.v) && parsed.v >= 1) return parsed.v;
  } catch { /* fall through for huge decimal integers above TOML i64 */ }
  const normalized = raw.replace(/_/g, "");
  const value = /^\+?\d+$/.test(normalized) ? Number(normalized) : Number.NaN;
  return Number.isFinite(value) && value >= 1 ? value : null;
}

export function readV2MaxConcurrentThreads(content: string): number | null {
  const features = parsedTomlTable(content, "features");
  const v2Table = features ? plainTomlRecord(features.multi_agent_v2) : null;
  if (v2Table && Object.hasOwn(v2Table, "max_concurrent_threads_per_session")) {
    const raw = v2Table.max_concurrent_threads_per_session;
    return typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 1 ? raw : null;
  }
  const table = tomlTableBody(content, "features.multi_agent_v2");
  const featuresBody = tomlTableBody(content, "features");
  const inline = featuresBody?.match(/^\s*multi_agent_v2\s*=\s*\{([^}]*)\}/m);
  const tableMatch = table?.match(new RegExp(`^\\s*max_concurrent_threads_per_session\\s*=\\s*(${TOML_INT_SOURCE})\\s*(?:#.*)?$`, "m"));
  const raw = tableMatch?.[1] ?? inline?.[1].match(INLINE_MAX_THREADS_MATCH)?.[1];
  return raw ? parseTomlPositiveInt(raw) : null;
}

export function maxConcurrentThreadsEdit(
  content: string,
  value: number,
  migratedComment?: string,
): TomlEditOutcome {
  const eol = dominantEol(content);
  const lines = content.split(/\r?\n/);
  const headerRe = /^\s*\[features\.multi_agent_v2\]\s*(?:#.*)?$/;
  const headerIdx = lines.findIndex(l => headerRe.test(l));
  if (headerIdx === -1) {
    const featuresHeader = lines.findIndex(l => /^\s*\[features\]\s*(?:#.*)?$/.test(l));
    if (featuresHeader === -1) return { error: "multi_agent_v2 feature config not found — enable v2 first (ocx v2 on)" };
    let featuresEnd = lines.length;
    for (let i = featuresHeader + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { featuresEnd = i; break; }
    }
    const boolRe = /^(\s*)multi_agent_v2\s*=\s*(true|false)(\s*#.*)?$/;
    const inlineRe = /^(\s*)multi_agent_v2\s*=\s*\{([^}]*)\}(\s*#.*)?$/;
    for (let i = featuresHeader + 1; i < featuresEnd; i++) {
      const bool = lines[i].match(boolRe);
      if (bool) {
        lines[i] = `${bool[1]}multi_agent_v2 = { enabled = ${bool[2]}, max_concurrent_threads_per_session = ${value} }${mergeTrailingComments(bool[3], migratedComment)}`;
        return { next: applyEol(lines.join("\n"), eol) };
      }
      const inline = lines[i].match(inlineRe);
      if (!inline) continue;
      const existing = inline[2].match(INLINE_MAX_THREADS_MATCH);
      if (existing && parseTomlPositiveInt(existing[1]!) === value && (!migratedComment || migratedComment === inline[3])) return { next: content };
      const body = existing
        ? inline[2].replace(INLINE_MAX_THREADS_REPLACE, `$1 max_concurrent_threads_per_session = ${value}`)
        : `${inline[2].trim()}${inline[2].trim() ? ", " : ""}max_concurrent_threads_per_session = ${value}`;
      lines[i] = `${inline[1]}multi_agent_v2 = { ${body.trim()} }${mergeTrailingComments(inline[3], migratedComment)}`;
      return { next: applyEol(lines.join("\n"), eol) };
    }
    return { error: "multi_agent_v2 feature config not found — enable v2 first (ocx v2 on)" };
  }
  let end = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  for (let i = headerIdx + 1; i < end; i++) {
    const m = lines[i].match(TABLE_MAX_THREADS_MATCH);
    if (!m) continue;
    if (parseTomlPositiveInt(m[2]!) === value && (!migratedComment || migratedComment === m[3])) return { next: content };
    lines[i] = `${m[1]}max_concurrent_threads_per_session = ${value}${mergeTrailingComments(m[3], migratedComment)}`;
    return { next: applyEol(lines.join("\n"), eol) };
  }
  lines.splice(headerIdx + 1, 0, `max_concurrent_threads_per_session = ${value}${migratedComment ?? ""}`);
  return { next: applyEol(lines.join("\n"), eol) };
}

export function editAgentsMaxThreadsContent(
  content: string,
  value: number | null,
  migratedComment?: string,
): TomlEditOutcome {
  const eol = dominantEol(content);
  const { lines, headerIdx, entries } = agentsThreadLimitEntries(content);
  if (headerIdx === -1) {
    if (value === null) return { next: content };
    const separator = content.length > 0 && !content.endsWith("\n") ? eol : "";
    return { next: `${content}${separator}${eol}[agents]${eol}${AGENTS_THREAD_LIMIT_KEY} = ${value}${migratedComment ?? ""}${eol}` };
  }
  const selected = entries.find(entry => entry.key === AGENTS_THREAD_LIMIT_KEY) ?? entries[0];
  if (entries.length === 1 && selected?.key === AGENTS_THREAD_LIMIT_KEY && selected.value === value
    && value !== null && mergeTrailingComments(selected.comment, migratedComment) === (selected.comment ?? "")) {
    return { next: content };
  }
  let comment = selected?.comment;
  for (const entry of entries) comment = mergeTrailingComments(comment, entry.comment);
  comment = mergeTrailingComments(comment, migratedComment);
  for (const entry of [...entries].reverse()) {
    if (value !== null && entry === selected) {
      const line = lines[entry.index]!;
      line.text = `${line.text.match(/^\s*/)?.[0] ?? ""}${AGENTS_THREAD_LIMIT_KEY} = ${value}${comment}`;
    } else lines.splice(entry.index, 1);
  }
  if (value !== null && !selected) {
    if (!lines[headerIdx]!.eol) lines[headerIdx]!.eol = eol;
    lines.splice(headerIdx + 1, 0, { text: `${AGENTS_THREAD_LIMIT_KEY} = ${value}${comment}`, eol, structural: true });
  }
  return { next: sourceText(lines) };
}

export function removeMaxConcurrentThreadsContent(content: string): TomlEditOutcome {
  const eol = dominantEol(content);
  const lines = content.split(/\r?\n/);
  const headerIdx = lines.findIndex(l => /^\s*\[features\.multi_agent_v2\]\s*(?:#.*)?$/.test(l));
  if (headerIdx !== -1) {
    let end = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    const keyIdx = lines.findIndex((line, i) => i > headerIdx && i < end && /^\s*max_concurrent_threads_per_session\s*=/.test(line));
    if (keyIdx !== -1) {
      lines.splice(keyIdx, 1);
      return { next: applyEol(lines.join("\n"), eol) };
    }
  }
  const featuresHeader = lines.findIndex(l => /^\s*\[features\]\s*(?:#.*)?$/.test(l));
  if (featuresHeader === -1) return { next: content };
  let featuresEnd = lines.length;
  for (let i = featuresHeader + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { featuresEnd = i; break; }
  }
  const inlineRe = /^(\s*)multi_agent_v2\s*=\s*\{([^}]*)\}(\s*#.*)?$/;
  for (let i = featuresHeader + 1; i < featuresEnd; i++) {
    const inline = lines[i].match(inlineRe);
    if (!inline || !/(?:^|,)\s*max_concurrent_threads_per_session\s*=/.test(inline[2])) continue;
    const body = inline[2]
      .replace(INLINE_MAX_THREADS_REMOVE_HEAD, "")
      .replace(INLINE_MAX_THREADS_REMOVE_TAIL, "")
      .trim();
    lines[i] = `${inline[1]}multi_agent_v2 = { ${body} }${inline[3] ?? ""}`;
    return { next: applyEol(lines.join("\n"), eol) };
  }
  return { next: content };
}

export function ensureDisabledV2ConfigContent(
  content: string,
  value: number | null,
  migratedComment?: string,
): TomlEditOutcome {
  if (tomlTableBody(content, "features.multi_agent_v2") !== null || tomlTableBody(content, "features")?.match(/^\s*multi_agent_v2\s*=/m)) {
    if (value === null) return { next: content };
    return maxConcurrentThreadsEdit(content, value, migratedComment);
  }
  const eol = dominantEol(content);
  const suffix = content.endsWith("\n") || content.length === 0 ? "" : eol;
  const table = `[features.multi_agent_v2]${eol}enabled = false${value === null ? "" : `${eol}max_concurrent_threads_per_session = ${value}${migratedComment ?? ""}`}${eol}`;
  return { next: `${content}${suffix}${content.length > 0 && !content.endsWith(`${eol}${eol}`) ? eol : ""}${table}` };
}

export function activeThreadComment(content: string, v2Enabled: boolean): string | undefined {
  const entries = agentsThreadLimitEntries(content).entries;
  let legacy = (entries.find(entry => entry.key === AGENTS_THREAD_LIMIT_KEY) ?? entries[0])?.comment;
  for (const entry of entries) legacy = mergeTrailingComments(legacy, entry.comment) || undefined;
  const dedicated = tomlTableBody(content, "features.multi_agent_v2")
    ?.match(TABLE_MAX_THREADS_COMMENT)?.[1];
  const features = tomlTableBody(content, "features");
  const inlineLine = features?.match(/^\s*multi_agent_v2\s*=\s*\{([^}]*)\}([ \t]*#.*)$/m);
  const inline = inlineLine && INLINE_MAX_THREADS_MATCH.test(inlineLine[1])
    ? inlineLine[2]
    : undefined;
  return v2Enabled ? dedicated ?? inline ?? legacy : legacy ?? dedicated ?? inline;
}

export function transitionConfigError(content: string, explicitThreadLimit: boolean): string | null {
  if (/^\s*(?:features\.multi_agent_v2(?:\.[A-Za-z0-9_]+)?|agents\.(?:max_threads|max_concurrent_threads_per_session))\s*=/m.test(content)) {
    return "dotted multi-agent config keys are not supported for automatic migration";
  }
  const dedicatedTables = content.match(/^\s*\[features\.multi_agent_v2\]\s*(?:#.*)?$/gm) ?? [];
  const featuresTables = content.match(/^\s*\[features\]\s*(?:#.*)?$/gm) ?? [];
  const agentsTables = content.match(/^\s*\[agents\]\s*(?:#.*)?$/gm) ?? [];
  if (dedicatedTables.length > 1 || featuresTables.length > 1 || agentsTables.length > 1) {
    return "duplicate multi-agent TOML tables cannot be migrated safely";
  }
  const features = tomlTableBody(content, "features");
  const featureDefs = features?.match(/^\s*multi_agent_v2\s*=/gm) ?? [];
  if (featureDefs.length > 1 || (dedicatedTables.length === 1 && featureDefs.length === 1)) {
    return "duplicate multi_agent_v2 definitions cannot be migrated safely";
  }
  if (features && /^\s*multi_agent_v2\.(?:enabled|max_concurrent_threads_per_session)\s*=/m.test(features)) {
    return "dotted multi_agent_v2 fields are not supported for automatic migration";
  }
  const entries = agentsThreadLimitEntries(content).entries;
  const parsedAgents = parsedTomlTable(content, "agents");
  for (const key of [AGENTS_THREAD_LIMIT_KEY, LEGACY_AGENTS_THREAD_LIMIT_KEY]) {
    const matches = entries.filter(entry => entry.key === key);
    if (matches.length > 1) return `duplicate agents.${key} definitions cannot be migrated safely`;
    if (parsedAgents && Object.hasOwn(parsedAgents, key) && matches.length === 0) {
      return "unsupported agents thread-limit storage cannot be migrated safely";
    }
  }
  if (entries.some(entry => !entry.editable)) return "unsupported agents thread-limit value cannot be migrated safely";
  if (!explicitThreadLimit && (entries.some(entry => entry.value === null) || (entries.length === 2 && entries[0]!.value !== entries[1]!.value))) {
    return "conflicting or invalid agents thread-limit aliases require an explicit thread limit";
  }
  const dedicated = tomlTableBody(content, "features.multi_agent_v2");
  if ((dedicated?.match(/^\s*max_concurrent_threads_per_session\s*=/gm) ?? []).length > 1) {
    return "duplicate v2 thread-limit definitions cannot be migrated safely";
  }
  return null;
}
