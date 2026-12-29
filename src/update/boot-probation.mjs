/**
 * Boot probation: does the version an update just installed really work, and does it stay that way?
 *
 * After the package is swapped, this controller watches the new proxy (N). It confirms the version only after
 * every condition held for 120 seconds without a break, and it reports a failure only on proof. Whatever it
 * cannot prove leaves the activation journal in "probation" and the previous version in place, so the next
 * start can judge again.
 *
 * It runs detached, from a copy outside the package (boot-probation-launch.mjs), under Node or Bun. It never
 * stops, moves or starts anything itself. That is the caller's "onFailed", which runs only after the updater
 * that started all this has ended, and only while the ownership mutation lease is held.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { observeRecordedHolder, samePidSpace, selfHolderIdentity } from "../lib/process-holder.mjs";
import { serviceStateFilesFor } from "../service/install-state-contract.mjs";
import { acquireOwnershipMutationLease } from "../service/ownership-mutation-lease.mjs";
import { readNotes, readPresence, sameProcess, sampleProxy, settleNotes } from "./boot-probation-probe.mjs";
import { externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";

export const PROBATION_LIMITS = Object.freeze({
  /** How long every condition has to hold. The desktop app uses the same time (supervisor.rs). */
  windowMs: 120_000,
  pollMs: 5_000,
  /** How often the process itself is looked at between two full samples. */
  watchMs: 500,
  /** For a start that is under way to answer correctly. */
  startupMs: 120_000,
  /** For a proxy that worked and stopped working. */
  unhealthyMs: 30_000,
  /** How long to wait for the next start after a stop. */
  pauseMs: 600_000,
  /** Awake time without a verdict. A remote update waits 900 seconds for its result. Healthy time under way may finish. */
  totalMs: 900_000,
  /** A clock step above this is a sleep of the machine. */
  sleepSlackMs: 10_000,
  parentMs: 180_000,
  leaseMs: 60_000,
  startFailures: 3,
  /** The updater holds the journal lock until it ends. Its own limits are shorter than this. */
  handoverMs: 900_000,
});
/** How often the clock is read while a request or a lock is awaited, so that a short sleep in it is seen. */
const CLOCK_TICK_MS = 500;
/** How long one journal write waits for another holder of its lock. */
const LOCK_WAIT_MS = 10_000;
const WATCHED_PHASES = new Set(["swapped", "probation"]);
const COMMIT = /^[0-9a-f]{40}$/;
const ATTEMPT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The eight checks, by the names and in the order in which the journal lists them. */
export const BOOT_CHECKS = Object.freeze(["home", "process", "health", "config", "state", "management", "self-check", "sustained"]);

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = value => typeof value === "string" && value.length > 0;

/** An equal PID and nothing more. One of the two has no creation identity, so it can be a later process. */
const sameOnlyByPid = (left, right) => sameProcess(left, right) && !(isText(left.startId) && isText(right.startId));

/** Two looks at the runtime record that show the same thing. */
const samePresence = (left, right) => left.kind === right.kind && (sameProcess(left, right) || (left.pid === undefined && right.pid === undefined));

/** Names one recorded exit, with what the launcher made of it. "at" tells apart two that are equal otherwise. */
const exitKey = exit => isRecord(exit) ? [exit.pid, exit.startId, exit.kind, exit.at].join("|") : null;

/**
 * Judge one sample against what the update installed. "unhealthy" needs a condition that is proven false.
 * When nothing is false but something could not be established, the answer is "unjudgeable", which neither
 * commits nor fails. Providers and the network are never asked.
 */
