/**
 * The filesystem seam shared by the reader and the writer.
 *
 * It lives in WP2 rather than beside the writer because `readIntegrationState`
 * needs it too, and a reader that disagreed with the writer about what counts
 * as an absent file is exactly how an unreadable config gets overwritten.
 *
 * Design of record: devlog/_fin/260802_client_toggle_api/021 §5-6.
 */
import { lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { canonicalizeJsonc } from "../lib/jsonc";
import { parseDotenv } from "./dotenv-source";
import { decodeGeminiCliFiles } from "./gemini-cli-document";
import { MAX_JSON_NESTING, type TargetFormat } from "./serialize";
import { atomicWriteFileNoFollow, isMissingPathError, syncParentDirectory } from "../config/atomic-write";
import type { JournalEntry } from "./journal";
import type { OwnershipRecord } from "./ownership";
import type { IntegrationClientId } from "./registry";

/**
 * A parse failure sentinel. This is deliberately ONE symbol exported from ONE
 * module: two `Symbol("parse-failed")` calls produce different values, so a
 * second declaration would not duplicate code — it would make every comparison
 * against it fail, and an unparseable config would be classified `absent` and
 * then overwritten.
 */
export const PARSE_FAILED = Symbol("parse-failed");
export const MAX_INTEGRATION_CONFIG_FILE_BYTES = 4 * 1024 * 1024;

/** Raised before any target mutation, including pending-marker creation. */
export class IntegrationWriteSizeError extends Error {}

/**
 * What `JSON.parse` has already discarded by the time we hold the parsed value,
 * and a rewrite would therefore silently change. Both classes are invisible in
 * the parsed object, which is why this scans the RAW text — same reasoning as
 * the TOML inf/nan guard below.
 *
 * Numbers: `1e999` overflows to Infinity (a rewrite bakes in `null` — the merge
 * layer's JSON clone does it even before the serializer could refuse), `1e-9999`
 * underflows to `+0`, an integer literal may have been rounded (a rewrite then
 * hands consumers that read JSON integers exactly — python, jq, BigInt revivers
 * — a different value), and `-0` re-serializes as `0`. Only literals whose value
 * actually changed are refused: `1e21`, `1e-320` or 2^54 round-trip exactly and
 * stay usable.
 *
 * Duplicate members: `{"a":1,"a":2}` parses to a single `a`, so rewriting the
 * document DELETES the earlier member. That is content loss, not the formatting
 * normalization we promise, and this classifier is what makes the rewrite of a
 * user-edited file reachable at all — so it fails closed here.
 *
 * Depth: the same pass counts container nesting against MAX_JSON_NESTING
 * (shared with the serializer, see serialize.ts). JSON.parse handles hundreds
 * of thousands of levels iteratively, but the downstream merge and
 * JSON.stringify recurse — a 100KB file nested 50k deep sailed through parse
 * and guard, then blew up serialization with a raw RangeError after a
 * multi-GB allocation spike. A hand-written scan rather than a JSON.parse
 * source-access reviver on purpose: the reviver walk recurses internally, so
 * its depth limit would be an unpredictable stack size instead of this
 * deterministic ceiling.
 */
function jsonTextSafeToRewrite(text: string): boolean {
  /**
   * One frame per open container; a Set of member names for objects, null for
   * arrays. Its length is the current nesting depth.
   */
  const containers: Array<Set<string> | null> = [];
  /** The most recent string literal — the member name if a `:` follows. */
  let lastString: string | null = null;
  let inString = false;
  let escaped = false;
  let stringStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") {
        inString = false;
        lastString = text.slice(stringStart, i + 1);
      }
      continue;
    }
    if (ch === "\"") { inString = true; stringStart = i; continue; }
    if (ch === "{" || ch === "[") {
      containers.push(ch === "{" ? new Set<string>() : null);
      if (containers.length > MAX_JSON_NESTING) return false;
      lastString = null;
      continue;
    }
    if (ch === "}" || ch === "]") { containers.pop(); lastString = null; continue; }
    if (ch === ":") {
      const members = containers[containers.length - 1];
      if (members && lastString !== null) {
        /*
         * Decoded, not raw: `"a"` and `"a"` are spellings of ONE member,
         * and JSON.parse keeps only the last of them.
         */
        let name: string;
        try { name = JSON.parse(lastString) as string; } catch { return false; }
        if (members.has(name)) return false;
        members.add(name);
      }
      lastString = null;
      continue;
    }
    if (ch !== "-" && (ch < "0" || ch > "9")) continue;
    let end = i + 1;
    while (end < text.length && /[0-9+\-.eE]/.test(text[end]!)) end += 1;
    const literal = text.slice(i, end);
    i = end - 1;
    const value = Number(literal);
    if (!Number.isFinite(value)) return false;
    if (value === 0) {
      /*
       * `-0` (re-serializes as `0`) and underflow: `1e-9999` is a nonzero
       * value the parse already flattened to `+0`. The significand alone
       * decides, so genuine zero spellings (`0`, `0.0`, `0e10`) stay usable.
       */
      if (literal.startsWith("-") || /[1-9]/.test(literal.split(/[eE]/)[0]!)) return false;
    }
    /*
     * Deliberately plain digit runs only. They are the one spelling real
     * consumers read with exact integer semantics (python's json yields an
     * arbitrary-precision int, jq preserves big integer literals), so baking
     * in the rounded double changes what those consumers extract. Decimal or
     * exponent spellings of the same value (`9007199254740993e0`, `…3.0`) are
     * float semantics for every consumer — they round identically before and
     * after a rewrite, and shortest-round-trip stringify preserves what any
     * reader can observe, so refusing them would only manufacture dead ends
     * (`1e308` is not exactly representable either, yet rewrites losslessly
     * for every possible reader).
     */
    const digits = literal[0] === "-" ? literal.slice(1) : literal;
    if (/^[0-9]{16,}$/.test(digits) && BigInt(literal) !== BigInt(value)) return false;
  }
  return true;
}

