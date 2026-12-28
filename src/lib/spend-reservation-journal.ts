/**
 * Spend-ledger journal.
 *
 * The file, the salt, and the line parser live here. Admission accounting stays in
 * spend-reservation-ledger.ts, which re-exports this module's public names.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { assertNotRealHomeUnderTest } from "./test-home-guard";
import { assertStorageOwned, holdStorageOwned, SpendLedgerOwnerError, spendLedgerStoragePath, type SpendLedgerStorage } from "./spend-ledger-owner";
import { hardenSecretPath } from "./windows-secret-acl";

export type SpendScope = "root" | "identity" | "pool";

export type ReservationStatus = "open" | "dispatched" | "settled" | "lost" | "abandoned";

export interface ScopeRef {
  readonly scope: SpendScope;
  readonly alias: string;
}

export type JournalRecord =
  | { v: 1; kind: "reserve"; send: string; targets: ScopeRef[]; tokens: number; at: number }
  | { v: 1; kind: "dispatch"; send: string; at: number }
  | { v: 1; kind: "settle"; send: string; tokens: number; at: number }
  | { v: 1; kind: "lost"; send: string; at: number }
  | { v: 1; kind: "abandon"; send: string; at: number }
  | { v: 1; kind: "forget"; send: string; at: number }
  | { v: 1; kind: "drop"; scope: SpendScope; alias: string; at: number }
  | {
      v: 1;
      kind: "checkpoint";
      at: number;
      scopes: { scope: SpendScope; alias: string; settled: number; unresolved: number; seenAt: number }[];
      sends: { send: string; status: ReservationStatus; targets: ScopeRef[]; tokens: number; at: number; resolvedAt: number }[];
    };

const isCountable = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isAlias = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

const isScopeName = (value: unknown): value is SpendScope =>
  value === "root" || value === "identity" || value === "pool";

const isStatus = (value: unknown): value is ReservationStatus =>
  value === "open" || value === "dispatched" || value === "settled"
  || value === "lost" || value === "abandoned";

const parseTargets = (value: unknown): ScopeRef[] | undefined => {
  if (!Array.isArray(value) || value.length > 3) return undefined;
  const targets: ScopeRef[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { scope, alias } = entry as { scope?: unknown; alias?: unknown };
    if (!isScopeName(scope) || !isAlias(alias)) return undefined;
    targets.push({ scope, alias });
  }
  return targets;
};

/**
 * Validate one journal line into a record, or reject it.
 *
 * Exported because this is the boundary where a hostile or damaged file meets the accounting:
 * `JSON.parse(line) as JournalRecord` type-asserts a lie, and a bare `null` line or a
 * `{"v":1,"kind":"reserve"}` with no fields crashed the rebuild rather than being rejected.
 * Every field is checked, including that numbers are finite and non-negative.
 */
export function parseSpendJournalRecord(line: string): JournalRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  if (!isCountable(record.at)) return undefined;
  const at = record.at;
  switch (record.kind) {
    case "reserve": {
      const targets = parseTargets(record.targets);
      if (!isAlias(record.send) || targets === undefined || !isCountable(record.tokens)) return undefined;
      return { v: 1, kind: "reserve", send: record.send, targets, tokens: record.tokens, at };
    }
    case "settle":
      if (!isAlias(record.send) || !isCountable(record.tokens)) return undefined;
      return { v: 1, kind: "settle", send: record.send, tokens: record.tokens, at };
    case "dispatch":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "dispatch", send: record.send, at };
    case "lost":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "lost", send: record.send, at };
    case "abandon":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "abandon", send: record.send, at };
    case "forget":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "forget", send: record.send, at };
    case "drop":
      if (!isScopeName(record.scope) || !isAlias(record.alias)) return undefined;
      return { v: 1, kind: "drop", scope: record.scope, alias: record.alias, at };
    case "checkpoint": {
      if (!Array.isArray(record.scopes) || !Array.isArray(record.sends)) return undefined;
      const scopes: { scope: SpendScope; alias: string; settled: number; unresolved: number; seenAt: number }[] = [];
      for (const entry of record.scopes) {
        if (typeof entry !== "object" || entry === null) return undefined;
        const e = entry as Record<string, unknown>;
        if (!isScopeName(e.scope) || !isAlias(e.alias)) return undefined;
        if (!isCountable(e.settled) || !isCountable(e.unresolved) || !isCountable(e.seenAt)) return undefined;
        scopes.push({ scope: e.scope, alias: e.alias, settled: e.settled, unresolved: e.unresolved, seenAt: e.seenAt });
      }
      const sends: { send: string; status: ReservationStatus; targets: ScopeRef[]; tokens: number; at: number; resolvedAt: number }[] = [];
      for (const entry of record.sends) {
        if (typeof entry !== "object" || entry === null) return undefined;
        const e = entry as Record<string, unknown>;
        const targets = parseTargets(e.targets);
        if (!isAlias(e.send) || !isStatus(e.status) || targets === undefined) return undefined;
        if (!isCountable(e.tokens) || !isCountable(e.at) || !isCountable(e.resolvedAt)) return undefined;
        sends.push({ send: e.send, status: e.status, targets, tokens: e.tokens, at: e.at, resolvedAt: e.resolvedAt });
      }
      return { v: 1, kind: "checkpoint", at, scopes, sends };
    }
    default:
      return undefined;
  }
}