export function evaluateProbation(sample, expected) {
  if (sample.local === false) return { result: "unjudgeable", reasons: ["address_not_local"], checks: [], warnings: [] };
  // It refuses new requests while it finishes the ones it has, which says nothing about the version.
  if (sample.selfCheck?.body?.draining === true) return { result: "unjudgeable", reasons: ["draining"], checks: [], warnings: [] };
  const checks = [], warnings = [];
  const check = (name, ok, reason) => checks.push({ name, ok, ...(ok === true ? {} : { reason }) });
  const { presence, health, management, selfCheck, ready } = sample;
  const body = health?.body ?? {}, facts = selfCheck?.body ?? {};
  // A connected client serves no management surface, so most conditions do not exist there.
  const client = body.role === "client";
  const refused = answer => answer?.status === 401 || answer?.status === 403;

  // 1. The same home. The proof shows that the answer comes from the process this home recorded.
  if (!sample.attested) check("home", false, health ? "not_the_recorded_process" : "no_answer");
  else if (!isText(facts.homeId)) check("home", null, "home_unknown");
  else check("home", facts.homeId === expected.homeId, "other_home");

  // 2. The new process of exactly the installed version. With an equal PID alone, the version and the build
  // decide, and an old process of the same build reports the changed package tree below.
  if (sameProcess(expected.previous, presence) && !sameOnlyByPid(expected.previous, presence)) check("process", false, "old_process");
  else if (!health?.body) check("process", false, "no_answer");
  else if (!presence.identityMatches || body.pid !== presence.pid) check("process", false, "pid_mismatch");
  else if (body.version !== expected.version) check("process", false, "wrong_version");
  else if (client && body.buildSha === undefined) check("process", null, "client_runtime");
  else check("process", body.buildSha === expected.buildSha, "wrong_build");

  // 3. Alive, on the files it was started from.
  if (body.error?.code === "package_tree_changed") check("health", false, "package_tree_changed");
  else check("health", health?.status === 200 && body.status === "ok", health ? "unhealthy" : "no_answer");

  // 4. The config that could be read before was not replaced by defaults.
  const { source, onDisk, digest } = facts.config ?? {};
  if (expected.configBefore === "absent") check("config", true);
  else if (expected.configBefore === "unreadable") {
    check("config", true);
    warnings.push("config_unreadable_as_before");
  } else if (!["file", "default", "fallback"].includes(source)) check("config", null, "config_unknown");
  else if (source === "file") check("config", true);
  // The version before may have refused the file as well, and the user can have edited it since. So the proof is
  // that it could use the very bytes that this one still refuses.
  else if (source === "fallback") {
    const same = isText(digest) && digest === expected.configDigest;
    check("config", expected.configBefore === "readable" && onDisk === "unusable" && same ? false : null, "config_fell_back");
  } else {
    // A file that is there again was only gone when this process started. Without any fact from before, a home
    // that never had a config looks the same as one that lost it.
    const gone = ["readable", "present"].includes(expected.configBefore) && (onDisk === undefined || onDisk === "absent");
    check("config", gone ? false : null, "config_fell_back");
  }

  // 5. Every state format can be read.
  const { unreadable, unproven, manifestCreated } = facts.state ?? {};
  // What was damaged or refused before the update is no fault of this version, and no reason to keep it unconfirmed for good.
  const before = expected.stateUnprovenBefore ?? [], refusedBefore = expected.stateUnreadableBefore;
  const refusedNow = Array.isArray(unreadable) ? unreadable.filter(id => !refusedBefore?.includes(id)) : [];
  if (refusedNow.length < unreadable?.length) warnings.push("state_unreadable_as_before");
  if (!Array.isArray(unreadable) || !Array.isArray(unproven)) check("state", null, "state_unknown");
  // Of a store the version before could not judge, or was never asked about, nobody knows whether it refused it too.
  else if (refusedNow.length > 0) check("state", refusedBefore === undefined || refusedNow.every(id => before.includes(id)) ? null : false, "state_unreadable:" + refusedNow.join(","));
  // A lost manifest and one the version before never wrote look the same to the proxy.
  else if (manifestCreated === true && expected.manifestBefore !== "absent") check("state", null, "state_manifest_lost");
  else {
    const fresh = unproven.filter(id => !before.includes(id));
    if (fresh.length < unproven.length) warnings.push("state_unproven_as_before");
    check("state", fresh.length === 0 ? true : null, "state_unproven:" + fresh.join(","));
  }

  // 6. One authenticated read.
  // The token can live only in the environment of the service, which is no fault of this version.
  const askable = client ? "client_runtime" : !sample.attested ? "not_asked" : sample.hasToken ? null : "no_token";
  if (askable) check("management", null, askable);
  else if (refused(management)) check("management", false, "management_refused");
  else check("management", management?.status === 200 && management.body?.pid === presence.pid, "management_failed");

  // 7. One request from routing to the last stream chunk.
  if (askable) check("self-check", null, askable);
  else if (refused(selfCheck)) check("self-check", false, "management_refused");
  else {
    check("self-check", selfCheck?.status === 200 && facts.ok === true && facts.pipeline?.ok === true && facts.pid === presence.pid,
      "self_check_" + (facts.pipeline?.code ?? (selfCheck ? "failed" : "no_answer")));
  }

  // Readiness also waits for the Codex sync, which can fail without this version being at fault.
  if (sample.attested && ready?.status !== 200) warnings.push(expected.readyBefore === false ? "not_ready_as_before" : "not_ready");

  const failed = checks.filter(entry => entry.ok === false), unknown = checks.filter(entry => entry.ok === null);
  return {
    result: failed.length > 0 ? "unhealthy" : unknown.length > 0 ? "unjudgeable" : "healthy",
    reasons: [...new Set((failed.length > 0 ? failed : unknown).map(entry => entry.reason))], checks, warnings,
  };
}

