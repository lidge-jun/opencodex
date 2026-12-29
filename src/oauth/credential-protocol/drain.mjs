/**
 * Prepare an OpenCodex home for a release that does not know credential-wal/ (OCP1, 5.5).
 *
 * Such a release cannot read the records, so it would send a used refresh token again. This program
 * stores every new token that a record still holds and blocks every login whose token must not be sent,
 * with marks that 2.100.38 obeys. It never contacts a provider and never prints a token.
 *
 * It may import nothing from this repository, only Node modules, bun:sqlite and, on macOS, bun:ffi: the updater copies this one file out of the package and
 * runs it with the Bun of the older version. The rules it repeats are pinned to their TypeScript
 * originals by tests/update/credential-drain.test.ts.
 *
 * All decisions are made before the first write. Every step can be repeated after a crash, because a
 * record is deleted last.
 *
 * Usage: bun drain.mjs <opencodex home> <codex home> [<Windows system folder>]. The last one is needed on Windows
 * only. Prints one JSON line. Exit 0: the older version may start. Exit 3: it may not.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, toNamespacedPath, win32 } from "node:path";

export const JOURNAL_FILENAME = "credential-drain-journal.json";
const RECORDS = "credential-wal";
const LEASES = "credential-lease";
const RETIRED = "credential-retired.sqlite";
const RETIRED_FORMAT = 1;
const LOCK_WAIT_MS = 10_000;
const POLL_MS = 50;
const AUTH_STORE_LOCK_STALE_MS = 30_000;
const OAUTH_LOCK_STALE_MS = 120_000;
const CODEX_LOCK_STALE_MS = 60_000;
const CHATGPT = "https://auth.openai.com";

/** Token authorities of src/oauth/credential-protocol/provider-class.ts. Others are "provider:" + id. */
export const ISSUERS = {
  anthropic: "https://api.anthropic.com", anthropic2: "https://api.anthropic.com",
  chatgpt: CHATGPT,
  nous: "https://portal.nousresearch.com",
  xai: "https://auth.x.ai", "grok-legacy-oauth": "https://auth.x.ai",
  kiro: "https://auth.desktop.kiro.dev",
  kimi: "https://auth.kimi.com",
  cursor: "https://api2.cursor.sh",
  "google-antigravity": "https://oauth2.googleapis.com",
  "github-copilot": "https://github.com",
  "m365-copilot": "https://login.microsoftonline.com",
  "workbuddy-ai": "https://www.workbuddy.ai",
};

const MESSAGES = {
  "home-busy": "another OpenCodex process is using this home. Stop it, then try again.",
  "login-busy": "a login is being renewed right now. Try again in a minute.",
  "locks-unsupported": "this filesystem cannot lock files, so it cannot be shown that no other OpenCodex process is running.",
  "record-unreadable": "a recovery record in credential-wal cannot be read. Keep the file and run 'ocx doctor' with the current version.",
  "record-newer": "a recovery record in credential-wal was written by a newer version. Start that version once.",
  "store-unreadable": "a credential or configuration file cannot be read, so its logins cannot be protected.",
  "retired-list-unreadable": "the list of used refresh tokens (" + RETIRED + ") cannot be read.",
  "native-login": "the outcome of the last refresh of the native Codex login is not known, and the older version has no way to block it. Run 'codex login', then try again.",
  "other-codex-home": "a recovery record belongs to a Codex login in another CODEX_HOME. Try again with that CODEX_HOME.",
  "import-pending": "a renewed vendor CLI login has not been imported yet. Start the current version and run that login again.",
  "import-unknown": "the outcome of renewing a vendor CLI login is not known. Sign in to that CLI again and start the current version once.",
  "write-failed": "a file could not be written.",
};

class Refusal extends Error {
  constructor(reason, options) {
    super(MESSAGES[reason], options);
    this.reason = reason;
  }
}

const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const filled = value => typeof value === "string" && value.length > 0;
const finite = value => typeof value === "number" && Number.isFinite(value);
const codeOf = error => String(error?.code ?? "");
const sleep = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export const grantOf = (issuer, refresh) => sha256("ocx-grant-v1\0" + issuer + "\0" + refresh);
export const issuerOf = provider => Object.hasOwn(ISSUERS, provider) ? ISSUERS[provider] : "provider:" + provider;

/** As in credential-stores.ts. */
const identityOf = (issuer, account) => filled(account) ? sha256(issuer + "\0" + account) : undefined;

/** authIdentity() of credential-stores.ts: for Claude only the proof of the access token names the account. */
const authIdentity = (provider, credential) => {
  const issuer = issuerOf(provider);
  if (issuer !== ISSUERS.anthropic) return identityOf(issuer, credential.accountId);
  const { v, accountUuid: uuid, bearerSha256 } = isObject(credential.anthropicIdentity) ? credential.anthropicIdentity : {};
  return v === 1 && filled(uuid) && uuid.length <= 128 && uuid === uuid.trim() && !/[\x00-\x1f\x7f]/.test(uuid)
    && filled(credential.access) && bearerSha256 === sha256(credential.access) ? identityOf(issuer, uuid) : undefined;
};

/** answeredIdentity() of recovery.ts. */
const answeredIdentity = record => record.issuer === ISSUERS.anthropic && filled(record.next?.extra?.anthropicIdentity?.accountUuid)
  ? identityOf(record.issuer, record.next.extra.anthropicIdentity.accountUuid) : undefined;

/** credentialGeneration() of src/oauth/store.ts. */
export function authGeneration(credential) {
  return sha256(JSON.stringify([credential.refresh, credential.access, credential.expires,
    ...(credential.workbuddy ? [credential.workbuddy] : []), ...(credential.m365 ? [credential.m365] : []),
    ...(credential.githubCopilotHost ? [credential.githubCopilotHost] : [])]));
}

/** credentialTargetState() of targets.ts. */
export function targetState(target, row, baseGrant, nextGrant) {
  if (!row) return "missing";
  const sameLogin = row.loginId === target.loginId
    && (row.identity === undefined || target.identity === undefined || row.identity === target.identity);
  const unchanged = sameLogin && row.generation === target.baseGen;
  if (nextGrant !== null && row.grant === nextGrant && !(nextGrant === baseGrant && unchanged)) return "applied";
  if (unchanged) return "base";
  if (row.grant !== baseGrant) return row.grant === target.heldGrant && sameLogin ? "spent" : "replaced";
  if (sameLogin && (row.loginId !== undefined || row.identity === target.identity)) return "spent";
  const proven = row.identity === undefined || target.identity === undefined ? row.generation === target.baseGen : row.identity === target.identity;
  return proven ? "foreign-spent" : "unproven";
}

// ── Files ────────────────────────────────────────────────────────────────────

/**
 * fullFlushDarwin() of src/lib/durable-sync.ts. fsync on macOS leaves the data in the cache of the drive. A drive
 * that does not confirm the full flush is a failure, because a record is deleted on the strength of it.
 */
export function fullFlush(fd, { dlopen, read }) {
  const system = dlopen("/usr/lib/libSystem.B.dylib", {
    fcntl: { args: ["i32", "i32"], returns: "i32" }, __error: { args: [], returns: "ptr" },
  });
  try {
    while (system.symbols.fcntl(fd, 51) !== 0) {
      const location = system.symbols.__error(), errno = location ? read.i32(location) : 0;
      if (errno !== 4) throw new Error("the disk did not confirm a full flush (errno " + errno + ")");
    }
  } finally { system.close(); }
}

function flush(path, flags) {
  const fd = openSync(path, flags);
  try {
    if (process.platform === "darwin") fullFlush(fd, createRequire(import.meta.url)("bun:ffi"));
    else fsyncSync(fd);
  } finally { closeSync(fd); }
}

