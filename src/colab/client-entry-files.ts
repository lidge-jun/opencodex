import { isDeepStrictEqual } from "node:util";
import { rootAssignmentKey, rootSourceLines, sourceText, type SourceLine } from "../codex/toml-source-lines";
import { isPlainObject, type JsonObj, type McpServerCommand } from "../integrations/mcp-client-config";
import { emptyObjectWhitespace, removeJsonMember, setJsonMember } from "../integrations/mcp-json-edit";

export const COLAB_MCP_SERVER_NAME = "opencodex-colab";

export class UneditableConfigError extends Error {
  constructor() {
    super("the configuration cannot be edited safely");
    this.name = "UneditableConfigError";
  }
}

export type FoundEntry =
  | { state: "absent" }
  | { state: "ours"; entry: string }
  | { state: "foreign"; same: boolean };

export interface AddedAround {
  file?: true;
  container?: true;
  emptyWhitespace?: string;
  blankFile?: string;
  separator?: string;
}

export interface EntryFormat {
  find(text: string | null, written: readonly string[], desired: string): FoundEntry;
  put(text: string | null, desired: string, previous: string | null): { text: string; added: AddedAround };
  remove(text: string, added: AddedAround): string | null;
}

function startsAs(present: unknown, written: JsonObj): boolean {
  if (!isPlainObject(present)) return false;
  return Object.entries(written).every(([key, value]) => {
    if (key === "command" || key === "args") return isDeepStrictEqual(present[key], value);
    if (!isPlainObject(value)) return true;
    const own = present[key];
    return isPlainObject(own) && Object.entries(value).every(([name, text]) => own[name] === text);
  });
}

function findEntry(present: unknown, written: readonly string[], desired: string, valueOf: (entry: string) => JsonObj): FoundEntry {
  const entry = written.find(candidate => isDeepStrictEqual(present, valueOf(candidate))) ?? written.find(candidate => startsAs(present, valueOf(candidate)));
  return entry === undefined ? { state: "foreign", same: startsAs(present, valueOf(desired)) } : { state: "ours", entry };
}

function renewed(present: JsonObj, written: JsonObj, desired: JsonObj): JsonObj {
  const next = { ...present };
  for (const [key, value] of Object.entries(desired)) {
    if (isPlainObject(value)) next[key] = { ...(isPlainObject(present[key]) ? present[key] : {}), ...value };
    else if (key === "command" || key === "args" || isDeepStrictEqual(present[key], written[key])) next[key] = value;
  }
  return next;
}

function parseJsonConfig(text: string | null): JsonObj {
  if (text === null || text.trim() === "") return {};
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UneditableConfigError();
  }
  if (!isPlainObject(doc)) throw new UneditableConfigError();
  return doc;
}

const jsonEntry = (entry: string): JsonObj => JSON.parse(entry) as JsonObj;

function renewJsonFields(source: string, path: string[], present: JsonObj, next: JsonObj): string {
  for (const [key, value] of Object.entries(next)) {
    const old = present[key];
    if (isDeepStrictEqual(old, value)) continue;
    source = isPlainObject(old) && isPlainObject(value)
      ? renewJsonFields(source, [...path, key], old, value)
      : setJsonMember(source, path, key, value);
  }
  return source;
}