/**
 * Time during which the machine was awake. A monotonic clock may stop in sleep (Linux) or run on (macOS,
 * Windows), so both signs count: the wall clock got ahead of it, or a wait took far longer than asked.
 */
export function createAwakeClock({
  wall = Date.now, monotonic = () => performance.now(), delay = ms => new Promise(done => { setTimeout(done, ms); }),
  every = (ms, tick) => { const timer = setInterval(tick, ms); return () => clearInterval(timer); },
  slackMs = PROBATION_LIMITS.sleepSlackMs,
} = {}) {
  let awake = 0, slept = false, lastWall = wall(), lastMonotonic = monotonic();
  const advance = budgetMs => {
    const nowWall = wall(), nowMonotonic = monotonic();
    const passed = nowMonotonic - lastMonotonic, ahead = nowWall - lastWall - passed;
    lastWall = nowWall;
    lastMonotonic = nowMonotonic;
    if (ahead > slackMs || passed > budgetMs + slackMs) slept = true;
    else awake += passed;
  };
  return {
    awake: () => awake,
    wall,
    async pause(ms) { await delay(ms); advance(ms); },
    /** Await work of any length. The clock is read all along, so no part of the wait can hide a sleep. */
    async run(work) {
      const stop = every(CLOCK_TICK_MS, () => advance(CLOCK_TICK_MS));
      try { return await work(); } finally { stop(); advance(CLOCK_TICK_MS); }
    },
    /** Whether the machine slept since the last look, up to this moment. The next look still sees the sleep. */
    sleptUntilNow() { advance(CLOCK_TICK_MS); return slept; },
    /** Whether the machine slept since the last call. */
    takeSlept() { const value = slept; slept = false; return value; },
  };
}

/**
 * Turns samples into a decision: "watch", "confirmed", "failed", "suspended" (stopped, and not started
 * again) or "inconclusive". An exit counts against the version only when the launcher recorded it as an
 * error. A missing, leftover or replaced runtime record says nothing, since a stop leaves the same traces.
 *
 * Where the system cannot tell who has a PID, a leftover record can also name a stranger that got the PID
 * later. So a process has to be known as the proxy before its silence counts: by the proof of its secret, by
 * its identity, or because the launcher said that a start is under way. A record that appears shows only that
 * there was a start.
 */
