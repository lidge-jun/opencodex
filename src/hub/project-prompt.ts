import { createHash, randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isMissingPathError, nextAtomicTempSequence, syncParentDirectory } from "../config/atomic-write";
import { isWindowsReparsePoint, nativeReparseProbeApplies } from "../lib/private-sqlite-path";
import { retryWindowsFileOperation } from "../lib/windows-atomic-replace";
import {
  HubSkillPathError,
  assertNoSymlinkInChain,
  ensureSafeDirectoryChain,
  findNearestExistingAncestor,
  readRegularFileNoFollow,
} from "./skills";
import { detectAgentsOverrideShadow, type AgentsOverrideSearchOptions } from "./visibility";

export const PROMPT_FENCE_BEGIN_PREFIX = "<!-- opencodex:begin prompt=";
export const PROMPT_FENCE_BEGIN_SUFFIX = " -->";
export const PROMPT_FENCE_END_MARKER = "<!-- opencodex:end -->";
export const MAX_PROMPT_ID_LENGTH = 128;
export const DEFAULT_PROMPT_AGGREGATE_WARN_BYTES = 32_768;

const PROMPT_ID_RE = /^[A-Za-z0-9._-]+$/;
const UTF8_BOM = "\uFEFF";
const NATIVE_REPARSE_PROBE = nativeReparseProbeApplies(process.platform, process.arch);

export type HubPromptFenceErrorCode =
  | "INVALID_UTF8" | "INVALID_SURROGATE" | "INVALID_PROMPT_ID" | "MALFORMED_FENCE"
  | "DUPLICATE_FENCE" | "MARKER_IN_CONTENT" | "SYMLINK_REJECTED" | "NOT_REGULAR_FILE";

export class HubPromptFenceError extends Error {
  constructor(
    readonly code: HubPromptFenceErrorCode,
    message: string,
    readonly targetPath?: string,
  ) {
    super(message);
    this.name = "HubPromptFenceError";
  }
}

export interface PromptFenceSpan {
  readonly id: string; readonly start: number; readonly end: number;
  readonly contentStart: number; readonly contentEnd: number;
}
export interface PromptFileProvenance {
  readonly version: 1; readonly createdByOcx: boolean;
  readonly absentEofNewlineSha256: string | null; readonly eol: "\n" | "\r\n";
}
export interface ManagedPromptEntry {
  readonly id: string; readonly content: string; readonly order?: number; readonly enabled?: boolean;
}
export interface PromptSizeWarning {
  readonly code: "AGGREGATE_SIZE_WARNING"; readonly managedBytes: number;
  readonly totalBytes: number; readonly thresholdBytes: number; readonly message: string;
}
export interface PromptFenceTransformResult {
  readonly text: string; readonly changed: boolean; readonly provenance: PromptFileProvenance;
}
export interface ReconcilePromptFencesOptions {
  readonly provenance?: PromptFileProvenance | null; readonly reorder?: boolean;
  readonly removeIds?: readonly string[]; readonly removeUnlisted?: boolean; readonly warnThresholdBytes?: number;
}
export interface ReconcilePromptFencesResult {
  readonly text: string; readonly changed: boolean; readonly orderedIds: readonly string[];
  readonly activeIds: readonly string[]; readonly removedIds: readonly string[];
  readonly managedBytes: number; readonly totalBytes: number;
  readonly warnings: readonly PromptSizeWarning[]; readonly provenance: PromptFileProvenance;
}
export interface ProjectPromptEntryOutcome {
  readonly id: string; readonly enabled: boolean; readonly order: number;
  readonly state: "applied" | "absent" | "shadowed";
  readonly shadowedByPath: string | null; readonly shadowScope: "same-dir" | "ancestor" | null;
}
export interface ProjectPromptFileOptions {
  readonly targetPath: string; readonly allowedRootDir?: string; readonly entries: readonly ManagedPromptEntry[];
  readonly provenance?: PromptFileProvenance | null; readonly reorder?: boolean;
  readonly removeIds?: readonly string[]; readonly removeUnlisted?: boolean;
  readonly warnThresholdBytes?: number; readonly writeWhenShadowed?: boolean;
  readonly shadowOptions?: AgentsOverrideSearchOptions;
}
export interface ProjectPromptFileResult {
  readonly targetPath: string; readonly changed: boolean; readonly deleted: boolean;
  readonly shadowed: boolean; readonly shadowedByPath: string | null; readonly shadowScope: "same-dir" | "ancestor" | null;
  readonly text: string; readonly sha256: string; readonly orderedIds: readonly string[];
  readonly activeIds: readonly string[]; readonly removedIds: readonly string[];
  readonly entries: readonly ProjectPromptEntryOutcome[]; readonly managedBytes: number;
  readonly totalBytes: number; readonly warnings: readonly PromptSizeWarning[]; readonly provenance: PromptFileProvenance;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function isReparseEntry(targetPath: string): boolean {
  if (!NATIVE_REPARSE_PROBE) return false;
  try { return isWindowsReparsePoint(targetPath); }
  catch { throw new HubPromptFenceError("SYMLINK_REJECTED", `unable to verify reparse attributes: "${targetPath}"`, targetPath); }
}

function translatePathError(error: unknown, targetPath: string): never {
  if (error instanceof HubSkillPathError) {
    const code = error.code === "UNSUPPORTED_FILE_TYPE" ? "NOT_REGULAR_FILE" : "SYMLINK_REJECTED";
    throw new HubPromptFenceError(code, error.message, targetPath);
  }
  throw error;
}

export function decodeStrictUtf8(bytes: Uint8Array, targetPath?: string): string {
  // SECURITY: ignoreBOM preserves offset-0 UTF-8 BOM verbatim for exact 0-byte ON->OFF round-trips.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try { return decoder.decode(bytes); }
  catch {
    throw new HubPromptFenceError("INVALID_UTF8", `refusing non-UTF-8 prompt file${targetPath ? `: "${targetPath}"` : ""}`, targetPath);
  }
}

export function assertValidUtf16String(text: string, label = "prompt text"): void {
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdfff && code === unit) {
      throw new HubPromptFenceError("INVALID_SURROGATE", `${label} contains an unpaired UTF-16 surrogate`);
    }
    i += code > 0xffff ? 2 : 1;
  }
}

