/**
 * U-09a, second half of an npm update: activate a package npm-prepare.mjs verified. The target and both
 * package trees are checked again before the proxy stops. Both trees are checked once more after it
 * stopped, and by the swap itself. Any difference discards the stage and prepares again, a bounded number
 * of times and never while the proxy is down.
 *
 * The registry is not asked while the proxy is down. The answer would only say that a newer version
 * appeared during the stop, and following it would cost a second outage. The next update brings it.
 *
 * The caller owns every authority: its hooks stop and resume the runtime and move the packages. The
 * .d.mts lists what each hook promises and what the caller does with each result.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { guardedRenameSync } from "./mutation-guard.mjs";
import { liveDrift, localDrift, normalizeRequest, note, prepareNpmUpdate, releaseStage, resolveTarget, retainStage, stageDrift, takePrepared, unchanged } from "./npm-prepare.mjs";
import { renameWithRetry, writeRecoveryMarker } from "./transactional-install.mjs";

const MAX_REPREPARES = 10;
/** Handoffs of a swap that is running now. */
const active = new WeakMap();

/** Results of the transaction that say that the live package was not touched. */
const LIVE_UNTOUCHED = new Set(["stage", "verify", "compatibility", "authorize", "snapshot", "swap-backup"]);

const message = error => error?.message ?? String(error);
const sameRequest = (left, right) => left.version === right.version && left.tag === right.tag;

/** A change seen while the proxy still runs. The local folders come last, so that one that changed while the registry answered does not cost a stop. */
async function driftBeforeStop(record, request) {
  if (!sameRequest(record.request, request)) return { stale: true, reason: "request-changed", error: "another version was requested" };
  const target = await resolveTarget(record.options, request);
  if (!target.ok) return target;
  if (target.version !== record.prepared.version || target.integrity !== record.prepared.integrity) {
    return { stale: true, reason: "target-changed", error: "the registry now names version " + target.version };
  }
  return localDrift(record);
}

/** An unreadable folder counts as there, so that it is named instead of forgotten. */
function mayExist(path) {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; }
}

async function callHook(hook, argument) {
  try { return await hook(argument) ?? {}; } catch (error) { return { threw: true, error: message(error) }; }
}

function createHandoff(record) {
  const { prepared, options } = record;
  const handoff = Object.freeze({
    attempt: prepared.attempt, version: prepared.version, integrity: prepared.integrity,
    stageRoot: prepared.stageRoot, stagedPackage: prepared.stagedPackage,
    from: prepared.live, to: Object.freeze({ root: options.packageDir, version: prepared.version, identity: prepared.staged.identity }),
    stillCurrent: () => {
      if (!active.has(handoff)) return false;
      record.drift = localDrift(record);
      return record.drift === undefined;
    },
  });
  return handoff;
}

/** After an unknown outcome the staged package can be the only complete copy. */
const stageLeftNote = (stage, unknown) => "Left the staging folder of this update in place. " + (unknown
  ? "Keep it until ocx start works again, because it can hold the only complete copy: "
  : "Delete it by hand once no OpenCodex process runs from it: ") + basename(stage);

