/**
 * Refusal of stores written in a data format this build does not know.
 *
 * An older build that reads a newer store as empty replaces it on its next save. A store owner
 * therefore compares the version on disk with its row in `formats.ts` before it uses the content and
 * before it replaces the file, and stops with `StateStoreForwardFormatError` without writing.
 *
 * Only the version in the store decides. `state-manifest.json` is not consulted: it can be missing,
 * stale or restored on its own, and the file it describes is what a save would destroy.
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "./formats";

/** A store holds data a newer OpenCodex wrote. The message names the store and never its directory. */
export class StateStoreForwardFormatError extends Error {
  readonly code = "STATE_STORE_FORWARD_FORMAT";
  constructor(readonly storeId: string, readonly found: number, readonly supported: number) {
    super(`${storeId} was written by a newer OpenCodex (data format ${found}, this build supports up to ${supported}). It was left unchanged; update OpenCodex to use it.`);
    this.name = "StateStoreForwardFormatError";
  }
}

export function stateStoreFormat(id: string): StateStoreFormat {
  const store = STATE_STORE_FORMATS.find(candidate => candidate.id === id);
  if (!store) throw new Error(`State store ${id} has no row in src/state/formats.ts`);
  return store;
}

/** Throws when `found` is a later format than this build supports. Any other value is the owner's to judge. */
export function assertStoreFormatSupported(id: string, found: unknown): void {
  const { format } = stateStoreFormat(id);
  if (typeof found === "number" && found > format) throw new StateStoreForwardFormatError(id, found, format);
}

const LEADING_BYTES = 4096;
const LEADING_MEMBER = /\s*"((?:[^"\\]|\\.)*)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)\s*([,}]|$)/y;

/**
 * Check the plain members a JSON store starts with, up to its first object or array. This needs no
 * valid JSON behind them, so a newer file that is cut short or line-delimited is still recognised.
 * Answers whether the version was among them.
 */
export function assertLeadingJsonSupported(id: string, text: string, field = "version"): boolean {
  const start = /^\uFEFF?\s*\{/.exec(text);
  if (!start) return false;
  let versioned = false;
  LEADING_MEMBER.lastIndex = start[0].length;
  for (let member = LEADING_MEMBER.exec(text); member; member = LEADING_MEMBER.exec(text)) {
    if (member[1] !== field && member[1] !== "minReader") continue;
    // Anything but a number is the owner's to judge, so a string needs no decoding.
    assertStoreFormatSupported(id, Number(member[2]));
    // A number the text ends in may have lost digits. That can only make it look older, never newer.
    if (member[1] === field && member[3] !== "") versioned = true;
  }
  return versioned;
}

/**
 * Parse a JSON store and check its version and the oldest format its reader must know. Undefined when
 * the text is not JSON. A version is then recognised only among the leading members, but a newer
 * `minReader` anywhere, since whatever follows a cut or an unknown syntax may name one.
 */
export function parseJsonStore(id: string, text: string): unknown {
  assertLeadingJsonSupported(id, text);
  let value: unknown;
  try { value = JSON.parse(text); }
  catch {
    for (const [, found] of text.matchAll(/"minReader"\s*:\s*(\d+)/g)) assertStoreFormatSupported(id, Number(found));
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    const { version, minReader } = value as { version?: unknown; minReader?: unknown };
    assertStoreFormatSupported(id, version);
    assertStoreFormatSupported(id, minReader);
  }
  return value;
}

export function readLeadingText(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(LEADING_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, LEADING_BYTES, 0));
  } finally { closeSync(fd); }
}

/** Path and state of the files last found supported, so an unchanged large file is read once. */
const accepted = new Map<string, string>();

function fileState(path: string): { size: bigint; state: string } | undefined {
  const stat = statSync(path, { throwIfNoEntry: false, bigint: true });
  if (!stat?.isFile()) return undefined;
  return { size: stat.size, state: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") };
}

function accept(path: string, state: string): void {
  if (accepted.size >= 64) accepted.clear();
  accepted.set(path, state);
}

/** Run a check that reads a whole file only when the file changed since it last passed. Missing files pass. */
export function checkOncePerFileState(path: string, check: (size: bigint) => void): void {
  const file = fileState(path);
  if (!file || accepted.get(path) === file.state) return;
  check(file.size);
  accept(path, file.state);
}

/**
 * Read a store file. Calling `accept` after its content was checked saves the next check a full read;
 * it has no effect when the path was replaced while it was read.
 */
export function readStoreFile(path: string): { bytes: Buffer; accept: () => void } {
  const before = fileState(path);
  const bytes = readFileSync(path);
  const after = fileState(path);
  return { bytes, accept: () => { if (before && before.state === after?.state) accept(path, before.state); } };
}

/**
 * After a save: record the file as supported if the path still holds exactly what was written.
 * `replaced` is the file the save replaced behind a link, recorded too if the path still leads to it.
 */
export function noteWrittenStoreFile(path: string, written: Uint8Array, replaced = path): void {
  try {
    const file = readStoreFile(path);
    if (!file.bytes.equals(written)) return;
    file.accept();
    const state = fileState(replaced)?.state;
    if (state !== undefined && state === accepted.get(path)) accept(replaced, state);
  } catch { /* the next check reads the file */ }
}

/**
 * Check the JSON store at `path` right before replacing it. A file above `maxParseBytes` is judged by
 * its leading members alone. A missing file and one without a readable version pass. A file that cannot
 * be read throws, because its format is unknown.
 */
export function assertJsonStoreFileSupported(id: string, path: string, maxParseBytes = Number.MAX_SAFE_INTEGER): void {
  if (!fileState(path)) return;
  assertLeadingJsonSupported(id, readLeadingText(path));
  checkOncePerFileState(path, size => {
    if (size <= maxParseBytes) parseJsonStore(id, readFileSync(path, "utf8"));
  });
}
