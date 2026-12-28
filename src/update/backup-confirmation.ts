import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../config/config-dir";
import { readRuntimePort } from "../config/process-state";
import { proxyIdentityAt } from "../server/proxy-liveness";
import { currentVersion, detectInstall } from "./index";
import { activationHome, readActivationJournal } from "./activation-journal.mjs";
import { confirmServingActivation } from "./launcher-update-flow.mjs";
import { registerLegacyBackup } from "./legacy-promotion.mjs";
import { externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";
import { installedPackageVersion, listUpdateBackups, readSwapState } from "./transactional-install.mjs";

/** Prove that the newly installed package is serving before committing its activation. */
export const CONFIRMATION_INTERVAL_MS = 5_000;
export const CONFIRMATION_STREAK = 3;
/** Ten minutes. A proxy that is not provably healthy by then keeps its backups until its next start. */
const CONFIRMATION_MAX_CHECKS = 120;

// "swapped" is an update that nothing started afterwards, or that a service manager started without the launcher.
const OPEN_PHASES = new Set(["swapped", "probation", "installed_pending_verification"]);

export interface BackupConfirmationDeps {
  installer: () => string;
  home?: string;
  packageDir: string;
  version: () => string;
  pid: number;
  runtime: (pid: number) => { port: number; hostname?: string } | null;
  identity: (port: number, opts: { hostname?: string; expectedPid?: number }) => Promise<{ pid: number | null; version?: string } | null>;
  serviceInstalled: () => Promise<boolean>;
  warn: (line: string) => void;
}

async function serviceInstalled(): Promise<boolean> {
  if (process.env.OCX_SERVICE === "1") return true;
  const { isServiceInstalled } = await import("../service/orchestration");
  return isServiceInstalled();
}

const defaults: BackupConfirmationDeps = {
  installer: detectInstall,
  packageDir: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  version: currentVersion,
  pid: process.pid,
  runtime: readRuntimePort,
  identity: proxyIdentityAt,
  serviceInstalled,
  warn: line => console.warn(line),
};

/**
 * Bind the attempt before the first probe. A later update may install precisely
 * this version again. This process can never attest that second installation.
 * A backup without a journal comes from an older updater. It is adopted here only when no service is
 * installed, because "ocx service install" and "ocx service repair" do that for a service.
 */
export function createBackupConfirmation(deps: BackupConfirmationDeps = defaults): (() => Promise<"pending" | "confirmed" | "unsettled" | "superseded">) | null {
  if (deps.installer() !== "npm") return null;
  const { packageDir, pid } = deps;
  const home = deps.home ?? getConfigDir();
  const version = deps.version();
  let attempt: string | undefined;
  // Without a journal nothing else names the package that this process runs. The same version may be installed again.
  let serving: ReturnType<typeof observedInstallIdentity> | undefined;
  let backup = "the previous version";
  try {
    const current = readActivationJournal({ home: activationHome(home), scopeRoot: dirname(packageDir) });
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
      const name = basename(record.from?.root ?? "");
      if (/^\.ocx-lkg-[a-zA-Z0-9.+-]+$/.test(name)) backup = name;
    }
  } catch {
    deps.warn("Could not inspect the npm update journal. Keeping the previous version.");
    return null;
  }
  let streak = 0, managed: boolean | undefined;
  return async () => {
    const runtime = deps.runtime(pid);
    const identity = runtime
      ? await deps.identity(runtime.port, { hostname: runtime.hostname, expectedPid: pid }).catch(() => null)
      : null;
    streak = identity?.pid === pid && identity.version === version ? streak + 1 : 0;
    if (streak < CONFIRMATION_STREAK) return "pending";
    if (installedPackageVersion(packageDir) !== version) return "superseded";
    try {
      if (attempt === undefined) {
        // The service command adopts the backup after it started this proxy.
        const current = readActivationJournal({ home: activationHome(home), scopeRoot: dirname(packageDir) });
        if (current.status === "known") {
          const { legacyFirstUpdate, to, phase } = current.value;
          if (!legacyFirstUpdate || externalInstallDecision(to, serving).cancelled || !OPEN_PHASES.has(phase)) return "superseded";
          attempt = current.value.attempt;
        } else {
          if (current.status !== "absent") return "unsettled";
          managed ??= await deps.serviceInstalled().catch(() => true);
          if (managed) return "pending";
          const adopted = registerLegacyBackup({ home, packageDir, serviceRegistered: false, serving });
          if (!adopted.promoted) return adopted.reason === "package-changed" ? "superseded" : "unsettled";
          attempt = adopted.record.attempt;
        }
      }
      return confirmServingActivation({ home, packageDir, version, attempt }) ? "confirmed" : "superseded";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "EJOURNALBUSY") return "pending";
      deps.warn(`Could not confirm the npm update (${code ?? "unknown error"}). Keeping ${backup}.`);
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