export function validatePromptId(id: string): string {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_PROMPT_ID_LENGTH) {
    throw new HubPromptFenceError("INVALID_PROMPT_ID", `prompt id must be 1..=${MAX_PROMPT_ID_LENGTH} ASCII characters`);
  }
  if (!PROMPT_ID_RE.test(id)) throw new HubPromptFenceError("INVALID_PROMPT_ID", `prompt id "${id}" contains disallowed characters`);
  return id;
}

function assertPromptBodySafe(content: string): void {
  assertValidUtf16String(content, "prompt content");
  if (content.includes("<!-- opencodex:begin") || content.includes("<!-- opencodex:end")) {
    throw new HubPromptFenceError("MARKER_IN_CONTENT", "prompt content must not contain opencodex fence markers");
  }
}

function detectDominantEol(text: string): "\n" | "\r\n" {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") { if (i > 0 && text[i - 1] === "\r") crlf += 1; else lf += 1; }
  }
  return crlf > lf ? "\r\n" : "\n";
}

function stripLineEnding(line: string): string {
  const noLf = line.endsWith("\n") ? line.slice(0, -1) : line;
  return noLf.endsWith("\r") ? noLf.slice(0, -1) : noLf;
}

function parseBeginLine(bareLine: string, allowBom: boolean): string | null {
  const trimmed = allowBom && bareLine.startsWith(UTF8_BOM) ? bareLine.slice(1) : bareLine;
  if (trimmed.startsWith(PROMPT_FENCE_BEGIN_PREFIX)) {
    if (!trimmed.endsWith(PROMPT_FENCE_BEGIN_SUFFIX)) {
      throw new HubPromptFenceError("MALFORMED_FENCE", "malformed opencodex prompt begin marker");
    }
    return validatePromptId(trimmed.slice(PROMPT_FENCE_BEGIN_PREFIX.length, -PROMPT_FENCE_BEGIN_SUFFIX.length));
  }
  if (trimmed.includes("<!-- opencodex:begin")) {
    throw new HubPromptFenceError("MALFORMED_FENCE", "malformed opencodex prompt begin marker");
  }
  return null;
}

