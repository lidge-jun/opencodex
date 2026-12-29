/**
 * What the self-check (system-self-check.ts) says about the files of the home: whether this build can read the
 * stores and the config. Files can be large and disks slow, so the server runs this in state-inspection-worker.ts.
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertCodexCoordinatorSupported } from "../../codex/coordinator-doctor";
import { isMissingPathError } from "../../config/atomic-write";
import { configTextLoads } from "../../config/load-rules";
import { newerConfigVersion } from "../../config/newer-version";
import { getConfigDir, getConfigPath } from "../../config/paths";
import { readBoundedRegularFileSync } from "../../lib/bounded-file-read";
import { isFields, parseCredentialBytes } from "../../local-credentials/store-document";
import { assertDeltaRecordsSupported, DELTA_JOURNAL_FILE_MAX_BYTES, deltaJournalPathsToRemove } from "../../responses/state/delta-journal";
import { parseJsonStore, StateStoreForwardFormatError, stateStoreFormat } from "../../state/format-guard";
import { STATE_STORE_FORMATS } from "../../state/formats";
import { readStateManifest, STATE_MANIFEST_SCHEMA, stateManifestAtStartup, type StateManifestRead } from "../../state/manifest";
import { assertApiKeyBudgetFileSupported } from "../api-key-budgets/store";

/** What this build can say about the stores of the home. Only "unreadable" is evidence against it. */
export interface StateStoreReadability {
  /** Written in a format this build refuses, so the next start could not use them. */
  unreadable: string[];
  /** Not readable just now, or not provable. The build may be fine, but it cannot be confirmed on this. */
  unproven: string[];
}

/** For SQLite stores, which are queried and not read whole. */
const MAX_STORE_BYTES = 64 * 1024 * 1024;
/** The largest response snapshot its owner loads. */
const MAX_JSON_BYTES = 32 * 1024 * 1024;
/** The owner folds its journal into the snapshot after 256. */
const MAX_DELTA_RECORDS = 20_000;
/** JSON stores with a check of their own below. */
const CHECKED_BY_OWNER_RULES = new Set(["config", "auth", "codex-accounts", "codex-reset-credit-journal", "thought-signature-replay", "responses-state"]);
const STORE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Check the formats of the stores without writing anything. The recorded formats follow the rules of the
 * updater (src/update/state-compatibility.mjs): a store with rollback "rebuild" never counts, because its
 * owner replaces it. The versions inside the stores are read the way each owner reads them, since the
 * manifest can be missing or older than a store.
 *
 * "atStartup" is what the server found when it started, which only its own thread knows. "readManifest" is a test seam.
 */
