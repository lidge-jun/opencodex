import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../config/config-dir";
import { readRuntimePort } from "../config/process-state";
import { isShutdownDraining } from "../server/lifecycle";
import { proxyIdentityAt } from "../server/proxy-liveness";
import { currentVersion, detectInstall } from "./index";
import { acquireActivationLock, activationHome, readActivationJournal, transitionActivationJournal, type ActivationRecord } from "./activation-journal.mjs";
import { createJournalAdapter, runBootProbation } from "./boot-probation.mjs";
import { completeFacts, isWatched, JUDGED_PHASES, OPEN_PHASES, probationRequest, watchActivation } from "./boot-probation-start.mjs";
import { confirmServingActivation } from "./launcher-update-flow.mjs";
import { registerLegacyBackup } from "./legacy-promotion.mjs";
import { externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";
import { inspectUpdateSyncMutex } from "./sync-update-mutex.mjs";
import { installedPackageVersion, listUpdateBackups, readSwapState } from "./transactional-install.mjs";

/**
 * The proxy's part in confirming an npm update. An answer on the port is no proof that a version works, so the
 * boot probation judges it (boot-probation.mjs). This module sees to it that somebody does, and commits the
 * attempt once the verdict says "confirmed": the proxy has the code that settles the snapshot, and it can
 * delete older versions in the background.
 */
export const CONFIRMATION_INTERVAL_MS = 5_000;
/** Healthy answers before a backup without a journal is adopted. Adopting one commits nothing. */
export const CONFIRMATION_STREAK = 3;
/** Forty minutes. An updater may take fifteen to let go, and a watch ends after seventeen. */
const CONFIRMATION_MAX_CHECKS = 480;
/** A controller has this many checks to put its name into the journal, and gets one successor. */
const CLAIM_CHECKS = 3;
const MAX_WATCHES = 2;

export interface BackupConfirmationDeps {
  installer: () => string;
  home?: string;
  packageDir: string;
  version: () => string;
  pid: number;
  runtime: (pid: number) => { port: number; hostname?: string } | null;
  identity: (port: number, opts: { hostname?: string; expectedPid?: number }) => Promise<{ pid: number | null; version?: string } | null>;
  serviceInstalled: () => Promise<boolean>;
  /** Whether an updater still works on this home. It watches its own update, and an older one starts proxies too. */
  updating: (home: string) => boolean;
  /** Let somebody judge the attempt. False when nobody can. */
  watch: (home: string, packageDir: string, record: ActivationRecord) => Promise<boolean>;
  warn: (line: string) => void;
}

async function serviceInstalled(): Promise<boolean> {
  if (process.env.OCX_SERVICE === "1") return true;
  const { isServiceInstalled } = await import("../service/orchestration");
  return isServiceInstalled();
}

/**
 * Start a controller outside this process, on the Node of the updater. Without one, this proxy judges itself by
 * the same rules over its own port. It cannot see itself die, so then a proxy that ends gets no verdict.
 */
async function watch(home: string, packageDir: string, found: ActivationRecord): Promise<boolean> {
  const record = completeFacts({ home, packageDir, record: found });
  if (!record) return false;
  const runtime = record.probation?.runtime;
  if (runtime && await watchActivation({ home, record, runtime })) return true;
  const request = probationRequest(home, record);
  const signal = { get aborted() { return isShutdownDraining(); } };
  void runBootProbation({ request, signal, journal: createJournalAdapter({ acquireActivationLock, readActivationJournal, transitionActivationJournal }, request) }).catch(() => {});
  return true;
}

const defaults: BackupConfirmationDeps = {
  installer: detectInstall,
  packageDir: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  version: currentVersion,
  pid: process.pid,
  runtime: readRuntimePort,
  identity: proxyIdentityAt,
  serviceInstalled,
  updating: home => inspectUpdateSyncMutex(home) !== "free",
  watch,
  warn: line => console.warn(line),
};

/**
 * Bind the attempt before the first check. A later update may install precisely
 * this version again. This process can never attest that second installation.
 * A backup without a journal comes from an older updater. It is adopted here only when no service is
 * installed, because "ocx service install" and "ocx service repair" do that for a service.
 */
export function createBackupConfirmation(deps: BackupConfirmationDeps = defaults): (() => Promise<"pending" | "confirmed" | "unsettled" | "superseded">) | null {
  if (deps.installer() !== "npm") return null;
  const { packageDir, pid } = deps;
  const home = deps.home ?? getConfigDir();
  const version = deps.version();
  const readJournal = () => readActivationJournal({ home: activationHome(home), scopeRoot: dirname(packageDir) });
  let attempt: string | undefined;
  // Without a journal nothing else names the package that this process runs. The same version may be installed again.
  let serving: ReturnType<typeof observedInstallIdentity> | undefined;
  let backup = "the previous version";
  // When a failed verdict was written before this proxy started. It judged another start of the version.
  let judgedBefore: string | undefined;
  try {
    const current = readJournal();
    if (current.status === "absent") {
      const adoptable = (name: string) => ["legacy", "open"].includes(readSwapState(join(dirname(packageDir), name)).kind);
      if (!listUpdateBackups(packageDir).some(adoptable)) return null;
      serving = observedInstallIdentity(packageDir);
    } else {
      if (current.status !== "known") return null;
      const record = current.value;
      if (record.manager !== "npm" || record.to.root !== packageDir || record.to.version !== version
        || !OPEN_PHASES.has(record.phase)) return null;
      attempt = record.attempt;
      judgedBefore = record.probation?.verdict?.at;
      const name = basename(record.from?.root ?? "");
      if (/^\.ocx-lkg-[a-zA-Z0-9.+-]+$/.test(name)) backup = name;
    }
  } catch {
    deps.warn("Could not inspect the npm update journal. Keeping the previous version.");
    return null;
  }
  let streak = 0, managed: boolean | undefined, watches = 0, waiting = 0, endedBefore: string | undefined;

  /** Give the backup of an older updater a journal. Undefined once there is one to follow. */
  const adopt = async (): Promise<"pending" | "unsettled" | "superseded" | undefined> => {
    const runtime = deps.runtime(pid);
    const identity = runtime
      ? await deps.identity(runtime.port, { hostname: runtime.hostname, expectedPid: pid }).catch(() => null)
      : null;
    streak = identity?.pid === pid && identity.version === version ? streak + 1 : 0;
    if (streak < CONFIRMATION_STREAK) return "pending";
    if (installedPackageVersion(packageDir) !== version) return "superseded";
    // The service command adopts the backup after it started this proxy.
    const current = readJournal();
    if (current.status === "known") {
      const { legacyFirstUpdate, to, phase } = current.value;
      if (!legacyFirstUpdate || externalInstallDecision(to, serving).cancelled || !OPEN_PHASES.has(phase)) return "superseded";
      attempt = current.value.attempt;
      return undefined;
    }
    if (current.status !== "absent") return "unsettled";
    managed ??= await deps.serviceInstalled().catch(() => true);
    if (managed) return "pending";
    const adopted = registerLegacyBackup({ home, packageDir, serviceRegistered: false, serving });
    if (!adopted.promoted) return adopted.reason === "package-changed" ? "superseded" : "unsettled";
    attempt = adopted.record.attempt;
    return undefined;
  };

  const follow = async (): Promise<"pending" | "confirmed" | "unsettled" | "superseded"> => {
    const current = readJournal();
    if (current.status === "unreadable") return "pending";
    if (current.status !== "known") return current.status === "absent" ? "superseded" : "unsettled";
    const record = current.value;
    if (record.attempt !== attempt || !OPEN_PHASES.has(record.phase) || installedPackageVersion(packageDir) !== version) return "superseded";
    const verdict = record.probation?.verdict;
    if (verdict?.result === "confirmed") {
      const outcome = confirmServingActivation({ home, packageDir, version, attempt });
      return outcome === "committed" ? "confirmed" : outcome === "unproven" ? "pending" : outcome;
    }
    // A commit that an earlier build began without a verdict. Nobody can judge it any more, so the next update settles it.
    if (!JUDGED_PHASES.has(record.phase)) return "unsettled";
    // Whoever wrote that the version failed may still take it back, when the proxy was only being stopped.
    if (isWatched(record) || deps.updating(home)) return "pending";
    // It stands for this proxy. The next one is judged again, since the user may have repaired what was wrong.
    if (verdict && verdict.at !== judgedBefore) return "unsettled";
    // One from an earlier watch stays in the journal until the new controller has its lock.
    const ended = record.probation?.lastWatch;
    if (watches > 0 && ended && ended.at !== endedBefore) return "unsettled";
    if (waiting > 0) { waiting -= 1; return "pending"; }
    if (watches === MAX_WATCHES) return "unsettled";
    watches += 1;
    waiting = CLAIM_CHECKS;
    endedBefore = ended?.at;
    if (await deps.watch(home, packageDir, record)) return "pending";
    deps.warn("Could not check the npm update. Keeping " + backup + ".");
    return "unsettled";
  };

  return async () => {
    try {
      const early = attempt === undefined ? await adopt() : undefined;
      return early ?? await follow();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "EJOURNALBUSY") return "pending";
      deps.warn("Could not confirm the npm update (" + (code ?? "unknown error") + "). Keeping " + backup + ".");
      return "unsettled";
    }
  };
}

/** Start the background checks of this proxy. The timer never keeps the process alive. */
export function startBackupConfirmation(check = createBackupConfirmation()): void {
  if (!check) return;
  let checks = 0;
  const schedule = () => {
    setTimeout(() => {
      void check().catch(() => "pending" as const).then(outcome => {
        checks += 1;
        if (outcome === "pending" && checks < CONFIRMATION_MAX_CHECKS) schedule();
      });
    }, CONFIRMATION_INTERVAL_MS).unref();
  };
  schedule();
}
