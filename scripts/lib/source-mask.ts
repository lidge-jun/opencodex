/**
 * A same-length view of a TypeScript source with comments and literal text blanked out.
 *
 * `check:arch` and `check:test-roster` read thousands of files in about a second, so they match
 * patterns instead of building syntax trees. Matching the masked text means a commented import or a
 * quoted `test("...")` never counts, and because offsets are unchanged the literal itself can still
 * be read from the original source. Quotes, backticks and code inside `${}` stay visible.
 */

const KEYWORD_BEFORE_REGEX =
  /(?:^|[^\w$.])(?:return|typeof|case|in|of|do|else|void|delete|await|yield|new|throw|instanceof)$/;

const blank = (text: string): string => text.includes("\n")
  ? text.split("\n").map(line => " ".repeat(line.length)).join("\n") : " ".repeat(text.length);

export const maskSource = (source: string): string => scan(source, true);

/** The source with comments blanked and every literal kept. */
export const stripComments = (source: string): string => scan(source, false);

function scan(source: string, hideLiterals: boolean): string {
  const out: string[] = [];
  /** End offset of each comment to its start, so a regex check can look past comments. */
  const comments = new Map<number, number>();
  /** One brace depth per open `${`. */
  const templates: number[] = [];
  const boundary = /["'`\/{}]/g;
  let at = 0;

  const copy = (end: number): void => { out.push(source.slice(at, end)); at = end; };
  const hide = (end: number): void => { out.push(blank(source.slice(at, end))); at = end; };
  const literalText = hideLiterals ? hide : copy;

  const template = (): void => {
    const stop = /[`\\]|\$\{/g;
    let from = at;
    for (;;) {
      stop.lastIndex = from;
      const hit = stop.exec(source);
      if (!hit) return literalText(source.length);
      if (hit[0] === "\\") { from = hit.index + 2; continue; }
      literalText(hit.index);
      copy(hit.index + hit[0].length);
      if (hit[0] === "${") templates.push(0);
      return;
    }
  };

  const startsRegex = (slash: number): boolean => {
    let i = slash;
    for (;;) {
      while (i > 0 && /\s/.test(source[i - 1]!)) i -= 1;
      const start = comments.get(i);
      if (start === undefined) break;
      i = start;
    }
    if (i === 0) return true;
    const previous = source[i - 1]!;
    if (/[\w$]/.test(previous)) return KEYWORD_BEFORE_REGEX.test(source.slice(Math.max(0, i - 12), i));
    return !/[)\]}"'`<]/.test(previous);
  };

  while (at < source.length) {
    boundary.lastIndex = at;
    const hit = boundary.exec(source);
    if (!hit) { copy(source.length); break; }
    const char = hit[0];
    copy(hit.index);
    if (char === "{" || char === "}") {
      copy(at + 1);
      if (templates.length === 0) continue;
      const top = templates.length - 1;
      if (char === "{") templates[top]! += 1;
      else if (templates[top]! > 0) templates[top]! -= 1;
      else { templates.pop(); template(); }
    } else if (char === "`") {
      copy(at + 1);
      template();
    } else if (char !== "/") {
      // An unterminated quote ends with its line, which is what an apostrophe in JSX text needs.
      const literal = char === '"' ? /(?:[^"\\\n]|\\[\s\S])*/y : /(?:[^'\\\n]|\\[\s\S])*/y;
      copy(at + 1);
      literal.lastIndex = at;
      literalText(at + (literal.exec(source)?.[0].length ?? 0));
      if (source[at] === char) copy(at + 1);
    } else if (source[at + 1] === "/") {
      const start = at;
      const end = source.indexOf("\n", at);
      hide(end === -1 ? source.length : end);
      comments.set(at, start);
    } else if (source[at + 1] === "*") {
      const start = at;
      const end = source.indexOf("*/", at + 2);
      hide(end === -1 ? source.length : end + 2);
      comments.set(at, start);
    } else {
      const literal = /\/(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
      literal.lastIndex = at;
      const found = startsRegex(at) ? literal.exec(source) : null;
      if (found) literalText(at + found[0].length);
      else copy(at + 1);
    }
  }
  return out.join("");
}

/** Offset of the bracket that closes the one at `open`, or the end of the text when it never closes. */
export function closingBracket(masked: string, open: number): number {
  const bracket = /[()[\]{}]/g;
  bracket.lastIndex = open;
  let depth = 0;
  for (let hit = bracket.exec(masked); hit; hit = bracket.exec(masked)) {
    depth += "([{".includes(hit[0]) ? 1 : -1;
    if (depth === 0) return hit.index;
  }
  return masked.length;
}

/** Offset of the bracket that opens the one closing at `close`. */
export function openingBracket(masked: string, close: number): number {
  let depth = 0;
  for (let at = close; at >= 0; at -= 1) {
    if (")]}".includes(masked[at]!)) depth += 1;
    else if ("([{".includes(masked[at]!) && (depth -= 1) === 0) return at;
  }
  return 0;
}

/** Ranges of the comma-separated items between the bracket at `open` and its closing bracket. */
export function bracketItems(masked: string, open: number): { start: number; end: number }[] {
  const items: { start: number; end: number }[] = [];
  const separator = /[()[\]{},]/g;
  separator.lastIndex = open + 1;
  let depth = 0;
  let start = open + 1;
  const push = (end: number): void => {
    if (masked.slice(start, end).trim() !== "") items.push({ start, end });
    start = end + 1;
  };
  for (let hit = separator.exec(masked); hit; hit = separator.exec(masked)) {
    if (hit[0] === ",") { if (depth === 0) push(hit.index); continue; }
    if ("([{".includes(hit[0])) { depth += 1; continue; }
    if (depth === 0) { push(hit.index); return items; }
    depth -= 1;
  }
  push(masked.length);
  return items;
}