export function jsonEntryFormat(container: string): EntryFormat {
  const serversOf = (doc: JsonObj): JsonObj => {
    const servers = doc[container];
    if (servers === undefined) return {};
    if (!isPlainObject(servers)) throw new UneditableConfigError();
    return servers;
  };
  const checked = (text: string, expected: JsonObj): string => {
    if (!isDeepStrictEqual(parseJsonConfig(text), expected)) throw new UneditableConfigError();
    return text;
  };
  return {
    find(text, written, desired) {
      const servers = serversOf(parseJsonConfig(text));
      return Object.hasOwn(servers, COLAB_MCP_SERVER_NAME) ? findEntry(servers[COLAB_MCP_SERVER_NAME], written, desired, jsonEntry) : { state: "absent" };
    },
    put(text, desired, previous) {
      const doc = parseJsonConfig(text);
      const servers = serversOf(doc);
      const present = servers[COLAB_MCP_SERVER_NAME];
      const entry = previous !== null && isPlainObject(present) ? renewed(present, jsonEntry(previous), jsonEntry(desired)) : jsonEntry(desired);
      const source = text === null || text.trim() === "" ? "{}\n" : text;
      const newContainer = doc[container] === undefined;
      const path = newContainer ? [] : [container];
      const emptyWhitespace = Object.keys(newContainer ? doc : servers).length === 0 ? emptyObjectWhitespace(source, path) : "";
      const next = newContainer
        ? setJsonMember(source, [], container, { [COLAB_MCP_SERVER_NAME]: entry })
        : previous !== null && isPlainObject(present)
          ? renewJsonFields(source, [container, COLAB_MCP_SERVER_NAME], present, entry)
          : setJsonMember(source, [container], COLAB_MCP_SERVER_NAME, entry);
      return {
        text: checked(next, { ...doc, [container]: { ...servers, [COLAB_MCP_SERVER_NAME]: entry } }),
        added: {
          ...(text === null ? { file: true as const } : text.trim() === "" ? { blankFile: text } : {}),
          ...(newContainer ? { container: true as const } : {}),
          ...(emptyWhitespace ? { emptyWhitespace } : {}),
        },
      };
    },
    remove(text, added) {
      const doc = parseJsonConfig(text);
      const { [COLAB_MCP_SERVER_NAME]: _removed, ...servers } = serversOf(doc);
      const { [container]: _servers, ...rest } = doc;
      const dropContainer = added.container === true && Object.keys(servers).length === 0;
      if (added.file && dropContainer && Object.keys(rest).length === 0) return null;
      if (dropContainer) {
        const next = checked(removeJsonMember(text, [], container, added.emptyWhitespace), rest);
        return next === "{}\n" && added.blankFile !== undefined ? added.blankFile : next;
      }
      return checked(removeJsonMember(text, [container], COLAB_MCP_SERVER_NAME, added.container ? "" : added.emptyWhitespace), { ...doc, [container]: servers });
    },
  };
}

function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (!isPlainObject(value)) return JSON.stringify(value);
  return `{ ${Object.entries(value).map(([name, inner]) => `${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)} = ${tomlValue(inner)}`).join(", ")} }`;
}

export function codexEntryText({ command, args, env }: McpServerCommand): string {
  const settings = { command, args, env, startup_timeout_sec: 60, tool_timeout_sec: 900 };
  return [`[mcp_servers.${COLAB_MCP_SERVER_NAME}]`, ...Object.entries(settings).map(([key, value]) => `${key} = ${tomlValue(value)}`), ""].join("\n");
}

function parseTomlConfig(text: string): { servers: JsonObj; rest: JsonObj } {
  let doc: unknown;
  try {
    doc = Bun.TOML.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new UneditableConfigError();
  }
  if (!isPlainObject(doc)) throw new UneditableConfigError();
  const { mcp_servers: servers = {}, ...rest } = doc;
  if (!isPlainObject(servers)) throw new UneditableConfigError();
  return { servers, rest };
}

function hasInlineServers(text: string): boolean {
  const { lines, rootEnd } = rootSourceLines(text);
  return lines.slice(0, rootEnd).some(line => line.structural && rootAssignmentKey(line.text) === "mcp_servers");
}

function assertOnlyEntryChanged(before: string, after: string, expected: JsonObj | undefined): void {
  const old = parseTomlConfig(before);
  const next = parseTomlConfig(after);
  const { [COLAB_MCP_SERVER_NAME]: _old, ...oldServers } = old.servers;
  const { [COLAB_MCP_SERVER_NAME]: entry, ...nextServers } = next.servers;
  if (!isDeepStrictEqual(entry, expected) || !isDeepStrictEqual(nextServers, oldServers) || !isDeepStrictEqual(next.rest, old.rest)) {
    throw new UneditableConfigError();
  }
}

interface EntryTable {
  path: string[];
  start: number;
  end: number;
}