/** Parse a client config, tolerating absence. PARSE_FAILED on garbage. */
export function parseConfig(
  text: string | null,
  format: TargetFormat,
  options?: { jsonc?: boolean },
): unknown | typeof PARSE_FAILED {
  if (text === null || text.trim().length === 0) return {};
  try {
    switch (format) {
      case "json": {
        /*
         * Scanned BEFORE parsing: the guard is text-only, and refusing first
         * means a hostile document is never materialized — the depth ceiling
         * would otherwise cap the rewrite only after JSON.parse had already
         * built the 50k-deep object graph. The outcome is unchanged: invalid
         * JSON still returns PARSE_FAILED, from the catch below.
         *
         * Kilo's global file is JSONC. Comments and trailing commas are
         * stripped first so the rewrite-safety scan sees JSON, not comment text.
         */
        const source = options?.jsonc ? canonicalizeJsonc(text) : text;
        if (!jsonTextSafeToRewrite(source)) return PARSE_FAILED;
        return JSON.parse(source);
      }
      case "json5": return Bun.JSON5.parse(text);
      case "yaml": return Bun.YAML.parse(text);
      case "toml": {
        /*
         * Bun's TOML parser mangles the special floats before we ever see the
         * document: `inf` comes back as the STRING "inf", `-inf` as the number
         * 0, and `nan` as "nan". Re-serializing that would write those
         * corruptions back to the user's file while reporting success — a
         * silent value change is worse than a refusal, so a document
         * containing them is treated as one we cannot safely rewrite.
         *
         * Detected on the raw text, because by the time it is parsed the
         * evidence is gone.
         */
        if (/(^|[\s,[=])[-+]?(?:inf|nan)(?=[\s,\]]|$)/mi.test(text)) return PARSE_FAILED;
        const document = Bun.TOML.parse(text);
        // TOML date/time scalars are Temporal objects with toJSON methods.
        // The merge layer JSON-clones documents, which silently turns these
        // into strings. Refuse before either status or a writer can admit a
        // lossy rewrite, including dates nested in arrays and inline tables.
        const pending: unknown[] = [document];
        while (pending.length > 0) {
          const value = pending.pop();
          if (value === null || typeof value !== "object") continue;
          if (!Array.isArray(value)) {
            const prototype = Object.getPrototypeOf(value);
            if (prototype !== Object.prototype && prototype !== null) return PARSE_FAILED;
          }
          for (const child of Object.values(value)) pending.push(child);
        }
        return document;
      }
      case "dotenv": return parseDotenv(text);
      case "dotenv+json": {
        // A file that does not exist is absent from the document, so that taking our values out removes it again.
        const files = decodeGeminiCliFiles(text);
        const settings = parseConfig(files.settings, "json", { jsonc: true });
        if (settings === PARSE_FAILED) return PARSE_FAILED;
        return {
          ...(files.env === null ? {} : { env: parseDotenv(files.env) }),
          ...(files.settings === null ? {} : { settings }),
        };
      }
    }
  } catch {
    return PARSE_FAILED;
  }
}

