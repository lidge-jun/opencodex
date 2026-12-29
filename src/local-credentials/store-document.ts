import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileNoFollow, isMissingPathError } from "../config/atomic-write";
import { registerOwnedConfigPath } from "../lib/config-ownership";
import { parseJsonStore } from "../state/format-guard";
import { isPassiveRead } from "../lib/passive-read";

export type CredentialStoreAccess = "read" | "write" | "login";
export type Fields = Record<string, unknown>;
export type OwnedFields<T> = Record<keyof T, true>;

export function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A missing owned field is a deletion. Only extensions may fill gaps at publication. */
export function extensions(value: unknown, owned: object): Fields {
  return isFields(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(owned, key))) : {};
}

function bytesAt(path: string): Buffer | null {
  try { return readFileSync(path); }
  catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function preserveInvalid(path: string, bytes: Buffer): void {
  const backup = path + ".invalid-" + randomUUID();
  // Never register a pre-existing path as ours, including a dangling link.
  if (lstatSync(backup, { throwIfNoEntry: false })) throw new Error("Credential recovery backup already exists");
  // An unowned home has no uninstall manifest. In an owned home never create an
  // unlisted credential copy, even if this means the login must be retried.
  if (registerOwnedConfigPath(dirname(path), backup) === "full") {
    throw new Error("Credential recovery backup could not be registered");
  }
  atomicWriteFileNoFollow(backup, bytes, undefined, {}, { exclusive: true });
}

export interface CredentialDocument {
  raw: Fields;
  validateBeforeRename: () => void;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** The document in the bytes of a store, or undefined when they are no UTF-8 or no JSON. */
export function parseCredentialBytes(id: "auth" | "codex-accounts", bytes: Buffer): unknown {
  let text: string | undefined;
  try { text = decoder.decode(bytes); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  // A damaged file can still name a newer format. Check readable markers
  // even on a decoding failure, but never use lossy text as credentials.
  const parsed = parseJsonStore(id, text ?? bytes.toString("utf8"));
  return text === undefined ? undefined : parsed;
}

/** Read under the store's own lock. Only a decoding/JSON failure is recoverable by login. */
export function readCredentialDocument(id: "auth" | "codex-accounts", path: string, access: CredentialStoreAccess): CredentialDocument {
  const bytes = bytesAt(path);
  let raw: unknown = {};
  let needsBackup = false;
  if (bytes !== null) {
    const parsed = parseCredentialBytes(id, bytes);
    if (parsed === undefined) {
      if (access !== "login" || isPassiveRead()) throw new Error("Unreadable credential store. Sign in again to recover.");
      needsBackup = true;
    } else raw = parsed;
  }
  if (!isFields(raw)) throw new Error("Unsupported credential store format");
  const unchanged = () => {
    const current = bytesAt(path);
    if (current === null ? bytes !== null : bytes === null || !current.equals(bytes)) {
      throw new Error("Credential store changed during update");
    }
  };
  return {
    raw,
    // Run inside the publication fence after the caller's ownership checks.
    validateBeforeRename() {
      unchanged();
      if (needsBackup && bytes !== null) {
        preserveInvalid(path, bytes);
        // Rename validation also runs on every Windows retry.
        needsBackup = false;
        unchanged();
      }
    },
  };
}
