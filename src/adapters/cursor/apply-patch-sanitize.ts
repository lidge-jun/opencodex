export const PATCH_BEGIN = "*** Begin Patch";
export const PATCH_END = "*** End Patch";

const GIT_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?(?: @@.*)?$/;
const DIFF_DATE = /\t\d{4}-\d\d-\d\d \d\d:\d\d.*$/;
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

interface HunkCounts { oldAt: number; old: number; newAt: number; new: number }

function parseHunkCounts(line: string): HunkCounts | null {
  const match = GIT_HUNK_HEADER.exec(line);
  if (!match) return null;
  const [oldAt, old, newAt, added] = [match[1], match[2] ?? 1, match[3], match[4] ?? 1].map(Number) as [number, number, number, number];
  // A side without lines names the line before it.
  return { oldAt: old === 0 ? oldAt + 1 : oldAt, old, newAt: added === 0 ? newAt + 1 : newAt, new: added };
}

function nextContentLine(lines: readonly string[], from: number): { index: number; line: string } | undefined {
  for (let i = from; i < Math.min(lines.length, from + 4); i++) {
    const line = lines[i]!;
    if (line !== "" && !GIT_META_PREFIX.test(line)) return { index: i, line };
  }
  return undefined;
}

function opensGitFileHeader(lines: readonly string[], index: number, sawGitHeader: boolean, inHunk: boolean): boolean {
  const line = lines[index]!;
  if (!GIT_FILE_HEADER.test(line)) return false;
  const next = nextContentLine(lines, index + 1);
  if (line.startsWith("---")) {
    return next !== undefined && (next.line.startsWith("@@") || (next.line.startsWith("+++") && GIT_FILE_HEADER.test(next.line)));
  }
  return (next !== undefined && next.line.startsWith("@@")) || (sawGitHeader && !inHunk);
}

/** `--- old`, `+++ new` and a hunk in a row, with Git or plain file names. */
function parseFileHeader(lines: readonly string[], index: number): { minus: string; plus: string; hunk: string } | undefined {
  const minus = lines[index]!;
  const plus = minus.startsWith("--- ") ? nextContentLine(lines, index + 1) : undefined;
  const hunk = plus?.line.startsWith("+++ ") ? nextContentLine(lines, plus.index + 1)?.line : undefined;
  return plus && hunk?.startsWith("@@") ? { minus, plus: plus.line, hunk } : undefined;
}

function opensPairedFile(lines: readonly string[], index: number, left: HunkCounts, inDiffGit: boolean): boolean {
  const header = parseFileHeader(lines, index);
  if (!header) return false;
  // Counts can be off by one, so the pair is a header if it does not fit or the next hunk does not go forward.
  if (left.old !== 1 || left.new !== 1) return true;
  // After a diff --git line, the next file normally has one too.
  if (inDiffGit) return false;
  const next = parseHunkCounts(header.hunk), from = parseGitSidePath(header.minus, "a");
  return (next !== null && (next.oldAt <= left.oldAt || next.newAt <= left.newAt))
    || (from !== undefined && from === parseGitSidePath(header.plus, "b"));
}

type PatchOpMode = "none" | "add" | "update" | "delete" | "git";
interface HunkScanState {
  mode: PatchOpMode;
  inHunk: boolean;
  sawGitHeader: boolean;
  counts: HunkCounts | null;
  /** The current file came with a diff --git line. */
  inDiffGit: boolean;
}

function resetScan(state: HunkScanState, mode: PatchOpMode, sawGitHeader = false): void {
  state.mode = mode;
  state.inDiffGit &&= !state.inHunk;
  state.inHunk = false;
  state.sawGitHeader = sawGitHeader;
  state.counts = null;
}

function classifyAddFileLine(lines: readonly string[], index: number, state: HunkScanState): boolean {
  const line = lines[index]!;
  if (!state.inHunk && (GIT_META_PREFIX.test(line) || opensGitFileHeader(lines, index, state.sawGitHeader, false))) {
    state.sawGitHeader = true;
    return false;
  }
  if (line === "---" && (lines[index - 1]?.startsWith("+") || lines[index + 1]?.startsWith("+"))) return false;
  if (line === "") return false;
  state.inHunk = true;
  state.sawGitHeader = false;
  return true;
}