/** Record kinds that carry accounting. `satisfies` keeps this complete as the union grows. */
const ACCOUNTING_KINDS = {
  reserve: true, dispatch: true, settle: true, lost: true, abandon: true, forget: true, drop: true, checkpoint: true,
} satisfies Record<JournalRecord["kind"], true>;

/**
 * Whether a line `parseSpendJournalRecord` rejected may be skipped without weakening accounting.
 *
 * A newer build marks a record `"ignorable": true` to promise that no total depends on it. Only a
 * complete record with a version, an unknown kind and that exact flag qualifies. A kind that moves
 * a counter never does, at any version: a `reserve` this build cannot read is spend it cannot see,
 * whatever its flag says. Compaction drops skipped records, so a writer must not mark anything it
 * needs to read back later.
 */
export function isIgnorableSpendJournalRecord(line: string): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return false;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const { v, kind, ignorable } = raw as Record<string, unknown>;
  return ignorable === true
    && Number.isSafeInteger(v) && (v as number) >= 1
    && typeof kind === "string" && kind.length > 0
    && !Object.hasOwn(ACCOUNTING_KINDS, kind);
}

/**
 * Append-mostly persistence. `read` returns raw lines so replay can tell a torn TAIL write
 * from corruption earlier in the file; only the former is safe to drop quietly. `append`
 * THROWS when the record did not reach storage -- that signal is what lets admission refuse
 * rather than admit a request a restart would forget. `rewrite` is optional: a store that
 * cannot replace its contents atomically simply never compacts.
 */
export interface SpendJournal {
  read(): string[];
  append(line: string): void;
  rewrite?(lines: string[]): void;
}

/**
 * Re-apply owner-only permissions to a file that already exists.
 *
 * `mode` in a write option is honoured only when the file is CREATED, so a journal that was
 * created loose -- by an older build, a restored backup, or a lax umask -- would keep its
 * mode forever. Best-effort by design: a non-owner cannot chmod, and failing every append
 * over it would be worse than the loose mode it is fixing.
 *
 * `force` marks the points where the WINDOWS ACL can actually be wrong: creation, compaction,
 * and each process's replay. Windows chmod cannot drop inherited ACEs, so icacls is the real
 * boundary there, and its memo keys on the file's ctime -- which every append changes. Running
 * it per reservation would therefore spawn a process per send while protecting nothing an
 * append can alter. On POSIX the mode is checked on every write and repaired the moment it
 * drifts, which costs one stat.
 */
function hardenLedgerFile(path: string, options: { readonly force?: boolean } = {}): void {
  if (process.platform === "win32") {
    if (options.force) hardenSecretPath(path, { required: false });
    return;
  }
  try {
    if ((statSync(path).mode & 0o777) === 0o600) return;
    chmodSync(path, 0o600);
  } catch { /* best-effort: a non-owner cannot chmod */ }
}