function isEndLine(bareLine: string, allowBom: boolean): boolean {
  const trimmed = allowBom && bareLine.startsWith(UTF8_BOM) ? bareLine.slice(1) : bareLine;
  if (trimmed === PROMPT_FENCE_END_MARKER) return true;
  if (trimmed.includes("<!-- opencodex:end")) {
    throw new HubPromptFenceError("MALFORMED_FENCE", "malformed opencodex prompt end marker");
  }
  return false;
}

export function findPromptFences(text: string): PromptFenceSpan[] {
  const fences: PromptFenceSpan[] = [];
  const seenIds = new Set<string>();
  let open: { id: string; start: number; contentStart: number } | null = null;
  let offset = 0;

  while (offset < text.length) {
    const lineStart = offset;
    const nlIndex = text.indexOf("\n", offset);
    const lineEnd = nlIndex === -1 ? text.length : nlIndex + 1;
    offset = lineEnd;

    const line = text.slice(lineStart, lineEnd);
    const bare = stripLineEnding(line);
    const atFileStart = lineStart === 0;
    const beginId = parseBeginLine(bare, atFileStart);
    if (beginId !== null) {
      if (open !== null) throw new HubPromptFenceError("MALFORMED_FENCE", "nested opencodex prompt fence is not allowed");
      if (seenIds.has(beginId)) throw new HubPromptFenceError("DUPLICATE_FENCE", `duplicate opencodex prompt fence "${beginId}"`);
      seenIds.add(beginId);
      const effectiveStart = atFileStart && line.startsWith(UTF8_BOM) ? UTF8_BOM.length : lineStart;
      open = { id: beginId, start: effectiveStart, contentStart: lineEnd };
      continue;
    }
    if (isEndLine(bare, atFileStart)) {
      if (open === null) throw new HubPromptFenceError("MALFORMED_FENCE", "orphan opencodex prompt end marker");
      fences.push({ id: open.id, start: open.start, end: lineEnd, contentStart: open.contentStart, contentEnd: lineStart });
      open = null;
    }
  }
  if (open !== null) throw new HubPromptFenceError("MALFORMED_FENCE", `unclosed opencodex prompt fence "${open.id}"`);
  return fences;
}

function renderFenceBlock(id: string, content: string, eol: "\n" | "\r\n", trailingEol: boolean): string {
  const unified = content.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const body = unified.length === 0 ? "" : (eol === "\r\n" ? unified.replaceAll("\n", "\r\n") : unified);
  const parts = [`${PROMPT_FENCE_BEGIN_PREFIX}${id}${PROMPT_FENCE_BEGIN_SUFFIX}${eol}`];
  if (body.length > 0) parts.push(`${body}${eol}`);
  parts.push(PROMPT_FENCE_END_MARKER);
  if (trailingEol) parts.push(eol);
  return parts.join("");
}

function resolveInitialProvenance(
  text: string,
  existingProvenance: PromptFileProvenance | null | undefined,
  createdByOcx: boolean,
): PromptFileProvenance {
  if (existingProvenance) return existingProvenance;
  const needsSyntheticEol = text.length > 0 && text !== UTF8_BOM && !text.endsWith("\n");
  return { version: 1, createdByOcx, absentEofNewlineSha256: needsSyntheticEol ? sha256Text(text) : null, eol: detectDominantEol(text) };
}

export const serializePromptProvenance = (provenance: PromptFileProvenance): string => JSON.stringify(provenance);

export function parsePromptProvenance(raw: string | null | undefined): PromptFileProvenance | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PromptFileProvenance>;
    if (
      parsed.version !== 1 || typeof parsed.createdByOcx !== "boolean"
      || (parsed.absentEofNewlineSha256 !== null && typeof parsed.absentEofNewlineSha256 !== "string")
      || (parsed.eol !== "\n" && parsed.eol !== "\r\n")
    ) return null;
    return { version: 1, createdByOcx: parsed.createdByOcx, absentEofNewlineSha256: parsed.absentEofNewlineSha256, eol: parsed.eol };
  } catch { return null; }
}