function flushDirectory(path) {
  if (process.platform !== "win32") flush(path, "r");
}

/** Set by the caller, which asks Windows. An environment variable could name a folder with other programs. */
let windowsSystemDirectory;

function runSystemProgram(name, args) {
  if (!windowsSystemDirectory || !win32.isAbsolute(windowsSystemDirectory)) throw new Error("the Windows system folder is not known");
  const result = spawnSync(win32.join(windowsSystemDirectory, name), args, { encoding: "utf8", timeout: 15_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  if (result.error || result.status !== 0) throw new Error(name + " failed");
  return result.stdout;
}

/**
 * Windows ignores the mode of a new file and gives it the permissions of its folder, which others may read. The same
 * steps as in src/lib/windows-secret-acl.ts: the user first, because the second one drops everything inherited.
 */
export function restrictToUser(path, run = runSystemProgram) {
  const sid = /"(S-1-[0-9-]+)"/.exec(run("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[1];
  if (!sid) throw new Error("the Windows user is not known");
  const name = toNamespacedPath(path);
  run("icacls.exe", [name, "/grant:r", "*" + sid + ":(F)"]);
  run("icacls.exe", [name, "/inheritance:r"]);
}

/** Replace a file in one step. */
function writeDurably(path, content, check = () => {}) {
  // A link stays a link: the file it names is replaced.
  const target = existsSync(path) ? realpathSync(path) : path;
  const temporary = join(dirname(target), "." + basename(target) + "." + randomUUID() + ".tmp");
  try {
    // Empty until only the user can read it. The renamed file keeps these permissions.
    writeFileSync(temporary, "", { flag: "wx", mode: 0o600 });
    if (process.platform === "win32") restrictToUser(temporary);
    writeFileSync(temporary, content, { flag: "r+" });
    flush(temporary, "r+");
    for (let attempt = 1; ; attempt += 1) {
      check();
      try { renameSync(temporary, target); break; }
      catch (error) {
        // A virus scanner can hold the old file for a moment on Windows.
        if (attempt === 5 || !["EPERM", "EACCES", "EBUSY"].includes(codeOf(error))) throw error;
        sleep(POLL_MS);
      }
    }
    flushDirectory(dirname(target));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* it was renamed or never created */ }
    throw error;
  }
}

function removeDurably(path) {
  try { unlinkSync(path); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
  flushDirectory(dirname(path));
}

/** False also for a file that cannot be reached right now. */
function isGone(path) {
  try { return lstatSync(path, { throwIfNoEntry: false }) === undefined; } catch { return false; }
}

/** The parsed object, or undefined when the file does not exist. A link whose target is gone is no missing file. */
function readObject(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (cause) {
    if (codeOf(cause) === "ENOENT" && isGone(path)) return undefined;
    throw new Refusal("store-unreadable", { cause });
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (isObject(value)) return value;
  } catch { /* reported below, without the content */ }
  throw new Refusal("store-unreadable");
}

/** Codex signs in and out without our locks, so its file is compared right before it is replaced. */
function assertNativeUnchanged({ nativePath, nativeText }) {
  let text;
  try { text = JSON.stringify(readObject(nativePath)); } catch { /* it is being written */ }
  if (text !== nativeText) throw new Refusal("login-busy");
}

const pretty = value => JSON.stringify(value, null, 2) + "\n";

// ── Locks, in the order every version takes them ─────────────────────────────

/** Keep a transaction open on a lock database. The system ends it with this process. */
function lockDatabase(path, begin, busy, setup, waitMs = LOCK_WAIT_MS) {
  if (existsSync(path)) {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Refusal("store-unreadable");
  } else writeFileSync(path, "", { flag: "a", mode: 0o600 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    const database = new Database(path, { create: true });
    try {
      database.exec("PRAGMA busy_timeout=0");
      database.query("PRAGMA journal_mode=DELETE").get();
      if (setup) database.exec(setup);
      database.exec(begin);
      return database;
    } catch (cause) {
      database.close();
      if (/^SQLITE_IOERR_(?:LOCK|RDLOCK|UNLOCK|CHECKRESERVEDLOCK)$/.test(codeOf(cause))) throw new Refusal("locks-unsupported", { cause });
      if (!/^SQLITE_(?:BUSY|LOCKED)/.test(codeOf(cause))) throw new Refusal("store-unreadable", { cause });
      if (Date.now() >= deadline) throw new Refusal(busy, { cause });
      sleep(POLL_MS);
    }
  }
}

/** A server that started while this filesystem could not lock left its claim only in home-lease.json. */
function unlockedHolderRuns(home) {
  let holder;
  try { holder = JSON.parse(readFileSync(join(home, "home-lease.json"), "utf8")); } catch { return false; }
  if (!holder?.engineSwitchBlocked || holder.released === true || !Number.isSafeInteger(holder.pid)) return false;
  try { process.kill(holder.pid, 0); return true; } catch (error) { return codeOf(error) !== "ESRCH"; }
}

/** Keeps a lock from ever looking abandoned to an older version, which compares its time with the clock. */
const HELD_FOR_GOOD_MS = 100 * 365 * 24 * 60 * 60 * 1_000;

/** legacy-locks.ts: a suspended process may have read the token and send it later. */
function isOwnerGone({ pid }) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return true;
  try { process.kill(pid, 0); } catch (error) { if (codeOf(error) === "ESRCH") return true; }
  // The number can belong to another program by now. Windows has no small way to tell.
  if (process.platform === "win32") return false;
  const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 4_000 }).stdout?.trim();
  return filled(command) && !/bun|node|ocx|opencodex/i.test(command);
}

/**
 * A lock file of releases before OCP1, as in legacy-locks.ts: a lock named after a token can stay, with a time
 * in the far future, and the file is never replaced. isFree: nobody else can be working on this token. A lock that
 * names a token needs that proof, because no time says whether its process still runs.
 */
function lockFile(path, staleMs, isFree) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const ownerId = randomUUID();
  const write = (fd, time, extra) => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, ownerId, pid: process.pid, createdAt: time, acquiredAt: time, ...extra }) + "\n");
    writeSync(fd, bytes, 0, bytes.length, 0);
    ftruncateSync(fd, bytes.length);
  };
  const contentOf = fd => {
    const bytes = Buffer.alloc(4_096);
    try { return JSON.parse(bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8")) ?? {}; } catch { return {}; }
  };
  const isAt = fd => {
    try {
      const mine = fstatSync(fd, { bigint: true }), found = statSync(path, { bigint: true });
      return mine.ino === found.ino && mine.dev === found.dev;
    } catch { return false; }
  };
  const holding = (fd, lasting) => {
    // A lasting lock still protects its token after a refusal. Only a finished drain knows that nothing needs it.
    let kept = lasting, needed = false;
    const isMine = () => isAt(fd) && (lasting || contentOf(fd).ownerId === ownerId);
    return {
      path,
      /** Leave the lock behind. It names one token, so a new login of the account does not meet it. */
      keep(grant) {
        if (!lasting) { write(fd, Date.now() + HELD_FOR_GOOD_MS, { kept: 1, grant }); fsyncSync(fd); }
        kept = needed = true;
      },
      finish() { kept = needed; },
      isMine,
      release() {
        try { if (!kept && isMine()) unlinkSync(path); } catch { /* gone already */ }
        closeSync(fd);
      },
    };
  };
  for (;;) {
    try {
      const fd = openSync(path, "wx+", 0o600);
      write(fd, Date.now(), {});
      return holding(fd, false);
    } catch (cause) {
      if (codeOf(cause) !== "EEXIST") throw new Refusal("write-failed", { cause });
    }
    let fd;
    try { fd = openSync(path, "r+"); }
    catch (error) { if (codeOf(error) === "ENOENT") continue; throw new Refusal("login-busy", { cause: error }); }
    let taken = false;
    try {
      const content = contentOf(fd);
      const newest = Math.max(Number(fstatSync(fd, { bigint: true }).mtimeMs), ...[content.acquiredAt, content.createdAt].filter(finite));
      const lasting = content.kept === 1;
      const free = filled(content.grant) ? isFree(content.grant) : lasting || (Date.now() - newest > staleMs && isOwnerGone(content));
      if (lasting && free && isAt(fd)) { taken = true; return holding(fd, true); }
      if (!lasting && free && isAt(fd)) {
        write(fd, Date.now(), {});
        taken = true;
        return holding(fd, false);
      }
    } catch (error) { throw error instanceof Refusal ? error : new Refusal("login-busy", { cause: error }); }
    finally { if (!taken) closeSync(fd); }
    if (Date.now() >= deadline) throw new Refusal("login-busy");
    sleep(POLL_MS);
  }
}

const refreshLockPath = (home, row) => row.store === "auth"
  ? join(home, "auth.refresh." + row.provider.replace(/[^a-zA-Z0-9_-]/g, "_") + "." + sha256(row.account).slice(0, 24) + ".lock")
  : join(home, "codex-refresh-" + sha256(sha256("codex-refresh-grant:" + row.refresh)).slice(0, 32) + ".lock");

// ── Records and the list of used tokens ──────────────────────────────────────

function isTarget(value) {
  return isObject(value) && ["auth", "codex", "native"].includes(value.store) && filled(value.provider) && filled(value.account)
    && (value.loginId === undefined || filled(value.loginId)) && (value.heldGrant === undefined || /^[0-9a-f]{64}$/.test(value.heldGrant))
    && (value.identity === undefined || filled(value.identity)) && (filled(value.baseGen) || Number.isSafeInteger(value.baseGen));
}

/** parse() of wal.ts. */
export function parseRecord(grant, text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Refusal("record-unreadable"); }
  if (isObject(value) && typeof value.v === "number" && value.v > 1) throw new Refusal("record-newer");
  const next = value?.next;
  const isNext = isObject(next) && filled(next.refresh) && typeof next.access === "string" && finite(next.expires)
    && typeof next.partial === "boolean" && (next.extra === undefined || isObject(next.extra))
    && [next.unverified, next.needsLogin].every(flag => flag === undefined || flag === true);
  if (!isObject(value) || value.v !== 1 || !["dispatched", "rotated", "unknown"].includes(value.state) || !filled(value.attempt)
    || !filled(value.engine) || !Number.isSafeInteger(value.epoch) || !filled(value.issuer) || value.baseGrant !== grant
    || !finite(value.startedAt) || !Array.isArray(value.targets) || !value.targets.every(isTarget)
    || !(isNext || (value.state !== "rotated" && (next === null || next === undefined)))) throw new Refusal("record-unreadable");
  return { ...value, next: next ?? null };
}

