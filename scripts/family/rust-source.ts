/** A small reader for Rust sources: enough to find the files a crate reads and the visibility of a module. */
import { posix } from "node:path";
import { isWithin } from "./lock";

export interface Token { kind: "word" | "string" | "mark"; text: string }

/** Splits Rust text into words, string literals and single characters. Comments are left out. */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    const rest = source.slice(at, at + 2);
    const char = source[at]!;
    if (/\s/.test(char)) { at += 1; continue; }
    if (rest === "//") { const end = source.indexOf("\n", at); at = end < 0 ? source.length : end; continue; }
    if (rest === "/*") {
      let depth = 0;
      do {
        if (source.startsWith("/*", at)) { depth += 1; at += 2; }
        else if (source.startsWith("*/", at)) { depth -= 1; at += 2; }
        else at += 1;
      } while (depth > 0 && at < source.length);
      continue;
    }
    const raw = /^(?:b|c)?r(#*)"/.exec(source.slice(at, at + 260));
    if (raw) {
      const start = at + raw[0].length;
      const end = source.indexOf('"' + raw[1], start);
      tokens.push({ kind: "string", text: source.slice(start, end < 0 ? undefined : end) });
      at = end < 0 ? source.length : end + 1 + raw[1]!.length;
      continue;
    }
    const plain = /^[bc]?"/.exec(source.slice(at, at + 2));
    if (plain) {
      let end = at + plain[0].length;
      while (end < source.length && source[end] !== '"') end += source[end] === "\\" ? 2 : 1;
      tokens.push({ kind: "string", text: unescape(source.slice(at + plain[0].length, end)) });
      at = end + 1;
      continue;
    }
    if (char === "'") {
      const literal = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|[\s\S])|[^\\'])'/u.exec(source.slice(at, at + 16));
      if (literal) { at += literal[0].length; continue; }
      tokens.push({ kind: "mark", text: "'" });
      at += 1;
      continue;
    }
    const word = /^[\p{L}\p{N}_]+/u.exec(source.slice(at, at + 200));
    if (word) { tokens.push({ kind: "word", text: word[0] }); at += word[0].length; continue; }
    tokens.push({ kind: "mark", text: char });
    at += 1;
  }
  return tokens;
}

const unescape = (text: string): string => text.replace(/\\(\n\s*|u\{([0-9a-fA-F_]+)\}|x([0-9a-fA-F]{2})|[\s\S])/g, (_, all: string, unicode?: string, hex?: string) => {
  if (unicode ?? hex) return String.fromCodePoint(parseInt((unicode ?? hex)!.replaceAll("_", ""), 16));
  if (all.startsWith("\n")) return "";
  return ({ n: "\n", r: "\r", t: "\t", "0": "\0" } as Record<string, string>)[all] ?? all;
});

export interface References {
  /** Files and folders outside the crate that it needs, with the source file that names each. */
  required: { path: string; from: string }[];
  /** Source files that build a path outside the crate from parts this reader cannot see. */
  unclear: string[];
}

/**
 * The files outside a crate that its sources include or open.
 *
 * include_str!, include_bytes!, include! and #[path] name a file directly. At run time a path starts from
 * CARGO_MANIFEST_DIR, in concat!, format! or calls of join and parent. When such a path is a folder above the
 * crate, the rest of it can be anywhere, so each string literal of the crate that is the path of an existing
 * upstream file counts, and the source file is reported as unclear.
 */
export function outsideReferences(crate: string, sources: ReadonlyMap<string, string>, kind: (path: string) => "file" | "folder" | null): References {
  const required = new Map<string, string>();
  const unclear = new Set<string>();
  const literals: { text: string; from: string }[] = [];
  let searchLiterals = false;
  // target/ is Cargo's own output.
  const need = (path: string, from: string): void => { if (!isWithin(path, crate) && !isWithin(path, "target") && !required.has(path)) required.set(path, from); };
  for (const [file, source] of sources) {
    const tokens = tokenize(source);
    const here = posix.dirname(file);
    for (const path of pathTargets(file, tokens)) need(path, file);
    for (const [index, token] of tokens.entries()) {
      if (token.kind === "string") {
        literals.push({ text: token.text, from: file });
        if (token.text === "CARGO_MANIFEST_DIR") {
          searchLiterals = true;
          const { path, complete } = runtimePath(tokens, index, crate);
          if (isWithin(path, crate)) continue;
          if (path.startsWith("..")) need(path, file);
          else if (path === "." || isWithin(crate, path)) unclear.add(file);
          else { need(path, file); if (!complete) unclear.add(file); }
        }
        continue;
      }
      if (token.text === "join") literals.push({ text: joinedLiterals(tokens, index).path, from: file });
      if (token.kind !== "word" || !/^include(?:_str|_bytes)?$/.test(token.text) || tokens[index + 1]?.text !== "!") continue;
      const argument = argumentOf(tokens, index + 2);
      const name = evaluate(argument, crate);
      if (name === "generated") continue;
      if (name === null) { unclear.add(file); searchLiterals = true; }
      else need(posix.normalize(name.absolute ? name.path : posix.join(here, name.path)), file);
    }
  }
  // A build script starts in the crate folder, so "../x" needs no CARGO_MANIFEST_DIR.
  for (const { text, from } of literals) {
    if (!/^\.\.\/[\w@+./-]+$/.test(text)) continue;
    const at = posix.normalize(posix.join(crate, text)).replace(/\/$/, "");
    if (at.startsWith("..") || isWithin(crate, at)) continue;
    if (kind(at) === "file") need(at, from);
    else if (kind(at) === "folder" && !isWithin(at, crate)) unclear.add(from);
  }
  if (searchLiterals) {
    for (const { text, from } of literals) {
      const path = text.replace(/^\{[^{}]*\}/, "").replace(/^\/+/, "");
      if (!path.includes("/") || path.length > 300 || !/^[\w@+./-]+$/.test(path)) continue;
      for (const base of ["", crate, posix.dirname(from)]) {
        const at = posix.normalize(posix.join(base, path)).replace(/\/$/, "");
        if (at.startsWith("..") || !at.includes("/") || isWithin(at, crate) || isWithin(crate, at)) continue;
        // The name of a folder is an ordinary string more often than the name of a file is.
        if (kind(at) === "file") need(at, from);
        else if (kind(at) === "folder") unclear.add(from);
      }
    }
  }
  return { required: [...required].map(([path, from]) => ({ path, from })).sort((a, b) => a.path < b.path ? -1 : 1), unclear: [...unclear].sort() };
}

