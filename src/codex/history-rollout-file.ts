/**
 * Legacy Codex rollout files.
 *
 * `history-provider.ts` still owns the SQLite history rows. This file owns
 * the rollout on disk: the first session line, a bounded tail, and the
 * refusal to rewrite a file the native writer has already paginated.
 */
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { sameFileIdentity, type FileIdentity } from "../lib/file-identity";
import { parseSessionMetaLine } from "./history-rollout-read";

/**
 * Patch the `model_provider` value inside the FIRST line of a rollout *in place, length-preserving*.
 *
 * Why this exists in addition to {@link appendRolloutLine}: Codex resolves a thread's provider via
 * two different readers. The SQLite replay path folds every `session_meta` line last-writer-wins
 * (covered by appending a trailing meta), but `read_session_meta_line` reads only the FIRST line
 * and `update_thread_metadata` clones it when the app later writes git/memory-mode metadata
 * (codex-rs `thread-store/src/local/update_thread_metadata.rs`). If the first line still says
 * `opencodex` after a native restore, that clone re-appends `opencodex` and last-writer-wins
 * resurrects the routed provider. So a durable restore must also fix line 1.
 *
 * Safety: Codex parses each rollout line as `serde_json::from_str(line.trim())`, which tolerates
 * insignificant JSON whitespace. We therefore replace the provider value and pad the removed bytes
 * with spaces so the line's byte length is unchanged. Equal length means we can write at offset 0
 * with no truncate and no inode swap, so this composes safely with the app's cached append handle.
 * A previous shrink leaves JSON whitespace in the token slot. That padding is part of the slot,
 * so an exact restore can later grow "openai" back to "opencodex" without moving any bytes.
 *
 * Distinguishes an already-correct line from an unsafe one so exact restore never consumes its
 * manifest after only the trailing metadata was repaired.
 */
export type FirstLineProviderResult = "current" | "patched" | "unsafe";

type FirstLineProviderPlan =
  | { readonly state: "current" }
  | { readonly state: "patchable"; readonly patchedLine: string }
  | { readonly state: "unsafe" };

export function readFirstRolloutLine(fd: number): string | null {
  // session_meta lines embed base_instructions and can be tens of KB; grow until the line
  // actually ends rather than imposing a small fixed probe that would reject valid history.
  // Chunks are joined once. Concatenating the accumulated buffer on every read copied a
  // multi-megabyte line once per chunk, the same quadratic the tail reader below avoids.
  const CHUNK = 1 << 16;
  const MAX_FIRST_LINE = 1 << 24;
  const chunks: Buffer[] = [];
  let collected = 0;
  let nlIndex = -1;
  let pos = 0;
  while (nlIndex === -1) {
    const chunk = Buffer.alloc(CHUNK);
    const read = readSync(fd, chunk, 0, CHUNK, pos);
    if (read === 0) break;
    const slice = chunk.subarray(0, read);
    const localNl = slice.indexOf(0x0a);
    if (localNl !== -1) nlIndex = collected + localNl;
    chunks.push(slice);
    collected += read;
    pos += read;
    if (collected > MAX_FIRST_LINE) return null;
  }
  if (nlIndex === -1) return null;
  return Buffer.concat(chunks, collected).subarray(0, nlIndex).toString("utf8");
}

/**
 * Bounded tail of complete JSONL lines, newest-last.
 *
 * Used to refuse a rollout that *became* paginated after a legacy first line
 * (#4311). Line 1 can still look writable after a newer Codex migrates the
 * thread in place, and the native projector then dies on the first
 * out-of-sequence ordinal a legacy append introduces. Every record written
 * after such a migration carries an ordinal, so the newest records are where
 * the evidence is.
 *
 * Inspect records touching the last 1 MiB, including the record crossing
 * its left boundary. A short compensating metadata append can follow it.
 */
const ROLLOUT_TAIL_WINDOW_BYTES = 1 << 20;
const MAX_ROLLOUT_TAIL_BYTES = 1 << 24;