/** The code of a file that holds bytes no UTF-8 text has. */
export const NOT_UTF8 = "NOT_UTF8";

export type ReadResult =
  | { kind: "text"; text: string }
  | { kind: "missing" }
  | { kind: "failed"; code?: string; path?: string };

export type StatKind = "file" | "dir" | "other" | "missing" | "failed";

function lstatKind(path: string): StatKind {
  try {
    const stats = lstatSync(path);
    return stats.isFile() ? "file" : stats.isDirectory() ? "dir" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "failed";
  }
}

export interface IntegrationWriteRefusal {
  reason: "unsafe" | "copilot_linked_sessions" | "copilot_active_models" | "copilot_unsafe_settings";
  message: string;
}

export interface IntegrationIO {
  /**
   * ONLY a missing file yields `missing`. Every other failure (EACCES, EPERM,
   * EISDIR, …) yields `failed`, which callers must treat as unsafe.
   */
  readText: (path: string) => ReadResult;
  /** `failed` is distinct from `missing` for the same reason. */
  statKind: (path: string) => StatKind;
  /** Optional no-follow probe for paired-file clients. */
  lstatKind?: (path: string) => StatKind;
  /** Fails when the file no longer holds "expected", which is checked again right before it is replaced. */
  writeText: (path: string, text: string, expected?: string | null) => void;
  /** Logical targets can refuse mutations that cannot safely be journaled or applied. */
  validateWrite?: (before: string | null, next: string | null) => IntegrationWriteRefusal | null;
  /** Why nothing may be connected now, from files beside the target. Disconnect and undo never ask. */
  validateApply?: (before: string | null) => IntegrationWriteRefusal | null;
  /** The files behind a target that stands for more than one, and what each holds when the target holds "text". */
  physicalFiles?: (text: string | null) => readonly { path: string; text: string | null }[];
  /**
   * Settle a change that died between two such files. Null when the ordinary rules of recovery decide. "recorded" says
   * that the new ownership was written, so both files had been, and only putting them back can have been interrupted.
   */
  settlePartialWrite?: (
    operation: Pick<IntegrationTransaction, "entry" | "before" | "nextText" | "record" | "priorRecord">,
    recorded: boolean,
  ) => SettledPartialWrite | null;
  /** Read-only active-session model IDs observed during the latest readText. */
  readActiveModels?: () => readonly string[];
  /** Fails like "writeText" when the file no longer holds "expected". */
  removeFile: (path: string, expected?: string | null) => void;
  mkdirp: (path: string) => void;
  now: () => number;
  /** Bookkeeping seams, bound to one store so a test can redirect them. */
  appendJournal: (entry: JournalEntry) => void;
  putRecord: (record: OwnershipRecord) => void;
  dropRecord: (clientId: IntegrationClientId) => void;
  beginTransaction?: (transaction: IntegrationTransaction) => void;
  finishTransaction?: () => void;
}

export interface IntegrationTransaction {
  entry: JournalEntry;
  before: string | null;
  nextText: string | null;
  record: OwnershipRecord | null;
  priorRecord: OwnershipRecord | null;
}

export interface SettledPartialWrite {
  /** Whether the change counts as finished. Null when nothing tells, as in the table for a single file. */
  landed: boolean | null;
  /** Managed paths the record that is kept may not claim. */
  released: readonly (readonly string[])[];
  /** What the files hold, for the values of the record that is kept. A file that cannot be read is missing from it alone. */
  document: unknown;
}