export function createProbationWindow({ limits = PROBATION_LIMITS, startExpected = false, previous = null } = {}) {
  let seen = null, bootId = null, starting = startExpected, began = null, waitingSince = 0;
  let healthySince = null, badSince = null, worked = false, handledExit = null, ended = null, gone = null, first = true;
  let known = false, leaving = null, handledStart = null, spawned = false, evident = false;
  const restartWindow = awake => {
    healthySince = null;
    badSince = null;
    worked = false;
    waitingSince = awake;
  };

  return function step({ awake, slept = false, presence, evaluation = null, currentBootId = null, lastExit = null, startFailures = 0, attested = false, stopping = false, recordedLeaving = null, startUnderWay = null }) {
    began ??= awake;
    if (slept || first) restartWindow(awake);
    const watch = extra => ({ decision: "watch", ...extra });
    let failures = startFailures, countExit = false, excuseExit = false, reused = false;

    // The record also has what another controller saw, and a process that ended right after it said so.
    leaving ??= recordedLeaving;
    if (presence.kind === "gone") gone = { pid: presence.pid, startId: presence.startId };
    // A process that was seen dead stays dead, whoever has its PID now. Only the proof of the secret shows that
    // a new proxy got that PID. For the PID of the old version, the answers also have to fit the new one.
    if (presence.kind === "running" && attested) {
      gone = null;
      // A shutdown that began is not taken back, so this stays until another process answers. The self-check of
      // a process that is ending can fail to answer, and without a start identity only the boot ID tells two apart.
      const still = sameProcess(leaving, presence) && (!leaving.bootId || currentBootId === null || leaving.bootId === currentBootId);
      leaving = stopping || still ? { pid: presence.pid, startId: presence.startId, bootId: currentBootId ?? (still ? leaving.bootId : null) } : null;
      if (sameOnlyByPid(previous, presence) && evaluation.result !== "unhealthy") previous = null;
    }
    const running = presence.kind === "running" && !sameProcess(previous, presence) && !sameProcess(gone, presence);
    if (seen && !(running && sameProcess(seen, presence)) && presence.kind !== "unreadable") {
      ended = seen;
      seen = null;
      starting = false;
      restartWindow(awake);
    }
    // A launcher spawned a proxy that lives and has not shown itself. It gets the time of a start, but only once, and
    // when it is gone without a word, nobody knows why.
    if (startUnderWay !== null && startUnderWay !== handledStart) {
      handledStart = startUnderWay;
      if (!running) {
        starting = spawned = evident = true;
        waitingSince = awake;
      }
    } else if (startUnderWay === null && spawned) {
      spawned = false;
      if (!running && starting) {
        starting = false;
        waitingSince = awake;
      }
    }
    const key = exitKey(lastExit);
    // The next start clears the record, so an equal one after that is another exit.
    if (key === null) handledExit = null;
    else if (key !== handledExit) {
      const crashed = lastExit.kind === "error" && lastExit.counted !== true && !sameProcess(previous, lastExit);
      // A crash of a proxy that was already shutting down is the end of a stop.
      excuseExit = crashed && sameProcess(leaving, lastExit);
      const error = crashed && !excuseExit;
      if (error) {
        countExit = true;
        failures += 1;
      }
      // Whoever is seen with the PID of an ended process can be a stranger, and has to prove itself again.
      reused = running && sameProcess(presence, lastExit);
      if (reused) seen = null;
      // A process can start and crash between two looks. An exit that was recorded just now is the latest one.
      if (!sameProcess(previous, lastExit)) ended = { pid: lastExit.pid, startId: lastExit.startId ?? null };
      // The update stops the previous process itself. Any other stop also ends the wait for the start.
      if ((!running || reused) && !sameProcess(previous, lastExit)) {
        const startFollows = error || lastExit.kind === "restart";
        if (!first) {
          starting = startFollows;
          waitingSince = awake;
        } else if (!startFollows && lastExit.kind !== "error") starting = false;
        evident = lastExit.kind === "error" && !excuseExit;
      }
      handledExit = key;
    }
    first = false;
    // Earlier errors decide only while an error is the last thing that happened. After a stop, or an end that
    // nobody explained, the next start gets its full time.
    const exhausted = failures >= limits.startFailures && lastExit?.kind === "error" && (ended === null || sameProcess(ended, lastExit));

    // It may still answer, and prove its secret, while it finishes its last requests. What it says in that
    // time counts neither for nor against the version. The next start clears the record or has another identity.
    const ending = sameProcess(leaving, presence) || isRecord(lastExit) && lastExit.kind !== "error" && sameProcess(lastExit, presence);

    const decide = () => {
      if (presence.kind === "unreadable") {
        // Nobody knows what happened in the meantime, so every time that is being measured starts again.
        restartWindow(awake);
        known = false;
        return watch();
      }
      if (!running) {
        if (exhausted) return { decision: "failed", reasons: ["start_failures"] };
        const reasons = [presence.kind === "running" ? "old_process" : "not_started"];
        // The word of the updater alone does not tell a version that cannot start from a service that somebody
        // stopped before the first look. It takes a process that lives, or a crash.
        if (starting && evident) return awake - waitingSince >= limits.startupMs ? { decision: "failed", reasons } : watch();
        return awake - waitingSince >= limits.pauseMs ? { decision: "suspended", reasons: starting ? reasons : ["not_running"] } : watch();
      }
      // This sample can be from before the exit, so nothing in it speaks for whoever has the PID now.
      if (reused || ending) {
        restartWindow(awake);
        return watch();
      }
      if (!seen) {
        seen = { pid: presence.pid, startId: presence.startId };
        bootId = null;
        known = false;
        restartWindow(awake);
      }
      known ||= attested || presence.identityProven === true;
      if (currentBootId !== null) {
        if (bootId !== null && bootId !== currentBootId) restartWindow(awake);
        bootId = currentBootId;
      }
      if (evaluation.result === "healthy") {
        healthySince ??= awake;
        badSince = null;
        worked = true;
        return awake - healthySince >= limits.windowMs ? { decision: "confirmed" } : watch({ healthyMs: awake - healthySince });
      }
      healthySince = null;
      if (evaluation.result === "unjudgeable" || (!known && !starting)) {
        badSince = null;
        waitingSince = awake;
        return watch();
      }
      badSince ??= awake;
      if (exhausted) return { decision: "failed", reasons: ["start_failures", ...evaluation.reasons] };
      const [since, limit] = worked ? [badSince, limits.unhealthyMs] : [waitingSince, limits.startupMs];
      return awake - since >= limit ? { decision: "failed", reasons: evaluation.reasons } : watch();
    };
    let result = decide();
    // What this look saw may be from before the machine slept.
    if (slept && result.decision === "failed") result = watch();
    return {
      ...(result.decision === "watch" && awake - began >= limits.totalMs && healthySince === null
        ? { decision: "inconclusive", reasons: evaluation?.reasons ?? [] } : result),
      countExit, excuseExit,
    };
  };
}