export function readRolloutTailCompleteLines(fd: number): string[] | null {
  const size = Number(fstatSync(fd).size);
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  let start = Math.max(0, size - ROLLOUT_TAIL_WINDOW_BYTES);
  const floor = Math.max(0, size - MAX_ROLLOUT_TAIL_BYTES - 1);
  let step = 4096;
  while (start > floor) {
    const length = Math.min(start - floor, step);
    start -= length;
    const prefix = Buffer.alloc(length);
    if (readSync(fd, prefix, 0, length, start) !== length) return null;
    const newline = prefix.lastIndexOf(0x0a);
    if (newline !== -1) {
      start += newline + 1;
      break;
    }
    step *= 2;
  }
  if (size - start > MAX_ROLLOUT_TAIL_BYTES) return null;
  const window = Buffer.alloc(size - start);
  if (readSync(fd, window, 0, window.length, start) !== window.length) return null;
  // The writer appends a JSON line without a leading separator.
  if (window.at(-1) !== 0x0a) return null;
  return window.toString("utf8").split("\n").filter(line => line.length > 0);
}

function planFirstLineProvider(firstLine: string, expectedId: string, provider: string): FirstLineProviderPlan {
  const meta = parseSessionMetaLine(firstLine);
  if (!meta || meta.record.payload.id !== expectedId) return { state: "unsafe" };
  if (meta.record.payload.model_provider === provider) return { state: "current" };

  // Include JSON whitespace after the value. A prior length-preserving shrink stores its spare
  // bytes there, so the exact reverse restore may grow back into that padding.
  const match = firstLine.match(/"model_provider"\s*:\s*"([^"\\]*)"[ \t]*/);
  if (!match || match.index === undefined) return { state: "unsafe" };
  const oldToken = match[0];
  const newCore = `"model_provider":"${provider}"`;
  if (Buffer.byteLength(newCore, "utf8") > Buffer.byteLength(oldToken, "utf8")) return { state: "unsafe" };
  const pad = " ".repeat(Buffer.byteLength(oldToken, "utf8") - Buffer.byteLength(newCore, "utf8"));
  const patchedLine = firstLine.slice(0, match.index) + newCore + pad + firstLine.slice(match.index + oldToken.length);
  if (Buffer.byteLength(patchedLine, "utf8") !== Buffer.byteLength(firstLine, "utf8")) return { state: "unsafe" };
  const reparsed = parseSessionMetaLine(patchedLine);
  if (!reparsed
    || reparsed.record.payload.id !== expectedId
    || reparsed.record.payload.model_provider !== provider) return { state: "unsafe" };
  return { state: "patchable", patchedLine };
}

export function inspectFirstLineProvider(path: string, expectedId: string, provider: string): "current" | "patchable" | "unsafe" {
  if (!existsSync(path)) return "unsafe";
  const fd = openSync(path, "r");
  try {
    const firstLine = readFirstRolloutLine(fd);
    return firstLine === null ? "unsafe" : planFirstLineProvider(firstLine, expectedId, provider).state;
  } finally {
    closeSync(fd);
  }
}

export function readFirstLineProviderValue(path: string, expectedId: string): string | null {
  if (!existsSync(path)) return null;
  const fd = openSync(path, "r");
  try {
    const firstLine = readFirstRolloutLine(fd);
    if (firstLine === null) return null;
    const meta = parseSessionMetaLine(firstLine);
    if (!meta || meta.record.payload.id !== expectedId) return null;
    return typeof meta.record.payload.model_provider === "string"
      ? meta.record.payload.model_provider
      : null;
  } finally {
    closeSync(fd);
  }
}