function recordNames(home) {
  try { return readdirSync(join(home, RECORDS)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).sort(); }
  catch (cause) { if (codeOf(cause) === "ENOENT") return []; throw new Refusal("record-unreadable", { cause }); }
}

function readRecords(home) {
  return recordNames(home).map(name => {
    let text;
    try { text = readFileSync(join(home, RECORDS, name), "utf8"); } catch (cause) { throw new Refusal("record-unreadable", { cause }); }
    return parseRecord(name.slice(0, 64), text);
  });
}

function withRetired(home, work) {
  const path = join(home, RETIRED);
  let database;
  /** Only what the list itself cannot do. Any other failure of the work keeps its own reason. */
  const reading = action => { try { return action(); } catch (cause) { throw new Refusal("retired-list-unreadable", { cause }); } };
  const open = () => {
    if (!existsSync(path)) writeFileSync(path, "", { flag: "a", mode: 0o600 });
    database = new Database(path, { create: true });
    database.exec("PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON");
    const format = database.query("PRAGMA user_version").get().user_version;
    if (format > RETIRED_FORMAT) throw new Error("written by a newer version");
    if (format < RETIRED_FORMAT) {
      database.exec("CREATE TABLE IF NOT EXISTS retired (hash TEXT PRIMARY KEY, successor TEXT, at INTEGER NOT NULL) WITHOUT ROWID;"
        + " PRAGMA user_version=" + RETIRED_FORMAT);
    }
  };
  try {
    reading(open);
    const entryOf = grant => reading(() => database.query("SELECT successor FROM retired WHERE hash = ?1").get(grant));
    return work({
      has: grant => entryOf(grant) !== null,
      /** The token that is current now, or null when it is not known. */
      follow(grant) {
        const seen = new Set();
        for (let current = grant; ;) {
          const entry = entryOf(current);
          if (!entry) return seen.size === 0 ? null : current;
          seen.add(current);
          if (entry.successor === null || seen.has(entry.successor)) return null;
          current = entry.successor;
        }
      },
      add(grant, successor) {
        reading(() => database.query("INSERT INTO retired (hash, successor, at) VALUES (?1, ?2, ?3)"
          + " ON CONFLICT(hash) DO UPDATE SET successor = COALESCE(successor, excluded.successor)").run(grant, successor, Date.now()));
      },
    });
  } finally { database?.close(); }
}

// ── The stored logins ────────────────────────────────────────────────────────

/** nativeGeneration() of src/codex/main-account.ts. */
const nativeGeneration = tokens => sha256(JSON.stringify([tokens.refresh_token, tokens.access_token, tokens.id_token, tokens.account_id]
  .map(value => typeof value === "string" && value.trim() ? value : "")));

/** isCredentialRecord() of src/codex/account-store.ts. Its other conditions are checked where it is used. */
function isPoolRecord({ credential, ...record }) {
  const optional = { refreshGrantFingerprint: "string", replacedAt: "number", lastCodexValidatedAt: "number",
    lastCodexValidationError: "string", codexValidationPending: "boolean", lastCodexValidationTerminal: "boolean" };
  return typeof credential.accessToken === "string" && typeof credential.expiresAt === "number"
    && typeof credential.chatgptAccountId === "string" && credential.chatgptAccountId.trim() !== ""
    && [undefined, "ok", "failed"].includes(record.lastCodexValidationStatus)
    && Object.entries(optional).every(([field, type]) => record[field] === undefined || typeof record[field] === type);
}

/** normalizeGithubCopilotHost() of src/oauth/github-copilot-host.ts. */
const GHE_TENANT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;
function isGithubCopilotHost(value) {
  if (typeof value !== "string") return false;
  const host = value.trim().toLowerCase();
  return host === "github.com" || GHE_TENANT_HOST.test(host);
}

