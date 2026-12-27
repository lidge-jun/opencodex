/**
 * Atomic, configDir-scoped optional metadata store for local CLI/ACP multi-profile adapters.
 *
 * Stores user-assigned optional display labels (D18) and optional observed account identity
 * metadata (e.g. `account/read` email/planType for `codex-app-server`) in a private `0o600`
 * JSON file inside `configDir`, never mutating upstream CLI-owned `auth.json` files or
 * polluting isolated `CODEX_HOME` / `GROK_HOME` directories.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";

export const MAX_PROFILE_LABEL_LENGTH = 100;

export class ProfileLabelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileLabelError";
  }
}

export interface ProfileMetadataEntry {
  label?: string;
  email?: string;
  planType?: string;
  emailObservedAtMs?: number;
}

export type ProfileMetadataMap = Record<string, ProfileMetadataEntry>;

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;

/** Normalize a user-supplied optional display label; returns undefined when blank/unset. */
export function normalizeOptionalProfileLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ProfileLabelError("Profile label must be a string.");
  }
  const cleaned = value.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  if (cleaned.length > MAX_PROFILE_LABEL_LENGTH) {
    throw new ProfileLabelError(`Profile label must be at most ${MAX_PROFILE_LABEL_LENGTH} characters.`);
  }
  return cleaned;
}

function sanitizeOptionalScalar(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(CONTROL_CHARS_RE, " ").trim();
  if (!cleaned || cleaned.length > maxLen) return undefined;
  return cleaned;
}

function parseMetadataFile(raw: string): ProfileMetadataMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: ProfileMetadataMap = {};
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    if (!key || !val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    const entry: ProfileMetadataEntry = {};
    try {
      const label = normalizeOptionalProfileLabel(rec.label);
      if (label) entry.label = label;
    } catch {
      /* drop malformed persisted label */
    }
    const email = sanitizeOptionalScalar(rec.email, 254);
    if (email) entry.email = email;
    const planType = sanitizeOptionalScalar(rec.planType, 64);
    if (planType) entry.planType = planType;
    if (typeof rec.emailObservedAtMs === "number" && Number.isFinite(rec.emailObservedAtMs) && rec.emailObservedAtMs > 0) {
      entry.emailObservedAtMs = Math.floor(rec.emailObservedAtMs);
    }
    if (Object.keys(entry).length > 0) out[key] = entry;
  }
  return out;
}

function readMetadataUnlocked(fileName: string, configDir: string): ProfileMetadataMap {
  try {
    return parseMetadataFile(readFileSync(join(configDir, fileName), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    return {};
  }
}

function writeMetadataAtomicUnlocked(fileName: string, configDir: string, data: ProfileMetadataMap): void {
  const target = join(configDir, fileName);
  if (Object.keys(data).length === 0) {
    rmSync(target, { force: true });
    return;
  }
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readProfileMetadataMap(fileName: string, configDir = getConfigDir()): ProfileMetadataMap {
  return readMetadataUnlocked(fileName, configDir);
}

export function updateProfileMetadataEntry(
  fileName: string,
  profileName: string,
  updater: (current: ProfileMetadataEntry | undefined) => ProfileMetadataEntry | undefined,
  configDir = getConfigDir(),
): ProfileMetadataEntry | undefined {
  return withConfigMutationLockSync(() => {
    const map = readMetadataUnlocked(fileName, configDir);
    const next = updater(map[profileName]);
    if (!next || Object.keys(next).length === 0) {
      delete map[profileName];
    } else {
      map[profileName] = next;
    }
    writeMetadataAtomicUnlocked(fileName, configDir, map);
    return map[profileName];
  }, configDir);
}

export function deleteProfileMetadataUnlocked(fileName: string, profileName: string, configDir: string): void {
  const map = readMetadataUnlocked(fileName, configDir);
  if (!(profileName in map)) return;
  delete map[profileName];
  writeMetadataAtomicUnlocked(fileName, configDir, map);
}