/**
 * The journal of src/update/activation-journal.mjs as the controller uses it. Every write takes the journal
 * lock for that one write, and waits a moment for another short holder. "beforeWrite" runs under the lock and
 * can still refuse by throwing. Nothing else of this process can run between it and the end of the write.
 */
export function createJournalAdapter(activation, { home, scopeRoot, waitMs = LOCK_WAIT_MS, delay = ms => new Promise(done => { setTimeout(done, ms); }) }) {
  return {
    read() {
      try { return activation.readActivationJournal({ home, scopeRoot }); }
      catch (error) { return { status: "unreadable", error }; }
    },
    async transition({ attempt, revision }, patch, beforeWrite = () => {}) {
      for (let waited = 0; ; waited += 250) {
        let lock;
        try { lock = activation.acquireActivationLock({ home }); }
        catch (error) {
          if (error?.code !== "EJOURNALBUSY" || waited >= waitMs) throw error;
          await delay(250);
          continue;
        }
        try {
          beforeWrite();
          return activation.transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: attempt, expectedRevision: revision, patch });
        } finally { lock.release(); }
      }
    },
  };
}

/** What the launcher asks for. The paths are absolute. The journal names the installed version and its identity. */
export function parseProbationRequest(value) {
  if (!isRecord(value) || value.schema !== 1) throw new Error("unsupported probation request");
  for (const key of ["home", "installRoot", "scopeRoot"]) {
    if (!isText(value[key]) || !isAbsolute(value[key]) || resolve(value[key]) !== value[key]) throw new Error("probation request needs an absolute " + key);
  }
  if (!isText(value.attempt) || !ATTEMPT.test(value.attempt)) throw new Error("probation request needs an attempt");
  return value;
}

/** The facts from before the update. Without the two that name the target there is nothing to judge against. */
export function expectationOf(record) {
  const probation = record.probation;
  if (!isRecord(probation) || !isText(probation.homeId) || !isText(probation.buildSha) || !COMMIT.test(probation.buildSha)) return null;
  return {
    version: record.to.version, buildSha: probation.buildSha, homeId: probation.homeId,
    previous: isRecord(probation.previous) ? probation.previous : null, parent: isRecord(probation.parent) ? probation.parent : null,
    configBefore: probation.configBefore, configDigest: probation.configDigest, manifestBefore: probation.manifestBefore,
    stateUnprovenBefore: Array.isArray(probation.stateUnprovenBefore) ? probation.stateUnprovenBefore : [],
    stateUnreadableBefore: Array.isArray(probation.stateUnreadableBefore) ? probation.stateUnreadableBefore : undefined, readyBefore: record.service?.readyBefore,
  };
}

/** What the verdict rests on changed before it was written. The watch goes on with the new state. */
class Outdated extends Error {}

const withoutVerdict = ({ verdict: _verdict, lastWatch: _lastWatch, ...probation }) => probation;

/**
 * The result of every check for the journal: "ok" is true, false or null (not provable), and anything but true
 * has a reason. "sustained" is the 120 seconds themselves. It is null when the watch ended without a verdict.
 */
function checkResults(evaluation, sustained, reason) {
  const seen = new Map((evaluation?.checks ?? []).map(entry => [entry.name, entry]));
  return BOOT_CHECKS.map(name => name === "sustained"
    ? { name, ok: sustained, ...(sustained === true ? {} : { reason }) }
    : seen.get(name) ?? { name, ok: null, reason: evaluation?.reasons[0] ?? "not_running" });
}