export function stateStoreReadability(
  configDir = getConfigDir(), readManifest: () => StateManifestRead = () => readStateManifest(configDir), atStartup = stateManifestAtStartup(),
): StateStoreReadability {
  const unreadable = new Set<string>(), unproven = new Set<string>();
  const check = (id: string, read: () => void) => {
    try { read(); }
    catch (error) {
      // The snapshot's owner checks its journal along with it, so the error names the store it is about.
      if (error instanceof StateStoreForwardFormatError) unreadable.add(error.storeId);
      else unproven.add(id);
    }
  };
  const storePath = (id: string) => join(configDir, stateStoreFormat(id).filename);
  /**
   * Check the bytes of a store that exists. They come through one descriptor that neither blocks on a pipe
   * nor reads past the limit, so nothing put at the path in the meantime can hold up the server.
   */
  const checkBytes = (id: string, verify: (bytes: Buffer) => void, path = storePath(id), limit = MAX_JSON_BYTES) => check(id, () => {
    let bytes: Buffer;
    try { bytes = readBoundedRegularFileSync(path, limit, { followFinalSymlink: true }); }
    catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    verify(bytes);
  });

  check("state-manifest", () => {
    const manifest = readManifest();
    if (manifest.kind === "unsupported") throw new StateStoreForwardFormatError("state-manifest", manifest.schema, STATE_MANIFEST_SCHEMA);
    // The server writes the manifest when it starts. Without a whole one, the formats of the stores that
    // carry no version of their own cannot be proven, but the rows that can still be read count. A row that
    // was missing before this start is no damage: the version before may not have known that store.
    if (manifest.kind !== "ready" || atStartup === "corrupt"
      || STATE_STORE_FORMATS.some(store => store.rollback !== "rebuild" && !Object.hasOwn(manifest.manifest.stores, store.id))) unproven.add("state-manifest");
    const rows = manifest.kind === "ready" ? manifest.manifest.stores : manifest.kind === "corrupt" ? manifest.readable.stores : undefined;
    const known = new Map(STATE_STORE_FORMATS.map(store => [store.id, store]));
    for (const [id, value] of Object.entries(rows ?? {})) {
      const row = value as { format?: unknown; kind?: unknown; rollback?: unknown } | null;
      const store = known.get(id);
      if ((store ?? row)?.rollback === "rebuild") continue;
      const format = typeof row?.format === "number" ? row.format : undefined;
      if (format === undefined) unproven.add(STORE_ID.test(id) ? id : "unknown-store");
      // A store this build does not know is left alone by it, and format 1 is where new stores start.
      else if (store ? format < store.oldestReadable || format > store.format : row?.kind !== "derived" && format > 1) {
        unreadable.add(STORE_ID.test(id) ? id : "unknown-store");
      }
    }
  });
  // A damaged login file is no format problem, but nobody can sign in with it, so the rules of its owner decide.
  for (const id of ["auth", "codex-accounts"] as const) checkBytes(id, bytes => {
    if (!isFields(parseCredentialBytes(id, bytes))) throw new Error("not a credential store");
  });
  // Their owners take a store without a version or a list of entries for an empty one, so it proves nothing
  // either. An older version is no damage: they read it, or drop it on purpose.
  for (const [id, entries] of [["codex-reset-credit-journal", "entries"], ["thought-signature-replay", "entries"], ["responses-state", "states"]] as const) {
    checkBytes(id, bytes => {
      const document = parseJsonStore(id, bytes.toString("utf8"));
      if (!isFields(document) || !Number.isSafeInteger(document.version) || Number(document.version) < 1 || !Array.isArray(document[entries])) throw new Error("not a store of entries");
    });
  }
  // The journal counts on its own: it can exist without a snapshot. Its owner takes one it cannot read for an
  // absent one, which proves nothing here.
  // A save removes both the one beside the path and the one beside the target of a link, so it needs both.
  for (const journal of deltaJournalPathsToRemove(storePath("responses-state"))) checkBytes("responses-state-delta", bytes => {
    let records = 0;
    for (const byte of bytes) if (byte === 0x0a && ++records > MAX_DELTA_RECORDS) throw new Error("holds too many records to check here");
    if (!assertDeltaRecordsSupported(bytes.toString("utf8"))) throw new Error("holds a damaged record");
  }, journal, DELTA_JOURNAL_FILE_MAX_BYTES);
  // Every other JSON document at a fixed place in this home that is kept on a rollback. Most owners refuse a
  // store in a later format, but some read on, so its version proves nothing either way, whatever the manifest says.
  // The entries belong to the owner and are not judged here.
  // Records of running processes come and go, and are left out.
  for (const store of STATE_STORE_FORMATS) {
    if (store.root !== "opencodex-home" || store.rollback === "rebuild" || store.kind === "derived"
      || !store.filename.endsWith(".json") || store.filename.includes("*") || CHECKED_BY_OWNER_RULES.has(store.id)) continue;
    checkBytes(store.id, bytes => {
      const document: unknown = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
      if (document === null || typeof document !== "object") throw new Error("not a JSON document");
      const { version, schemaVersion, minReader } = document as Record<string, unknown>;
      if ([version, schemaVersion, minReader].some(found => typeof found === "number" && found > store.format)) throw new Error("a later format than this build writes");
    });
  }
  // SQLite opens a database only by its path.
  check("api-key-budgets", () => {
    const path = storePath("api-key-budgets"), file = statSync(path, { throwIfNoEntry: false });
    const wal = statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    if (file && (!file.isFile() || Math.max(file.size, wal) > MAX_STORE_BYTES)) throw new Error("not a bounded regular file");
    assertApiKeyBudgetFileSupported(path);
  });
  check("codex-coordinator", () => assertCodexCoordinatorSupported(MAX_STORE_BYTES));
  checkBytes("config", bytes => {
    let raw: unknown;
    // A broken edit is the user's to fix, and config.source already tells whether it is being served.
    try { raw = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")); } catch { return; }
    const newer = newerConfigVersion(raw);
    if (newer) throw new StateStoreForwardFormatError("config", newer.found, newer.supported);
  });
  return { unreadable: [...unreadable].sort(), unproven: [...unproven].sort() };
}

export interface ConfigOnDisk { onDisk: "usable" | "unusable" | "absent" | "unknown"; digest?: string }

/**
 * Whether this version could load the config file as it is now, by the rules of loadConfig(). The served config can
 * come from an earlier state of the file. The digest names the bytes that were judged, so two versions can be
 * compared on the same ones.
 */
export function configOnDisk(): ConfigOnDisk {
  try {
    const bytes = readBoundedRegularFileSync(getConfigPath(), MAX_JSON_BYTES, { followFinalSymlink: true });
    return { onDisk: configTextLoads(bytes.toString("utf8")) ? "usable" : "unusable", digest: createHash("sha256").update(bytes).digest("hex") };
  } catch (error) { return { onDisk: isMissingPathError(error) ? "absent" : "unknown" }; }
}

export interface HomeFolder { realPath: string | null; manifestHomeId: string | null }

/** What the server needs to name its home. Only a look at the disk can tell, and that can hang. */
export function homeFolder(configDir = getConfigDir()): HomeFolder {
  let realPath: string | null = null, manifestHomeId: string | null = null;
  try { realPath = realpathSync.native(configDir); } catch { /* it is gone */ }
  try {
    const manifest = readStateManifest(configDir);
    if (manifest.kind === "ready") manifestHomeId = manifest.manifest.homeId;
  } catch { /* unreadable */ }
  return { realPath, manifestHomeId };
}
