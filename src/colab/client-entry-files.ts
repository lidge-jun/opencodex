/**
 * How the Google Colab server's entry is found, added, renewed and removed in the two kinds of
 * client configuration: a JSON object of MCP servers, and Codex's `config.toml`.
 *
 * Pure text in, text out. An entry is ours when it starts the server exactly as OpenCodex wrote it.
 * What the client or the user keeps beside that, such as approved tools or a switch, stays in it. An
 * entry of the same name that starts something else is never mistaken for ours.
 */
import { isDeepStrictEqual } from "node:util";
import { rootAssignmentKey, rootSourceLines, sourceText, type SourceLine } from "../codex/toml-source-lines";
import { isPlainObject, type JsonObj, type McpServerCommand } from "../integrations/mcp-client-config";
import { emptyObjectWhitespace, removeJsonMember, setJsonMember } from "../integrations/mcp-json-edit";

export const COLAB_MCP_SERVER_NAME = "opencodex-colab";

/** The configuration is not in a form that can be edited without risking its other content. */
export class UneditableConfigError extends Error {
  constructor() {
    super("the configuration cannot be edited safely");
    this.name = "UneditableConfigError";
  }
}

export type FoundEntry =
  | { state: "absent" }
  /** Starts the server as `entry`, a text OpenCodex recorded, does. */
  | { state: "ours"; entry: string }
  /** The same name without such a record. `same` says that it starts what ours would. */
  | { state: "foreign"; same: boolean };

/** What OpenCodex had to add around the entry, so that removing it leaves the file as it was. */
export interface AddedAround {
  /** The file itself was created for the entry. */
  file?: true;
  /** The JSON object that holds the servers was created for the entry. */
  container?: true;
  /** Original interior of an empty JSON object, or the entire file if it was blank. */
  emptyWhitespace?: string;
  blankFile?: string;
  /** Line breaks written before the TOML table. */
  separator?: string;
}

/** `text` is null while the file does not exist. */
export interface EntryFormat {
  find(text: string | null, written: readonly string[], desired: string): FoundEntry;
  /** `previous` is the recorded text of the entry to renew, or null to add one. */
  put(text: string | null, desired: string, previous: string | null): { text: string; added: AddedAround };
  /** Null means that the file has no reason to exist any more. */
  remove(text: string, added: AddedAround): string | null;
}

/** The environment may have gained variables of the user's. OpenCode calls it `environment`. */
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

/** The entry as it has to be now. A setting that somebody changed or added since keeps its value. */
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
    // Comments, a BOM or a fault: rewriting the file would lose them.
    throw new UneditableConfigError();
  }
  if (!isPlainObject(doc)) throw new UneditableConfigError();
  return doc;
}

const jsonEntry = (entry: string): JsonObj => JSON.parse(entry) as JsonObj;

/** Patch only changed fields. Reserializing a whole entry rounds user settings alongside the command. */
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

/** The recorded form of a JSON entry is its compact text. Everything around the entry stays byte for byte. */
export function jsonEntryFormat(container: string): EntryFormat {
  const serversOf = (doc: JsonObj): JsonObj => {
    const servers = doc[container];
    if (servers === undefined) return {};
    if (!isPlainObject(servers)) throw new UneditableConfigError();
    return servers;
  };
  /** A second entry of the same name would come to light here. */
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

/** Of the values an entry can hold, a JSON text is also the TOML one. Only tables differ. */
function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (!isPlainObject(value)) return JSON.stringify(value);
  return `{ ${Object.entries(value).map(([name, inner]) => `${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)} = ${tomlValue(inner)}`).join(", ")} }`;
}

/** Codex's own keys: a cold start on a busy PC and a long poll both fit into these times. */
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

/** `mcp_servers = { ... }` is complete as it stands: TOML allows no further table below it. */
function hasInlineServers(text: string): boolean {
  const { lines, rootEnd } = rootSourceLines(text);
  return lines.slice(0, rootEnd).some(line => line.structural && rootAssignmentKey(line.text) === "mcp_servers");
}

/** The edit must change this one table and nothing else, whatever form the rest of the file has. */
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
  /** Below the entry: empty for its own table, `["tools", "colab_run"]` for one that Codex added. */
  path: string[];
  /** Lines from the header to the last setting. What follows belongs to the next section. */
  start: number;
  end: number;
}

/** The tables of the entry in the order of the file. One written in another form has none, and is not edited. */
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

/** Write only the settings that change. Codex may have moved the environment into a table of its own. */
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
    // A value over several lines goes as a whole.
    if (line.structural) dropping = changed.has(rootAssignmentKey(line.text) ?? "");
    return !dropping;
  });
  const settings = [...changed].map(([key, value]): SourceLine => ({ text: `${key} = ${tomlValue(value)}`, eol, structural: true }));
  const header = kept.indexOf(lines[main.start]!) + 1;
  return sourceText([...kept.slice(0, header), ...settings, ...kept.slice(header)]);
}

/** The recorded form is the table's own text. Everything else in the file stays byte for byte. */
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
    // The empty lines between two tables of the entry came with them.
    const own = tables.map(({ start, end }, index) => ({ start: index > 0 && blank(tables[index - 1]!.end, start) ? tables[index - 1]!.end : start, end }));
    const after = sourceText(lines.filter((_line, at) => at >= first.start && !own.some(({ start, end }) => at >= start && at < end)));
    // The file may have other line breaks by now than when the entry was added.
    const breaks = (added.separator?.split("\n").length ?? 1) - 1;
    let before = (bom + sourceText(lines.slice(0, first.start))).replace(new RegExp(`(?:\\r?\\n){0,${breaks}}$`), "");
    // Something was added below the table since, so the line above it still needs an end.
    if (after !== "" && before !== "" && !before.endsWith("\n")) before += text.includes("\r\n") ? "\r\n" : "\n";
    const next = before + after;
    if (added.file && next.trim() === "") return null;
    assertOnlyEntryChanged(text, next, undefined);
    return next;
  },
};
