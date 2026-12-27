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
  /** Paths outside the crate that it needs, with the file that names each. */
  required: { path: string; from: string }[];
  /** Includes whose file name is put together elsewhere. */
  unclear: string[];
}

/**
 * The files outside a crate that its sources include or open.
 *
 * include_str!, include_bytes!, include! and #[path] name a file directly. A test that starts from
 * CARGO_MANIFEST_DIR joins strings at run time, so in such a crate each string literal that is the path of
 * an existing upstream file counts.
 */
export function outsideReferences(crate: string, sources: ReadonlyMap<string, string>, exists: (path: string) => boolean): References {
  const required = new Map<string, string>();
  const unclear = new Set<string>();
  const literals: { text: string; from: string }[] = [];
  let usesManifestDir = false;
  const need = (path: string, from: string): void => { if (!isWithin(path, crate) && !required.has(path)) required.set(path, from); };
  for (const [file, source] of sources) {
    const tokens = tokenize(source);
    const here = posix.dirname(file);
    for (const [index, token] of tokens.entries()) {
      if (token.kind === "string") {
        if (token.text === "CARGO_MANIFEST_DIR") usesManifestDir = true;
        literals.push({ text: token.text, from: file });
        if (tokens[index - 1]?.text === "=" && tokens[index - 2]?.text === "path" && tokens[index - 3]?.text === "[") {
          need(posix.normalize(posix.join(here, token.text)), file);
        }
      }
      if (token.kind !== "word" || !/^include(?:_str|_bytes)?$/.test(token.text) || tokens[index + 1]?.text !== "!") continue;
      const argument = argumentOf(tokens, index + 2);
      const name = evaluate(argument, crate);
      if (name === "generated") continue;
      if (name === null) {
        unclear.add(file);
        for (const part of argument) if (part.kind === "string") literals.push({ text: part.text, from: file });
      } else need(posix.normalize(name.absolute ? name.path : posix.join(here, name.path)), file);
    }
  }
  if (usesManifestDir || unclear.size) {
    for (const { text, from } of literals) {
      if (!text.includes("/") || text.length > 300 || !/^[\w@+./-]+$/.test(text) || text.startsWith("/")) continue;
      for (const base of ["", crate, posix.dirname(from)]) {
        const path = posix.normalize(posix.join(base, text)).replace(/\/$/, "");
        if (!path.startsWith("..") && path.includes("/") && !isWithin(crate, path) && exists(path)) need(path, from);
      }
    }
  }
  return { required: [...required].map(([path, from]) => ({ path, from })).sort((a, b) => a.path < b.path ? -1 : 1), unclear: [...unclear].sort() };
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

/** Every name in the unrestricted pub use statements of a file. */
export function publicReexports(source: string): Set<string> {
  const tokens = tokenize(source);
  const found = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    if (token.text !== "pub" || tokens[index + 1]?.text !== "use") continue;
    for (let at = index + 2; at < tokens.length && tokens[at]!.text !== ";"; at += 1) if (tokens[at]!.kind === "word") found.add(tokens[at]!.text);
  }
  return found;
}