/** The three stores and config.json, with one row for each login that can be refreshed. */
function readStores(home, codexHome) {
  const auth = readObject(join(home, "auth.json"));
  const codex = readObject(join(home, "codex-accounts.json"));
  const nativePath = join(codexHome, "auth.json");
  const native = readObject(nativePath);
  const stores = { auth, codex, native, config: readObject(join(home, "config.json")), nativePath, nativeText: JSON.stringify(native), rows: [], unread: [] };
  for (const [provider, set] of Object.entries(auth ?? {})) {
    if (set?.accounts !== undefined && !Array.isArray(set.accounts)) throw new Refusal("store-unreadable");
    let accounts = Array.isArray(set?.accounts) ? set.accounts : [];
    if (set?.accounts === undefined && isObject(set) && filled(set.refresh)) {
      // One login from before multiple accounts. As in normalizeAccountSet() and newAccountId() of store.ts.
      const id = sha256([set.accountId, set.email, set.refresh].find(filled)).slice(0, 32);
      accounts = [{ id, credential: set }];
      auth[provider] = { activeAccountId: id, accounts };
    }
    for (const holder of accounts) {
      const credential = holder?.credential;
      const hasRefresh = isObject(credential) && filled(credential.refresh);
      const validHost = !isObject(credential) || credential.githubCopilotHost === undefined || isGithubCopilotHost(credential.githubCopilotHost);
      const readable = isObject(holder) && filled(holder.id) && isObject(credential)
        && typeof credential.access === "string" && typeof credential.refresh === "string"
        && typeof credential.expires === "number" && validHost;
      if (!readable) {
        if (hasRefresh) throw new Refusal("store-unreadable");
        const account = isObject(holder) && filled(holder.id) ? holder.id : undefined;
        stores.unread.push({ store: "auth", provider, issuer: issuerOf(provider), ...(account ? { account } : {}) });
        continue;
      }
      if (!hasRefresh) continue;
      stores.rows.push({
        store: "auth", provider, account: holder.id, holder, refresh: credential.refresh, issuer: issuerOf(provider),
        ...(filled(holder.loginId) ? { loginId: holder.loginId } : {}), generation: authGeneration(credential),
        identity: authIdentity(provider, credential),
      });
    }
  }
  for (const [account, holder] of Object.entries(codex ?? {})) {
    if (!isObject(holder) || typeof holder.deletedAt === "number") continue;
    // Before generations existed, the credential itself was the record.
    const legacy = typeof holder.refreshToken === "string";
    const record = legacy ? { credential: holder, generation: 0 } : holder;
    const credential = isObject(record.credential) ? record.credential : undefined;
    const source = credential ?? record;
    // A linked account belongs to another program, which refreshes it.
    if (filled(source.sourceAuthPath) && filled(source.sourceSubject)) continue;
    const hasRefresh = isObject(credential) && filled(credential.refreshToken);
    const readable = isObject(credential) && Number.isSafeInteger(record.generation) && record.deletedAt == null
      && credential.sourceAuthPath === undefined && credential.sourceSubject === undefined
      && typeof credential.refreshToken === "string" && isPoolRecord(record);
    if (!readable) {
      if (hasRefresh) throw new Refusal("store-unreadable");
      stores.unread.push({ store: "codex", provider: "chatgpt", account, issuer: CHATGPT });
      continue;
    }
    if (!hasRefresh) continue;
    if (legacy) codex[account] = record;
    stores.rows.push({
      store: "codex", provider: "chatgpt", account, holder: record, refresh: credential.refreshToken,
      issuer: CHATGPT, generation: record.generation, identity: identityOf(CHATGPT, credential.chatgptAccountId),
    });
  }
  const tokens = native?.tokens;
  if (isObject(tokens) && filled(tokens.refresh_token)) {
    stores.rows.push({
      store: "native", provider: "chatgpt", account: realpathSync(nativePath), holder: native, refresh: tokens.refresh_token, issuer: CHATGPT,
      generation: nativeGeneration(tokens), identity: identityOf(CHATGPT, nativeWorkspace(tokens)),
    });
  }
  for (const row of stores.rows) row.grant = grantOf(row.issuer, row.refresh);
  return stores;
}

/** The payload of an access token, like decodeJwtPayload() of src/oauth/chatgpt-shared.ts. */
function tokenClaims(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isObject(claims) ? claims : undefined;
  } catch { return undefined; }
}
const accountClaim = value => typeof value === "string" && value.trim() ? value.trim() : undefined;
const CHATGPT_CLAIMS = "https://api.openai.com/auth";

/** explicitChatGptAccountId() of src/oauth/chatgpt.ts: the workspace that a token names, undefined for none or two. */
export function namedWorkspace(token) {
  const claims = tokenClaims(token);
  if (!claims) return undefined;
  const top = accountClaim(claims.chatgpt_account_id), nested = isObject(claims[CHATGPT_CLAIMS]) ? accountClaim(claims[CHATGPT_CLAIMS].chatgpt_account_id) : undefined;
  if (Object.hasOwn(claims, "chatgpt_account_id") && !top || Object.hasOwn(claims, CHATGPT_CLAIMS) && !nested) return undefined;
  return top && nested && top !== nested ? undefined : top ?? nested;
}

/** extractAccountIdClaims() of src/oauth/chatgpt.ts. */
function accountIdClaims(token) {
  const claims = tokenClaims(token);
  if (!claims) return { accountId: undefined, conflict: false };
  const top = claims.chatgpt_account_id;
  const nested = isObject(claims[CHATGPT_CLAIMS]) ? claims[CHATGPT_CLAIMS].chatgpt_account_id : undefined;
  return {
    accountId: accountClaim(top) ?? accountClaim(nested),
    conflict: typeof top === "string" && typeof nested === "string" && top.trim() !== nested.trim(),
  };
}

/** nativeUserIdClaims() of src/codex/native-user-claims.ts. */
function nativeUserIdClaims(token) {
  const claims = tokenClaims(token);
  const auth = isObject(claims?.[CHATGPT_CLAIMS]) ? claims[CHATGPT_CLAIMS] : undefined;
  if (!auth) return { userId: undefined, conflict: false };
  const primary = filled(auth.chatgpt_user_id) ? auth.chatgpt_user_id : undefined;
  const secondary = filled(auth.user_id) ? auth.user_id : undefined;
  const raw = auth.chatgpt_user_id ?? auth.user_id;
  return {
    userId: filled(raw) ? raw : undefined,
    conflict: primary !== undefined && secondary !== undefined && primary !== secondary,
  };
}

/** extractEmail() of src/oauth/chatgpt-shared.ts. */
function tokenEmail(token) {
  const claims = tokenClaims(token);
  if (!claims) return undefined;
  const top = accountClaim(claims.email);
  if (top) return top.toLowerCase();
  const profile = claims["https://api.openai.com/profile"];
  return isObject(profile) ? accountClaim(profile.email)?.toLowerCase() : undefined;
}

/** extractChatgptPlanType() of src/codex/plan.ts. */
function tokenPlanType(token) {
  const claims = tokenClaims(token);
  if (!claims) return undefined;
  if (accountClaim(claims.chatgpt_plan_type)) return claims.chatgpt_plan_type;
  const auth = claims[CHATGPT_CLAIMS];
  return isObject(auth) && accountClaim(auth.chatgpt_plan_type) ? auth.chatgpt_plan_type : undefined;
}

/** sameNativeWorkspaceUser() of src/codex/native-workspace.ts. */
function sameNativeUser(idToken, accessToken) {
  const id = nativeUserIdClaims(idToken), access = nativeUserIdClaims(accessToken);
  const idSub = tokenClaims(idToken)?.sub, accessSub = tokenClaims(accessToken)?.sub;
  const idEmail = tokenEmail(idToken), accessEmail = tokenEmail(accessToken);
  return !id.conflict && !access.conflict && Boolean(id.userId?.trim()) && id.userId === access.userId
    && typeof idSub === "string" && idSub.trim().length > 0 && idSub === accessSub
    && Boolean(idEmail) && idEmail === accessEmail;
}

/** resolveNativeWorkspace().accountId of src/codex/native-workspace.ts. */
export function nativeWorkspace(tokens) {
  const id = typeof tokens.id_token === "string" ? tokens.id_token : undefined;
  const access = typeof tokens.access_token === "string" ? tokens.access_token : undefined;
  const envelope = typeof tokens.account_id === "string" ? tokens.account_id : undefined;
  const idClaim = accountIdClaims(id), accessClaim = accountIdClaims(access);
  const idAccount = idClaim.accountId, accessAccount = accessClaim.accountId;
  const conflict = idClaim.conflict || accessClaim.conflict;
  const changed = Boolean(idAccount && accessAccount && idAccount !== accessAccount);
  const rollover = changed && !conflict && Boolean(id) && Boolean(access) && envelope === accessAccount
    && namedWorkspace(id) !== undefined && namedWorkspace(access) !== undefined
    && Boolean(tokenPlanType(access)) && sameNativeUser(id, access);
  return rollover ? accessAccount : idAccount ?? accessAccount ?? (envelope?.trim() || undefined);
}

