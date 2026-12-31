/**
 * Change single members of a JSON, JSONC or JSON5 document without rendering the rest of it again.
 *
 * A person's comments, key order, indentation, quotes and trailing commas are theirs. Only the text of the managed
 * members is replaced, added or removed, together with the comma that belongs to it.
 *
 * The scanner reads JSON5, and the other two formats are subsets of it. It never decides what a document means: the
 * caller has parsed the text already, and parses the result again to compare it with what it wanted
 * (source-patch.ts). A layout this cannot edit is null, which the caller reports as a refusal.
 */
import { MAX_JSON_NESTING, serializeDocument } from "./serialize";

interface Span { start: number; end: number }
interface JsonMember {
  key: string;
  keyStart: number;
  colon: number;
  value: JsonNode;
  /** Position of the comma after the value, when there is one. */
  comma: number | null;
}
interface JsonNode extends Span {
  /** Null for anything but an object. */
  members: JsonMember[] | null;
}
interface JsonSource { text: string; root: JsonNode; comments: Span[] }

/** The document cannot be edited in place. */
class UnsupportedLayoutError extends Error {}

const NEWLINE = /[\n\r\u2028\u2029]/;
const isSpace = (character: string | undefined): boolean => character !== undefined && /\s/.test(character);
const isInlineSpace = (character: string | undefined): boolean => isSpace(character) && !NEWLINE.test(character!);

function scan(text: string): JsonSource {
  const comments: Span[] = [];
  let position = 0;
  const unsupported = (): never => { throw new UnsupportedLayoutError(); };
  const skipTrivia = (): void => {
    for (;;) {
      while (isSpace(text[position])) position += 1;
      if (text[position] !== "/") return;
      const start = position;
      if (text[position + 1] === "/") {
        while (position < text.length && !NEWLINE.test(text[position]!)) position += 1;
      } else if (text[position + 1] === "*") {
        const close = text.indexOf("*/", position + 2);
        if (close === -1) unsupported();
        position = close + 2;
      } else unsupported();
      comments.push({ start, end: position });
    }
  };
  const skipString = (): void => {
    const quote = text[position];
    position += 1;
    while (text[position] !== quote) {
      if (position >= text.length) unsupported();
      position += text[position] === "\\" ? 2 : 1;
    }
    position += 1;
  };
  const readKey = (): string => {
    const start = position;
    if (text[position] === '"' || text[position] === "'") {
      skipString();
      return Bun.JSON5.parse(text.slice(start, position)) as string;
    }
    while (position < text.length && !isSpace(text[position]) && !":/{}[],".includes(text[position]!)) position += 1;
    const raw = text.slice(start, position);
    if (raw === "") unsupported();
    return raw.includes("\\") ? Object.keys(Bun.JSON5.parse(`{${raw}:0}`) as object)[0]! : raw;
  };
  const readValue = (depth: number): JsonNode => {
    if (depth > MAX_JSON_NESTING) unsupported();
    const start = position;
    const open = text[position];
    if (open === "{" || open === "[") {
      const close = open === "{" ? "}" : "]";
      const members: JsonMember[] = [];
      position += 1;
      skipTrivia();
      while (text[position] !== close) {
        if (position >= text.length) unsupported();
        const keyStart = position;
        let key = "";
        let colon = position;
        if (open === "{") {
          key = readKey();
          skipTrivia();
          if (text[position] !== ":") unsupported();
          colon = position;
          position += 1;
          skipTrivia();
        }
        const value = readValue(depth + 1);
        skipTrivia();
        let comma: number | null = null;
        if (text[position] === ",") {
          comma = position;
          position += 1;
          skipTrivia();
        } else if (text[position] !== close) unsupported();
        if (open === "{") members.push({ key, keyStart, colon, value, comma });
      }
      position += 1;
      return { start, end: position, members: open === "{" ? members : null };
    }
    if (open === '"' || open === "'") skipString();
    else while (position < text.length && !isSpace(text[position]) && !",]}/".includes(text[position]!)) position += 1;
    if (position === start) unsupported();
    return { start, end: position, members: null };
  };
  skipTrivia();
  const root = readValue(0);
  skipTrivia();
  if (position !== text.length || root.members === null) unsupported();
  return { text, root, comments };
}

/** The object at a path, or undefined when a member on the way is missing. */
function objectAt(source: JsonSource, path: readonly string[]): JsonNode & { members: JsonMember[] } | undefined {
  let node = source.root;
  for (const key of path) {
    const member = memberOf(node, key);
    if (member === undefined) return undefined;
    node = member.value;
  }
  if (node.members === null) throw new UnsupportedLayoutError();
  return node as JsonNode & { members: JsonMember[] };
}

function memberOf(node: JsonNode, key: string): JsonMember | undefined {
  if (node.members === null) throw new UnsupportedLayoutError();
  const found = node.members.filter(member => member.key === key);
  // The parser keeps the last one. Which of them is ours cannot be told.
  if (found.length > 1) throw new UnsupportedLayoutError();
  return found[0];
}