/**
 * Fault injection for the journal's own filesystem steps. Internal test contract, not config.
 *
 * The compaction cleanup only runs when a step after the exclusive create fails, and there is no
 * portable way to make a validate, harden or rename fail on demand. Without a seam the cleanup
 * would ship asserted by reading alone, which is how a failure path stays broken.
 */
export type SpendJournalFaultStep = "stat" | "create" | "write" | "validate" | "harden" | "rename";

let journalFaultForTests: ((step: SpendJournalFaultStep, temp: string) => void) | undefined;

export function setSpendJournalFaultForTests(
  fault: ((step: SpendJournalFaultStep, temp: string) => void) | undefined,
): void {
  journalFaultForTests = fault;
}

/**
 * Does a directory entry exist here, whatever it points at?
 *
 * `existsSync` follows the link, so a symlink whose target is absent reads as "no file" and an
 * append then creates that target somewhere else entirely. The entry itself is what decides
 * whether the safety check runs.
 */
export function ledgerEntryExists(path: string): boolean {
  try {
    journalFaultForTests?.("stat", path);
    lstatSync(path);
    return true;
  } catch (error) {
    // Only a genuinely absent entry is absent. Treating every failure as "no file" meant a
    // permission denial or an I/O error skipped assertSafeLedgerFile entirely and let the
    // append proceed against whatever is actually there, which is the case that check exists
    // for. An entry we cannot inspect is a refusal, not an empty slot.
    //
    // Raised as the module's typed error rather than the raw fs error: the path and errno of a
    // state file are not something a client should be handed.
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    throw new SpendLedgerOwnerError(
      "SPEND_LEDGER_OWNER_UNAVAILABLE",
      "Spend-ledger storage could not be inspected safely.",
      { cause: error },
    );
  }
}

/** Which ledger file a refusal is about. A role, never a path: the path names the user's home. */
export type SpendLedgerFileRole = "journal" | "journal-compaction" | "salt";

/** The one condition that refused the file, so a report can say which guard fired. */
export type SpendLedgerFileRefusal =
  | "not-regular-file"
  | "symbolic-link"
  | "extra-hard-link"
  | "foreign-owner"
  | "invalid-salt";

/**
 * A ledger file failed a safety condition.
 *
 * The guard is unchanged; this only says which file role and which condition refused it. Issue
 * #6314 sat for days on "could not be opened safely" because the same sentence covered five
 * conditions and two files, and the one that fired (a second hard link to the journal, most
 * likely held briefly by a cloud-sync daemon) could only be found with an instrumented build.
 * Role and condition are fixed vocabulary, so the message carries no path, salt, alias or
 * request content.
 */
export class SpendLedgerFileRefusedError extends SpendLedgerOwnerError {
  constructor(readonly role: SpendLedgerFileRole, readonly refusal: SpendLedgerFileRefusal) {
    super(
      "SPEND_LEDGER_OWNER_UNAVAILABLE",
      `Spend-ledger storage could not be opened safely (${role}: ${refusal}).`
        + (refusal === "extra-hard-link"
          ? " Another directory entry links to this file; if the opencodex state directory is inside an iCloud Drive or other synced folder, move it out."
          : ""),
    );
    this.name = "SpendLedgerFileRefusedError";
  }
}

function ledgerFileRefusal(path: string): SpendLedgerFileRefusal | undefined {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return "symbolic-link";
  if (!stat.isFile()) return "not-regular-file";
  if (stat.nlink !== 1) return "extra-hard-link";
  if (process.platform !== "win32" && stat.uid !== process.getuid!()) return "foreign-owner";
  return undefined;
}

export function assertSafeLedgerFile(path: string, role: SpendLedgerFileRole): void {
  const refusal = ledgerFileRefusal(path);
  if (refusal !== undefined) throw new SpendLedgerFileRefusedError(role, refusal);
}

/**
 * The production journal. Its location comes from the owned state directory and every touch
 * proves that ownership, so there is no entrypoint here that writes a caller-chosen path.
 */