/** bearerFitsWorkspace() of src/codex/account-store.ts. */
export function fitsWorkspace(token, workspace) {
  const claims = tokenClaims(token), top = claims?.chatgpt_account_id;
  const nested = isObject(claims?.[CHATGPT_CLAIMS]) ? claims[CHATGPT_CLAIMS].chatgpt_account_id : undefined;
  if (typeof top === "string" && typeof nested === "string" && top.trim() !== nested.trim()) return false;
  const named = accountClaim(top) ?? accountClaim(nested);
  return named === undefined || named === workspace;
}

/** SAME_BEARER_CODE, SAME_BEARER_LIMIT and TERMINAL_401_CODES of src/codex/refresh-grant-state.ts. */
export const POOL_VERDICTS = { sameBearerCode: "same_bearer_401", sameBearerLimit: 2, terminalCodes: ["account_deactivated", "deactivated_workspace", "token_invalidated", "invalid_workspace_selected"] };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const countedRounds = rounds => ({ count: rounds.length, ...(rounds.length > 0 ? { rounds } : {}) });

/** sameBearerState() of refresh-grant-state.ts: how often the access token of this account was refused. */
function refusalsOf(record) {
  const state = record?.sameBearer401State, credential = record?.credential;
  if (!isObject(state) || !isObject(credential) || record.deletedAt != null || credential.sourceAuthPath) return undefined;
  // An entry that the runtime cannot read counts nothing there either.
  if (typeof credential.accessToken !== "string") return undefined;
  if (state.bearerFingerprint !== sha256(credential.accessToken)) return undefined;
  const { count, activeClaim: claim } = state, ids = Array.isArray(state.rounds) ? state.rounds : [];
  const counted = Number.isSafeInteger(count) && count > 0 ? Math.min(count, POOL_VERDICTS.sameBearerLimit) : 0;
  return {
    bearerFingerprint: state.bearerFingerprint,
    ...countedRounds(Array.from({ length: counted }, (_, index) => typeof ids[index] === "string" ? ids[index] : "unnamed-" + index)),
    ...(typeof state.rejected === "string" ? { rejected: state.rejected } : {}),
    ...(isObject(claim) && UUID.test(String(claim.claimId)) && Number.isSafeInteger(claim.ownerPid) ? { activeClaim: claim } : {}),
  };
}

/** bearerHistory() of refresh-grant-state.ts: the same for every account that has this access token. */
function refusalsOfBearer(records, bearerFingerprint) {
  const states = records.map(refusalsOf).filter(state => state?.bearerFingerprint === bearerFingerprint);
  if (states.length === 0) return undefined;
  const { activeClaim } = states.find(state => state.activeClaim) ?? {};
  const furthest = states.reduce((left, right) => right.count > left.count ? right : left);
  return { bearerFingerprint, ...countedRounds(furthest.rounds ?? []), ...(activeClaim ? { activeClaim } : {}) };
}

/** withRotatedCredential() of src/codex/account-store.ts, with carriedRefusals() and heldWithoutAccessToken() of refresh-grant-state.ts. */
function rotatePoolRecord(record, issued, accounts) {
  // The login that refreshed the token can have moved to another workspace. This account has not.
  const next = fitsWorkspace(issued.access, record.credential.chatgptAccountId) ? issued : { ...issued, access: "", expires: 0, needsLogin: true };
  const sameAccess = record.credential.accessToken === next.access;
  const fingerprint = sha256("codex-refresh-grant:" + next.refresh);
  const wasTerminal = record.lastCodexValidationTerminal === true, { lastCodexValidationCode: code } = record;
  const history = refusalsOfBearer([record, ...Object.values(accounts)], sha256(next.access));
  const rejected = sameAccess ? refusalsOf(record)?.rejected : undefined;
  const introduced = Number.isSafeInteger(record.accessTokenGeneration) ? record.accessTokenGeneration : record.generation;
  record.credential = { ...record.credential, refreshToken: next.refresh, accessToken: next.access, expiresAt: next.expires };
  record.generation += 1;
  record.refreshGrantFingerprint = fingerprint;
  delete record.accessTokenGeneration;
  if (next.needsLogin && next.access === "") {
    // The new access token was for another workspace. The account keeps the refresh token and needs a login.
    delete record.sameBearer401State;
    Object.assign(record, {
      lastCodexValidationStatus: "failed", lastCodexValidationError: "refresh_revoked", lastCodexValidationCode: "workspace_mismatch", lastCodexValidationTerminal: true,
    });
    return;
  }
  delete record.lastCodexValidationTerminal;
  if (record.refreshGrantFailedFingerprint !== fingerprint) {
    for (const key of ["refreshGrantFailedFingerprint", "refreshGrantFailedAt", "refreshGrantFailedCode", "lastCodexValidationCode"]) delete record[key];
  }
  // Every account that has an access token shares what is counted against it.
  if (history) record.sameBearer401State = { ...history, ...(rejected ? { rejected } : {}) };
  else delete record.sameBearer401State;
  if (!sameAccess) return;
  // Only the refresh token is new, so what is known about the access token stays.
  record.accessTokenGeneration = introduced;
  const verdict = wasTerminal && POOL_VERDICTS.terminalCodes.includes(code) ? code
    : rejected && history.count >= POOL_VERDICTS.sameBearerLimit ? POOL_VERDICTS.sameBearerCode : undefined;
  if (verdict) Object.assign(record, { lastCodexValidationTerminal: true, lastCodexValidationCode: verdict });
}

/** Put the new token into a row. The other fields of the login stay. */
function storeNext(row, next, clearMark, accounts) {
  const { holder } = row;
  if (row.store === "auth") {
    const stored = holder.credential, extra = next.extra ?? {};
    // First, because the new token can bring a request for a login of its own.
    endPauseForOlder(holder, row.refresh);
    // "local-cli" makes an older version read the vendor CLI again. After a refresh the login is our own.
    const source = extra.source === "local-cli" ? "local-cli" : stored.source === "local-cli" ? "oauth" : extra.source ?? stored.source ?? "oauth";
    const workspace = row.issuer === CHATGPT ? namedWorkspace(next.access) : undefined;
    holder.credential = { ...stored, ...extra, ...(workspace ? { accountId: workspace } : {}), refresh: next.refresh, access: next.access, expires: next.expires, source };
    delete holder.refreshAttentionGeneration;
    if (clearMark && !next.partial && holder.needsReauthReason !== "verify_account") {
      delete holder.needsReauth;
      delete holder.needsReauthReason;
    }
    if (next.needsLogin) holder.needsReauth = true;
    row.generation = authGeneration(holder.credential);
  } else if (row.store === "codex") {
    rotatePoolRecord(holder, next, accounts);
    row.generation = holder.generation;
  } else {
    // Codex sends this account ID beside the token, so it follows the workspace that the token names.
    const workspace = namedWorkspace(next.access || holder.tokens.access_token);
    holder.tokens = { ...holder.tokens, refresh_token: next.refresh, ...(next.access ? { access_token: next.access } : {}),
      ...(workspace ? { account_id: workspace } : {}) };
    row.generation = nativeGeneration(holder.tokens);
  }
  row.refresh = next.refresh;
  row.grant = grantOf(row.issuer, next.refresh);
}

