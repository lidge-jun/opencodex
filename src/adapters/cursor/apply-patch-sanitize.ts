export const PATCH_BEGIN = "*** Begin Patch";
export const PATCH_END = "*** End Patch";

const GIT_HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)?(?: @@.*)?$/;
const MARKDOWN_FENCE = /^```[\w+-]*\s*$/;
const GIT_NO_NEWLINE = /^\\ No newline at end of file\s*$/;
const GIT_META_PREFIX = /^(diff --git |index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to )/;
const GIT_FILE_HEADER = /^(---|\+\+\+) (?:\/dev\/null|"[ab]\/|[ab]\/)/;

/** Split a replacement into patch lines, ignoring one trailing newline (line-based patch semantics). */
export function patchLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Grammar-only path cleanup: trim, POSIX slashes, drop a leading `./`. */
export function normalizePatchPath(path: string): string {
  let next = path.trim().replace(/\\/g, "/");
  while (next.startsWith("./")) next = next.slice(2);
  return next;
}

function isCodexFileOpLine(line: string): boolean {
  return line.startsWith("*** Update File:")
    || line.startsWith("*** Add File:")
    || line.startsWith("*** Delete File:");
}

function canonicalizeCodexLine(line: string): string {
  const trimmed = line.replace(/^\uFEFF/, "");
  const lower = trimmed.toLowerCase();
  if (lower === "*** begin patch" || lower.startsWith("*** begin patch ")) return PATCH_BEGIN;
  if (lower === "*** end patch" || lower.startsWith("*** end patch ")) return PATCH_END;
  const colonOps = [
    ["*** update file:", "*** Update File:"],
    ["*** add file:", "*** Add File:"],
    ["*** delete file:", "*** Delete File:"],
    ["*** move to:", "*** Move to:"],
  ] as const;
  for (const [needle, canon] of colonOps) {
    if (lower.startsWith(needle)) return `${canon}${trimmed.slice(needle.length)}`;
  }
  const spaceOps = [
    ["*** update file ", "*** Update File: "],
    ["*** add file ", "*** Add File: "],
    ["*** delete file ", "*** Delete File: "],
  ] as const;
  for (const [needle, canon] of spaceOps) {
    if (lower.startsWith(needle)) return `${canon}${trimmed.slice(needle.length)}`;
  }
  return trimmed;
}

function isGitPreambleLine(line: string): boolean {
  return line === "---"
    || GIT_NO_NEWLINE.test(line)
    || GIT_META_PREFIX.test(line)
    || GIT_FILE_HEADER.test(line);
}

/** Marks hunk edits. There `+++ b/x` adds a line, and `--- a/x` opens a file only before `+++ b/x` or right before `@@`. */
function markHunkEdits(lines: readonly string[]): boolean[] {
  let file = "";
  let inHunk = false;
  const isAdd = () => file.startsWith("*** Add File:");
  const repeatsName = (line: string) => {
    if (isDevNull(line)) return line.startsWith("-") && isAdd();
    const path = parseGitSidePath(line, "a") ?? parseGitSidePath(line, "b");
    return path !== undefined && path === namedPath(file);
  };
  const following = (index: number) => {
    let next = index + 1;
    while (lines[next] === "" || GIT_META_PREFIX.test(lines[next] ?? "")) next += 1;
    return lines[next] ?? PATCH_END;
  };
  const isHeader = (line: string, index: number) => {
    if (!GIT_FILE_HEADER.test(line)) return false;
    const beforeHunk = lines[index + 1]?.startsWith("@@") === true;
    if (line.startsWith("+")) {
      const expected = file === "" || repeatsName(line);
      return inHunk ? expected && beforeHunk : expected || beforeHunk || !isAdd();
    }
    const next = following(index);
    if (beforeHunk || (next.startsWith("+") && GIT_FILE_HEADER.test(next))) return true;
    return !inHunk && (!isAdd() || repeatsName(line));
  };
  const isSeparator = (index: number) => {
    const next = following(index);
    if (next.startsWith("@@") || (GIT_FILE_HEADER.test(next) && next.startsWith("-"))) return true;
    if (isCodexFileOpLine(next) || repeatsName(next)) return true;
    return lines[index - 1]?.startsWith("+") && (next === PATCH_END || isFenceLine(next));
  };
  return lines.map((line, index) => {
    if (line === PATCH_BEGIN || line === PATCH_END || isFenceLine(line)) {
      file = "";
      inHunk = false;
    } else if (isCodexFileOpLine(line) || line.startsWith("diff --git ") || isHeader(line, index)) {
      if (!repeatsName(line)) file = line;
      inHunk = false;
    } else if (line.startsWith("@@")) {
      inHunk = true;
    } else if (isAdd() && line === "---" && isSeparator(index)) {
      return false;
    } else if ((file !== "" || inHunk) && /^[-+ ]/.test(line)) {
      inHunk = true;
      return true;
    }
    return false;
  });
}

function withoutGitPreamble(lines: readonly string[]): string[] {
  const edits = markHunkEdits(lines);
  return lines.filter((line, index) => edits[index] || !isGitPreambleLine(line));
}

function unquoteGitPath(path: string): string {
  const trimmed = path.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return normalizePatchPath(trimmed.slice(1, -1));
  }
  return normalizePatchPath(trimmed);
}

function parseDiffGitPaths(line: string): { a: string; b: string } | undefined {
  const quoted = /^diff --git "a\/(.+)" "b\/(.+)"$/.exec(line);
  if (quoted) return { a: unquoteGitPath(quoted[1]), b: unquoteGitPath(quoted[2]) };
  const plain = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
  if (plain) return { a: unquoteGitPath(plain[1]), b: unquoteGitPath(plain[2]) };
  return undefined;
}

function parseGitSidePath(line: string, side: "a" | "b"): string | undefined {
  const quoted = new RegExp(`^(?:---|[+][+][+]) "${side}\\/(.+)"$`).exec(line);
  if (quoted) return unquoteGitPath(quoted[1]);
  const plain = new RegExp(`^(?:---|[+][+][+]) ${side}\\/([^\t]+)`).exec(line);
  if (plain) return unquoteGitPath(plain[1]);
  return undefined;
}

function namedPath(line: string): string | undefined {
  if (isCodexFileOpLine(line)) return normalizePatchPath(line.slice(line.indexOf(":") + 1));
  return parseGitSidePath(line, "a") ?? parseGitSidePath(line, "b") ?? parseDiffGitPaths(line)?.b;
}

function isDevNull(line: string): boolean {
  return /^(---|\+\+\+) \/dev\/null(?:\t|$)/.test(line);
}

function rewriteHunkHeader(line: string): string {
  return GIT_HUNK_HEADER.test(line) ? "@@" : line;
}

function isFenceLine(line: string): boolean {
  return MARKDOWN_FENCE.test(line);
}

function isHunkBodyLine(line: string): boolean {
  return line === "@@"
    || line.startsWith("@@ ")
    || GIT_HUNK_HEADER.test(line)
    || line.startsWith("+")
    || line.startsWith("-")
    || line.startsWith(" ")
    || line === "";
}

function rewriteCodexFileOpLine(line: string): string {
  for (const prefix of ["*** Update File:", "*** Add File:", "*** Delete File:", "*** Move to:"] as const) {
    if (!line.startsWith(prefix)) continue;
    const path = normalizePatchPath(line.slice(prefix.length).replace(/^\s+/, ""));
    return path ? `${prefix} ${path}` : line;
  }
  return line;
}

function normalizeAddFileBody(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inAdd = false;
  for (const line of lines) {
    if (line.startsWith("*** Add File:")) {
      inAdd = true;
      out.push(line);
      continue;
    }
    if (isCodexFileOpLine(line)) {
      inAdd = false;
      out.push(line);
      continue;
    }
    if (inAdd && (line === "@@" || line.startsWith("@@ ") || GIT_HUNK_HEADER.test(line))) continue;
    if (inAdd && line.length > 0 && !line.startsWith("+")) {
      out.push(`+${line}`);
      continue;
    }
    out.push(line);
  }
  return out;
}

function hasNonEmptyCodexOp(lines: readonly string[]): boolean {
  let kind: "add" | "update" | "delete" | undefined;
  let hunk = false;
  let any = false;
  const flush = () => {
    if (kind === "delete" || ((kind === "add" || kind === "update") && hunk)) any = true;
  };
  for (const line of lines) {
    if (line.startsWith("*** Update File:")) {
      flush();
      kind = "update";
      hunk = false;
    } else if (line.startsWith("*** Add File:")) {
      flush();
      kind = "add";
      hunk = false;
    } else if (line.startsWith("*** Delete File:")) {
      flush();
      kind = "delete";
      hunk = false;
    } else if (line.startsWith("+") || line.startsWith("-") || line === "@@" || line.startsWith("@@ ")) {
      hunk = true;
    }
  }
  flush();
  return any;
}

function trimEmptyEdges(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === "") start++;
  while (end > start && lines[end - 1] === "") end--;
  return lines.slice(start, end);
}

function cleanHunkLines(lines: readonly string[]): string[] {
  return trimEmptyEdges(
    withoutGitPreamble(lines)
      .filter(line =>
        !isFenceLine(line)
        && line !== PATCH_BEGIN
        && line !== PATCH_END
        && !isCodexFileOpLine(line)
        && !line.startsWith("*** Move to:")
      )
      .map(rewriteHunkHeader)
      .filter(isHunkBodyLine),
  );
}

function splitGitSections(lines: readonly string[]): string[][] {
  const splitOnDiffGit = lines.some(line => line.startsWith("diff --git "));
  const edits = markHunkEdits(lines);
  const sections: string[][] = [];
  let current: string[] = [];
  for (const [index, line] of lines.entries()) {
    const startsSection = splitOnDiffGit
      ? line.startsWith("diff --git ")
      : !edits[index] && /^(--- )(?:\/dev\/null|"a\/|a\/)/.test(line);
    if (startsSection && current.length > 0) {
      sections.push(current);
      current = [line];
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) sections.push(current);
  return sections;
}

function isGitBinarySection(lines: readonly string[]): boolean {
  return lines.some(line => /^Binary files /.test(line) || line.startsWith("GIT binary patch"));
}

function isGitUntranslatableSection(lines: readonly string[]): boolean {
  if (isGitBinarySection(lines)) return true;
  if (lines.some(line => line.startsWith("copy from ") || line.startsWith("copy to "))) return true;
  const hasRenameMeta = lines.some(line => line.startsWith("rename from ") || line.startsWith("rename to "));
  const diff = lines.map(parseDiffGitPaths).find(path => path !== undefined);
  if (!hasRenameMeta && !(diff && diff.a !== diff.b)) return false;
  const body = cleanHunkLines(lines);
  return !body.some(line => line === "@@" || line.startsWith("@@ ") || line.startsWith("+") || line.startsWith("-"));
}

function convertGitSection(lines: readonly string[]): string[] | undefined {
  if (isGitBinarySection(lines)) return undefined;
  const existingOp = lines.find(isCodexFileOpLine);
  if (existingOp) {
    const move = lines.filter(line => line.startsWith("*** Move to:"));
    return [existingOp, ...move, ...cleanHunkLines(lines)];
  }
  const edits = markHunkEdits(lines);
  const meta = lines.filter((_, index) => !edits[index]);
  const diffPaths = meta.map(parseDiffGitPaths).find(path => path !== undefined);
  const plusPath = meta.map(line => parseGitSidePath(line, "b")).find(path => path !== undefined);
  const minusPath = meta.map(line => parseGitSidePath(line, "a")).find(path => path !== undefined);
  const renameFrom = meta.find(line => line.startsWith("rename from "))?.slice("rename from ".length);
  const renameTo = meta.find(line => line.startsWith("rename to "))?.slice("rename to ".length);
  const isNewFile = meta.some(line => line.startsWith("new file mode "))
    || meta.some(line => line.startsWith("--- ") && isDevNull(line));
  const isDeleted = meta.some(line => line.startsWith("deleted file mode "))
    || meta.some(line => line.startsWith("+++ ") && isDevNull(line));
  const pathA = minusPath ?? (renameFrom ? unquoteGitPath(renameFrom) : undefined) ?? diffPaths?.a;
  const pathB = plusPath ?? (renameTo ? unquoteGitPath(renameTo) : undefined) ?? diffPaths?.b;
  const body = cleanHunkLines(lines);
  if (isDeleted) {
    const path = pathA ?? pathB;
    return path ? [`*** Delete File: ${path}`] : undefined;
  }
  if (isNewFile) {
    const path = pathB ?? pathA;
    return path ? [`*** Add File: ${path}`, ...body.filter(line => line.startsWith("+"))] : undefined;
  }
  if (plusPath && !minusPath && !diffPaths && !body.some(line => line.startsWith("-"))) {
    return [`*** Add File: ${plusPath}`, ...body.filter(line => line.startsWith("+"))];
  }
  const from = (renameFrom ? unquoteGitPath(renameFrom) : undefined) ?? pathA ?? pathB;
  const to = (renameTo ? unquoteGitPath(renameTo) : undefined) ?? pathB;
  if (!from) return undefined;
  const hasHunk = body.some(line => line === "@@" || line.startsWith("@@ ") || line.startsWith("+") || line.startsWith("-"));
  if (!hasHunk) return undefined;
  const header = [`*** Update File: ${from}`];
  if (to && to !== from) header.push(`*** Move to: ${to}`);
  return [...header, ...body];
}

function hasCodexFileOp(lines: readonly string[]): boolean {
  return lines.some(isCodexFileOpLine);
}

/** Grammar-only repair for Cursor-emitted freeform apply_patch. Not a fuzzy filesystem apply. */
export function sanitizeCodexApplyPatch(patch: string): string {
  const trimmed = patch.replace(/^\uFEFF/, "").replace(/\n+$/, "");
  const rawLines = trimmed.split("\n").map(line => canonicalizeCodexLine(line.endsWith("\r") ? line.slice(0, -1) : line));
  const hasCodex = rawLines.some(isCodexFileOpLine);
  const hasGitHeaders = rawLines.some(line => line.startsWith("diff --git ") || GIT_FILE_HEADER.test(line));
  if (hasGitHeaders && !hasCodex) {
    const sections = splitGitSections(rawLines);
    if (sections.some(isGitUntranslatableSection)) return patch.replace(/^\uFEFF/, "");
    const ops = sections
      .map(convertGitSection)
      .filter((section): section is string[] => section !== undefined && hasCodexFileOp(section))
      .map(normalizeAddFileBody);
    if (ops.length > 0) return [PATCH_BEGIN, ...ops.flat(), PATCH_END].join("\n");
  }
  const selected: string[] = [];
  let inAdd = false;
  for (const raw of withoutGitPreamble(rawLines)) {
    if (isFenceLine(raw) || raw === PATCH_BEGIN || raw === PATCH_END) continue;
    const line = rewriteCodexFileOpLine(rewriteHunkHeader(raw));
    if (line.startsWith("*** Add File:")) {
      inAdd = true;
      selected.push(line);
      continue;
    }
    if (isCodexFileOpLine(line)) {
      inAdd = false;
      selected.push(line);
      continue;
    }
    if (line.startsWith("*** Move to:") || isHunkBodyLine(line) || (inAdd && line.length > 0)) {
      selected.push(line);
    }
  }
  const lines = normalizeAddFileBody(trimEmptyEdges(selected));
  const looksLikePatch = lines.some(line => line === "@@" || line.startsWith("@@ ") || isCodexFileOpLine(line));
  if (!looksLikePatch) return patch.replace(/^\uFEFF/, "");
  if (!hasCodexFileOp(lines)) return lines.join("\n");
  if (!hasNonEmptyCodexOp(lines)) return patch.replace(/^\uFEFF/, "");
  return [PATCH_BEGIN, ...lines, PATCH_END].join("\n");
}

function unwrapJsonPatchInput(trimmed: string): string | undefined {
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const inner: unknown = JSON.parse(trimmed);
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return undefined;
    const input = (inner as Record<string, unknown>).input;
    if (typeof input === "string") return input;
    if (Array.isArray(input) && input.every(item => typeof item === "string")) return input.join("\n");
  } catch {
    /* The string is the patch, not nested JSON. */
  }
  return undefined;
}

function coercePatchInput(value: unknown): string | undefined {
  if (typeof value === "string") return unwrapJsonPatchInput(value.trim()) ?? value;
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return value.join("\n");
  return undefined;
}

export function sanitizeEmittedApplyPatchArgs(argsText: string): string {
  try {
    const parsed: unknown = JSON.parse(argsText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const raw = coercePatchInput(record.input) ?? coercePatchInput(record.patch) ?? coercePatchInput(record.content);
      if (raw !== undefined) {
        const input = sanitizeCodexApplyPatch(raw);
        if (input !== record.input) {
          const next: Record<string, unknown> = { ...record, input };
          delete next.patch;
          delete next.content;
          return JSON.stringify(next);
        }
      }
    }
  } catch {
    if (
      argsText.includes("@@")
      || argsText.includes("***")
      || argsText.includes("diff --git")
      || argsText.includes("--- a/")
      || argsText.includes("+++ b/")
      || argsText.includes("--- /dev/null")
    ) {
      return JSON.stringify({ input: sanitizeCodexApplyPatch(argsText) });
    }
  }
  return argsText;
}