const commentsIn = (source: JsonSource, { start, end }: Span): boolean =>
  source.comments.some(comment => comment.start >= start && comment.end <= end);

function cut(text: string, spans: readonly Span[]): string {
  return [...spans].sort((left, right) => right.start - left.start)
    .reduce((rest, { start, end }) => rest.slice(0, start) + rest.slice(end), text);
}

/** Where the text before "position" ends once white space is left out. */
function endOfPrevious(text: string, position: number): number {
  while (position > 0 && isSpace(text[position - 1])) position -= 1;
  return position;
}

function precedingLineComment({ text, comments }: JsonSource, position: number): Span | undefined {
  return comments.find(({ start, end }) => start < position && position <= end && text.startsWith("//", start));
}

/** The white space a line begins with, when nothing else stands before "position" on it. Null otherwise. */
function ownLineIndent(text: string, position: number): string | null {
  let start = position;
  while (start > 0 && isInlineSpace(text[start - 1])) start -= 1;
  return start > 0 && NEWLINE.test(text[start - 1]!) ? text.slice(start, position) : null;
}

function lineIndent(text: string, position: number): string {
  let start = position;
  while (start > 0 && !NEWLINE.test(text[start - 1]!)) start -= 1;
  // It counts as white space, and belongs in front of the document only.
  if (start === 0 && text[0] === "\uFEFF") start = 1;
  let end = start;
  while (isInlineSpace(text[end])) end += 1;
  return text.slice(start, end);
}

/**
 * What {@link putMember} added to an empty object, and nothing else. Into one without any white space it put the member on a
 * line of its own, so one line break goes on each side. Into any other it put the member right behind the brace.
 */
function removeOnlyMember(text: string, container: JsonNode, member: JsonMember): string {
  const before = text.slice(container.start + 1, member.keyStart);
  let after = text.slice(member.comma === null ? member.value.end : member.comma + 1, container.end - 1);
  if (before !== "") after = after.replace(/^[^\S\n\r\u2028\u2029]*(?:\r\n|[\n\r\u2028\u2029])?[^\S\n\r\u2028\u2029]*/, "");
  return text.slice(0, container.start + 1)
    + before.replace(/(?:\r\n|[\n\r\u2028\u2029])?[^\S\n\r\u2028\u2029]*$/, "") + after + text.slice(container.end - 1);
}

function removeMember(source: JsonSource, path: readonly string[]): string {
  const { text } = source;
  const container = objectAt(source, path.slice(0, -1));
  const member = container && memberOf(container, path[path.length - 1]!);
  if (!container || !member) return text;
  // The managed values hold no comment of ours, so this one is a person's. Leaving it behind alone would say nothing.
  if (commentsIn(source, { start: member.keyStart, end: member.value.end })) throw new UnsupportedLayoutError();
  if (container.members.length === 1 && !commentsIn(source, container)) return removeOnlyMember(text, container, member);
  const index = container.members.indexOf(member);
  const previous = container.members[index - 1];
  const spans: Span[] = [];
  let end = member.value.end;
  if (member.comma !== null) {
    if (endOfPrevious(text, member.comma) === end) end = member.comma + 1;
    else spans.push({ start: member.comma, end: member.comma + 1 });
  } else if (previous && previous.comma !== null) {
    spans.push({ start: previous.comma, end: previous.comma + 1 });
  }
  let after = end;
  while (isInlineSpace(text[after])) after += 1;
  const before = endOfPrevious(text, member.keyStart);
  const endsLine = NEWLINE.test(text[after] ?? "");
  const isLast = index === container.members.length - 1;
  // Whatever moves up behind a line comment would become part of it.
  if (isLast && after === container.end - 1 && !precedingLineComment(source, before)) {
    spans.push({ start: before, end });
  } else if (ownLineIndent(text, member.keyStart) !== null) {
    if (endsLine) {
      // The line goes, with the line break before it. Empty lines above it stay, and so does white space behind the member:
      // it stood behind the line above before the member was added (putMember).
      let start = member.keyStart;
      while (!NEWLINE.test(text[start - 1]!)) start -= 1;
      start -= text.slice(start - 2, start) === "\r\n" ? 2 : 1;
      spans.push({ start, end });
    } else spans.push({ start: member.keyStart, end: after });
  } else if (endsLine || isLast) {
    spans.push({ start: before, end });
  } else spans.push({ start: member.keyStart, end: after });
  return cut(text, spans);
}

/** One step of indentation as this document uses it. */
function indentUnit({ text, root }: JsonSource): string {
  const first = root.members![0];
  const indent = first && ownLineIndent(text, first.keyStart);
  return indent ? indent : "  ";
}