/** What a row can lend to another target of the same record and identity. */
function credentialOf(row) {
  const from = row.store === "auth" ? row.holder.credential : row.store === "codex" ? row.holder.credential : row.holder.tokens;
  const access = (row.store === "auth" ? from.access : row.store === "codex" ? from.accessToken
    : typeof from.access_token === "string" && from.access_token.trim() ? from.access_token.trim() : "") ?? "";
  const exp = row.store === "native" && access ? tokenClaims(access)?.exp : undefined;
  const expires = (row.store === "auth" ? from.expires : row.store === "codex" ? from.expiresAt : typeof exp === "number" ? exp * 1000 : 0) ?? 0;
  return { refresh: row.refresh, access, expires, partial: access === "" };
}

// ── The decision ─────────────────────────────────────────────────────────────

const rowOf = (rows, target) => rows.find(row => row.store === target.store && row.provider === target.provider && row.account === target.account);

const isUnverified = record => record.state === "rotated" && record.next.unverified === true;

/** successorGone() of recovery.ts. No process is left that could still get an answer, so a sent token counts as used. */
function successorGone(record, records, retired, seen = new Set()) {
  const next = grantOf(record.issuer, record.next.refresh);
  if (next === record.baseGrant || seen.has(next)) return false;
  seen.add(next);
  const following = records.find(other => other.baseGrant === next);
  if (!following) return retired.has(next);
  return following.state !== "rotated" || (isUnverified(following) && successorGone(following, records, retired, seen));
}

/** standsBehind() of recovery.ts. */
const standsBehind = (record, row) => record.targets.some(target => target.heldGrant === row.grant && target.loginId === row.loginId && rowOf([row], target));

/** settleUnverified() of recovery.ts: the logins that hold the sent token, or an older one for which it was sent. */
const rowsAwaiting = (rows, record) => rows.filter(row => row.grant === record.baseGrant || record.targets.some(target => rowOf([row], target)
  && ["base", "spent", "foreign-spent"].includes(targetState(target, row, record.baseGrant, null))));

/** An exchange whose token was spent by a later one is finished first. */
function inOrder(records) {
  const open = [...records], ordered = [];
  while (open.length > 0) {
    const first = open.findIndex(record => !open.some(other => other !== record && other.next && grantOf(other.issuer, other.next.refresh) === record.baseGrant));
    ordered.push(...open.splice(Math.max(0, first), 1));
  }
  return ordered;
}

/** A login in 2.100.38 lifts only a pause with these details. A pause of the user has none and stays. */
const pauseDetails = pausedAt => ({ reason: "account_permission_denied", pausedAt });

/** used-token-pause.ts: the pause names the token, so it means nothing for the next one. */
export function pauseForOlder(holder, refresh, needsLogin = true) {
  const byUser = holder.paused === true;
  holder.pauseRevision = "ocx-used-token:" + sha256("ocx-used-token\0" + refresh) + ":" + (needsLogin ? "l" : "") + (byUser ? "p" : "") + ":"
    + (typeof holder.pauseRevision === "string" ? holder.pauseRevision : "");
  holder.needsReauth = true;
  if (byUser) return;
  Object.assign(holder, { paused: true, pauseDetails: pauseDetails(Date.now()), pauseEvidence: { statusCode: 401,
    message: "The last renewal of this login has no known result, so its token is not used again. Sign in again." } });
}

/** The pause ends. If the login holds another token by now, what it says about a login is about that one. */
export function endPauseForOlder(holder, refresh) {
  const written = typeof holder.pauseRevision === "string" ? /^ocx-used-token:([0-9a-f]{64}):(l?)(p?):(.*)$/s.exec(holder.pauseRevision) : null;
  if (!written) return false;
  const [, token, needsLogin, byUser, revision] = written;
  delete holder.pauseRevision;
  if (revision) holder.pauseRevision = revision;
  if (!needsLogin && token === sha256("ocx-used-token\0" + refresh)) delete holder.needsReauth;
  if (!byUser) { delete holder.paused; delete holder.pauseDetails; delete holder.pauseEvidence; }
  return true;
}

/** holds() of recovery.ts: the login has the answer already, and also what it says about a login. */
function holdsAnswer(row, next, clearMark) {
  if (row.store === "auth") {
    // The pause for older versions sets the mark as well, and says beside it whether it was there before.
    const paused = typeof row.holder.pauseRevision === "string" ? /^ocx-used-token:([0-9a-f]{64}):(l?)/.exec(row.holder.pauseRevision) : null;
    const asks = row.holder.needsReauth === true && !(paused && !paused[2] && paused[1] === sha256("ocx-used-token\0" + row.refresh));
    if (next.needsLogin ? !asks : clearMark && !next.partial && asks && row.holder.needsReauthReason !== "verify_account") return false;
  } else if (row.store === "codex" && next.needsLogin) return false;
  const held = credentialOf(row);
  return (held.access === next.access || row.store === "native" && next.access === "") && (row.store === "native" || held.expires === next.expires);
}

/** vendorSuccessor() of recovery.ts: the native login has moved on, which proves the new token for its account. */
function withVendorSuccessor(record, stores, retired) {
  if (record.state === "rotated") return record;
  const rows = record.targets.map(target => rowOf(stores.rows, target));
  const vendor = rows.find(row => row?.store === "native");
  if (!vendor || !filled(vendor.identity) || vendor.grant === record.baseGrant || retired.has(vendor.grant)) return record;
  const waits = (row, index) => row?.identity === vendor.identity && targetState(record.targets[index], row, record.baseGrant, null) === "base";
  if (!rows.some(waits)) return record;
  const { refresh, access, expires } = credentialOf(vendor);
  return { ...record, state: "rotated", next: { refresh, access, expires, partial: access === "" },
    targets: record.targets.filter((_, index) => rows[index]?.identity === vendor.identity) };
}