export function patchFirstLineProviderInPlace(
  path: string, expectedId: string, provider: string,
  expectedIdentity: FileIdentity,
): FirstLineProviderResult {
  historyAppendHooks?.beforeFirstLineOpen?.(path);
  const fd = openSync(path, "r+");
  try {
    const assertIdentity = (): void => {
      assertHistoryDescriptorIdentity(path, fd);
      const held = fstatSync(fd, { bigint: true });
      if (!sameFileIdentity(held, expectedIdentity)) {
        throw new CodexHistoryIntegrityError("history_rollout_identity_changed");
      }
    };
    assertIdentity();
    assertLegacyHistoryWritable(path, fd);
    const firstLine = readFirstRolloutLine(fd);
    if (firstLine === null) return "unsafe";
    const plan = planFirstLineProvider(firstLine, expectedId, provider);
    if (plan.state === "unsafe") return "unsafe";
    if (plan.state === "current") return "current";
    const out = Buffer.from(plan.patchedLine, "utf8");
    historyAppendHooks?.beforeFirstLineWrite?.(path);
    assertIdentity();
    assertLegacyHistoryWritable(path, fd);
    let offset = 0;
    while (offset < out.length) {
      offset += writeSync(fd, out, offset, out.length - offset, offset);
    }
    try { fsyncSync(fd); } catch { /* best-effort durability */ }
    historyAppendHooks?.afterFirstLineWrite?.(path);
    assertIdentity();
    return "patched";
  } finally {
    closeSync(fd);
  }
}


export class CodexHistoryIntegrityError extends Error {
  constructor(
    code: string,
    readonly progress: { readonly rows: number; readonly files: number } = { rows: 0, files: 0 },
  ) {
    super(code);
    this.name = "CodexHistoryIntegrityError";
  }
}

/** Paginated ordinals and projection offsets belong to Codex's live writer.
 * O_APPEND does not allocate an ordinal or update that writer's in-memory cursor.
 * Refuse before changing the DB, manifest, or first-line provider; never guess N+1.
 */
/**
 * The one refusal reason that means "the native writer owns this history", as opposed
 * to "something is wrong". It is a stand-down for the relabel unit on apply
 * (`src/codex/inject.ts`) and for the history half of a restore; every other reason is
 * a hard refusal in both directions.
 *
 * Exported as a constant rather than repeated as a literal because the apply and restore
 * directions have to agree on it exactly. They drifted once already: apply learned to
 * stand down while restore kept refusing, which is how #4812's uninstall deadlock
 * survived the fix that was supposed to end it.
 */
export const HISTORY_RELABEL_STANDS_DOWN = "history_paginated_requires_native_writer";

/**
 * The narrower reason: a provider-table transition found an `openai`-tagged row Codex has
 * already paginated. It is not a plain stand-down, because the transition also takes the root
 * `openai_base_url` out, and that combination would send the conversation to Codex's built-in
 * OpenAI endpoint rather than this proxy.
 *
 * A constant for the same reason as the one above: `src/codex/inject/paginated-openai-compat.ts`
 * decides what to do about it, and a literal repeated in two files is how the pair drifts apart.
 */
export const HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE = "history_paginated_openai_requires_native_writer";

/**
 * The same paginated `openai` rows, found while the resolved Codex is 0.166 or later (#8191).
 * Those builds resume or list a thread only under the provider it was created with, so the retained
 * root override no longer keeps these rows reachable once the default provider changes. A hard
 * refusal: nothing is relabeled or rewritten, and the transition does not happen.
 */
export const HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED = "history_paginated_openai_provider_locked";