function render(value: unknown, indent: string, unit: string, eol: string): string {
  // Refuses what JSON would silently change. Its two spaces are replaced with the steps of this document.
  const lines = serializeDocument(value, "json").trimEnd().split("\n");
  return lines.map((line, index) => {
    const depth = /^ */.exec(line)![0].length / 2;
    return index === 0 ? line : indent + unit.repeat(depth) + line.trimStart();
  }).join(eol);
}

function compact(value: unknown): string {
  serializeDocument(value, "json");
  return JSON.stringify(value);
}

function putMember(source: JsonSource, path: readonly string[], value: unknown): string {
  const { text, root } = source;
  // The deepest object there is. What is missing below it is added as one member.
  let depth = path.length - 1;
  let container = objectAt(source, path.slice(0, depth));
  while (container === undefined) container = objectAt(source, path.slice(0, depth -= 1));
  const key = path[depth]!;
  const nested = path.slice(depth + 1).reduceRight<unknown>((inner, name) => ({ [name]: inner }), value);
  const eol = /\r\n|[\r\n]/.exec(text)?.[0] ?? "\n";
  const unit = indentUnit(source);
  const oneLine = !NEWLINE.test(text.slice(container.start, container.end));
  const existing = memberOf(container, key);
  if (existing) {
    const { start, end } = existing.value;
    if (commentsIn(source, existing.value)) throw new UnsupportedLayoutError();
    const rendered = oneLine && existing.value.members !== null ? compact(nested) : render(nested, lineIndent(text, existing.keyStart), unit, eol);
    return text.slice(0, start) + rendered + text.slice(end);
  }
  const name = JSON.stringify(key);
  const last = container.members[container.members.length - 1];
  const tail = endOfPrevious(text, container.end - 1);
  const contentEnd = precedingLineComment(source, tail)?.end ?? tail;
  if (last === undefined) {
    const outer = lineIndent(text, container.start);
    const lead = `${eol}${outer}${unit}${name}: ${render(nested, outer + unit, unit, eol)}`;
    if (commentsIn(source, container)) {
      // On the comment's own line, so that taking the member out again leaves the line as it was.
      if (oneLine) return `${text.slice(0, contentEnd)} ${name}: ${compact(nested)}${text.slice(contentEnd)}`;
      return text.slice(0, contentEnd) + lead + text.slice(contentEnd);
    }
    const minified = root.members!.length > 0 && !NEWLINE.test(text.trim());
    const inside = text.slice(container.start + 1, container.end - 1);
    const member = minified ? `${name}:${compact(nested)}` : inside === "" ? `${lead}${eol}${outer}`
      // White space somebody left in it stays as it is, behind the member (removeOnlyMember).
      : `${name}: ${render(nested, outer, unit, eol)}`;
    return text.slice(0, container.start + 1) + member + inside + text.slice(container.end - 1);
  }
  const space = isSpace(text[last.colon + 1]) ? " " : "";
  const indent = ownLineIndent(text, last.keyStart) ?? lineIndent(text, container.start) + unit;
  const added = (oneLine ? `${space}${name}:${space}${compact(nested)}` : `${eol}${indent}${name}: ${render(nested, indent, unit, eol)}`)
    + (last.comma === null ? "" : ",");
  // The comma goes to the value it follows, so a comment behind that value stays where it is.
  return text.slice(0, last.value.end) + (last.comma === null ? "," : "") + text.slice(last.value.end, contentEnd)
    + added + text.slice(contentEnd);
}

interface JsonSourcePatch {
  text: string;
  /** Objects the merge would have removed. A comment in them keeps them, empty. */
  retained: string[][];
}

/**
 * Remove and set members. "isKept" tells whether the wanted document still has an object that became empty.
 */
export function patchJsonMembers(
  before: string,
  remove: readonly (readonly string[])[],
  upsert: readonly { path: readonly string[]; value: unknown }[],
  isKept: (path: readonly string[]) => boolean,
): JsonSourcePatch | null {
  const replaced = new Set(upsert.map(({ path }) => path.join("\u0000")));
  const retained: string[][] = [];
  try {
    let text = before;
    for (const path of remove) {
      // Replaced below, where it stands.
      if (replaced.has(path.join("\u0000"))) continue;
      text = removeMember(scan(text), path);
      for (let depth = path.length - 1; depth > 0; depth -= 1) {
        const parent = path.slice(0, depth);
        const source = scan(text);
        const node = objectAt(source, parent);
        if (node === undefined) continue;
        if (node.members.length > 0 || isKept(parent)) break;
        if (commentsIn(source, node)) { retained.push(parent); break; }
        text = removeMember(source, parent);
      }
    }
    for (const { path, value } of upsert) text = putMember(scan(text), path, value);
    return { text, retained };
  } catch (error) {
    if (error instanceof UnsupportedLayoutError || error instanceof SyntaxError) return null;
    throw error;
  }
}