/** Why the controller has to leave without a verdict. */
class Retired extends Error {
  constructor(outcome, code) { super(outcome); this.result = { outcome, ...(code ? { code } : {}) }; }
}

/**
 * Watch one update attempt to its end. Outcomes: "confirmed" and "failed" are verdicts. Every other outcome
 * leaves the journal in probation: "suspended", "inconclusive", "blocked" (failed, but the parent or the
 * lease did not let go), "interrupted", "superseded", "owned_elsewhere", "install_changed",
 * "invalid_expectation" and "journal_unavailable".
 */
export async function runBootProbation({
  request, journal, onFailed, onConfirmed, signal,
  limits = PROBATION_LIMITS, clock = createAwakeClock({ slackMs: limits.sleepSlackMs }), holder = {},
  presence = () => readPresence(request.home, { holder }), notes = () => readNotes(request.home, request.attempt), sample = current => sampleProxy(request.home, current),
  inspect = observedInstallIdentity, controller = { pid: process.pid, ...selfHolderIdentity(holder) },
  acquireLease = () => acquireOwnershipMutationLease(
    serviceStateFilesFor(request.home, join(homedir(), ".opencodex")), { isolated: true, waitMs: 0, holderKind: "update" }),
}) {
  const me = { pid: controller.pid, startId: controller.startTime ?? null, ownerScope: controller.ownerScope };
  const observe = other => observeRecordedHolder({ pid: other.pid, startTime: other.startId ?? undefined, ownerScope: other.ownerScope }, holder);
  let epoch = null;

  /** The journal record while it is still this attempt, on this installation, owned by this process. */
  const current = () => {
    const read = journal.read();
    if (read.status !== "known") throw new Retired(read.status === "absent" ? "superseded" : "journal_unavailable");
    const record = read.value;
    if (record.attempt !== request.attempt || !WATCHED_PHASES.has(record.phase)) throw new Retired("superseded");
    // A scope can hold several installations, and the user can have installed another version by hand.
    let installed;
    try { installed = inspect(request.installRoot); } catch { /* it is gone, or no longer in a folder to trust */ }
    if (externalInstallDecision(installed, record.to).cancelled) throw new Retired("install_changed");
    if (epoch !== null && !(sameProcess(record.owner, me) && record.owner.epoch === epoch)) throw new Retired("owned_elsewhere");
    return record;
  };
  const transition = (expected, patch, beforeWrite) => clock.run(() => journal.transition(expected, patch, beforeWrite));
  const assertNotStopped = () => { if (signal?.aborted) throw new Retired("interrupted"); };
  /** Write what "change" makes of the newest record. Another writer in between means reading it again. */
  const update = async change => {
    for (let tries = 0; ; tries += 1) {
      const record = current(), patch = change(record);
      if (!patch) return record;
      try { return await transition({ attempt: record.attempt, revision: record.revision }, patch, assertNotStopped); }
      catch (error) {
        if (error instanceof Retired) throw error;
        // A full disk or a damaged journal is no fault of the new version, and without a record nothing may be done.
        if (error?.code !== "EJOURNALCAS" || tries >= 4) throw new Retired("journal_unavailable", error?.code);
      }
    }
  };
  /** The last proxy that a launcher spawned, while it provably lives. An equal PID alone proves nothing. */
  const startUnderWay = record => {
    const child = record.probation?.spawned;
    return isRecord(child) && isText(child.startId) && samePidSpace(child.ownerScope, me.ownerScope ?? {})
      && observe(child) === "alive" ? child.pid + "|" + child.startId : null;
  };
  const now = () => new Date(clock.wall()).toISOString();
  /**
   * Leave what was seen last for the diagnosis of an update that got no verdict. Nothing acts on it. The attempt is
   * free again: a controller inside the proxy lives on after its watch, and would seem to be watching still.
   */
  const endWithoutVerdict = async ({ evaluation, warnings }, ended) => {
    const { outcome, reasons } = ended;
    const lastWatch = { outcome, reasons, warnings, checks: checkResults(evaluation, null, outcome), at: now() };
    try { await update(({ probation }) => ({ owner: undefined, probation: { ...probation, lastWatch } })); } catch { /* the outcome is the same without it */ }
    return ended;
  };
  /** Whether the process is no longer the one that was judged, or the machine slept since. */
  const outdated = judged => !samePresence(presence(), judged) || clock.sleptUntilNow();
  /**
   * Write a verdict on exactly the record and the process it was judged on, or undefined when that no longer
   * holds. A stop can be recorded, the process can end, or the machine can sleep while the lock is awaited.
   *
   * A confirmation is decided by the check under the lock: at that moment the 120 awake seconds are complete, and
   * no sleep, stop or change came before it. What comes after it, even during the write itself, comes after
   * the window. The proxy commits the attempt on this verdict (backup-confirmation.ts), since it has the code
   * that settles the snapshot and removes older versions.
   */
  const conclusion = async ({ record, presence: judged, evaluation, reasons = [], warnings }, result) => {
    const verdict = { result, reasons, warnings, checks: checkResults(evaluation, result === "confirmed", reasons[0]), at: now() };
    const probation = { ...record.probation, verdict };
    try {
      return await transition({ attempt: record.attempt, revision: record.revision }, { probation }, () => {
        assertNotStopped();
        current();
        if (outdated(judged)) throw new Outdated();
      });
    } catch (error) {
      if (error instanceof Outdated || error?.code === "EJOURNALCAS") return undefined;
      if (error instanceof Retired) throw error;
      throw new Retired("journal_unavailable", error?.code);
    }
  };

  try {
    if (!expectationOf(current())) throw new Retired("invalid_expectation");
    // Only controllers put their name here, and one that watched before has to be proven gone first.
    const claim = () => update(record => {
      const owner = isRecord(record.owner) ? record.owner : null;
      // An equal PID in another container is another process, and an owner without a scope could be there.
      const known = owner && samePidSpace(owner.ownerScope, me.ownerScope ?? {}) && sameProcess(owner, me);
      if (owner && !known && observe(owner) !== "gone") throw new Retired("owned_elsewhere");
      // A verdict that was not followed by its end is no verdict any more.
      return { phase: "probation", probation: withoutVerdict(record.probation), owner: { ...me, epoch: (Number.isSafeInteger(owner?.epoch) ? owner.epoch : 0) + 1 } };
    });
    let claimed;
    for (const began = clock.awake(); !claimed;) {
      assertNotStopped();
      try { claimed = await claim(); }
      catch (error) {
        if (error?.result?.code !== "EJOURNALBUSY" || clock.awake() - began >= limits.handoverMs) throw error;
        await clock.pause(limits.watchMs);
      }
    }
    epoch = claimed.owner.epoch;
    const expected = expectationOf(claimed);
    const step = createProbationWindow({ limits, startExpected: request.startExpected === true, previous: expected.previous });

    const look = async () => {
      const before = presence();
      const taken = await clock.run(() => sample(before));
      // The process can end while it is being asked. Then the exit is what counts, not the missing answer.
      const after = presence(), same = before.kind === "running" && after.kind === "running" && sameProcess(before, after);
      const evaluation = same ? evaluateProbation(taken, expected) : null;
      let record = current();
      const stopping = taken.selfCheck?.body?.stopping === true, bootId = taken.health?.body?.bootId ?? null;
      // The next start, or another controller, can come before this one sees the exit. They only have the record.
      // It counts for the process that was asked, which can have ended since.
      if (before.kind === "running" && taken.attested && stopping && taken.selfCheck.body.pid === before.pid) {
        record = await update(({ probation }) => sameProcess(probation.leaving, before) ? null
          : { probation: { ...probation, leaving: { pid: before.pid, startId: before.startId ?? null, bootId } } });
      }
      // What the launchers could not write themselves.
      const left = notes();
      if (settleNotes(record, left)) record = await update(newest => settleNotes(newest, left) ?? null);
      const lastExit = record.probation?.lastExit ?? null;
      const seen = same ? after : after.kind === "running" ? { kind: "unreadable" } : after;
      let result = step({
        awake: clock.awake(), slept: clock.takeSlept(), presence: seen, evaluation, currentBootId: bootId,
        lastExit, startFailures: record.probation?.crashes ?? 0, attested: taken.attested, stopping,
        recordedLeaving: record.probation?.leaving ?? null, startUnderWay: startUnderWay(record),
      });
      if (result.countExit || result.excuseExit) {
        record = await update(({ probation }) => probation.lastExit?.counted === true || exitKey(probation.lastExit) !== exitKey(lastExit) ? null
          : result.excuseExit ? { probation: { ...probation, lastExit: { ...probation.lastExit, kind: "signal" } } }
          : { probation: { ...probation, crashes: (probation.crashes ?? 0) + 1, lastExit: { ...probation.lastExit, counted: true } } });
        // Another exit was recorded in the meantime, a stop perhaps. The next look judges it, on its own.
        if (exitKey(record.probation?.lastExit) !== exitKey(lastExit)) result = { decision: "watch" };
      }
      return { ...result, evaluation, warnings: evaluation?.warnings ?? [], presence: after, record };
    };
    /** Wait for the next sample, or only until the watched process is no longer the same. */
    const idle = async last => {
      for (let waited = 0; waited < limits.pollMs && !signal?.aborted; waited += limits.watchMs) {
        await clock.pause(limits.watchMs);
        const now = presence();
        if (!samePresence(now, last)) return;
      }
    };
    /** Undefined when the failure did not survive the wait and the watch goes on. */
    const conclude = async failed => {
      let latest = failed;
      /** Wait while the proxy is still being watched. False when the failure did not last. */
      const stillFailed = async () => {
        await idle(latest.presence);
        if (signal?.aborted) return true;
        latest = await look();
        return latest.decision === "failed";
      };
      const blocked = by => endWithoutVerdict(latest, { outcome: "blocked", by, reasons: latest.reasons });
      for (const began = clock.awake(); expected.parent && observe(expected.parent) !== "gone";) {
        if (signal?.aborted) return { outcome: "interrupted" };
        if (clock.awake() - began >= limits.parentMs) return blocked("parent");
        if (!await stillFailed()) return undefined;
      }
      let lease;
      for (const began = clock.awake(); !lease;) {
        if (signal?.aborted) return { outcome: "interrupted" };
        try { lease = acquireLease(); }
        catch (error) {
          if (error?.code !== "OWNERSHIP_MUTATION_LEASE_BUSY" || clock.awake() - began >= limits.leaseMs) return blocked("lease");
          if (!await stillFailed()) return undefined;
        }
      }
      try {
        // The old updater may have brought the proxy up, or the user may have stopped it, in the meantime.
        const again = await look();
        if (again.decision !== "failed" || signal?.aborted) return undefined;
        const record = await conclusion(again, "failed");
        if (!record) return undefined;
        // The verdict stays recorded, but nothing may be moved while the machine or the user stops this process.
        if (signal?.aborted) return { outcome: "interrupted" };
        // A stop, a cancelled attempt or another installation can have come right after the verdict.
        if (current().revision !== record.revision || outdated(again.presence)) {
          await update(({ probation }) => ({ probation: withoutVerdict(probation) }));
          return undefined;
        }
        await onFailed?.({ record, reasons: again.reasons, lease });
        return { outcome: "failed", reasons: again.reasons };
      } finally { lease.release(); }
    };

    for (;;) {
      if (signal?.aborted) return { outcome: "interrupted" };
      const result = await look();
      if (result.decision === "confirmed") {
        const record = await conclusion(result, "confirmed");
        if (record) {
          await onConfirmed?.({ record, warnings: result.warnings });
          return { outcome: "confirmed", warnings: result.warnings };
        }
      } else if (result.decision === "failed") {
        const ended = await conclude(result);
        if (ended) return ended;
      } else if (result.decision !== "watch") return endWithoutVerdict(result, { outcome: result.decision, reasons: result.reasons });
      await idle(result.presence);
    }
  } catch (error) {
    if (error instanceof Retired) return error.result;
    throw error;
  }
}

const EXIT_CODES = { confirmed: 0, failed: 1 };
const NO_VERDICT_EXIT_CODE = 3;

/** "node boot-probation.mjs --run <request as JSON>", started by boot-probation-launch.mjs from its copy. */
async function main(argument) {
  const request = parseProbationRequest(JSON.parse(argument ?? "null"));
  // The copy holds the journal module beside this file. Without it nothing could be recorded, so nothing starts.
  const activation = await import("./activation-journal.mjs");
  const stop = new AbortController();
  for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(name, () => stop.abort());
  const result = await runBootProbation({ request, signal: stop.signal, journal: createJournalAdapter(activation, request) });
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = EXIT_CODES[result.outcome] ?? NO_VERDICT_EXIT_CODE;
}

function startedDirectly() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (process.argv[2] === "--run" && startedDirectly()) {
  main(process.argv[3]).catch(error => {
    process.stderr.write("boot probation did not run: " + (error?.message ?? error) + "\n");
    process.exitCode = 2;
  });
}