/** Change the parsed stores in memory and list what has to be written. Throws a Refusal before any write. */
function decide(stores, found, retired) {
  const isExpiredUnverified = record => isUnverified(record) && !record.next.partial
    && grantOf(record.issuer, record.next.refresh) === record.baseGrant && record.next.expires <= Date.now();
  const hides = record => stores.unread.some(entry => entry.issuer === record.issuer && (entry.grant === record.baseGrant
    || record.targets.some(target => target.store === entry.store && target.provider === entry.provider
      && (entry.account === undefined || target.account === entry.account))));
  for (const record of found) if (!isExpiredUnverified(record) && hides(record)) throw new Refusal("store-unreadable");
  // A token that waited for a check is no use once a later exchange sent it and brought no login.
  const records = found.map(record => withVendorSuccessor(
    isUnverified(record) && successorGone(record, found, retired) ? { ...record, state: "unknown", next: null } : record, stores, retired));
  const changed = new Set(), marked = [], paused = [], intents = [], locked = [], retire = [], finished = [], unknown = [], waiting = [];
  const blocked = new Set();
  /** Logins whose new token waits for a check that only this version can do. */
  const unchecked = new Set();
  let saved = 0;
  // As in settleUnverified(): the provider kept the token, and with its access token expired there is nothing to check.
  const over = new Set(records.filter(isExpiredUnverified));
  const retiresBase = other => !over.has(other) && !(other.state === "rotated"
    && grantOf(other.issuer, other.next.refresh) === other.baseGrant && (!isUnverified(other) || !other.next.partial));
  for (const record of inOrder(records)) {
    if (over.has(record)) continue;
    if (isUnverified(record)) {
      // The record stays as it is, and no login gets its token. The one that the provider kept in it is not used up.
      const kept = !record.next.partial && grantOf(record.issuer, record.next.refresh) === record.baseGrant;
      for (const row of rowsAwaiting(stores.rows, record)) { unchecked.add(row); blocked.add(row.grant); }
      if (!kept) retire.push([record.baseGrant, null]);
      continue;
    }
    const next = record.state === "rotated" ? grantOf(record.issuer, record.next.refresh) : null;
    const sameToken = next === record.baseGrant;
    const answered = next === null ? undefined : answeredIdentity(record);
    if (record.targets.length === 0) {
      // A login that was tried again sent the new token as well. Then the record of that token decides,
      // unless that record settles without retiring the token (expired unverified or same-token rotation).
      const sentOn = records.some(other => other !== record && other.baseGrant === next && retiresBase(other));
      if (next !== null && !sameToken && !sentOn && !retired.has(next) && !stores.rows.some(row => row.grant === next)) throw new Refusal("import-pending");
      // An imported file cannot be read again, but a vendor CLI can hold the token and nobody here can see it.
      if (next === null && record.origin !== "import") throw new Refusal("import-unknown");
    }
    // identitiesOfRecord() of targets.ts.
    const known = new Set(record.targets.map(target => {
      const row = target.identity === undefined && target.loginId !== undefined ? rowOf(stores.rows, target) : undefined;
      return target.identity ?? (row?.loginId === target.loginId ? row?.identity : undefined);
    }).filter(filled));
    const isTargetRow = row => record.targets.some(target => rowOf([row], target));
    // Another login of the same account that got the used token while it was on its way.
    const late = next === null || sameToken ? [] : stores.rows.filter(row => row.grant === record.baseGrant && known.has(row.identity) && !isTargetRow(row))
      .map(row => ({ store: row.store, provider: row.provider, account: row.account, ...(row.loginId === undefined ? {} : { loginId: row.loginId }), baseGen: row.generation, identity: row.identity }));
    for (const target of [...record.targets, ...late]) {
      const row = rowOf(stores.rows, target);
      // The token of a vendor CLI was sent for this row. Its own is older, and trying it leads to the CLI's token.
      if (next === null && row && row.grant === target.heldGrant && row.loginId === target.loginId) {
        blocked.add(row.grant);
        retire.push([row.grant, null]);
      }
      if (!row && target.store === "native" && !isGone(target.account)
        && (!existsSync(stores.nativePath) || realpathSync(target.account) !== realpathSync(stores.nativePath))) throw new Refusal("other-codex-home");
      if (next === null || !["base", "spent", "foreign-spent"].includes(targetState(target, row, record.baseGrant, next))) continue;
      if (answered !== undefined && [row.identity, target.identity].some(known => known !== undefined && known !== answered)) continue;
      let credential = record.next;
      // The answer repeated the stored credential, so there is nothing to save.
      if (sameToken && holdsAnswer(row, credential, target.marked === true)) continue;
      if (!sameToken && retired.has(next)) {
        // The result was used up before this row had it. Another target that moved on can lend its token.
        const current = retired.follow(next);
        const lender = record.targets.map(entry => rowOf(stores.rows, entry))
          .find(entry => entry?.identity !== undefined && entry.identity === row.identity && entry.grant === current);
        if (!lender) continue;
        credential = credentialOf(lender);
      }
      storeNext(row, credential, target.marked === true, stores.codex);
      changed.add(row.store);
      saved += 1;
    }
    if (!sameToken) {
      blocked.add(record.baseGrant);
      retire.push([record.baseGrant, next]);
    }
  }
  const mustNotSend = row => blocked.has(row.grant) || retired.has(row.grant);
  for (const row of stores.rows) if (row.store === "auth" && !mustNotSend(row) && endPauseForOlder(row.holder, row.refresh)) changed.add("auth");
  for (const row of stores.rows.filter(mustNotSend)) {
    const { holder } = row;
    if (row.store === "native") throw new Refusal("native-login");
    marked.push({ store: row.store, provider: row.provider });
    if (row.store === "auth") {
      // 2.100.38 refuses every refresh of a paused account, but only some for needsReauth alone.
      if (holder.needsReauth !== true || holder.paused !== true) {
        changed.add("auth");
        // This version finishes an open check by itself, so for it the account needs no login.
        pauseForOlder(holder, row.refresh, !unchecked.has(row) || holder.needsReauth === true);
      }
      if (["anthropic", "anthropic2", "nous"].includes(row.provider) && !unchecked.has(row)) intents.push(row);
      continue;
    }
    if (holder.lastCodexValidationStatus !== "failed" || holder.lastCodexValidationTerminal !== true) changed.add("codex");
    Object.assign(holder, { lastCodexValidationStatus: "failed", lastCodexValidationError: "refresh_revoked", lastCodexValidationTerminal: true });
    // The background refresh of 2.100.38 obeys the mark above, and its choice of an account for a request the
    // list below. Its "refresh quota" button obeys neither, so the token is locked as well.
    locked.push(row);
    if (!stores.config) throw new Refusal("store-unreadable");
    const ids = Array.isArray(stores.config.pausedCodexAccountIds) ? stores.config.pausedCodexAccountIds : [];
    if (!ids.includes(row.account)) {
      const revision = randomUUID(), details = pauseDetails(Date.now());
      stores.config.pausedCodexAccountIds = [...ids, row.account];
      stores.config.codexAccountPauseState = { ...stores.config.codexAccountPauseState, [row.account]: { revision, details } };
      changed.add("config");
      paused.push({ account: row.account, grant: row.grant, revision });
    }
  }
  for (const record of records) {
    if (over.has(record)) {
      finished.push(record);
      continue;
    }
    if (isUnverified(record)) {
      (rowsAwaiting(stores.rows, record).length > 0 ? waiting : finished).push(record);
      continue;
    }
    const holders = stores.rows.filter(row => row.grant === record.baseGrant);
    const sameToken = record.state === "rotated" && grantOf(record.issuer, record.next.refresh) === record.baseGrant;
    // The only copy of a token that belongs to another account. It stays until the login that led to it is gone.
    if (record.state === "unknown" && record.next && stores.rows.some(row => standsBehind(record, row))) waiting.push(record);
    else if (holders.length === 0 || sameToken) finished.push(record);
    // recovery.ts: no login has the new token, and nothing proves that the one with the old token is the same account.
    else if (record.state === "rotated" && !retired.has(grantOf(record.issuer, record.next.refresh))
      && !stores.rows.some(row => row.grant === grantOf(record.issuer, record.next.refresh))) waiting.push(record);
    // Kept, so that a later upgrade cannot send the token either.
    else unknown.push({ ...record, state: "unknown", next: record.state === "rotated" ? null : record.next, targets: [...holders.map(row => ({
      store: row.store, provider: row.provider, account: row.account, ...(row.loginId === undefined ? {} : { loginId: row.loginId }), baseGen: row.generation,
    })), ...record.targets.filter(target => record.state !== "rotated" && stores.rows.some(row => standsBehind({ targets: [target] }, row)))] });
  }
  return { changed, saved, marked, paused, intents, locked, retire, finished, unknown, waiting };
}

// ── The writes ───────────────────────────────────────────────────────────────

/** Older versions keep their own note of an unknown outcome for these providers, and obey it. */
function writeIntent(home, row) {
  if (row.provider === "nous") {
    const directory = join(home, ".nous-refresh-intent");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(directory, 0o700);
    writeDurably(join(directory, sha256(row.refresh) + ".json"), JSON.stringify({ status: "uncertain", updatedAt: Date.now() }));
    return;
  }
  // Without "uncertain", which 2.100.38 takes for every later login of the account as well.
  writeDurably(refreshLockPath(home, row) + ".json", JSON.stringify({
    version: 1, provider: row.provider, accountId: row.account, generation: row.generation, createdAt: Date.now(),
  }) + "\n");
}