export type TargetState =
  | { ok: true; before: string | null }
  | { ok: false; why: "not-regular-file" | "read-failed"; notUtf8?: string };

/** Why a target that could not be loaded is left alone, for the person who asked for the change. */
export function targetFailureMessage(configPath: string, target: Extract<TargetState, { ok: false }>): string {
  if (target.notUtf8) return `${target.notUtf8} is not UTF-8 text, and changing it would damage the characters in it; save it as UTF-8 first`;
  return target.why === "read-failed" ? `${configPath} exists but could not be read` : `${configPath} is not a regular file`;
}

/**
 * Read the target and classify the three failure shapes correctly.
 *
 * The subtle case is a `stat` that succeeds as a file and a `read` that then
 * fails: that is a real file we cannot see, and treating it as absence is how
 * an unreadable config gets clobbered.
 */
export function loadTarget(io: IntegrationIO, configPath: string): TargetState {
  // Managed client paths are a lower-trust boundary. Never inspect through a
  // final symlink that can be retargeted between this read and the eventual
  // write: when a no-follow probe exists, the named directory entry itself must
  // be a regular file or absent. `missing` stays legal so a virtual pair probe
  // (such as Cline's pair-aware statKind) can still report one absent member.
  const named = io.lstatKind?.(configPath);
  // A failed probe is uncertainty, not evidence about the entry's shape: it
  // keeps the read-failed classification the follow-probe would have produced.
  if (named === "failed") return { ok: false, why: "read-failed" };
  if (named !== undefined && named !== "file" && named !== "missing") {
    return { ok: false, why: "not-regular-file" };
  }
  const kind = io.statKind(configPath);
  if (kind === "missing") return { ok: true, before: null };
  if (kind === "failed") return { ok: false, why: "read-failed" };
  if (kind !== "file") return { ok: false, why: "not-regular-file" };
  const read = io.readText(configPath);
  if (read.kind === "text") return { ok: true, before: read.text };
  if (read.kind === "failed") return { ok: false, why: "read-failed", ...(read.code === NOT_UTF8 ? { notUtf8: read.path ?? configPath } : {}) };
  // Raced deletion between the stat and the read.
  return { ok: true, before: null };
}

/**
 * Filesystem half of the seam, split from the store-bound half so there is one
 * place that decides what a failed read or stat MEANS, and one place that
 * decides WHERE bookkeeping goes.
 */
export function fileIO(): Omit<IntegrationIO, "appendJournal" | "putRecord" | "dropRecord"> {
  const readText = (path: string): ReadResult => {
    try {
      const bytes = readBoundedRegularFileSync(path, MAX_INTEGRATION_CONFIG_FILE_BYTES);
      const text = bytes.toString("utf8");
      // In another encoding, the characters we cannot decode would be lost from the parts of the file we leave alone.
      if (!Buffer.from(text, "utf8").equals(bytes)) return { kind: "failed", code: NOT_UTF8, path };
      return { kind: "text", text };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? { kind: "missing" } : { kind: "failed", ...(code ? { code } : {}) };
    }
  };
  /**
   * The last look before a file is replaced or removed. Editors and the clients do not use our lock.
   *
   * No file system replaces or removes a file on the condition of its content. A save between this look and the system
   * call that follows it is still lost, and nothing here can prevent or notice that.
   */
  const assertStillHolds = (path: string, expected: string | null | undefined): void => {
    if (expected === undefined) return;
    const read = readText(path);
    if (read.kind === "failed" || (read.kind === "text" ? read.text : null) !== expected) throw new Error(`${path} changed meanwhile`);
  };
  return {
    lstatKind,
    readText,
    statKind: path => {
      try {
        const stats = statSync(path);
        return stats.isFile() ? "file" : stats.isDirectory() ? "dir" : "other";
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "failed";
      }
    },
    writeText: (path, text, expected) => {
      /*
       * One bound on both halves of the seam: a file past this size is one
       * readText refuses, so writing it would strand the integration against
       * its own configuration — or, for Cline's pending marker, leave a
       * transaction recovery could never read back.
       */
      const bytes = Buffer.byteLength(text, "utf8");
      if (bytes > MAX_INTEGRATION_CONFIG_FILE_BYTES) {
        throw new IntegrationWriteSizeError(
          `refusing oversized integration write to ${path}: `
          + `${bytes} bytes is past the ${MAX_INTEGRATION_CONFIG_FILE_BYTES}-byte read bound`,
        );
      }
      const kind = lstatKind(path);
      if (kind !== "file" && kind !== "missing") {
        throw new Error(`refusing unsafe integration write target: ${path}`);
      }
      assertIntegrationWriteOwnership(path);
      atomicWriteFileNoFollow(path, text, undefined, {
        // The ownership record written next must not reach the disk before the bytes it describes.
        syncBeforeRename: true,
        // The pre-check above rejects a symlink already in place; this one runs
        // inside the atomic write immediately before the rename, so a link
        // exchanged after validation is refused rather than followed. Even a
        // swap past this point can only replace the named entry, never redirect
        // the write through it.
        validateBeforeRename: target => {
          try {
            if (lstatSync(target).isSymbolicLink()) {
              throw new Error(`refusing to replace symbolic-link integration target: ${target}`);
            }
          } catch (error) {
            if (!isMissingPathError(error)) throw error;
          }
          assertStillHolds(target, expected);
        },
      });
    },
    removeFile: (path, expected) => {
      assertStillHolds(path, expected);
      rmSync(path, { force: true });
      syncParentDirectory(path);
    },
    mkdirp: path => mkdirSync(path, { recursive: true, mode: 0o700 }),
    now: () => Date.now(),
  };
}

