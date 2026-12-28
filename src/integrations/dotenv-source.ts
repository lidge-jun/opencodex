/**
 * Read a `.env` file as the `dotenv` package does, and change single variables in it.
 *
 * The grammar is the one of its reader: Gemini CLI parses its file with `dotenv` (BSD-2-Clause, Scott Motte), whose
 * expression this repeats. A line it does not read as a variable means nothing to it, and is left alone here.
 *
 * One difference: white space before a name is only looked for on its own line. The result is the same, because a later line
 * begins a match of its own, and a long run of empty lines is not read again from each of them.
 */

const ENTRY = /^[^\S\r\n\u2028\u2029]*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/dgm;

interface DotenvEntry {
  key: string;
  value: string;
  /** The line it begins in, and the end of its value. A comment can follow on the same line. */
  start: number;
  end: number;
}

function entries(text: string): DotenvEntry[] {
  return [...text.matchAll(ENTRY)].map(match => {
    const key = match[1]!;
    const raw = match[2] ?? "";
    const [keyStart, keyEnd] = match.indices![1]!;
    const value = match.indices![2];
    const end = value ? value[0] + raw.trimEnd().length : keyEnd + text.slice(keyEnd).search(/[=:]/) + 1;
    // The indentation goes with the entry. A byte order mark belongs to the file.
    let start = keyStart;
    while (start > 0 && !/[\n\r\u2028\u2029]/.test(text[start - 1]!)) start -= 1;
    if (text[start] === "\uFEFF") start += 1;
    return { key, value: valueOf(raw.replace(/\r\n?/g, "\n")), start, end };
  });
}

function valueOf(raw: string): string {
  const trimmed = raw.trim();
  const value = trimmed.replace(/^(['"`])([\s\S]*)\1$/gm, "$2");
  return trimmed.startsWith('"') ? value.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : value;
}

/** The variables a reader gets. The last one of a repeated name counts. */
export function parseDotenv(text: string): Record<string, string> {
  return Object.fromEntries(entries(text).map(({ key, value }) => [key, value]));
}

/** One line for each variable. Null for a value that would need quoting, because no managed value does. */
export function renderDotenv(values: Record<string, unknown>, eol = "\n"): string | null {
  const lines = Object.entries(values).map(([key, value]) =>
    /^[\w.-]+$/.test(key) && typeof value === "string" && /^[^\s#'"`\\]+$/.test(value) ? `${key}=${value}${eol}` : null);
  return lines.includes(null) ? null : lines.join("");
}

/** Null when a managed name appears twice, because it cannot be told which of them is ours. */
export function patchDotenvSource(
  before: string,
  remove: readonly string[],
  upsert: Readonly<Record<string, unknown>>,
): string | null {
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const pending = new Map(Object.entries(upsert));
  const managed = new Set([...remove, ...pending.keys()]);
  const found = entries(before).filter(({ key }) => managed.has(key));
  if (new Set(found.map(({ key }) => key)).size !== found.length) return null;
  let text = before;
  for (const { key, start, end } of found.reverse()) {
    if (pending.has(key)) {
      const line = renderDotenv({ [key]: pending.get(key) }, "");
      if (line === null) return null;
      text = text.slice(0, start) + line + text.slice(end);
      pending.delete(key);
      continue;
    }
    // The rest of the line is a comment, or nothing and then its line break goes too.
    const rest = /^[^\S\n\r]*(\r\n|\n|\r)?/.exec(text.slice(end))!;
    text = text.slice(0, start) + text.slice(end + rest[0].length);
  }
  const added = renderDotenv(Object.fromEntries(pending), eol);
  if (added === null) return null;
  return text === "" || added === "" || /[\n\r]$/.test(text) ? text + added : text + eol + added;
}