function entryTables(lines: readonly SourceLine[]): EntryTable[] {
  const headers = lines.flatMap((line, at) => line.structural && /^\s*\[/.test(line.text) ? [at] : []);
  return headers.flatMap((start, index) => {
    const path: string[] = [];
    for (let value: unknown = Bun.TOML.parse(lines[start]!.text); isPlainObject(value) && Object.keys(value).length === 1; value = value[path.at(-1)!]) path.push(Object.keys(value)[0]!);
    if (path[0] !== "mcp_servers" || path[1] !== COLAB_MCP_SERVER_NAME) return [];
    let end = headers[index + 1] ?? lines.length;
    while (lines[end - 1]!.structural && /^\s*(?:#|$)/.test(lines[end - 1]!.text)) end -= 1;
    return [{ path: path.slice(2), start, end }];
  });
}

const codexEntry = (entry: string): JsonObj => parseTomlConfig(entry).servers[COLAB_MCP_SERVER_NAME] as JsonObj;

function renewTable(lines: readonly SourceLine[], present: JsonObj, next: JsonObj, eol: "\n" | "\r\n"): string {
  const tables = entryTables(lines);
  const main = tables.find(table => table.path.length === 0);
  if (!main) throw new UneditableConfigError();
  const changed = new Map(Object.entries(next).filter(([key, value]) => !isDeepStrictEqual(value, present[key])));
  const replaced = tables.filter(({ path: [key] }) => key !== undefined && changed.has(key));
  let dropping = false;
  const kept = lines.filter((line, at) => {
    if (replaced.some(table => at >= table.start && at < table.end)) return false;
    if (at <= main.start || at >= main.end) return true;
    if (line.structural) dropping = changed.has(rootAssignmentKey(line.text) ?? "");
    return !dropping;
  });
  const settings = [...changed].map(([key, value]): SourceLine => ({ text: `${key} = ${tomlValue(value)}`, eol, structural: true }));
  const header = kept.indexOf(lines[main.start]!) + 1;
  return sourceText([...kept.slice(0, header), ...settings, ...kept.slice(header)]);
}

export const codexEntryFormat: EntryFormat = {
  find(text, written, desired) {
    const { servers } = parseTomlConfig(text ?? "");
    return Object.hasOwn(servers, COLAB_MCP_SERVER_NAME) ? findEntry(servers[COLAB_MCP_SERVER_NAME], written, desired, codexEntry) : { state: "absent" };
  },
  put(text, desired, previous) {
    const before = text ?? "";
    if (hasInlineServers(before)) throw new UneditableConfigError();
    const eol = before.includes("\r\n") ? "\r\n" : "\n";
    const present = parseTomlConfig(before).servers[COLAB_MCP_SERVER_NAME];
    if (previous !== null && isPlainObject(present)) {
      const { bom, lines } = rootSourceLines(before);
      const entry = renewed(present, codexEntry(previous), codexEntry(desired));
      const next = bom + renewTable(lines, present, entry, eol);
      assertOnlyEntryChanged(before, next, entry);
      return { text: next, added: {} };
    }
    const separator = before.trim() === "" ? "" : /\n$/.test(before) ? eol : eol + eol;
    const next = before + separator + desired.replaceAll("\n", eol);
    assertOnlyEntryChanged(before, next, codexEntry(desired));
    return { text: next, added: { ...(text === null ? { file: true as const } : {}), ...(separator ? { separator } : {}) } };
  },
  remove(text, added) {
    const { bom, lines } = rootSourceLines(text);
    const tables = entryTables(lines);
    const [first] = tables;
    if (!first) throw new UneditableConfigError();
    const blank = (from: number, to: number): boolean => lines.slice(from, to).every(line => line.text.trim() === "");
    const own = tables.map(({ start, end }, index) => ({ start: index > 0 && blank(tables[index - 1]!.end, start) ? tables[index - 1]!.end : start, end }));
    const after = sourceText(lines.filter((_line, at) => at >= first.start && !own.some(({ start, end }) => at >= start && at < end)));
    const breaks = (added.separator?.split("\n").length ?? 1) - 1;
    let before = (bom + sourceText(lines.slice(0, first.start))).replace(new RegExp(`(?:\\r?\\n){0,${breaks}}$`), "");
    if (after !== "" && before !== "" && !before.endsWith("\n")) before += text.includes("\r\n") ? "\r\n" : "\n";
    const next = before + after;
    if (added.file && next.trim() === "") return null;
    assertOnlyEntryChanged(text, next, undefined);
    return next;
  },
};