export async function activatePreparedNpmUpdate({ prepared, request, stopRuntime, resumeRuntime, standDown, swap, maxReprepares = 2 }) {
  for (const hook of [stopRuntime, resumeRuntime, swap]) if (typeof hook !== "function") throw new TypeError("activation needs stopRuntime, resumeRuntime and swap");
  if (!Number.isInteger(maxReprepares) || maxReprepares < 0 || maxReprepares > MAX_REPREPARES) throw new RangeError("maxReprepares must be 0 to " + MAX_REPREPARES);
  const wanted = request === undefined ? undefined : normalizeRequest(request);
  let record = takePrepared(prepared);
  const target = wanted ?? record.request;
  let runtime = "untouched", reprepared = 0, stops = 0, rolledBack = false;
  const stagesRetained = [];
  const release = () => { const { stageRetained } = releaseStage(record); if (stageRetained) stagesRetained.push(stageRetained); };

  const outcome = result => ({ ...result, runtime, reprepared, ...(rolledBack ? { rolledBack } : {}), ...(stagesRetained.length > 0 ? { stagesRetained } : {}) });
  const end = ({ phase, reason, error }, extra = {}) => outcome({ ok: false, phase, reason, error, live: "untouched", ...extra });
  /** Replace the stage. Returns the final result when that is not possible. */
  const renew = async drift => {
    const { options } = record;
    release();
    if (reprepared >= maxReprepares) return end({ phase: "stale", reason: drift.reason, error: drift.error + "; gave up after " + reprepared + " new preparations" });
    reprepared += 1;
    note(options, "Preparing again: " + drift.error);
    const next = await prepareNpmUpdate({ ...options, request: target });
    if (!next.ok) {
      const { stageRetained, ...result } = next;
      if (stageRetained) stagesRetained.push(stageRetained);
      return outcome(result);
    }
    record = takePrepared(next.prepared);
    return undefined;
  };

  /** A change seen after the stop. Serve again first: a new download must not extend the outage. */
  const recover = async (late, stopped) => {
    let blocked;
    if (stopped) {
      const resumed = await callHook(resumeRuntime, { reason: late.reason, error: late.error });
      if (resumed.ok !== true) {
        // A start that was not confirmed can still come up later.
        runtime = resumed.stopped === true ? "stopped" : "unknown";
        release();
        return end({ phase: "resume", reason: "resume-failed", error: late.error + ", and the proxy could not be started again: " + (resumed.error ?? "no confirmation") });
      }
      runtime = "resumed";
      blocked = resumed.blocked;
    } else if (late.stale && standDown) {
      // No proxy ran, but the stop can have ended other things, and a download takes minutes.
      const stood = await callHook(standDown, { reason: late.reason, error: late.error });
      blocked = stood.threw ? stood.error : stood.blocked;
    }
    if (late.stale && blocked !== undefined) {
      release();
      return end({ phase: "stale", reason: "attempt-not-closed", error: late.error + ", and this attempt could not be closed: " + blocked });
    }
    if (late.stale) return renew(late);
    release();
    return end(late);
  };

  for (;;) {
    const drift = await driftBeforeStop(record, target);
    if (drift) {
      if (!drift.stale) { release(); return end(drift); }
      const ended = await renew(drift);
      if (ended) return ended;
      continue;
    }

    const stop = await callHook(stopRuntime, { stops, version: record.prepared.version, live: record.prepared.live });
    stops += 1;
    if (stop.ok !== true || typeof stop.stopped !== "boolean") {
      runtime = stop.stopped === true ? "stopped" : stop.ok === false && stop.stopped === false ? runtime : "unknown";
      release();
      // The turns that were running go on, and so does the proxy. Only the stage is gone.
      const deferred = stop.deferred === true && stop.ok === false && stop.stopped === false;
      return end({ phase: "stop", reason: deferred ? "stop-deferred" : "stop-failed",
        error: stop.error ?? (deferred ? "the update was put off, because the proxy is still answering" : "the running proxy could not be stopped") }, { stop });
    }
    runtime = stop.stopped ? "stopped" : "not-running";

    const late = localDrift(record);
    if (late) {
      const ended = await recover(late, stop.stopped);
      if (ended) return ended;
      continue;
    }

    const handoff = createHandoff(record);
    active.set(handoff, record);
    let result = await callHook(swap, handoff);
    active.delete(handoff);
    // The transaction only knows that its first rename failed, not that the package is no longer there.
    if (record.displaced) result = { ...result, ok: false, phase: "double-fault", rolledBack: false, error: record.displaced };
    // It could not even set its own stage up, nor remove what it had made.
    if (typeof result.stageRetained === "string") stagesRetained.push(result.stageRetained);
    const unknown = result.threw || result.phase === "double-fault";
    // The transaction removes its own stage unless the outcome is unknown.
    if (record.transactionStage && mayExist(record.transactionStage)) {
      stagesRetained.push(record.transactionStage);
      note(record.options, stageLeftNote(record.transactionStage, unknown));
    }
    if (result.rolledBack === true) rolledBack = true;
    if (result.ok === true) { release(); return outcome({ ok: true, version: handoff.version, swap: result }); }
    // The swap itself noticed a change, and says that the live package is as it was.
    const noticed = !result.threw && (LIVE_UNTOUCHED.has(result.phase) || result.rolledBack === true) ? record.drift ?? liveDrift(record) : undefined;
    if (noticed) {
      const ended = await recover(noticed, stop.stopped);
      if (ended) return ended;
      continue;
    }
    if (unknown && record.stagedPackage === handoff.stagedPackage) stagesRetained.push(retainStage(record)); else release();
    return end({ phase: "swap", reason: "swap-failed", error: result.error ?? "the package was not replaced" }, { live: "unknown", swap: result });
  }
}