function maybeStripSyntheticEofNewline(text: string, provenance: PromptFileProvenance): string {
  if (provenance.absentEofNewlineSha256 === null) return text;
  const candidate = text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : null;
  return candidate !== null && sha256Text(candidate) === provenance.absentEofNewlineSha256 ? candidate : text;
}

export function upsertPromptFence(
  text: string, id: string, content: string, provenance?: PromptFileProvenance | null,
): PromptFenceTransformResult {
  validatePromptId(id);
  assertValidUtf16String(text, "target prompt file");
  assertPromptBodySafe(content);
  const fences = findPromptFences(text);
  const nextProvenance = resolveInitialProvenance(text, provenance, false);
  const eol = nextProvenance.eol;

  const existing = fences.find(fence => fence.id === id);
  if (existing) {
    const replacement = renderFenceBlock(id, content, eol, text.slice(existing.start, existing.end).endsWith("\n"));
    if (text.slice(existing.start, existing.end) === replacement) return { text, changed: false, provenance: nextProvenance };
    return { text: `${text.slice(0, existing.start)}${replacement}${text.slice(existing.end)}`, changed: true, provenance: nextProvenance };
  }
  const block = renderFenceBlock(id, content, eol, true);
  const separator = text.length > 0 && text !== UTF8_BOM && !text.endsWith("\n") ? eol : "";
  return { text: `${text}${separator}${block}`, changed: true, provenance: nextProvenance };
}

export function removePromptFence(
  text: string, id: string, provenance?: PromptFileProvenance | null,
): PromptFenceTransformResult {
  validatePromptId(id);
  assertValidUtf16String(text, "target prompt file");
  const fences = findPromptFences(text);
  const nextProvenance = resolveInitialProvenance(text, provenance, false);
  const existing = fences.find(fence => fence.id === id);
  if (!existing) return { text, changed: false, provenance: nextProvenance };
  let out = `${text.slice(0, existing.start)}${text.slice(existing.end)}`;
  if (fences.length === 1) out = maybeStripSyntheticEofNewline(out, nextProvenance);
  return { text: out, changed: true, provenance: nextProvenance };
}

const compareManagedEntries = (a: ManagedPromptEntry, b: ManagedPromptEntry): number =>
  ((a.order ?? 0) - (b.order ?? 0)) || compareCodeUnits(a.id, b.id);

function stripAllFencesPreservingUserText(text: string, fences: readonly PromptFenceSpan[]): {
  readonly userText: string; readonly insertionOffset: number;
} {
  if (fences.length === 0) return { userText: text, insertionOffset: text.length };
  let out = "";
  let cursor = 0;
  let allContiguous = true;
  for (let i = 0; i < fences.length; i += 1) {
    const fence = fences[i]!;
    if (i > 0 && fence.start !== fences[i - 1]!.end) allContiguous = false;
    out += text.slice(cursor, fence.start);
    cursor = fence.end;
  }
  out += text.slice(cursor);
  return { userText: out, insertionOffset: allContiguous ? fences[0]!.start : out.length };
}

function sumManagedBytes(text: string, fences: readonly PromptFenceSpan[]): number {
  let bytes = 0;
  for (const fence of fences) bytes += Buffer.byteLength(text.slice(fence.start, fence.end), "utf8");
  return bytes;
}

