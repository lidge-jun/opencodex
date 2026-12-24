/**
 * Change one member of a JSON object inside the text of a file and leave every other character as
 * it is: layout, numbers no JavaScript value can hold, and members that stand there twice.
 *
 * The text has to be JSON that `JSON.parse` accepts, so the scan below checks nothing itself.
 */
interface Member { key: string; start: number; valueStart: number; end: number }

const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]]|[^\s,:"{}[\]]+/g;

function membersOf(text: string, open: number): { members: Member[]; close: number } {
  const scan = new RegExp(TOKEN);
  scan.lastIndex = open + 1;
  const next = () => {
    const [token] = scan.exec(text)!;
    return { token, start: scan.lastIndex - token.length, end: scan.lastIndex };
  };
  const members: Member[] = [];
  let key = next();
  for (; key.token !== "}"; key = next()) {
    const value = next();
    let { token, end } = value;
    for (let depth = 0; ; { token, end } = next()) {
      depth += token === "{" || token === "[" ? 1 : token === "}" || token === "]" ? -1 : 0;
      if (depth === 0) break;
    }
    members.push({ key: JSON.parse(key.token) as string, start: key.start, valueStart: value.start, end });
  }
  return { members, close: key.start };
}

/** Where the object stands that `path` leads to. Of two equal names the last one counts, as for `JSON.parse`. */
function objectAt(text: string, path: readonly string[]): number {
  let open = text.indexOf("{");
  for (const name of path) open = membersOf(text, open).members.findLast(member => member.key === name)!.valueStart;
  return open;
}

const lineIndent = (text: string, at: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))![0];

/** Adding the first member replaces the whitespace between the braces. */
export function emptyObjectWhitespace(text: string, path: readonly string[]): string {
  return /^\s*/.exec(text.slice(objectAt(text, path) + 1))![0];
}

/** Give member `name` of the object at `path` this value. A new one goes to the end, in the layout of its neighbours. */
export function setJsonMember(text: string, path: readonly string[], name: string, value: unknown): string {
  const open = objectAt(text, path);
  const { members, close } = membersOf(text, open);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // Indentation before the outer brace is a margin, not part of every nesting level.
  const margin = lineIndent(text, text.indexOf("{"));
  const first = /^([ \t]+)"/m.exec(text)?.[1];
  const unit = (first?.startsWith(margin) ? first.slice(margin.length) : first) || "  ";
  const render = (indent: string): string => JSON.stringify(value, null, unit).replaceAll("\n", eol + indent);
  const splice = (start: number, end: number, insert: string): string => text.slice(0, start) + insert + text.slice(end);

  const old = members.findLast(member => member.key === name);
  const last = members.at(-1);
  if (!last) {
    const indent = lineIndent(text, open);
    return splice(open + 1, close, `${eol}${indent}${unit}${JSON.stringify(name)}: ${render(indent + unit)}${eol}${indent}`);
  }
  // What stands between the member before and the last one: a line break with its indentation, or nothing much.
  const gap = text.slice(members.at(-2)?.end ?? open + 1, last.start).replace(/^\s*,/, "");
  const ownLines = gap.includes("\n");
  if (old) return splice(old.valueStart, old.end, ownLines ? render(lineIndent(text, old.start)) : JSON.stringify(value));
  const indent = lineIndent(text, last.start);
  return splice(last.end, last.end, ownLines ? `,${eol}${indent}${JSON.stringify(name)}: ${render(indent)}` : `,${gap}${JSON.stringify(name)}:${JSON.stringify(value)}`);
}

/** Take member `name` out of the object at `path`, together with the comma and the line that came with it. */
export function removeJsonMember(text: string, path: readonly string[], name: string, emptyWhitespace = ""): string {
  const open = objectAt(text, path);
  const { members, close } = membersOf(text, open);
  const at = members.findLastIndex(member => member.key === name);
  const [before, own, after] = [members[at - 1], members[at]!, members[at + 1]];
  if (before) return text.slice(0, before.end) + text.slice(own.end);
  return after ? text.slice(0, own.start) + text.slice(after.start) : text.slice(0, open + 1) + emptyWhitespace + text.slice(close);
}
