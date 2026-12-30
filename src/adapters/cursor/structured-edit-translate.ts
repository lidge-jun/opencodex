/** Translates Cursor structured edits (`edit_file` / `multi_edit`) into Codex `apply_patch`. */
import { normalizePatchPath, PATCH_BEGIN, PATCH_END, patchLines } from "./apply-patch-sanitize";
import { CURSOR_MULTI_EDIT_TOOL, isCursorStructuredEditToolName } from "./tool-naming";

const PATH_ARG_KEYS = ["file_path", "filePath", "path", "filepath", "filename", "file", "target_file", "targetFile", "target_path", "targetPath"] as const;
const OLD_STRING_KEYS = ["old_string", "oldString", "oldtext", "old_text", "old_content", "oldContent", "before", "search"] as const;
const NEW_STRING_KEYS = ["new_string", "newString", "newtext", "new_text", "contents", "content", "new_contents", "newContents", "after", "replace"] as const;

export type StructuredEditPair = { old_string: string; new_string: string };

export type StructuredEditTranslation =
  | { patch: string; error?: undefined }
  | { error: string; patch?: undefined };

function lineBlockIndex(haystack: string, needle: string): number {
  if (needle.length === 0) return -1;
  const hay = patchLines(haystack);
  const ned = patchLines(needle);
  if (ned.length === 0 || ned.length > hay.length) return -1;
  for (let i = 0; i <= hay.length - ned.length; i++) {
    if (ned.every((line, j) => hay[i + j] === line)) return i;
  }
  return -1;
}

function replaceLineBlock(haystack: string, needle: string, replacement: string): string {
  const at = lineBlockIndex(haystack, needle);
  if (at < 0) return haystack;
  const hay = patchLines(haystack);
  const ned = patchLines(needle);
  return [...hay.slice(0, at), ...patchLines(replacement), ...hay.slice(at + ned.length)].join("\n");
}

/**
 * Codex apply_patch matches every hunk against the original file (atomic). Cursor models emit
 * sequential multi_edit (later old_string is the text after an earlier replacement).
 */
export function foldSequentialStructuredEdits(edits: StructuredEditPair[]): StructuredEditPair[] {
  const folded: StructuredEditPair[] = [];
  for (const edit of edits) {
    let absorbed = false;
    for (let i = folded.length - 1; i >= 0; i--) {
      const prior = folded[i]!;
      if (lineBlockIndex(prior.new_string, edit.old_string) >= 0) {
        folded[i] = {
          old_string: prior.old_string,
          new_string: replaceLineBlock(prior.new_string, edit.old_string, edit.new_string),
        };
        absorbed = true;
        break;
      }
      if (lineBlockIndex(edit.old_string, prior.new_string) >= 0) {
        folded[i] = {
          old_string: replaceLineBlock(edit.old_string, prior.new_string, prior.old_string),
          new_string: edit.new_string,
        };
        absorbed = true;
        break;
      }
    }
    if (!absorbed) folded.push({ old_string: edit.old_string, new_string: edit.new_string });
  }
  return folded;
}

function firstStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function firstStringOrLines(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string") return value;
    if (Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string")) {
      return value.join("\n");
    }
  }
  return undefined;
}

function restoreFlushLeftIndent(oldString: string, newString: string): string {
  const oldLines = patchLines(oldString);
  const newLines = patchLines(newString);
  if (oldLines.length !== newLines.length || oldLines.length === 0) return newString;
  const contentSame = oldLines.every((ol, i) => ol.trimStart() === newLines[i]!.trimStart());
  const whitespaceDiffers = oldLines.some((ol, i) => {
    const oldLead = /^[ \t]*/.exec(ol)?.[0] ?? "";
    const newLead = /^[ \t]*/.exec(newLines[i]!)?.[0] ?? "";
    return oldLead !== newLead;
  });
  if (contentSame && whitespaceDiffers) return newString;
  return newLines.map((line, i) => {
    const oldLead = /^[ \t]*/.exec(oldLines[i]!)?.[0] ?? "";
    const newLead = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (oldLead.length > 0 && newLead.length === 0 && line.length > 0) return oldLead + line;
    return line;
  }).join("\n");
}

function addFilePatch(path: string, newString: string): StructuredEditTranslation {
  const newLines = patchLines(newString);
  if (newLines.length === 0) {
    return { error: "structured edit requires a non-empty old_string; an empty replacement is not a valid edit" };
  }
  return { patch: [PATCH_BEGIN, `*** Add File: ${path}`, ...newLines.map(line => `+${line}`), PATCH_END].join("\n") };
}

function replacementHunk(oldString: string, newString: string): { hunk: string } | { error: string } {
  if (oldString.length === 0) {
    return {
      error:
        "structured edit requires a non-empty old_string to locate the replacement; for new files or insertions without existing text, call apply_patch with an `*** Add File` / context hunk or use the shell bridge",
    };
  }
  const oldLines = patchLines(oldString);
  const rawNewLines = patchLines(newString);
  if (oldLines.length === 0 && rawNewLines.length === 0) {
    return { error: "structured edit requires a non-empty old_string; an empty replacement is not a valid edit" };
  }
  if (oldLines.length === rawNewLines.length && oldLines.every((line, i) => line === rawNewLines[i])) {
    return { error: "structured edit old_string and new_string are identical after line normalization; the replacement is a no-op and was dropped" };
  }
  const newLines = patchLines(restoreFlushLeftIndent(oldString, newString));
  return { hunk: ["@@", ...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)].join("\n") };
}