export function assertLegacyHistoryRecord(line: string): void {
  let value: unknown;
  try { value = JSON.parse(line); } catch { throw new CodexHistoryIntegrityError("history_rollout_record_invalid"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CodexHistoryIntegrityError("history_rollout_record_invalid");
  }
  const record = value as Record<string, unknown>;
  const payload = record.payload;
  if (Object.hasOwn(record, "ordinal") || (payload !== null && typeof payload === "object" && (payload as Record<string, unknown>).history_mode === "paginated")) {
    throw new CodexHistoryIntegrityError(HISTORY_RELABEL_STANDS_DOWN);
  }
}

export function assertHistoryDescriptorIdentity(path: string, fd: number): void {
  const held = fstatSync(fd, { bigint: true });
  let current: import("node:fs").BigIntStats;
  try { current = lstatSync(path, { bigint: true }); } catch { throw new CodexHistoryIntegrityError("history_rollout_identity_changed"); }
  if (!current.isFile() || current.isSymbolicLink() || !sameFileIdentity(current, held)) {
    throw new CodexHistoryIntegrityError("history_rollout_identity_changed");
  }
}

let historyAppendHooks: {
  beforeWrite?: (path: string) => void;
  afterWrite?: (path: string) => void;
  beforeFirstLineOpen?: (path: string) => void;
  beforeFirstLineWrite?: (path: string) => void;
  afterFirstLineWrite?: (path: string) => void;
} | undefined;

export function noteHistoryAppend(phase: "beforeWrite" | "afterWrite", path: string): void {
  historyAppendHooks?.[phase]?.(path);
}
export function setHistoryAppendHooksForTests(hooks: typeof historyAppendHooks): void { historyAppendHooks = hooks; }

export function hasLegacyRolloutFile(path: string): boolean {
  if (!path) return false;
  if (existsSync(path)) {
    if (path.endsWith(".jsonl.zst")) throw new CodexHistoryIntegrityError("history_rollout_uninspectable");
    return true;
  }
  // Codex can retain the plain path in SQLite while storing its compressed sibling.
  if (path.endsWith(".jsonl") && existsSync(path + ".zst")) {
    throw new CodexHistoryIntegrityError("history_rollout_uninspectable");
  }
  return false;
}

export function tolerateMissingRollout(error: unknown, path: string): void {
  if ((error as NodeJS.ErrnoException)?.code !== "ENOENT" || hasLegacyRolloutFile(path)) throw error;
}

export function assertLegacyHistoryWritable(path: string, heldFd?: number): void {
  if (!hasLegacyRolloutFile(path)) return;
  const fd = heldFd ?? openSync(path, "r");
  try {
    assertHistoryDescriptorIdentity(path, fd);
    const first = readFirstRolloutLine(fd);
    if (!first) throw new CodexHistoryIntegrityError("history_rollout_record_invalid");
    assertLegacyHistoryRecord(first);
    // Line 1 is not enough: a newer Codex can migrate a live rollout in place,
    // leaving the original session_meta and writing ordinals / history_mode only
    // onto later records (#4311). The native projector then stops at the first
    // cloned ordinal-0 append. Inspect a bounded window of the newest records
    // and refuse before any mutation of the rollout, the row, or the manifest.
    const tail = readRolloutTailCompleteLines(fd);
    if (!tail?.length) throw new CodexHistoryIntegrityError("history_rollout_uninspectable");
    const last = tail[tail.length - 1];
    if (!last) throw new CodexHistoryIntegrityError("history_rollout_record_invalid");
    if (last !== first) assertLegacyHistoryRecord(last);
    // Cheap filter: only re-parse tail lines that look paginated. Needed because
    // a compensating append can make the last line look legacy again while an
    // earlier-in-tail native conversion still carries ordinals (#4311).
    for (const line of tail) {
      if (line === first || line === last) continue;
      if (line.includes("\"ordinal\"") || line.includes("\"history_mode\"")) {
        assertLegacyHistoryRecord(line);
      }
    }
  } finally {
    if (heldFd === undefined) closeSync(fd);
  }
}

/** A store with history_mode can migrate legacy rows while Codex is running.
 * Refuse the entire external mutation, not only rows already marked paginated.
 */
export function assertLegacyHistoryStore(db: Database): void {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(threads)").all();
  if (columns.some(column => column.name === "history_mode")) {
    throw new CodexHistoryIntegrityError(HISTORY_RELABEL_STANDS_DOWN);
  }
}