/**
 * Feed the prepared package to transactionalNpmUpdateAsync. The transaction asks for an npm install into its own
 * stage and gets the prepared package moved there: no network and no second copy.
 *
 * The activation journal compares the folder identities before each rename and never writes over another package.
 * This adapter adds what it cannot see: a change inside a package that leaves its folder and manifest as they were,
 * and another installer that wins between the journal's last look and the first rename. That package goes straight
 * back, because the journal would take it for the previous version and place the new one.
 */
export function transactionAdapter(handoff) {
  const record = active.get(handoff);
  if (!record) throw new TypeError("this handoff is not active");
  const { options } = record;
  let filled = false, moved = false;

  const runNpm = args => {
    const prefix = args[args.indexOf("--prefix") + 1];
    if (filled || args[0] !== "install" || typeof prefix !== "string" || dirname(prefix) !== dirname(options.packageDir)) {
      return { status: 1, processTreeExited: true, error: { code: "EHANDOFF", message: "the prepared package fits one staging install only" } };
    }
    // Known from here on, because the transaction can fail to remove it.
    record.transactionStage = prefix;
    record.drift = stageDrift(record);
    if (record.drift) return { status: 1, processTreeExited: true, error: { code: "EUPDATEDRIFT", message: record.drift.error } };
    const target = join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", ...options.pkgName.split("/"));
    try {
      mkdirSync(dirname(target), { recursive: true });
      renameWithRetry(undefined, record.stagedPackage, target);
    } catch (error) { return { status: 1, processTreeExited: true, error: { code: error?.code ?? "EUNKNOWN", message: message(error) } }; }
    filled = true;
    record.stagedPackage = target;
    record.container = prefix;
    return { status: 0, processTreeExited: true };
  };

  const stagedIsCurrent = () => { record.drift ??= stageDrift(record); return record.drift === undefined; };

  const rename = (from, to) => {
    if (from === record.stagedPackage && !stagedIsCurrent()) throw Object.assign(new Error(record.drift.error), { code: "EUPDATEDRIFT" });
    guardedRenameSync(() => true, from, to);
    if (moved || from !== options.packageDir) return;
    if (unchanged(to, record.prepared.live)) { moved = true; return; }
    const changed = "another installer replaced the live package during the update";
    try { renameWithRetry(options.deps?.rename, to, from, () => lstatSync(from, { throwIfNoEntry: false }) === undefined); }
    catch (error) {
      record.displaced = changed + ". It is kept in " + to + ", because it could not be put back: " + message(error);
      try { writeRecoveryMarker({ packageDir: from, backup: to, error: changed, rollbackError: error }); } catch { /* the error names the folder */ }
    }
    throw Object.assign(new Error(record.displaced ?? changed), { code: "ELIVECHANGED" });
  };

  // Once the live package has moved, the same question authorizes a rollback, and the journal knows both packages.
  return { runNpm, mayReplacePackage: () => moved || handoff.stillCurrent(), deps: { rename, stagedIsCurrent } };
}