export function reconcilePromptFences(
  text: string, entries: readonly ManagedPromptEntry[], options: ReconcilePromptFencesOptions = {},
): ReconcilePromptFencesResult {
  assertValidUtf16String(text, "target prompt file");
  const seenInputIds = new Set<string>();
  for (const entry of entries) {
    validatePromptId(entry.id);
    if (seenInputIds.has(entry.id)) throw new HubPromptFenceError("DUPLICATE_FENCE", `duplicate managed prompt id "${entry.id}"`);
    seenInputIds.add(entry.id);
    if (entry.enabled !== false) assertPromptBodySafe(entry.content);
  }
  for (const removeId of options.removeIds ?? []) validatePromptId(removeId);

  const initialFences = findPromptFences(text);
  const provenance = resolveInitialProvenance(text, options.provenance, false);
  const eol = provenance.eol;
  const activeEntries = entries.filter(entry => entry.enabled !== false).sort(compareManagedEntries);
  const activeIdSet = new Set(activeEntries.map(entry => entry.id));
  const explicitRemovals = new Set<string>([
    ...(options.removeIds ?? []),
    ...entries.filter(entry => entry.enabled === false).map(entry => entry.id),
  ]);
  const removedIds = initialFences
    .filter(f => explicitRemovals.has(f.id) || (options.removeUnlisted && !activeIdSet.has(f.id)))
    .map(f => f.id);

  let nextText = text;
  if (options.reorder) {
    const survivingUnlisted = options.removeUnlisted ? [] : initialFences
      .filter(f => !activeIdSet.has(f.id) && !explicitRemovals.has(f.id))
      .map(f => ({ id: f.id, content: text.slice(f.contentStart, f.contentEnd) }));
    const orderedBlocks = [...activeEntries.map(e => ({ id: e.id, content: e.content })), ...survivingUnlisted];
    const { userText, insertionOffset } = stripAllFencesPreservingUserText(text, initialFences);
    if (orderedBlocks.length === 0) {
      nextText = maybeStripSyntheticEofNewline(userText, provenance);
    } else {
      const prefix = userText.slice(0, insertionOffset);
      const rendered = orderedBlocks.map(item => renderFenceBlock(item.id, item.content, eol, true)).join("");
      const separator = prefix.length > 0 && prefix !== UTF8_BOM && !prefix.endsWith("\n") ? eol : "";
      nextText = `${prefix}${separator}${rendered}${userText.slice(insertionOffset)}`;
    }
  } else {
    for (const id of removedIds) nextText = removePromptFence(nextText, id, provenance).text;
    for (const entry of activeEntries) nextText = upsertPromptFence(nextText, entry.id, entry.content, provenance).text;
  }

  const finalFences = findPromptFences(nextText);
  const managedBytes = sumManagedBytes(nextText, finalFences);
  const totalBytes = Buffer.byteLength(nextText, "utf8");
  const thresholdBytes = options.warnThresholdBytes ?? DEFAULT_PROMPT_AGGREGATE_WARN_BYTES;
  const warnings: PromptSizeWarning[] = totalBytes > thresholdBytes
    ? [{
      code: "AGGREGATE_SIZE_WARNING", managedBytes, totalBytes, thresholdBytes,
      message: `prompt file aggregate size (${totalBytes} bytes) exceeds warning threshold (${thresholdBytes} bytes)`,
    }]
    : [];

  return {
    text: nextText, changed: nextText !== text, orderedIds: activeEntries.map(e => e.id),
    activeIds: finalFences.map(f => f.id), removedIds, managedBytes, totalBytes, warnings, provenance,
  };
}

function readExistingPromptFileRaw(targetPath: string): { readonly exists: boolean; readonly bytes: Uint8Array; readonly mode: number } {
  let stat;
  try { stat = lstatSync(targetPath); }
  catch (error) { if (isMissingPathError(error)) return { exists: false, bytes: new Uint8Array(0), mode: 0o644 }; throw error; }
  if (stat.isSymbolicLink() || isReparseEntry(targetPath)) {
    throw new HubPromptFenceError("SYMLINK_REJECTED", `refusing to read symlinked prompt file: "${targetPath}"`, targetPath);
  }
  if (!stat.isFile()) {
    throw new HubPromptFenceError("NOT_REGULAR_FILE", `prompt target is not a regular file: "${targetPath}"`, targetPath);
  }
  try {
    const { bytes, mode } = readRegularFileNoFollow(targetPath);
    return { exists: true, bytes, mode };
  } catch (error) {
    translatePathError(error, targetPath);
  }
}

