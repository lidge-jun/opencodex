/**
 * What the updater, the launcher and the proxy do so that the boot probation (boot-probation.mjs) can judge an
 * npm update: write down what was true before, start the controller, and record how the new proxy ended.
 *
 * Nothing here may stop an update or a start. Whatever cannot be read or written is left out, and then the
 * attempt simply stays open with the previous version in place.
 *
 * Plain ESM with builtins: the Node launcher (bin/ocx.mjs) and the proxy import it.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { observeRecordedHolder, selfHolderIdentity, startIdentityOf } from "../lib/process-holder.mjs";
import { acquireActivationLock, activationHome, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";
import { keepNote, launchBootProbation } from "./boot-probation-launch.mjs";
import { lastStartId, readNotes, readPresence, readSmallFile, sampleProxy, settleNotes } from "./boot-probation-probe.mjs";
import { UPDATE_CONTRACT_FILENAME, parseUpdateContract } from "./state-compatibility.mjs";
import { resolveSystemdRun } from "./systemd-scope.mjs";

/** The phases in which the new version is live and unproven. */
export const OPEN_PHASES = new Set(["swapped", "probation", "installed_pending_verification"]);
/** The ones a controller can judge. The third is an interrupted commit, and the journal lets nobody go back from it. */
export const JUDGED_PHASES = new Set(["swapped", "probation"]);
const MAX_FACT_FILE_BYTES = 32 * 1024 * 1024;
const HOME_ID = /^[A-Za-z0-9_-]{8,128}$/;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const given = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/** "absent", "unreadable" or the document. */
function readJson(path) {
  try {
    const text = readSmallFile(path, MAX_FACT_FILE_BYTES);
    return text === undefined ? "absent" : JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch { return "unreadable"; }
}

/** The commit of a package that can be judged: it says which one it is and it has the self-check. */
export function judgeableBuild(packageDir, version) {
  try {
    if (!existsSync(join(packageDir, "src", "server", "management", "system-self-check.ts"))) return undefined;
    const parsed = parseUpdateContract(readSmallFile(join(packageDir, UPDATE_CONTRACT_FILENAME), 256 * 1024) ?? "", version);
    return parsed.ok ? parsed.contract.buildSha : undefined;
  } catch { return undefined; }
}

export function homeFacts(home) {
  const manifest = readJson(join(home, "state-manifest.json"));
  return given({
    homeId: isRecord(manifest) && typeof manifest.homeId === "string" && HOME_ID.test(manifest.homeId) ? manifest.homeId : undefined,
    manifestBefore: manifest === "absent" ? "absent" : undefined,
  });
}

/**
 * The facts of the journal's "probation" and "service" fields that only exist before the update. The running
 * proxy is asked what it can say about itself. This process is the updater the controller has to outwait.
 */
export async function observeBeforeUpdate(home, { presence = readPresence, sample = sampleProxy } = {}) {
  try {
    home = activationHome(home);
    const running = presence(home);
    const seen = running.kind === "running" ? await sample(home, running) : undefined;
    const facts = seen?.attested && isRecord(seen.selfCheck?.body) ? seen.selfCheck.body : {};
    const config = readJson(join(home, "config.json")), { onDisk, digest } = facts.config ?? {};
    // A file that can be parsed can still be refused, which only the version itself knows. What it serves does not
    // tell: the file can have been edited since that version loaded it.
    const vouched = isRecord(config) && onDisk === "usable" && typeof digest === "string";
    const updater = selfHolderIdentity();
    const { unreadable, unproven } = facts.state ?? {};
    // Empty lists are written as well: they say that somebody looked.
    const looked = Array.isArray(unreadable) && Array.isArray(unproven);
    const stores = list => list.filter(id => typeof id === "string");
    return {
      probation: given({
        ...homeFacts(home),
        previous: running.kind === "running" ? { pid: running.pid, startId: running.startId } : undefined,
        parent: { pid: process.pid, startId: updater.startTime ?? null, ownerScope: updater.ownerScope },
        configBefore: vouched ? "readable" : config === "absent" ? "absent" : isRecord(config) && onDisk !== "unusable" ? "present" : "unreadable",
        configDigest: vouched ? digest : undefined,
        ...(looked ? { stateUnprovenBefore: stores([...unreadable, ...unproven]), stateUnreadableBefore: stores(unreadable) } : {}),
        runtime: process.execPath,
      }),
      ...(seen?.attested ? { service: { readyBefore: seen.ready?.status === 200 } } : {}),
    };
  } catch { return {}; }
}

/** Whether a controller that may still work owns the attempt. */
export function isWatched(record, holder = {}) {
  const { owner } = record;
  return isRecord(owner) && observeRecordedHolder({ pid: owner.pid, startTime: owner.startId ?? undefined, ownerScope: owner.ownerScope }, holder) !== "gone";
}

export function probationRequest(home, record, startExpected = false) {
  return { schema: 1, attempt: record.attempt, home: activationHome(home), installRoot: record.to.root, scopeRoot: dirname(record.to.root), startExpected };
}

/** Whether the retained version before is one from before the state manifest. A missing or other tree says nothing. */
function wroteNoManifest(from) {
  try {
    return JSON.parse(readSmallFile(join(from.root, "package.json"), 256 * 1024)).version === from.version
      && existsSync(join(from.root, "src", "server", "index.ts")) && !existsSync(join(from.root, "src", "state", "manifest.ts"));
  } catch { return false; }
}

const canJudge = record => Boolean(record?.probation?.homeId && record.probation.buildSha);

/**
 * Fill in what the updater could not know or did not write, such as one without this module. Most of what the home was
 * like before is lost then. Whether it had a state manifest still follows from the version before, if its code has none.
 * Returns the record to judge, or undefined when nobody can judge it.
 */
export function completeFacts({ home, packageDir, record }) {
  if (canJudge(record)) return record;
  home = activationHome(home);
  const known = record.probation ?? {};
  const probation = given({ ...known, manifestBefore: known.manifestBefore ?? (record.probation || !wroteNoManifest(record.from) ? undefined : "absent"),
    homeId: known.homeId ?? homeFacts(home).homeId, buildSha: known.buildSha ?? judgeableBuild(packageDir, record.to.version) });
  if (!canJudge({ probation })) return undefined;
  const lock = acquireActivationLock({ home });
  try {
    return transitionActivationJournal({ home, scopeRoot: dirname(record.to.root), lock, expectedAttempt: record.attempt, expectedRevision: record.revision, patch: { probation } });
  } finally { lock.release(); }
}

/**
 * Start the controller for an open attempt that nobody watches. "sourceRoot" is the "src" folder it is copied
 * from. Answers whether it was started, and never throws.
 */
export async function watchActivation({ home, record, startExpected = false, launch = launchBootProbation, ...options }) {
  try {
    if (!JUDGED_PHASES.has(record?.phase) || !canJudge(record) || isWatched(record)) return false;
    return (await launch(probationRequest(home, record, startExpected), options)).launched === true;
  } catch { return false; }
}

/** For a launcher, which serves nobody and may exit before a promise settles: the spawn happens within this call. */
export function watchFromLauncher(options) {
  return watchActivation({ findSystemdRun: resolveSystemdRun, ...options });
}

/**
 * For the updater, right before it starts the new version. The controller is a copy of the version before, which
 * works even when the new package cannot load a single file.
 */
export function watchUpdate(home, activation, options = {}) {
  const { record } = activation;
  return watchFromLauncher({ home, record, startExpected: true, sourceRoot: join(record.from.root, "src"), ...options });
}

/**
 * What a new start changes in the record. No proxy of it exists yet, so the last exit is over. An error that nobody
 * counted yet still counts, unless that process had said that it was shutting down (settleNotes).
 */
export function startsAgain(record, start, notes) {
  const startAttempts = [...(record.startAttempts ?? []), start];
  // Whoever can judge the attempt later finds the notes then.
  return { startAttempts, ...(canJudge(record) ? settleNotes({ ...record, startAttempts }, notes) : {}) };
}

/** How long the launcher waits for the journal at the exit of its proxy. */
const EXIT_WAIT_MS = 3_000;
/** And at the start, where it has other things to do. */
const SPAWN_WAIT_MS = 500;
/** Signals that a program raises against itself when it crashes. */
const CRASH_SIGNALS = new Set(["SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE", "SIGTRAP", "SIGSYS"]);
/** The same as an exit code, for the signals that have one number on Linux and macOS. */
const CRASH_CODES = new Set([132, 133, 134, 136, 139]);
/** Windows reports a crash as an NTSTATUS error. A closed console window and Ctrl+C are among them. */
const WINDOWS_CLOSED = new Set([0xC000013A, 0x40010004]);

/**
 * How an ended proxy counts. "error" needs positive proof of a crash, since a failure can bring the previous
 * version back: a crash signal, the exit code that stands for one, or a crash code of Windows. Any other exit code
 * can come from a stop, such as one that could not clean up. "requested" says that the launcher passed on a signal.
 */
export function exitKind({ code, signal, requested = false, platform = process.platform }) {
  if (code === 0) return "stop";
  if (requested) return "signal";
  if (signal) return CRASH_SIGNALS.has(signal) ? "error" : "signal";
  const crashed = platform === "win32" ? code >= 0xC0000000 && !WINDOWS_CLOSED.has(code) : CRASH_CODES.has(code);
  return crashed ? "error" : "unknown";
}

/**
 * For the launcher that waits for the proxy it started. Returns what to call with its exit, or nothing when no
 * update of this package is open.
 */
export function proxyExitRecorder({ home, packageDir, pid, waitMs = EXIT_WAIT_MS, acquire = acquireActivationLock }) {
  try {
    home = activationHome(home);
    packageDir = realpathSync(packageDir);
    const scopeRoot = dirname(packageDir);
    const open = () => {
      const read = readActivationJournal({ home, scopeRoot });
      return read.status === "known" && read.value.to.root === packageDir && OPEN_PHASES.has(read.value.phase) ? read.value : undefined;
    };
    // A later update of the same package stops this proxy itself, and its record is not about it.
    const opened = open();
    if (!opened) return undefined;
    const { attempt } = opened;
    // The identity of the process can only be read while it lives. The order is only needed among proxies of one start.
    const latest = Math.max(opened.probation?.spawned?.order ?? 0, ...readNotes(home, attempt).map(({ order }) => order));
    const proxy = { id: randomUUID(), start: lastStartId(opened), order: latest + 1,
      pid, startId: startIdentityOf(pid) ?? null, ownerScope: selfHolderIdentity().ownerScope };
    /** Write the note, and carry all of them into the journal when it is free. Otherwise the controller or the next start does. */
    const leave = (note, limitMs) => {
      try { keepNote({ home, attempt, note }); } catch { /* it can still reach the journal */ }
      let lock;
      try {
        for (const began = Date.now(); !lock;) {
          try { lock = acquire({ home }); }
          catch (error) {
            if (error?.code !== "EJOURNALBUSY" || Date.now() - began >= limitMs) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
        }
        const record = open();
        // The new proxy may still have to write down the facts without which the record belongs to nobody.
        if (record?.attempt !== attempt || !canJudge(record)) return;
        const patch = settleNotes(record, [...readNotes(home, attempt).filter(({ id }) => id !== note.id), note]);
        if (patch) transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: record.attempt, expectedRevision: record.revision, patch });
      } catch { /* the note stays */ }
      // The launcher still has to pass on how its proxy ended.
      finally { try { lock?.release(); } catch { /* the next holder finds a lock whose owner is gone */ } }
    };
    // Now a start is really under way, and one that hangs before it can be seen counts.
    leave(proxy, Math.min(waitMs, SPAWN_WAIT_MS));
    return (code, signal, requested) => {
      const kind = exitKind({ code, signal, requested }), serving = readPresence(home);
      // When another proxy serves, this one gave way to it. A crash is a crash in any case.
      const refused = kind !== "error" && serving.kind === "running" && serving.pid !== pid;
      leave({ ...proxy, exit: { kind: refused ? "refused" : kind, at: new Date().toISOString() } }, waitMs);
    };
  } catch { return undefined; }
}