function writeJournal(home, paused) {
  if (paused.length === 0) return;
  const path = join(home, JOURNAL_FILENAME);
  const known = readObject(path);
  if (known !== undefined && (known.v !== 1 || !Array.isArray(known.pauses))) throw new Refusal("store-unreadable");
  const kept = (known?.pauses ?? []).filter(entry => !paused.some(added => entry.account === added.account));
  writeDurably(path, pretty({ v: 1, pauses: [...kept, ...paused] }));
}

function apply(home, stores, plan, retired, config, files) {
  // Before the pauses themselves, so that a crash never leaves one that nobody can attribute.
  writeJournal(home, plan.paused);
  if (plan.changed.has("auth")) writeDurably(join(home, "auth.json"), pretty(stores.auth));
  if (plan.changed.has("codex")) writeDurably(join(home, "codex-accounts.json"), pretty(stores.codex));
  if (plan.changed.has("native")) writeDurably(stores.nativePath, pretty(stores.native), () => assertNativeUnchanged(stores));
  if (plan.changed.has("config")) {
    writeDurably(join(home, "config.json"), pretty(stores.config));
    if (config.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config_generation'").get()) {
      config.exec("UPDATE config_generation SET value = value + 1 WHERE singleton = 1");
    }
  }
  for (const row of plan.intents) writeIntent(home, row);
  for (const row of plan.locked) files.find(file => file.path === refreshLockPath(home, row)).keep(row.grant);
  for (const [grant, successor] of plan.retire) retired.add(grant, successor);
}

/** Only once the stores were read back. */
function closeRecords(home, plan) {
  for (const record of plan.unknown) writeDurably(join(home, RECORDS, record.baseGrant + ".json"), JSON.stringify(record) + "\n");
  for (const record of plan.finished) removeDurably(join(home, RECORDS, record.baseGrant + ".json"));
}

export function drain(home, codexHome) {
  const databases = [], files = [];
  const lock = (...options) => { const database = lockDatabase(...options); databases.push(database); return database; };
  try {
    if (recordNames(home).length === 0 && !existsSync(join(home, RETIRED))) return { status: "clean", saved: 0, blocked: [] };
    // A server holds the first for its lifetime, and servers up to 2.100.38 the second.
    lock(join(home, "home-lease.sqlite"), "BEGIN EXCLUSIVE", "home-busy", "PRAGMA locking_mode=EXCLUSIVE");
    if (unlockedHolderRuns(home)) throw new Refusal("locks-unsupported");
    lock(join(home, "spend-ledger-owner.sqlite"), "BEGIN IMMEDIATE", "home-busy");
    if (existsSync(join(codexHome, "auth.json"))) lock(join(codexHome, ".opencodex-native-main.claim.sqlite"), "BEGIN EXCLUSIVE", "login-busy");
    const leases = new Set();
    mkdirSync(join(home, LEASES), { recursive: true, mode: 0o700 });
    const unlocked = () => recordNames(home).map(name => name.slice(0, 64)).filter(grant => !leases.has(grant));
    // A command that was running already can start a refresh during each wait.
    for (let grants = unlocked(); grants.length > 0; grants = unlocked()) for (const grant of grants) {
      lock(join(home, LEASES, grant + ".sqlite"), "BEGIN EXCLUSIVE", "login-busy");
      leases.add(grant);
    }
    /** Without its lease a record can change after it was read, and its process can still get an answer. */
    const lockedRecords = () => {
      const records = readRecords(home);
      if (unlocked().length > 0 || records.some(record => !leases.has(record.baseGrant))) throw new Refusal("login-busy");
      return records;
    };
    const isFree = grant => {
      if (leases.has(grant)) return true;
      if (!/^[0-9a-f]{64}$/.test(grant)) return false;
      // Only tried: its process can be waiting for a lock file that this program has.
      try { lock(join(home, LEASES, grant + ".sqlite"), "BEGIN EXCLUSIVE", "login-busy", undefined, 0); }
      catch (error) { if (error instanceof Refusal && error.reason === "login-busy") return false; throw error; }
      leases.add(grant);
      return true;
    };
    // Before the lock files, whose names depend on the logins. The logins are read again below.
    const current = readStores(home, codexHome).rows;
    const lockPaths = new Set(current.filter(row => row.store !== "native").map(row => refreshLockPath(home, row)));
    // A pool login can get any of these tokens below, and one of them can be used up as well.
    const chatgpt = issuerOf("chatgpt");
    for (const { refresh } of [...current.filter(row => row.issuer === chatgpt), ...lockedRecords().filter(record => record.issuer === chatgpt && record.next).map(record => record.next)]) {
      lockPaths.add(refreshLockPath(home, { store: "codex", refresh }));
    }
    for (const path of [...lockPaths].sort()) files.push(lockFile(path, basename(path).startsWith("codex-") ? CODEX_LOCK_STALE_MS : OAUTH_LOCK_STALE_MS, isFree));
    files.push(lockFile(join(home, "auth.store.lock"), AUTH_STORE_LOCK_STALE_MS, isFree));
    const config = lock(join(home, "config-mutation.sqlite"), "BEGIN IMMEDIATE", "home-busy");
    return withRetired(home, retired => {
      const records = lockedRecords();
      const stores = readStores(home, codexHome);
      // A login that an older command stored since the locks were chosen has none.
      const locked = new Set(files.map(file => file.path));
      if (stores.rows.some(row => row.store !== "native" && !locked.has(refreshLockPath(home, row)))) throw new Refusal("login-busy");
      const plan = decide(stores, records, retired);
      if (plan.locked.some(row => !locked.has(refreshLockPath(home, row)))) throw new Refusal("login-busy");
      apply(home, stores, plan, retired, config, files);
      // Read back: the same decision over the files on disk must find nothing left to do.
      const again = decide(readStores(home, codexHome), records, retired);
      if (again.changed.size > 0 || again.paused.length > 0) throw new Refusal("write-failed");
      // An older command that saw an abandoned lock before this program can remove ours at any time. If it did so
      // before the files were written, it may have read a login and be sending its token now.
      if (files.some(file => !file.isMine())) throw new Refusal("login-busy");
      closeRecords(home, plan);
      // A command that was running already can have started an exchange meanwhile.
      const kept = new Set([...plan.unknown, ...plan.waiting].map(record => record.baseGrant + ".json"));
      if (recordNames(home).some(name => !kept.has(name))) throw new Refusal("login-busy");
      // Before the configuration lock is free: a login that brings a used token back relies on a lock that it finds.
      for (const file of files.splice(0).reverse()) { file.finish(); file.release(); }
      config.exec("COMMIT");
      return { status: "drained", saved: plan.saved, blocked: plan.marked };
    });
  } catch (error) {
    const reason = error instanceof Refusal ? error.reason : "write-failed";
    return { status: "recovery_required", reason, message: MESSAGES[reason] };
  } finally {
    for (const file of files.reverse()) file.release();
    for (const database of databases.reverse()) { try { database.close(); } catch { /* the lock ends with this process */ } }
  }
}

if (import.meta.main) {
  const [home, codexHome, systemDirectory, ...rest] = process.argv.slice(2);
  windowsSystemDirectory = systemDirectory;
  const result = filled(home) && filled(codexHome) && rest.length === 0 ? drain(home, codexHome)
    : { status: "recovery_required", reason: "write-failed", message: "usage: drain.mjs <opencodex home> <codex home> [<Windows system folder>]" };
  console.log(JSON.stringify({ schemaVersion: 1, ...result }));
  process.exitCode = result.status === "recovery_required" ? 3 : 0;
}