function writePromptFileAtomicPreservingMode(targetPath: string, text: string, mode: number, allowedRootDir?: string): void {
  const parentDir = dirname(targetPath);
  try {
    if (allowedRootDir !== undefined) ensureSafeDirectoryChain(allowedRootDir, parentDir, 0o755);
    else ensureSafeDirectoryChain(findNearestExistingAncestor(parentDir), parentDir, 0o755);
  } catch (error) { translatePathError(error, targetPath); }

  const tmpPath = join(parentDir, `.ocx-prompt.${process.pid}.${nextAtomicTempSequence()}.${randomUUID()}.tmp`);
  const fd = openSync(tmpPath, "wx", mode);
  try {
    if (process.platform !== "win32") fchmodSync(fd, mode);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmpPath); } catch { /* cleanup best-effort */ }
    throw error;
  }
  closeSync(fd);
  try { retryWindowsFileOperation({ run: () => renameSync(tmpPath, targetPath) }); }
  catch (error) { try { unlinkSync(tmpPath); } catch { /* cleanup best-effort */ } throw error; }
  syncParentDirectory(targetPath);
}

export function projectPromptFile(options: ProjectPromptFileOptions): ProjectPromptFileResult {
  const resolvedTarget = resolve(options.targetPath);
  try {
    if (options.allowedRootDir) assertNoSymlinkInChain(options.allowedRootDir, resolvedTarget);
    else findNearestExistingAncestor(resolvedTarget);
  } catch (error) { translatePathError(error, resolvedTarget); }

  const raw = readExistingPromptFileRaw(resolvedTarget);
  const originalText = raw.exists ? decodeStrictUtf8(raw.bytes, resolvedTarget) : "";
  const initialProvenance = resolveInitialProvenance(originalText, options.provenance, !raw.exists);
  const shadow = detectAgentsOverrideShadow(resolvedTarget, options.shadowOptions);
  const fullReconciled = reconcilePromptFences(originalText, options.entries, {
    provenance: initialProvenance, reorder: options.reorder, removeIds: options.removeIds,
    removeUnlisted: options.removeUnlisted, warnThresholdBytes: options.warnThresholdBytes,
  });

  // When shadowed without writeWhenShadowed, permit only removal of disabled/unlisted fences.
  const effectiveReconciled = shadow.shadowed && options.writeWhenShadowed !== true
    ? (fullReconciled.removedIds.length > 0
      ? reconcilePromptFences(originalText, [], {
        provenance: initialProvenance, removeIds: fullReconciled.removedIds,
        warnThresholdBytes: options.warnThresholdBytes,
      })
      : { ...fullReconciled, text: originalText, changed: false, removedIds: [] })
    : fullReconciled;

  let finalText = originalText;
  let deleted = false;
  let changed = false;
  if (effectiveReconciled.changed) {
    if (initialProvenance.createdByOcx && effectiveReconciled.text.length === 0 && effectiveReconciled.activeIds.length === 0) {
      if (raw.exists) { unlinkSync(resolvedTarget); syncParentDirectory(resolvedTarget); deleted = true; }
      finalText = "";
      changed = raw.exists;
    } else {
      writePromptFileAtomicPreservingMode(resolvedTarget, effectiveReconciled.text, raw.mode, options.allowedRootDir);
      finalText = effectiveReconciled.text;
      changed = true;
    }
  }

  const finalFences = findPromptFences(finalText);
  const activeSet = new Set(finalFences.map(fence => fence.id));
  const entryOutcomes: ProjectPromptEntryOutcome[] = [...options.entries].sort(compareManagedEntries).map(entry => {
    const enabled = entry.enabled !== false;
    const state: ProjectPromptEntryOutcome["state"] = shadow.shadowed && enabled
      ? "shadowed"
      : activeSet.has(entry.id) ? "applied" : "absent";
    return {
      id: entry.id, enabled, order: entry.order ?? 0, state,
      shadowedByPath: shadow.shadowed ? shadow.shadowedByPath : null,
      shadowScope: shadow.shadowed ? shadow.scope : null,
    };
  });

  return {
    targetPath: resolvedTarget, changed, deleted, shadowed: shadow.shadowed,
    shadowedByPath: shadow.shadowedByPath, shadowScope: shadow.scope,
    text: finalText, sha256: sha256Text(finalText), orderedIds: fullReconciled.orderedIds,
    activeIds: [...activeSet], removedIds: effectiveReconciled.removedIds,
    entries: entryOutcomes, managedBytes: sumManagedBytes(finalText, finalFences),
    totalBytes: Buffer.byteLength(finalText, "utf8"), warnings: fullReconciled.warnings,
    provenance: initialProvenance,
  };
}
