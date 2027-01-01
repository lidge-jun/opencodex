export const PATCH_BEGIN = "*** Begin Patch";
export const PATCH_END = "*** End Patch";

const GIT_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?(?: @@.*)?$/;
const DIFF_DATE = /\t\d{4}-\d\d-\d\d \d\d:\d\d.*$/;
const MARKDOWN_FENCE = /^```[\w+-]*\s*$/;
const GIT_NO_NEWLINE = /^\\ No newline at end of file\s*$/;
const GIT_META_PREFIX = /^(diff --git|index|new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to) /;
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

interface HunkCounts { oldAt: number; oldEnd: number; old: number; newAt: number; newEnd: number; new: number }

function parseHunkCounts(line: string): HunkCounts | null {
  const match = GIT_HUNK_HEADER.exec(line);
  if (!match) return null;
  const [oldAt, old, newAt, added] = [match[1], match[2] ?? 1, match[3], match[4] ?? 1].map(Number) as [number, number, number, number];
  // A side without lines names the line before it.
  const oldStart = old === 0 ? oldAt + 1 : oldAt, newStart = added === 0 ? newAt + 1 : newAt;
  return { oldAt: oldStart, oldEnd: oldStart + old, old, newAt: newStart, newEnd: newStart + added, new: added };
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

function parseFileHeader(lines: readonly string[], index: number) {
  const minus = lines[index]!;
  const plus = minus.startsWith("--- ") ? nextContentLine(lines, index + 1) : undefined;
  if (!plus?.line.startsWith("+++ ")) return undefined;
  return { minus, plus: plus.line, hunk: nextContentLine(lines, plus.index + 1)?.line };
}

function opensPairedFile(lines: readonly string[], index: number, left: HunkCounts, inDiffGit: boolean): boolean {
  const header = parseFileHeader(lines, index);
  if (!header?.hunk?.startsWith("@@")) return false;
  // Counts can be off by one, so the pair is a header if it does not fit or the next hunk does not go forward.
  if (left.old !== 1 || left.new !== 1) return true;
  const next = parseHunkCounts(header.hunk);
  if (next && (next.oldAt < left.oldEnd || next.newAt < left.newEnd)) return true;
  if (inDiffGit) return false;
  const from = parseGitSidePath(trimHeaderEnd(header.minus), "a");
  return from !== undefined && from === parseGitSidePath(trimHeaderEnd(header.plus), "b");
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
      return line !== "-- ";
    }
    return false;
  });
}

/** Git quotes with double quotes only. Empty for a name that path cleanup here or in Codex would trim, or with a tab, which Git escapes. */
function unquoteGitPath(path: string): string {
  const name = path.startsWith("\"") && path.endsWith("\"") ? path.slice(1, -1) : path;
  return /^\s|\t|[\s\x85]$/.test(name) ? "" : normalizePatchPath(name);
}

/** Git puts a tab after a name with a space in a --- or +++ line. Spaces at the end of a header without that tab are ignored. */
function trimHeaderEnd(header: string): string {
  return header.replace(DIFF_DATE, "\t").replace(/(?:\t| +)$/, "");
}

function parseDiffGitPaths(line: string, headers: ReadonlyMap<string, string>): { a: string; b: string } | undefined {
  const quoted = /^diff --git "a\/(.+)" "b\/(.+)"$/.exec(line)
    ?? /^diff --git "a\/([^"]+)" b\/([^"]+)$/.exec(line)
    ?? /^diff --git a\/([^"]+) "b\/([^"]+)"$/.exec(line);
  if (quoted) return { a: unquoteGitPath(quoted[1]), b: unquoteGitPath(quoted[2]) };
  const prefix = "diff --git a/";
  if (!line.startsWith(prefix)) return undefined;
  const paths = line.slice(prefix.length);
  let split = paths.indexOf(" b/");
  if (split < 1) return undefined;
  if (split !== paths.lastIndexOf(" b/")) {
    // Git can leave spaces unquoted. Use the file headers to locate the separator inside ambiguous paths.
    const from = parseGitSidePath(headers.get("---") ?? "", "a") ?? headers.get("rename from")?.slice("rename from ".length);
    const to = parseGitSidePath(headers.get("+++") ?? "", "b") ?? headers.get("rename to")?.slice("rename to ".length);
    split = from ? from.length : to ? paths.length - to.length - 3 : (paths.length - 3) / 2;
    if (paths.slice(split, split + 3) !== " b/") return undefined;
    if (!from && !to && paths.slice(0, split) !== paths.slice(split + 3)) return undefined;
  }
  return { a: unquoteGitPath(paths.slice(0, split)), b: unquoteGitPath(paths.slice(split + 3)) };
}

function parseGitSidePath(line: string, side: "a" | "b"): string | undefined {
  const quoted = new RegExp(`^(?:---|[+][+][+]) "${side}\\/(.+)"$`).exec(line);
  if (quoted) return unquoteGitPath(quoted[1]);
  const plain = new RegExp(`^(?:---|[+][+][+]) ${side}\\/(.+)$`).exec(line);
  if (plain) return unquoteGitPath(plain[1]);
  return undefined;
}

function isDevNull(line: string | undefined): boolean {
  return line !== undefined && /^(---|\+\+\+) \/dev\/null$/.test(line);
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

interface GitSection {
  headers: Map<string, string>;
  body: string[];
}

/** Git writes each byte of a non-ASCII character in a quoted name as an octal escape. A backslash left after this refuses the diff. */
function decodeQuotedNames(header: string): string {
  return header.replace(/(?<=^(?:---|\+\+\+|rename from|rename to|diff --git.*)) "[^"]*"/g, quoted => {
    const name = quoted.replace(/(?:\\[23][0-7]{2})+/g, bytes =>
      Buffer.from(bytes.slice(1).split("\\").map(byte => parseInt(byte, 8))).toString("utf8"));
    // U+FFFD stands for bytes that are not UTF-8. Octal bytes for a real U+FFFD are refused too.
    return name.includes("\ufffd") ? quoted : name;
  });
}

function splitGitSections(lines: readonly string[], edits: readonly boolean[]): GitSection[] | undefined {
  const sections: GitSection[] = [];
  let section: GitSection = { headers: new Map(), body: [] };
  for (const [index, line] of lines.entries()) {
    if ((line === "-- " && !edits[index]) || /^(Binary files |GIT binary patch|copy from |copy to )/.test(line)) return undefined;
    const inBody = section.body.length > 0;
    const header = inBody && edits[index] ? undefined
      : GIT_META_PREFIX.exec(line)?.[1] ?? /^(---|\+\+\+) /.exec(line)?.[1];
    if (header === "diff --git" || (header === "---" && inBody)) {
      if (inBody || section.headers.size) sections.push(section);
      section = { headers: new Map(), body: [] };
    }
    if (header) {
      const decoded = decodeQuotedNames(trimHeaderEnd(line));
      if (section.body.length || section.headers.has(header) || / "[^"]*\\|(?:\\[23][0-7]{2}){2}/.test(decoded)) return undefined;
      if (header === "---" && section.headers.has("+++")) return undefined;
      section.headers.set(header, decoded);
    } else if ((line !== "---" || edits[index]) && isHunkBodyLine(line) && (line || inBody)
      // Text before the first file, such as a commit message, is not part of the diff.
      && (section.headers.size || edits[index] || line.startsWith("@@"))) {
      section.body.push(rewriteHunkHeader(line));
    }
  }
  sections.push(section);
  return sections;
}

function declaredGitPaths(headers: ReadonlyMap<string, string>): { a?: string; b?: string } | undefined {
  const git = headers.get("diff --git");
  const diff = git ? parseDiffGitPaths(git, headers) : undefined;
  if (git && (!diff?.a || !diff.b)) return undefined;
  const from = headers.get("rename from"), to = headers.get("rename to");
  if (!from && !to) return diff ?? {};
  if (!from || !to) return undefined;
  const a = unquoteGitPath(from.slice("rename from ".length));
  const b = unquoteGitPath(to.slice("rename to ".length));
  if (!a || !b || a === b || (diff && (a !== diff.a || b !== diff.b))) return undefined;
  return { a, b };
}

function gitSectionPaths(headers: ReadonlyMap<string, string>) {
  const declared = declaredGitPaths(headers);
  if (!declared) return undefined;
  const minus = headers.get("---"), plus = headers.get("+++");
  const added = headers.has("new file mode") || isDevNull(minus);
  const deleted = headers.has("deleted file mode") || isDevNull(plus);
  if (added && deleted) return undefined;
  if ((added || deleted) && (declared.a !== declared.b || headers.has("old mode") || headers.has("new mode"))) return undefined;
  if (added && minus && !isDevNull(minus)) return undefined;
  if (deleted && plus && !isDevNull(plus)) return undefined;

  let from = declared.a, to = declared.b;
  if (minus && !added) {
    const plainDeletion = deleted && from && !GIT_FILE_HEADER.test(minus);
    const name = plainDeletion ? unquoteGitPath(minus.slice(4)) : parseGitSidePath(minus, "a");
    if (!name || (from && name !== from)) return undefined;
    from = name;
  }
  if (plus && !deleted) {
    const name = parseGitSidePath(plus, "b");
    if (!name || (to && name !== to)) return undefined;
    to = name;
  }
  return { from, to, added, deleted };
}

function convertGitSection({ headers, body }: GitSection): string[] | undefined {
  const paths = gitSectionPaths(headers);
  if (!paths) return undefined;
  const { from, to, added, deleted } = paths;
  if (deleted) {
    if (!from || body.some(line => /^[+ ]/.test(line))) return undefined;
    return [`*** Delete File: ${from}`];
  }
  if (added || (!from && to)) {
    if (!to || body.some(line => /^[- ]/.test(line))) return undefined;
    return [`*** Add File: ${to}`, ...body.filter(line => line.startsWith("+"))];
  }
  const move = to && to !== from;
  if (!body.some(line => /^(@@|[+-])/.test(line))) return move ? undefined : [];
  if (!from) return undefined;
  const op = [`*** Update File: ${from}`];
  if (move) op.push(`*** Move to: ${to}`);
  return [...op, ...trimEmptyEdges(body)];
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
  const hasGitHeaders = rawLines.some((line, index) => !edits[index]
    && (line.startsWith("diff --git ") || GIT_FILE_HEADER.test(line) || parseFileHeader(rawLines, index)));
  if (hasGitHeaders && !hasCodex) {
    const sections = splitGitSections(rawLines, edits);
    const ops = sections?.map(convertGitSection);
    if (!ops || ops.includes(undefined) || !ops.some(op => op?.length)) return patch.replace(/^\uFEFF/, "");
    return [PATCH_BEGIN, ...ops.flat(), PATCH_END].join("\n");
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
