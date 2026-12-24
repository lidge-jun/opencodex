/**
 * How the Google Colab server's entry is found, added and removed in the two kinds of client
 * configuration: a JSON object of MCP servers, and Codex's `config.toml`.
 *
 * Pure text in, text out. An entry is identified by the exact text OpenCodex wrote for it, so an
 * entry of the same name that a user made or changed is never mistaken for one of ours.
 */
import { isDeepStrictEqual } from "node:util";
import { rootAssignmentKey, rootSourceLines } from "../codex/toml-source-lines";
import { isPlainObject, type JsonObj, type McpServerCommand } from "../integrations/mcp-client-config";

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
  /** One of the texts OpenCodex recorded writing. */
  | { state: "ours"; entry: string }
  /** The same name, but not a recorded text. `same` says that it does what ours would do. */
  | { state: "foreign"; same: boolean };

/** What OpenCodex had to add around the entry, so that removing it leaves the file as it was. */
export interface AddedAround {
  /** The file itself was created for the entry. */
  file?: true;
  /** The JSON object that holds the servers was created for the entry. */
  container?: true;
  /** Line breaks written before the TOML table. */
  separator?: string;
}

/** `text` is null while the file does not exist. */
export interface EntryFormat {
  find(text: string | null, written: readonly string[], desired: string): FoundEntry;
  put(text: string | null, desired: string, previous: string | null): { text: string; added: AddedAround };
  /** Null means that the file has no reason to exist any more. */
  remove(text: string, entry: string, added: AddedAround): string | null;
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

/** Keep the indentation, the line breaks and the last line break the user's file has. */
function renderJsonLike(original: string | null, doc: JsonObj): string {
  const indent = /^([ \t]+)"/m.exec(original ?? "")?.[1] ?? "  ";
  const text = `${JSON.stringify(doc, null, indent)}${original === null || /\n\s*$/.test(original) || original.trim() === "" ? "\n" : ""}`;
  return original?.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
}

/** The recorded form of a JSON entry is its compact text, so formatting alone never counts as a change. */
export function jsonEntryFormat(container: string): EntryFormat {
  const serversOf = (doc: JsonObj): JsonObj => {
    const servers = doc[container];
    if (servers === undefined) return {};
    if (!isPlainObject(servers)) throw new UneditableConfigError();
    return servers;
  };
  return {
    find(text, written, desired) {
      const servers = serversOf(parseJsonConfig(text));
      if (!Object.hasOwn(servers, COLAB_MCP_SERVER_NAME)) return { state: "absent" };
      const current = JSON.stringify(servers[COLAB_MCP_SERVER_NAME]);
      return written.includes(current) ? { state: "ours", entry: current } : { state: "foreign", same: current === desired };
    },
    put(text, desired) {
      const doc = parseJsonConfig(text);
      const servers = { ...serversOf(doc), [COLAB_MCP_SERVER_NAME]: JSON.parse(desired) as unknown };
      return {
        text: renderJsonLike(text, { ...doc, [container]: servers }),
        added: { ...(text === null ? { file: true as const } : {}), ...(doc[container] === undefined ? { container: true as const } : {}) },
      };
    },
    remove(text, _entry, added) {
      const doc = parseJsonConfig(text);
      const { [COLAB_MCP_SERVER_NAME]: _removed, ...servers } = serversOf(doc);
      const { [container]: _servers, ...rest } = doc;
      const dropContainer = added.container === true && Object.keys(servers).length === 0;
      const next = dropContainer ? rest : { ...doc, [container]: servers };
      return added.file && Object.keys(next).length === 0 ? null : renderJsonLike(text, next);
    },
  };
}

/** Codex's own keys: a cold start on a busy PC and a long poll both fit into these times. */
export function codexEntryText({ command, args, env }: McpServerCommand): string {
  // A JSON string of these values is also a TOML basic string.
  const text = (value: string): string => JSON.stringify(value);
  return [
    `[mcp_servers.${COLAB_MCP_SERVER_NAME}]`,
    `command = ${text(command)}`,
    `args = [${args.map(text).join(", ")}]`,
    `env = { ${Object.entries(env).map(([name, value]) => `${name} = ${text(value)}`).join(", ")} }`,
    "startup_timeout_sec = 60",
    "tool_timeout_sec = 900",
    "",
  ].join("\n");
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

const withEol = (text: string, eol: string): string => eol === "\n" ? text : text.replaceAll("\n", eol);

/** Where a recorded table stands, with either kind of line break. A second copy counts as changed. */
function locateTable(text: string, entry: string): { start: number; end: number } | null {
  for (const form of [entry, withEol(entry, "\r\n")]) {
    const start = text.indexOf(form);
    if (start !== -1 && text.indexOf(form, start + 1) === -1) return { start, end: start + form.length };
  }
  return null;
}

/** The recorded form is the table's own text. Everything else in the file stays byte for byte. */
export const codexEntryFormat: EntryFormat = {
  find(text, written, desired) {
    const { servers } = parseTomlConfig(text ?? "");
    if (!Object.hasOwn(servers, COLAB_MCP_SERVER_NAME)) return { state: "absent" };
    const present = servers[COLAB_MCP_SERVER_NAME];
    const valueOf = (entry: string): unknown => parseTomlConfig(entry).servers[COLAB_MCP_SERVER_NAME];
    // Both: the text alone could sit in a multiline string, the value alone could be the user's.
    const entry = written.find(candidate => locateTable(text ?? "", candidate) && isDeepStrictEqual(present, valueOf(candidate)));
    return entry !== undefined ? { state: "ours", entry } : { state: "foreign", same: isDeepStrictEqual(present, valueOf(desired)) };
  },
  put(text, desired, previous) {
    const before = text ?? "";
    if (hasInlineServers(before)) throw new UneditableConfigError();
    const eol = before.includes("\r\n") ? "\r\n" : "\n";
    const table = withEol(desired, eol);
    const at = previous === null ? null : locateTable(before, previous);
    const separator = before.trim() === "" ? "" : /\n$/.test(before) ? eol : eol + eol;
    const next = at ? before.slice(0, at.start) + table + before.slice(at.end) : before + separator + table;
    assertOnlyEntryChanged(before, next, parseTomlConfig(desired).servers[COLAB_MCP_SERVER_NAME] as JsonObj);
    return { text: next, added: { ...(text === null ? { file: true as const } : {}), ...(separator ? { separator } : {}) } };
  },
  remove(text, entry, added) {
    const at = locateTable(text, entry);
    if (!at) throw new UneditableConfigError();
    const after = text.slice(at.end);
    let before = text.slice(0, at.start);
    if (added.separator && before.endsWith(added.separator)) before = before.slice(0, -added.separator.length);
    // Something was added below the table since, so the line above it still needs an end.
    if (after !== "" && before !== "" && !before.endsWith("\n")) before += text.includes("\r\n") ? "\r\n" : "\n";
    const next = before + after;
    if (added.file && next.trim() === "") return null;
    assertOnlyEntryChanged(text, next, undefined);
    return next;
  },
};
