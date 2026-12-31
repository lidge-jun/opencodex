import { readFileSync } from "node:fs";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A file whose text cannot be written back without losing characters. */
export class NotUtf8Error extends Error {
  constructor(path: string) {
    super(`${path} is not UTF-8 text, and changing it would damage the characters in it; save it as UTF-8 first`);
    this.name = "NotUtf8Error";
  }
}

/**
 * The text of a person's file that we are about to edit. A plain UTF-8 read replaces every byte it
 * cannot decode with U+FFFD, and writing that text back loses the parts of the file we leave alone.
 */
export function editableText(bytes: Uint8Array, path: string): string {
  try { return strictUtf8.decode(bytes); } catch { throw new NotUtf8Error(path); }
}

/** Why a config.toml that is about to be edited gave no text. */
export function configNotReadable(path: string): { ok: false; error: string } {
  try { editableText(readFileSync(path), path); }
  catch (error) { if (error instanceof NotUtf8Error) return { ok: false, error: error.message }; }
  return { ok: false, error: `config.toml not readable at ${path}` };
}

export function readFileBytesOrNull(path: string): Buffer | null {
  try { return readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  return a === null ? b === null : b !== null && a.equals(b);
}

export function sameFileBytes(path: string, expected: Buffer | null): boolean {
  return sameBytes(readFileBytesOrNull(path), expected);
}
