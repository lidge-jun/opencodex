/**
 * What an update command may report about the version it started. An answer on the port is not enough: a proxy whose
 * config, state or request path is broken answers as well.
 *
 * A command in a terminal reports success after one sound look (conditions 1 to 7 of evaluateProbation), and the
 * controller watches on. A remote update waits for the verdict, since nobody there sees what happens later.
 *
 * Plain ESM with builtins: the Node launcher (bin/ocx.mjs) imports it.
 */
import { dirname } from "node:path";
import { activationHome, readActivationJournal } from "./activation-journal.mjs";
import { evaluateProbation, expectationOf } from "./boot-probation.mjs";
import { readPresence, sampleProxy } from "./boot-probation-probe.mjs";
import { homeFacts, isWatched, OPEN_PHASES } from "./boot-probation-start.mjs";

/** A proxy that has just started may need a moment for what counts against it, and less for what cannot be proven. */
const FALSE_LIMIT_MS = 30_000;
const UNPROVEN_LIMIT_MS = 5_000;
const LOOK_INTERVAL_MS = 500;
const VERDICT_INTERVAL_MS = 1_000;
/** A failed verdict can be taken back right after it was written, when the proxy was only being stopped. */
const FAILED_LOOKS = 3;

const sleep = ms => new Promise(done => { setTimeout(done, ms); });

/**
 * Look at the proxy of an open attempt until it is sound, or until the time for that is over.
 * "not_judged": nobody can judge this version, or the proxy is a connected client, which serves no management
 * surface. Then the answer on the port is all there is, as before.
 */
export async function checkNewVersion({ home, record, presence = readPresence, sample = sampleProxy, now = () => performance.now(), delay = sleep }) {
  home = activationHome(home);
  let latest = { result: "unjudgeable", reasons: ["not_running"] };
  for (const began = now(); ; await delay(LOOK_INTERVAL_MS)) {
    // The first proxy with a state manifest writes the home's ID, so an updater could not know it before.
    const expected = expectationOf({ ...record, probation: { ...homeFacts(home), ...record.probation } });
    if (!record.probation?.buildSha) return { result: "not_judged", reasons: [] };
    const seen = presence(home);
    // A stop removes the record, so without one there is nobody to judge.
    if (expected && ["running", "gone"].includes(seen.kind)) {
      try { latest = evaluateProbation(await sample(home, seen), expected); }
      catch { latest = { result: "unjudgeable", reasons: ["not_asked"] }; }
      if (latest.result === "healthy") return latest;
      if (latest.result === "unjudgeable" && latest.reasons.includes("client_runtime")) return { result: "not_judged", reasons: [] };
    } else latest = { result: "unjudgeable", reasons: [expected ? "not_running" : "home_unknown"] };
    const patient = latest.result === "unhealthy" || latest.reasons.includes("draining");
    if (now() - began >= (patient ? FALSE_LIMIT_MS : UNPROVEN_LIMIT_MS)) return latest;
  }
}

/**
 * Wait for the end of one attempt: "confirmed", "failed", "not_judged" (checkNewVersion), or "unverified" when it got
 * no verdict in time or another update took its place.
 */
export async function awaitVerdict({ home, packageDir, attempt, deadline, wall = Date.now, delay = sleep, look = checkNewVersion }) {
  home = activationHome(home);
  let looked = false, failedLooks = 0;
  for (; wall() < deadline; await delay(VERDICT_INTERVAL_MS)) {
    const read = readActivationJournal({ home, scopeRoot: dirname(packageDir) });
    // It is being replaced, or the disk had a moment.
    if (read.status === "unreadable") continue;
    if (read.status !== "known" || read.value.attempt !== attempt) return "unverified";
    const record = read.value, { verdict, lastWatch } = record.probation ?? {};
    if (record.phase === "committed" || verdict?.result === "confirmed") return "confirmed";
    if (record.phase === "rolling_back") return "failed";
    if (!OPEN_PHASES.has(record.phase) && record.phase !== "verified_committed") return "unverified";
    if (!looked) {
      looked = true;
      if ((await look({ home, record })).result === "not_judged") return "not_judged";
      continue;
    }
    failedLooks = verdict?.result === "failed" ? failedLooks + 1 : 0;
    if (failedLooks >= FAILED_LOOKS) return "failed";
    if (lastWatch && !verdict && !isWatched(record)) return "unverified";
  }
  return "unverified";
}