/** Calls that hand a path on as it is. */
const SAME_PATH = new Set(["unwrap", "expect", "canonicalize", "to_path_buf", "to_owned", "to_string", "into", "clone", "as_path", "as_ref", "display"]);

/** The literals of .join("a").join("b"), from the first join on. */
function joinedLiterals(tokens: readonly Token[], join: number): { path: string; end: number } {
  const parts: string[] = [];
  let at = join;
  while (tokens[at]?.text === "join" && tokens[at + 1]?.text === "(" && tokens[at + 2]?.kind === "string" && tokens[at + 3]?.text === ")") {
    parts.push(tokens[at + 2]!.text);
    at += 4;
    if (tokens[at]?.text === "." && tokens[at + 1]?.text === "join") at += 1;
    else break;
  }
  return { path: parts.join("/"), end: at };
}

/** What an expression that starts with env!("CARGO_MANIFEST_DIR") stands for, as far as it is literal. */
function runtimePath(tokens: readonly Token[], variable: number, crate: string): { path: string; complete: boolean } {
  let path = crate;
  let complete = true;
  let at = variable + 1;
  // env ! ( "CARGO_MANIFEST_DIR" ): what stands in front decides how the text goes on.
  const before = variable - 4;
  const text = (offset: number): string | undefined => tokens[before + offset]?.text;
  if (tokens[variable - 3]?.text === "env" && text(0) === "(" && text(-1) === "!" && text(-2) === "concat") {
    let tail = "";
    const parts = argumentOf(tokens, before);
    for (const part of parts.slice(5)) {
      if (part.kind === "string") tail += part.text;
      else if (part.text !== ",") { complete = false; break; }
    }
    path += complete ? tail : tail.slice(0, tail.lastIndexOf("/") + 1);
    at = skipGroup(tokens, before);
  } else if (tokens[variable - 3]?.text === "env" && text(0) === "," && tokens[before - 1]?.kind === "string" && text(-3) === "!" && text(-4) === "format") {
    const template = tokens[before - 1]!.text;
    const tail = /^\{[^{}]*\}(.*)$/s.exec(template)?.[1];
    if (tail === undefined) return { path: ".", complete: false };
    complete = !tail.includes("{");
    path += complete ? tail : tail.slice(0, tail.slice(0, tail.indexOf("{")).lastIndexOf("/") + 1);
    at = skipGroup(tokens, before - 2);
  }
  while (complete && at < tokens.length) {
    if (tokens[at]!.text === ")" || tokens[at]!.text === "?") { at += 1; continue; }
    if (tokens[at]!.text !== "." || tokens[at + 2]?.text !== "(") break;
    const method = tokens[at + 1]!.text;
    if (method === "join") {
      const joined = joinedLiterals(tokens, at + 1);
      if (joined.end === at + 1) { complete = false; break; }
      path += "/" + joined.path;
      at = joined.end;
    } else if (method === "parent") { path += "/.."; at = skipGroup(tokens, at + 2); }
    else if (SAME_PATH.has(method)) at = skipGroup(tokens, at + 2);
    else break;
  }
  return { path: posix.normalize(path).replace(/\/$/, ""), complete };
}

/** The position behind the bracket that closes the one at open. */
function skipGroup(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let at = open; at < tokens.length; at += 1) {
    if (tokens[at]!.kind !== "mark") continue;
    if ("([{".includes(tokens[at]!.text)) depth += 1;
    if (")]}".includes(tokens[at]!.text) && (depth -= 1) === 0) return at + 1;
  }
  return tokens.length;
}