function parseMultiEditPairs(rawEdits: unknown, toolName: string): { pairs: StructuredEditPair[] } | { error: string } {
  let edits: unknown = rawEdits;
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      return { error: "multi_edit edits were not valid JSON; the call was dropped." };
    }
  }
  if (!Array.isArray(edits) || edits.length === 0) {
    return { error: "multi_edit requires a non-empty edits array; the call was dropped." };
  }
  if (edits.length > 500) {
    return { error: "multi_edit exceeds the 500-edit limit; split into smaller batches." };
  }
  const pairs: StructuredEditPair[] = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
      return { error: "multi_edit edits entries must be objects with old_string and new_string; the call was dropped." };
    }
    const record = edit as Record<string, unknown>;
    if (record.replace_all === true || record.replaceAll === true) {
      return {
        error:
          "multi_edit replace_all is not supported; Codex apply_patch first-matches only. Split into unique old_string hunks or include more surrounding lines.",
      };
    }
    const oldString = firstStringOrLines(record, OLD_STRING_KEYS);
    const newString = firstStringOrLines(record, NEW_STRING_KEYS);
    if (oldString === undefined || newString === undefined) {
      return { error: `${toolName} requires old_string and new_string; the call was dropped.` };
    }
    pairs.push({ old_string: oldString, new_string: newString });
  }
  return { pairs };
}

function validateFoldedMultiEdits(folded: readonly StructuredEditPair[]): string | undefined {
  const seenOld = new Set<string>();
  for (const edit of folded) {
    const oldKey = patchLines(edit.old_string).join("\n");
    if (seenOld.has(oldKey)) {
      return "multi_edit has two edits with the same old_string after line normalization; Codex apply_patch first-matches, so both hunks would hit the same location. Include more surrounding lines to disambiguate.";
    }
    seenOld.add(oldKey);
  }
  for (let i = 0; i < folded.length; i++) {
    for (let j = 0; j < folded.length; j++) {
      if (i === j || folded[j]!.old_string.length === 0) continue;
      if (lineBlockIndex(folded[i]!.old_string, folded[j]!.old_string) >= 0) {
        return "multi_edit hunks overlap: one old_string is a whole-line subset of another. Codex apply_patch matches every hunk against the original file, so both would first-match the same region. Include more surrounding lines to disambiguate.";
      }
    }
  }
  return undefined;
}

function translateMultiEdit(path: string, args: Record<string, unknown>, toolName: string): StructuredEditTranslation {
  const parsed = parseMultiEditPairs(args.edits, toolName);
  if ("error" in parsed) return { error: parsed.error };
  const folded = foldSequentialStructuredEdits(parsed.pairs);
  const overlapError = validateFoldedMultiEdits(folded);
  if (overlapError) return { error: overlapError };
  if (folded.length === 1 && folded[0]!.old_string.length === 0) {
    return addFilePatch(path, folded[0]!.new_string);
  }
  if (folded.some(edit => edit.old_string.length === 0)) {
    return {
      error:
        "multi_edit cannot mix an Add File (empty old_string) with an independent Update hunk on the same path; put the full new-file contents in one empty-old_string edit, or create the file first.",
    };
  }
  const hunks: string[] = [];
  for (const edit of folded) {
    const hunk = replacementHunk(edit.old_string, edit.new_string);
    if ("error" in hunk) return { error: hunk.error };
    hunks.push(hunk.hunk);
  }
  return { patch: [PATCH_BEGIN, `*** Update File: ${path}`, ...hunks, PATCH_END].join("\n") };
}

/** Convert a completed Cursor structured edit call (`edit_file` / `multi_edit`) into Codex `apply_patch`. */
export function translateStructuredEditCall(
  toolName: string,
  argsText: string,
): StructuredEditTranslation | undefined {
  if (!isCursorStructuredEditToolName(toolName)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsText);
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
  } catch {
    return {
      error: `${toolName} arguments were not valid JSON; the call was dropped. ${
        toolName === CURSOR_MULTI_EDIT_TOOL
          ? "Use file_path and edits[] (each edit with old_string and new_string)."
          : "Use file_path, old_string and new_string."
      }`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `${toolName} arguments must be a JSON object; the call was dropped.` };
  }
  const args = parsed as Record<string, unknown>;
  const rawPath = firstStringArg(args, PATH_ARG_KEYS);
  const path = rawPath ? normalizePatchPath(rawPath) : undefined;
  if (!path) return { error: `${toolName} is missing a non-empty file_path; the call was dropped.` };
  if (/[\n\r\0]/.test(path)) {
    return { error: `${toolName} file_path must not contain a newline, CR, or NUL; the call was dropped.` };
  }
  if (args.replace_all === true || args.replaceAll === true) {
    return {
      error:
        `${toolName} replace_all is not supported; Codex apply_patch first-matches only. Split into unique old_string hunks or include more surrounding lines.`,
    };
  }
  if (args.delete_file === true || args.deleteFile === true) {
    return { patch: [PATCH_BEGIN, `*** Delete File: ${path}`, PATCH_END].join("\n") };
  }
  if (toolName === CURSOR_MULTI_EDIT_TOOL) return translateMultiEdit(path, args, toolName);
  const oldString = firstStringOrLines(args, OLD_STRING_KEYS);
  const newString = firstStringOrLines(args, NEW_STRING_KEYS);
  if (oldString === undefined || newString === undefined) {
    return { error: `${toolName} requires old_string and new_string; the call was dropped.` };
  }
  if (oldString === "") return addFilePatch(path, newString);
  const hunk = replacementHunk(oldString, newString);
  if ("error" in hunk) return { error: hunk.error };
  return { patch: [PATCH_BEGIN, `*** Update File: ${path}`, hunk.hunk, PATCH_END].join("\n") };
}