export function createOwnedFileSpendJournal(storage: SpendLedgerStorage): SpendJournal {
  assertStorageOwned(storage);
  const path = spendLedgerStoragePath(storage);
  const ensureDir = (): string => {
    const dir = dirname(path);
    // The guard runs before any mutation so a rejected write leaves nothing behind.
    assertNotRealHomeUnderTest(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  return {
    read(): string[] {
      assertStorageOwned(storage);
      if (!ledgerEntryExists(path)) return [];
      assertSafeLedgerFile(path, "journal");
      // Replay is once per process and is the moment a journal inherited from an older build
      // or a restored backup first passes through here.
      hardenLedgerFile(path, { force: true });
      return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
    },
    append(line: string): void {
      assertStorageOwned(storage);
      ensureDir();
      const created = !ledgerEntryExists(path);
      if (!created) assertSafeLedgerFile(path, "journal");
      appendFileSync(path, line + "\n", { encoding: "utf8", mode: 0o600 });
      assertSafeLedgerFile(path, "journal");
      hardenLedgerFile(path, { force: created });
    },
    rewrite(lines: string[]): void {
      assertStorageOwned(storage);
      ensureDir();
      // Same directory, so the rename is atomic on the same filesystem: a crash mid-compaction
      // leaves either the old journal or the new one, never a half-written ledger.
      if (ledgerEntryExists(path)) assertSafeLedgerFile(path, "journal");
      const temp = `${path}.compact-${process.pid}-${randomBytes(6).toString("hex")}`;
      // The creation is INSIDE the cleanup, not before it. The name carries random bytes, so a
      // failure anywhere after the entry exists used to leave a uniquely named file and the next
      // attempt made another: repeated failures accumulated instead of overwriting one fixed
      // name. Only an entry this call created is removed, so a name that turned out to belong to
      // something else is left alone, and the original journal and the primary error survive.
      let fd: number | undefined;
      let created = false;
      let renamed = false;
      try {
        // Exclusive create FIRST, so "this entry is ours" is a fact rather than a guess about
        // which error a combined write threw. EEXIST leaves created false and the name is left
        // alone; every failure after this point is cleaned because the entry is provably ours,
        // including a write that stopped partway through.
        journalFaultForTests?.("create", temp);
        fd = openSync(temp, "wx", 0o600);
        created = true;
        journalFaultForTests?.("write", temp);
        writeFileSync(fd, lines.map((line) => line + "\n").join(""), { encoding: "utf8" });
        closeSync(fd);
        fd = undefined;
        journalFaultForTests?.("validate", temp);
        assertSafeLedgerFile(temp, "journal-compaction");
        journalFaultForTests?.("harden", temp);
        hardenLedgerFile(temp, { force: true });
        journalFaultForTests?.("rename", temp);
        const release = holdStorageOwned(storage);
        try { renameSync(temp, path); } finally { release(); }
        renamed = true;
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* the compaction failure is the one to report */ }
        }
        if (created && !renamed) {
          try { unlinkSync(temp); } catch { /* same */ }
        }
      }
      assertSafeLedgerFile(path, "journal");
      hardenLedgerFile(path, { force: true });
    },
  };
}

/**
 * Load the per-install alias salt, minting it on first use.
 *
 * The salt must be STABLE across restarts or replay cannot match a live request to its own
 * recorded spend, which would hand every scope a fresh allowance -- so it is a file, not a
 * per-process value.
 */
export function loadOrCreateSpendLedgerSalt(storage: SpendLedgerStorage): string {
  assertStorageOwned(storage);
  const path = spendLedgerStoragePath(storage);
  if (ledgerEntryExists(path)) {
    assertSafeLedgerFile(path, "salt");
    hardenLedgerFile(path, { force: true });
    const existing = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{32,}$/.test(existing)) return existing;
    throw new SpendLedgerFileRefusedError("salt", "invalid-salt");
  }
  const dir = dirname(path);
  assertStorageOwned(storage);
  assertNotRealHomeUnderTest(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const salt = randomBytes(32).toString("hex");
  writeFileSync(path, salt + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  assertSafeLedgerFile(path, "salt");
  hardenLedgerFile(path, { force: true });
  return salt;
}