function consumeCountedHunkLine(lines: readonly string[], index: number, state: HunkScanState): boolean | undefined {
  const counts = state.counts;
  if (!counts || (counts.old === 0 && counts.new === 0)) return undefined;
  const line = lines[index]!;
  if (state.mode === "git" && opensPairedFile(lines, index, counts, state.inDiffGit)) {
    resetScan(state, "git", true);
    return false;
  }
  if (line.startsWith("-") && counts.old > 0) { counts.old -= 1; return true; }
  if (line.startsWith("+") && counts.new > 0) { counts.new -= 1; return true; }
  if ((line.startsWith(" ") || line === "") && counts.old > 0 && counts.new > 0) {
    counts.old -= 1;
    counts.new -= 1;
    return line.startsWith(" ");
  }
  return undefined;
}

function isGitHeaderLine(lines: readonly string[], index: number, state: HunkScanState): boolean {
  if (!GIT_FILE_HEADER.test(lines[index]!)) return false;
  if (state.mode === "none") return true;
  if (!state.inHunk && opensGitFileHeader(lines, index, state.sawGitHeader, false)) return true;
  return state.mode === "git" && opensGitFileHeader(lines, index, state.sawGitHeader, state.inHunk);
}

/** Marks hunk edits. Respects Codex file ops and unified hunk counts so file lines starting with --- or +++ stay intact. */
function markHunkEdits(lines: readonly string[]): boolean[] {
  const state: HunkScanState = { mode: "none", inHunk: false, sawGitHeader: false, counts: null, inDiffGit: false };
  return lines.map((line, index) => {
    if (line === PATCH_BEGIN || line === PATCH_END || isFenceLine(line)) { resetScan(state, "none"); return false; }
    if (isCodexFileOpLine(line)) {
      const next: PatchOpMode = line.startsWith("*** Add File:") ? "add"
        : line.startsWith("*** Delete File:") ? "delete" : "update";
      resetScan(state, next);
      return false;
    }
    if (line.startsWith("*** Move to:") || GIT_NO_NEWLINE.test(line) || state.mode === "delete") return false;
    if (line.startsWith("diff --git ")) {
      if (state.mode !== "add" || !state.inHunk) resetScan(state, state.mode === "add" || state.mode === "update" ? state.mode : "git", true);
      state.inDiffGit = true;
      return false;
    }
    if (line === "@@" || line.startsWith("@@ ")) {
      state.inHunk = true;
      state.sawGitHeader = false;
      state.counts = state.mode === "add" ? null : parseHunkCounts(line);
      return false;
    }
    if (state.mode === "add") return classifyAddFileLine(lines, index, state);
    const counted = consumeCountedHunkLine(lines, index, state);
    if (counted !== undefined) return counted;
    if (isGitHeaderLine(lines, index, state) || (state.mode === "git" && parseFileHeader(lines, index))) {
      resetScan(state, state.mode === "update" ? "update" : "git", true);
      return false;
    }
    if ((state.mode === "update" || state.mode === "git" || state.inHunk) && /^[-+ ]/.test(line)) {
      state.inHunk = true;
      state.sawGitHeader = false;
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

function parseGitSidePath(header: string, side: "a" | "b"): string | undefined {
  const line = header.replace(DIFF_DATE, "");
  const quoted = new RegExp(`^(?:---|[+][+][+]) "${side}\\/(.+)"$`).exec(line);
  if (quoted) return unquoteGitPath(quoted[1]);
  const plain = new RegExp(`^(?:---|[+][+][+]) ${side}\\/(.+)$`).exec(line);
  if (plain) return unquoteGitPath(plain[1]);
  return undefined;
}

function isDevNull(line: string): boolean {
  return /^(---|\+\+\+) \/dev\/null$/.test(line.replace(DIFF_DATE, ""));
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
  const edits = markHunkEdits(lines);
  const splitOnDiffGit = lines.some((line, index) => !edits[index] && line.startsWith("diff --git "));
  const sections: string[][] = [];
  let current: string[] = [];
  let sawHunk = false;
  for (const [index, line] of lines.entries()) {
    // A header after a hunk is another file, also when it has no diff --git line.
    const startsSection = !edits[index] && (line.startsWith("diff --git ") || (line.startsWith("--- ") && (sawHunk || !splitOnDiffGit)));
    if (startsSection && current.length > 0) {
      sections.push(current);
      current = [];
      sawHunk = false;
    }
    current.push(line);
    if (!edits[index] && line.startsWith("@@")) sawHunk = true;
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

/** The plain name on the `---` or `+++` line of a section, if it has one before its first hunk. */
function plainHeaderName(section: readonly string[], mark: "-" | "+"): string | undefined {
  const line = section.find(candidate => candidate.startsWith(mark) || candidate.startsWith("@@"));
  if (!line?.startsWith(`${mark.repeat(3)} `) || GIT_FILE_HEADER.test(line)) return undefined;
  return unquoteGitPath(line.slice(4).replace(DIFF_DATE, ""));
}

function findPlainFileHeader(section: readonly string[]): { minus: string; plus: string } | undefined {
  for (let index = 0; index < section.length; index++) {
    if (section[index]!.startsWith("@@")) break;
    const header = parseFileHeader(section, index);
    if (header && (!GIT_FILE_HEADER.test(header.minus) || !GIT_FILE_HEADER.test(header.plus))) return header;
  }
  return undefined;
}

/** Plain file names can leave a hunk without a known file, or with the file of a `diff --git` line it does not belong to. */
function hasUnclaimedHunk(section: readonly string[]): boolean {
  const op = convertGitSection(section)?.[0];
  if (op === undefined) return cleanHunkLines(section).some(line => line === "@@" || line.startsWith("@@ "));
  const plain = findPlainFileHeader(section);
  if (plain) {
    const removed = op.startsWith("*** Delete File:") ? plainHeaderName(section, "-") : undefined;
    if (removed === undefined || op !== `*** Delete File: ${removed}`) return true;
  }
  // The plain +++ line would become the first line of the added file.
  if (op.startsWith("*** Add File:")) return plainHeaderName(section, "+") !== undefined;
  const removed = op.startsWith("*** Delete File:") ? plainHeaderName(section, "-") : undefined;
  return removed !== undefined && op !== `*** Delete File: ${removed}`;
}

function hasCodexFileOp(lines: readonly string[]): boolean {
  return lines.some(isCodexFileOpLine);
}

/** Grammar-only repair for Cursor-emitted freeform apply_patch. Not a fuzzy filesystem apply. */
export function sanitizeCodexApplyPatch(patch: string): string {
  const trimmed = patch.replace(/^\uFEFF/, "").replace(/\n+$/, "");
  const rawLines = trimmed.split("\n").map(line => canonicalizeCodexLine(line.endsWith("\r") ? line.slice(0, -1) : line));
  const edits = markHunkEdits(rawLines);
  const hasCodex = rawLines.some(isCodexFileOpLine);
  const hasGitHeaders = rawLines.some((line, index) => !edits[index] && (line.startsWith("diff --git ") || GIT_FILE_HEADER.test(line)));
  if (hasGitHeaders && !hasCodex) {
    const sections = splitGitSections(rawLines);
    if (sections.some(section => isGitUntranslatableSection(section) || hasUnclaimedHunk(section))) return patch.replace(/^\uFEFF/, "");
    const ops = sections
      .map(convertGitSection)
      .filter((section): section is string[] => section !== undefined && hasCodexFileOp(section))
      .map(normalizeAddFileBody);
    if (ops.length > 0) return [PATCH_BEGIN, ...ops.flat(), PATCH_END].join("\n");
  }
  const selected: string[] = [];
  let inAdd = false;
  for (const raw of rawLines.filter((line, index) => edits[index] || !isGitPreambleLine(line))) {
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