/**
 * The full seam: filesystem behavior plus bookkeeping bound to ONE store.
 *
 * Kept together so the IO a writer uses and the store it journals into can
 * never point at different roots — that split is what let an "isolated"
 * operation mutate the real state while a test believed otherwise.
 */
export function defaultIntegrationIO(store: {
  appendJournal: IntegrationIO["appendJournal"];
  putRecord: IntegrationIO["putRecord"];
  dropRecord: IntegrationIO["dropRecord"];
}): IntegrationIO {
  return {
    ...fileIO(),
    appendJournal: entry => store.appendJournal(entry),
    putRecord: record => store.putRecord(record),
    dropRecord: clientId => store.dropRecord(clientId),
  };
}

/**
 * Refuse to replace an integration file this process does not own.
 *
 * `atomicWriteFile` writes a private temp file and renames it over the target. That is the right
 * shape for a secret — the replacement is atomic and the result is owner-only `0600` — but it also
 * means the surviving inode belongs to whoever runs opencodex. When the target is another product's
 * configuration on a shared mount, the replace quietly takes the file away from its owner. #4197 is
 * that case: opencodex at uid 1000 replaces a DSH `settings.yaml` owned by uid 987, and DSH dies with
 * `EACCES` on its next read while the restore call reports success.
 *
 * Preserving the previous uid would need a `chown` capability we usually do not have, and relaxing
 * `0600` would weaken every integration to fix one. So refuse before writing, and say what is wrong,
 * rather than succeeding into a broken state.
 *
 * Windows has no uid model here; `hardenSecretPath` owns that platform, so the check is skipped when
 * the runtime exposes no effective uid.
 */
export function assertIntegrationWriteOwnership(
  path: string,
  deps: {
    effectiveUid?: () => number | undefined;
    ownerUid?: (target: string) => number | undefined;
  } = {},
): void {
  const effectiveUid = deps.effectiveUid ?? (() =>
    typeof process.geteuid === "function" ? process.geteuid() : undefined);
  const euid = effectiveUid();
  if (euid === undefined) return;

  const ownerUid = deps.ownerUid ?? ((target: string) => {
    try {
      return statSync(target).uid;
    } catch {
      // An absent or unreadable target has no owner to dispossess; the write itself will report
      // any real failure.
      return undefined;
    }
  });
  const owner = ownerUid(path);
  if (owner === undefined || owner === euid) return;

  throw new Error(
    `refusing to replace ${path}: it belongs to uid ${owner} while opencodex runs as uid ${euid}. `
    + "An atomic replace would transfer ownership of that file and leave its owner unable to read "
    + "its own configuration. Run both under the same user, or give each one its own copy instead "
    + "of sharing the mount.",
  );
}