function argumentOf(tokens: readonly Token[], open: number): Token[] {
  let depth = 0;
  for (let at = open; at < tokens.length; at += 1) {
    const token = tokens[at]!;
    if (token.kind !== "mark") continue;
    if ("([{".includes(token.text)) depth += 1;
    if (")]}".includes(token.text) && (depth -= 1) === 0) {
      const inner = tokens.slice(open + 1, at);
      return inner.at(-1)?.text === "," && inner.at(-1)?.kind === "mark" ? inner.slice(0, -1) : inner;
    }
  }
  return [];
}

/** The path an include argument stands for: a literal, or concat! of literals and CARGO_MANIFEST_DIR. */
function evaluate(argument: readonly Token[], crate: string): { path: string; absolute: boolean } | "generated" | null {
  const first = argument[0];
  if (argument.length === 1 && first?.kind === "string") return { path: first.text, absolute: false };
  if (argument.some(token => token.kind === "string" && token.text === "OUT_DIR")) return "generated";
  if (first?.text !== "concat" || argument[1]?.text !== "!") return null;
  let path = "";
  let absolute = false;
  const parts = argumentOf(argument, 2);
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at]!;
    if (part.kind === "string") path += part.text;
    else if (part.text === "env" && parts[at + 1]?.text === "!" && parts[at + 3]?.text === "CARGO_MANIFEST_DIR") { path += crate; absolute = true; at += 4; }
    else if (part.text !== ",") return null;
  }
  return { path, absolute };
}

/** How a crate root declares a module: the text in front of mod, or null when it does not declare it. */
export function moduleVisibility(root: string, name: string): string | null {
  const tokens = tokenize(root);
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.kind === "mark" && token.text === "{") depth += 1;
    if (token.kind === "mark" && token.text === "}") depth -= 1;
    if (depth || token.text !== "mod" || tokens[index + 1]?.text !== name) continue;
    if (tokens[index - 1]?.text === "pub") return "pub";
    return tokens[index - 1]?.text === ")" ? "pub(crate)" : "private";
  }
  return null;
}

/** Every name in the unrestricted pub use and pub type statements of a file. */
export function publicReexports(source: string): Set<string> {
  const tokens = tokenize(source);
  const found = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    if (token.text !== "pub" || !["use", "type"].includes(tokens[index + 1]?.text ?? "")) continue;
    for (let at = index + 2; at < tokens.length && tokens[at]!.text !== ";"; at += 1) if (tokens[at]!.kind === "word") found.add(tokens[at]!.text);
  }
  return found;
}

/** Whether a file is mod.rs or the root of a library, program, test, example or build script. */
const isRootFile = (file: string): boolean => /(?:^|\/)(?:mod|lib|main|build)\.rs$/.test(file) || /\/src\/bin\/[^/]+\.rs$/.test(file)
  || (/\/(?:tests|benches|examples)\/[^/]+\.rs$/.test(file) && !file.includes("/src/"));

/** Whether an attribute with a string at index belongs to an inline module: only attributes and pub may follow it. */
function onInlineModule(tokens: readonly Token[], index: number): boolean {
  let at = index + 1;
  while (tokens[at] && ")]".includes(tokens[at]!.text)) at += 1;
  while (tokens[at]?.text === "#" && tokens[at + 1]?.text === "[") at = skipGroup(tokens, at + 1);
  if (tokens[at]?.text === "pub") at = tokens[at + 1]?.text === "(" ? skipGroup(tokens, at + 1) : at + 1;
  return tokens[at]?.text === "mod" && tokens[at + 2]?.text === "{";
}

/**
 * The files that #[path = "..."] names, also inside cfg_attr. The path starts from the folder of the file. In
 * an inline module it starts from the folder of that module, which for x.rs is below x/. On an inline module
 * the attribute names that folder.
 */
function pathTargets(file: string, tokens: readonly Token[]): string[] {
  const found: string[] = [];
  /** The folder for each open brace. stem is the part that the first inline module of x.rs adds. */
  const open = [{ dir: posix.dirname(file), stem: isRootFile(file) ? "" : posix.basename(file, ".rs") }];
  let override: string | null = null;
  for (const [index, token] of tokens.entries()) {
    const { dir, stem } = open.at(-1)!;
    if (token.kind === "mark" && token.text === "{") {
      if (tokens[index - 2]?.text !== "mod") open.push({ dir, stem });
      else open.push({ dir: posix.join(dir, override ?? posix.join(stem, tokens[index - 1]!.text)), stem: "" });
      override = null;
    }
    if (token.kind === "mark" && token.text === "}" && open.length > 1) open.pop();
    if (token.kind !== "string" || tokens[index - 1]?.text !== "=" || tokens[index - 2]?.text !== "path" || !"[,(".includes(tokens[index - 3]?.text ?? " ")) continue;
    if (onInlineModule(tokens, index)) override = token.text;
    else found.push(posix.normalize(posix.join(dir, token.text)));
  }
  return found;
}
export const pathAttributes = (file: string, source: string): string[] => pathTargets(file, tokenize(source));
