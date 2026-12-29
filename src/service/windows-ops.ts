import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { winswXmlPath } from "../lib/winsw";
import { hardenSecretPath } from "../lib/windows-secret-acl";
import { durableBunRuntime, type DurableBunRuntime } from "../lib/bun-runtime";
import { admitServiceRuntime, assertSelectedRuntimeWritable, type RuntimePreflightDeps } from "../lib/bun-runtime-preflight";
import { selectServiceRuntime } from "./desktop-runtime";
import { parseBakedListenPort } from "./definition";
import { windowsServiceScriptPath } from "./state";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getConfigDir } from "../config";
import { isCurrentWindowsProcessElevated, OCX_ELEVATED_STAGING_UNREADABLE, runWindowsElevatedScheduledTaskRegistration, WindowsSchtasksError, type StagedWindowsTaskXml } from "../lib/windows-elevation";
import { defaultWinswEntry, installWinswService, statusWinswRaw, uninstallWinswService, WINSW_SERVICE_ID, type WinswStatus } from "../lib/winsw";
import { forgetEphemeralSecretDir, forgetEphemeralSecretPath, hardenElevatedStageDir, hardenElevatedStagePath, hardenSecretDir } from "../lib/windows-secret-acl";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { isTestHomeGuardArmed } from "../lib/test-home-guard";
import { writeServiceApiTokenFile } from "./guards";
import { TASK, preferredWindowsLauncherExtension, preferredWindowsLauncherPath, windowsLauncherPaths, windowsTaskXmlPath, serviceStatePath, writeServiceInstallState, serviceSourceDir, cliEntry } from "./state";
import { decodeSchtasksOutput, querySchtasks, schtasks, type WindowsSchedulerTaskProbe, schtasksErrorDetail, probeWindowsSchedulerTask, rollbackWindowsSchedulerTaskOwnedByAttempt } from "./windows-scheduler";
import { buildWindowsLauncherJscript, type WindowsLauncherExtension } from "./windows-scheduler-launcher";
import { publishServiceSelector, serviceSelector } from "./startup-selector";
import { buildWindowsServiceScript, buildWindowsSchtasksCreateArgs, buildWindowsSchtasksCreateArgsForXml, buildWindowsLauncherVbs, resolvedWindowsTaskSid, buildWindowsTaskXmlDocument, windowsTaskRegistrationOwnedByAttempt, windowsTaskRegistrationHealthy, cachedWindowsTaskUserIds, windowsTaskLaunchMode, windowsTaskPreservedLaunchMode, windowsTaskHeadlessRewriteKeepsTriggers, WINDOWS_TASK_INTERACTIVE_MODE, type WindowsTaskLaunchMode } from "./windows-taskxml";

/** The `--port <n>` baked into the Task Scheduler wrapper. Windows scheduler backend. */
export function windowsListenPort(deps: { readScript?: () => string } = {}): number | null {
  return parseBakedListenPort(deps.readScript ?? (() => readFileSync(windowsServiceScriptPath(), "utf8")));
}

/**
 * The `--port <n>` baked into the WinSW XML's `<arguments>`. Windows native backend.
 *
 * Separate from {@link windowsListenPort} rather than one function branching on
 * `readServiceBackend()`: the recorded backend can disagree with what is actually on
 * disk (the `stale` / `backendStateMismatch` cases `deriveWindowsServiceDiagnostic`
 * exists to catch), and a reader that trusted it would then read the wrong file.
 * Each returns null when its own artifact is absent, so the chain needs no branch.
 */
export function winswListenPort(deps: { readXml?: () => string } = {}): number | null {
  return parseBakedListenPort(deps.readXml ?? (() => readFileSync(winswXmlPath(), "utf8")));
}

/**
 * Write a service definition with owner-only permissions.
 *
 * These files carry the outbound proxy environment (#2107), and a proxy URL routinely
 * carries `user:password`. `writeFileSync` without a mode lands at 0644 under the default
 * umask, so the credential would be world-readable on a shared host. Every other
 * secret-bearing write in this file already uses 0600 — the service API token and the
 * install state — and a service definition holding a proxy credential belongs in the same
 * class.
 *
 * The explicit `chmodSync` is not redundant: `mode` only applies when the file is
 * created, so an install over a definition left at 0644 by an earlier version would keep
 * the loose mode.
 *
 * On Windows the POSIX bits are advisory, so the ACL is the real boundary — and whether it
 * may soft-fail depends on what the definition actually contains. A definition carrying a
 * proxy credential is a secret publication and fails closed like the API token and the
 * install state do; one carrying only paths and a port is not worth refusing an install
 * over, since before #2107 these files had no hardening at all and a failure here would
 * regress a user who has no credential to protect.
 */
/** Bytes are written as they are: a restored snapshot must not be re-encoded through `encoding`. */
export function writeServiceDefinitionFile(path: string, content: string | Buffer, encoding: "utf8" | "utf16le"): void {
  if (typeof content === "string") writeFileSync(path, content, { encoding, mode: 0o600 });
  else writeFileSync(path, content, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* superseded by the Windows ACL below */ }
  if (process.platform === "win32") {
    const text = typeof content === "string" ? content : content.toString(encoding);
    hardenSecretPath(path, { required: definitionCarriesCredential(text) });
  }
}

/**
 * Does this service definition embed a credential-bearing proxy URL?
 *
 * Only the userinfo form leaks something: `http://user:pass@host` in any of the four proxy
 * variables. A bare `http://127.0.0.1:7890` is not a secret, and treating it as one would
 * make an icacls stall fail an install that had nothing to protect.
 *
 * The scan is over any URL in the rendered definition rather than over a `KEY=value` shape,
 * because the three formats render differently — systemd writes `Environment="K=V"`, the
 * plist writes `<key>K</key><string>V</string>`, and the Windows wrapper writes
 * `set "K=V"`. Keying on the assignment syntax silently missed the plist.
 */
export function definitionCarriesCredential(content: string): boolean {
  // A userinfo authority: scheme, then anything that is not a delimiter, then '@'.
  return /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>/@]+@/i.test(content);
}

// ── Windows (Task Scheduler) ──
/**
 * In-place service-asset write that tolerates the transient EBUSY/EPERM/EACCES Windows
 * throws while the just-ended task's cmd.exe (or an AV scanner) still holds the file.
 */
function writeServiceAssetWithRetry(path: string, content: string, encoding: "utf8" | "utf16le"): void {
  for (let attempt = 0; ; attempt++) {
    try {
      writeServiceDefinitionFile(path, content, encoding);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 2 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
      Bun.sleepSync(150);
    }
  }
}

/**
 * Rewrite on-disk scheduler assets (script/VBS/XML) without itself registering the task.
 * Fresh install creates it afterwards; repair does so only when the live definition is stale.
 * The task XML is rendered in `mode`, so it matches what a later install registers from it.
 */
export function writeWindowsSchedulerAssets(
  runtime: DurableBunRuntime = durableBunRuntime(),
  extension = preferredWindowsLauncherExtension(),
  mode: WindowsTaskLaunchMode = WINDOWS_TASK_INTERACTIVE_MODE,
): void {
  if (!existsSync(getConfigDir())) mkdirSync(getConfigDir(), { recursive: true });
  writeServiceApiTokenFile();
  const script = windowsServiceScriptPath();
  const entry = cliEntry(runtime);
  publishServiceSelector(serviceSelector(entry));
  writeServiceAssetWithRetry(script, buildWindowsServiceScript(entry), "utf8");
  // UTF-16LE + BOM: a BOM-less UTF-8 VBS mis-decodes non-ASCII (e.g. Korean) profile
  // paths on some WSH/codepage combinations — same contract as the task XML below.
  const launcher = preferredWindowsLauncherPath(extension);
  const contents = launcher.endsWith(".js") ? buildWindowsLauncherJscript(script) : buildWindowsLauncherVbs(script);
  writeServiceAssetWithRetry(launcher, `\uFEFF${contents}`, "utf16le");
  writeServiceAssetWithRetry(
    windowsTaskXmlPath(),
    buildWindowsTaskXmlDocument(script, launcher, undefined, resolvedWindowsTaskSid(), mode),
    "utf16le",
  );
}

/**
 * The on-disk scheduler assets as they are now, so a failed rewrite can put back what the
 * registered task already runs. The returned restore rewrites only assets whose bytes changed
 * (one that failed to write is still intact) and removes one that did not exist before.
 */
export function snapshotWindowsSchedulerAssets(): () => void {
  const assets = [
    { path: windowsServiceScriptPath(), encoding: "utf8" as const },
    ...windowsLauncherPaths().map(path => ({ path, encoding: "utf16le" as const })),
    { path: windowsTaskXmlPath(), encoding: "utf16le" as const },
  ].map(asset => {
    try { return { ...asset, bytes: readFileSync(asset.path) as Buffer | null }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...asset, bytes: null };
      throw error;
    }
  });
  return () => {
    for (const asset of assets) {
      let current: Buffer | null;
      try { current = readFileSync(asset.path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        current = null;
      }
      if (asset.bytes === null) { if (current !== null) unlinkSync(asset.path); continue; }
      if (current !== null && current.equals(asset.bytes)) continue;
      writeServiceDefinitionFile(asset.path, asset.bytes, asset.encoding);
    }
  };
}

const WINDOWS_SCHEDULER_STAGE_PREFIX = "opencodex-service-stage-";

const ownedWindowsSchedulerStages = new Set<string>();

export interface WindowsSchedulerRegistrationStageDeps {
  launcherExtension?: WindowsLauncherExtension;
  createStageDir?: () => string;
  hardenDir?: (path: string) => void;
  writeXml?: (path: string, contents: string) => void;
  hardenPath?: (path: string) => void;
  removeStageDir?: (path: string) => void;
}

function cleanupWindowsSchedulerStage(
  stageDir: string,
  xmlPath: string,
  removeStageDir: (path: string) => void,
): void {
  let cleanupError: unknown;
  try {
    unlinkSync(xmlPath);
    forgetEphemeralSecretPath(xmlPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      forgetEphemeralSecretPath(xmlPath);
    } else {
      cleanupError = error;
    }
  }
  try {
    removeStageDir(stageDir);
    forgetEphemeralSecretDir(stageDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      forgetEphemeralSecretDir(stageDir);
    } else if (cleanupError) {
      throw new AggregateError([cleanupError, error], "Task Scheduler staging cleanup failed.");
    } else {
      cleanupError = error;
    }
  }
  if (cleanupError) throw cleanupError;
}

/** A staged payload set for one elevated registration, plus the way to remove it. */
export interface StagedElevatedSchedulerRegistration {
  readonly xml: StagedWindowsTaskXml;
  readonly expectedExisting?: StagedWindowsTaskXml;
  /** Remove every staged artifact. Idempotent, so a second call after success is a no-op. */
  cleanup(): void;
}

export interface ElevatedSchedulerStagingDeps {
  createStageDir?: () => string;
  hardenDir?: (path: string) => void;
  writePayload?: (path: string, bytes: Buffer) => void;
  hardenPath?: (path: string) => void;
  inspect?: (path: string) => { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean };
  removeStageDir?: (path: string) => void;
}

/**
 * Stage the captured definitions an elevated registration needs, as files rather than
 * as command-line payloads (#4692).
 *
 * A file that an administrator process will read is itself a privilege-escalation
 * surface, so three properties have to hold together and none of them is sufficient
 * alone:
 *
 * - **Access.** The directory is created fresh by `mkdtemp`, then ACL-hardened before
 *   anything is written into it, so no non-administrator account can read or replace
 *   the payload while the UAC prompt is open. Administrators get read — never write —
 *   because an over-the-shoulder UAC prompt answered with a different administrator's
 *   credentials runs the elevated process as that admin (#4779); tamper-evidence does
 *   not depend on the DACL, it comes from the pinned handles and the digest below.
 *   Hardening the directory first is what makes the file private from the moment it
 *   exists.
 * - **No reparse point.** Each artifact is inspected with `lstat` and rejected unless it
 *   is what it claims to be. `wx` already refuses to create over an existing name, which
 *   is the atomic step here — there is no replace path to race, because every path is
 *   inside a directory that did not exist a moment ago. The explicit check is what keeps
 *   that guarantee from depending on a reading of `O_EXCL` semantics.
 * - **Pinned namespace and content.** Before UAC, the launcher opens every ancestor and
 *   payload without following reparse points. Ancestor handles share read/write but
 *   deny delete, so the namespace cannot be redirected while sibling payloads can
 *   still be written; payload handles deny write/delete outright. Those handles stay
 *   open until elevation exits. The digest then verifies the exact,
 *   length-bounded bytes read by the elevated process.
 *
 * Payloads are UTF-16LE with no BOM, and the elevated process decodes them straight into
 * `Register-ScheduledTask`. What is hashed is therefore exactly what is registered, with
 * no trimming step in between that the two sides could disagree about.
 */
export function stageElevatedSchedulerRegistration(
  xml: string,
  expectedExistingXml?: string,
  deps: ElevatedSchedulerStagingDeps = {},
): StagedElevatedSchedulerRegistration {
  const createStageDir = deps.createStageDir
    ?? (() => mkdtempSync(join(tmpdir(), WINDOWS_SCHEDULER_STAGE_PREFIX)));
  const hardenDir = deps.hardenDir ?? ((path: string) => { hardenElevatedStageDir(path, { required: true }); });
  const writePayload = deps.writePayload ?? ((path: string, bytes: Buffer) => {
    writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  });
  const hardenPath = deps.hardenPath ?? ((path: string) => { hardenElevatedStagePath(path, { required: true }); });
  const inspect = deps.inspect ?? ((path: string) => lstatSync(path));
  const removeStageDir = deps.removeStageDir ?? ((path: string) => { rmdirSync(path); });

  const stageDir = createStageDir();
  const files: string[] = [];
  const cleanup = (): void => {
    let failure: unknown;
    for (const file of files.splice(0)) {
      try {
        unlinkSync(file);
        forgetEphemeralSecretPath(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") forgetEphemeralSecretPath(file);
        else if (failure === undefined) failure = error;
      }
    }
    try {
      removeStageDir(stageDir);
      forgetEphemeralSecretDir(stageDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") forgetEphemeralSecretDir(stageDir);
      else if (failure) throw new AggregateError([failure, error], "Elevated Task Scheduler staging cleanup failed.");
      else failure = error;
    }
    if (failure) throw failure;
  };

  try {
    try { chmodSync(stageDir, 0o700); } catch { /* required Windows ACL is authoritative */ }
    const dirStats = inspect(stageDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error(`Refusing to stage an elevated Task Scheduler payload under a redirected path: ${stageDir}`);
    }
    hardenDir(stageDir);
    const stage = (name: string, value: string): StagedWindowsTaskXml => {
      const path = join(stageDir, name);
      const bytes = Buffer.from(value, "utf16le");
      writePayload(path, bytes);
      files.push(path);
      const stats = inspect(path);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error(`Refusing to stage an elevated Task Scheduler payload through a redirected path: ${path}`);
      }
      hardenPath(path);
      return { path, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    return {
      xml: stage("register.xml", xml),
      ...(expectedExistingXml === undefined
        ? {}
        : { expectedExisting: stage("expected.xml", expectedExistingXml) }),
      cleanup,
    };
  } catch (error) {
    try {
      cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Elevated Task Scheduler staging failed and could not be cleaned up.",
      );
    }
    throw error;
  }
}

/**
 * Turn an elevated registration exit code into something an operator can act on.
 *
 * The elevated process runs hidden, so nothing it writes survives; only the exit code
 * crosses back. That makes an unexplained code the whole user-facing error, which is
 * exactly what made the ENAMETOOLONG in #4692 expensive to diagnose. Staging has one
 * failure of its own — the elevated process cannot open the payload — and that one
 * gets named along with its remedy rather than surfacing as a number.
 */
export function describeElevatedRegistrationFailure(
  failureLabel: string,
  exitCode: number,
  stageDir: string,
): string {
  if (exitCode === OCX_ELEVATED_STAGING_UNREADABLE) {
    return `${failureLabel}: the elevated process could not read the staged task definition in `
      + `${stageDir}. That directory grants read access to the staging account and to `
      + "administrators, so the hardening did not take effect there or the file was "
      + "replaced. Retry the command; if it keeps failing, run it again from a session "
      + "already elevated as an administrator.";
  }
  return `${failureLabel} with exit code ${exitCode}.`;
}

/**
 * Stage, elevate, and clean up — on every exit, including UAC cancellation and a
 * synchronous spawn failure.
 *
 * A cleanup failure never replaces the registration failure it followed: an operator
 * told only that a temp directory could not be removed would have no idea the task was
 * never registered.
 */
export async function runStagedElevatedSchedulerRegistration(
  taskName: string,
  xml: string,
  replace: boolean,
  expectedExistingXml: string | undefined,
  failureLabel: string,
  deps: {
    stage?: typeof stageElevatedSchedulerRegistration;
    register?: typeof runWindowsElevatedScheduledTaskRegistration;
  } = {},
): Promise<void> {
  const staged = (deps.stage ?? stageElevatedSchedulerRegistration)(xml, expectedExistingXml);
  let registrationSucceeded = false;
  let failure: unknown;
  try {
    const exitCode = await (deps.register ?? runWindowsElevatedScheduledTaskRegistration)(
      taskName,
      staged.xml,
      replace,
      staged.expectedExisting,
    );
    registrationSucceeded = exitCode === 0;
    if (!registrationSucceeded) {
      failure = new Error(describeElevatedRegistrationFailure(failureLabel, exitCode, dirname(staged.xml.path)));
    }
  } catch (error) {
    failure = error;
  }
  try {
    staged.cleanup();
  } catch (cleanupError) {
    if (!registrationSucceeded) {
      throw new AggregateError(
        [failure, cleanupError],
        "Elevated Task Scheduler registration failed and its staging could not be cleaned up.",
      );
    }
    const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    throw new Error(
      `Elevated registration succeeded, but staging cleanup failed: ${detail}. `
      + `Task Scheduler task ${taskName} may still be registered. Check 'ocx service status' before retrying.`,
      { cause: cleanupError },
    );
  }
  if (!registrationSucceeded) throw failure;
}

export function stageWindowsSchedulerRegistrationXml(
  attemptNonce: string,
  deps: WindowsSchedulerRegistrationStageDeps = {},
  mode: WindowsTaskLaunchMode = WINDOWS_TASK_INTERACTIVE_MODE,
): string {
  const createStageDir = deps.createStageDir
    ?? (() => mkdtempSync(join(tmpdir(), WINDOWS_SCHEDULER_STAGE_PREFIX)));
  const hardenDir = deps.hardenDir
    ?? ((path: string) => { hardenSecretDir(path, { required: true }); });
  const writeXml = deps.writeXml ?? ((path: string, contents: string) => {
    writeFileSync(path, contents, { encoding: "utf16le", flag: "wx", mode: 0o600 });
  });
  const hardenPath = deps.hardenPath
    ?? ((path: string) => { hardenSecretPath(path, { required: true }); });
  const removeStageDir = deps.removeStageDir
    ?? ((path: string) => { rmdirSync(path); });

  let stageDir: string | null = null;
  let xmlPath: string | null = null;
  try {
    stageDir = createStageDir();
    try { chmodSync(stageDir, 0o700); } catch { /* required Windows ACL is authoritative */ }
    hardenDir(stageDir);
    xmlPath = join(stageDir, "task.xml");
    // This document points at the canonical launcher but does not publish or rewrite it.
    // The hardened private directory prevents another local account from replacing the
    // document while UAC is pending; the file harden independently proves its identity.
    writeXml(
      xmlPath,
      buildWindowsTaskXmlDocument(
        windowsServiceScriptPath(),
        preferredWindowsLauncherPath(deps.launcherExtension),
        attemptNonce,
        resolvedWindowsTaskSid(),
        mode,
      ),
    );
    hardenPath(xmlPath);
    ownedWindowsSchedulerStages.add(xmlPath);
    return xmlPath;
  } catch (error) {
    if (stageDir) {
      try {
        cleanupWindowsSchedulerStage(stageDir, xmlPath ?? join(stageDir, "task.xml"), removeStageDir);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Task Scheduler staging failed and its private temporary directory could not be removed.",
        );
      }
    }
    throw error;
  }
}

export function removeWindowsSchedulerRegistrationStage(xmlPath: string): void {
  if (!ownedWindowsSchedulerStages.has(xmlPath)) {
    throw new Error("Refusing to remove an unrecognized Task Scheduler staging path.");
  }
  const stageDir = dirname(xmlPath);
  cleanupWindowsSchedulerStage(
    stageDir,
    xmlPath,
    path => { rmdirSync(path); },
  );
  if (existsSync(stageDir)) {
    throw new Error("The private Task Scheduler staging directory still exists after cleanup.");
  }
  ownedWindowsSchedulerStages.delete(xmlPath);
}

export interface FreshWindowsSchedulerRegistrationDeps {
  launcherExtension?: WindowsLauncherExtension;
  allowUac?: boolean;
  create?: (args: string[], options: { freshRegistration: boolean }) => void;
  elevate?: (
    taskName: string,
    xml: string,
    replace: boolean,
    expectedExistingXml?: string,
  ) => Promise<void>;
  probe?: () => WindowsSchedulerTaskProbe;
  queryXml?: () => string;
  readExistingXml?: () => string;
  rollback?: typeof rollbackWindowsSchedulerTaskOwnedByAttempt;
}

export async function registerFreshWindowsSchedulerTask(
  xmlPath: string,
  attemptNonce: string,
  deps: FreshWindowsSchedulerRegistrationDeps = {},
  expectedExistingXml?: string,
): Promise<void> {
  const replace = expectedExistingXml !== undefined;
  const allowUac = deps.allowUac === true;
  const readExistingXml = deps.readExistingXml ?? statusWindowsXml;
  const assertReplacementPrecondition = (): void => {
    if (!replace) return;
    if (!expectedExistingXml?.trim()) {
      throw new Error("Task Scheduler replacement requires a non-empty captured registration.");
    }
    let currentXml = "";
    try {
      currentXml = readExistingXml();
    } catch {
      throw new Error("Task Scheduler replacement was refused because the current registration could not be read.");
    }
    if (!windowsSchedulerRegistrationMatchesSnapshot(currentXml, expectedExistingXml)) {
      throw new Error("Task Scheduler replacement was refused because the current registration changed.");
    }
  };
  assertReplacementPrecondition();
  const args = buildWindowsSchtasksCreateArgsForXml(xmlPath, replace);
  // Capture and validate the exact definition before an access-denied attempt can
  // cross the UAC boundary. The elevated fallback receives these immutable bytes,
  // never the caller-writable staging pathname.
  const expectedXml = decodeSchtasksOutput(readFileSync(xmlPath));
  const launcher = preferredWindowsLauncherPath(deps.launcherExtension);
  if (
    !windowsTaskRegistrationHealthy(expectedXml, undefined, launcher)
    || !windowsTaskRegistrationOwnedByAttempt(expectedXml, attemptNonce)
  ) {
    throw new Error("The staged Task Scheduler registration failed OpenCodex ownership or shape validation.");
  }
  try {
    (deps.create ?? schtasks)(args, { freshRegistration: !replace });
  } catch (error) {
    if (
      !(error instanceof WindowsSchtasksError)
      || error.operation !== "create"
      || error.reason !== "access-denied"
    ) {
      throw error;
    }
    if (!allowUac) {
      throw new Error(
        replace
          ? "Windows denied access to update the Task Scheduler task without an interactive UAC prompt. "
            + "Run 'ocx service repair' from an elevated terminal (Run as administrator), or start the existing task with 'ocx service start'."
          : "Windows denied access to create the Task Scheduler task. "
            + "With an operator present, run 'ocx service install --scheduler --allow-uac' to approve the UAC prompt, "
            + "or run 'ocx service install --scheduler' from an already elevated terminal.",
      );
    }
    // Register from the captured XML string inside the elevated process. Another
    // same-user process can mutate its own temp files, so the captured bytes are staged
    // privately and the elevated script verifies their digest before registering them.
    // UAC can remain open for an arbitrary amount of time. Recheck the captured predecessor
    // before launch; the elevated helper repeats the same check after consent and before Force.
    assertReplacementPrecondition();
    const elevate = deps.elevate ?? (async (
      taskName: string,
      xml: string,
      replaceCurrent: boolean,
      previousXml?: string,
    ) => runStagedElevatedSchedulerRegistration(
      taskName,
      xml,
      replaceCurrent,
      previousXml,
      "Background service install failed",
    ));
    await elevate(TASK, expectedXml, replace, expectedExistingXml);
  }

  const rollbackTask = () => (deps.rollback ?? rollbackWindowsSchedulerTaskOwnedByAttempt)(attemptNonce, TASK, { allowUac });
  const probe = (deps.probe ?? (() => probeWindowsSchedulerTask(TASK)))();
  if (probe.status === "absent") {
    throw new Error("Task Scheduler reported success, but the new registration is absent; no service cleanup was started.");
  }
  if (probe.status === "unknown") {
    const rollback = await rollbackTask();
    throw new Error(
      `Task Scheduler registration was not verifiably present after create (${probe.detail}).`
      + (rollback ? ` Cleanup also failed: ${rollback}` : " The unverified registration was rolled back."),
    );
  }

  let registeredXml = "";
  let queryDetail: string | null = null;
  try {
    registeredXml = (deps.queryXml ?? (() => querySchtasks(["/query", "/tn", TASK, "/xml"])))();
  } catch (error) {
    queryDetail = error instanceof Error ? error.message : String(error);
  }
  if (!registeredXml.trim()) {
    const rollback = await rollbackTask();
    throw new Error(
      "Task Scheduler registration was created, but its live XML could not be verified."
      + (queryDetail ? ` Query failed: ${queryDetail}` : " The query returned an empty document.")
      + (rollback ? ` Cleanup also failed: ${rollback}` : " The unverified registration was rolled back."),
    );
  }
  if (
    !windowsTaskRegistrationHealthy(registeredXml, undefined, launcher)
    || !windowsTaskRegistrationOwnedByAttempt(registeredXml, attemptNonce)
  ) {
    const rollback = await rollbackTask();
    throw new Error(
      "Task Scheduler registration was created but failed the OpenCodex action/trigger or attempt-ownership verification."
      + (rollback ? ` Cleanup also failed: ${rollback}` : " The invalid registration was rolled back."),
    );
  }
}

export function recordWindowsSchedulerOwnership(): boolean {
  // Ownership claiming is deliberately conservative: a legacy non-empty config root
  // without metadata stays unclaimed, but that must not turn a service reinstall into
  // an outage after prepareServiceInstall has stopped the previous manager.
  return recordOwnedConfigPath(getConfigDir(), serviceStatePath());
}

export interface RemoveNativeWindowsServiceDeps {
  status?: () => WinswStatus;
  uninstall?: () => void;
  sleep?: (ms: number) => void;
  settleChecks?: number;
}

export function removeNativeWindowsServiceForScheduler(
  deps: RemoveNativeWindowsServiceDeps = {},
): void {
  const uninstall = deps.uninstall ?? uninstallWinswService;
  // The test home cannot contain SCM. A partially mocked scheduler install must inject
  // the native-service mutation too; otherwise it can stop/delete the user's live WinSW
  // registration even though every filesystem path points at the isolated test home.
  if (isTestHomeGuardArmed() && uninstall === uninstallWinswService) {
    throw new Error(
      "refusing to mutate the machine-global Windows native service from an armed test process; "
      + "inject the native-service removal instead of calling the live manager.",
    );
  }
  const status = deps.status ?? statusWinswRaw;
  const sleep = deps.sleep ?? Bun.sleepSync;
  const settleChecks = Math.max(1, deps.settleChecks ?? 20);
  // Transactional backend switch: installing the scheduler backend removes a native
  // service first — two live managers would both respawn the proxy (conflict).
  if (status() !== "nonexistent") {
    console.log("🔁 Removing the native (WinSW) service before installing the Task Scheduler backend...");
    try {
      uninstall();
    } catch (err) {
      throw new Error(`Cannot remove the native service before switching to Task Scheduler: ${err instanceof Error ? err.message : String(err)}. Remove it manually with 'sc delete ${WINSW_SERVICE_ID}' or retry.`);
    }
    for (let check = 0; check < settleChecks; check++) {
      if (status() === "nonexistent") return;
      if (check + 1 < settleChecks) sleep(250);
    }
    throw new Error(`Native service registration could not be re-verified after the removal attempt — aborting switch. Check 'sc.exe query ${WINSW_SERVICE_ID}' and remove it manually if present.`);
  }
}

/** External Windows effects shared by the gated entrypoints and admitted commit paths. */
export interface WindowsServiceInstallDeps extends RuntimePreflightDeps {
  recordSchedulerOwnership?: () => boolean;
  removeNativeService?: () => void;
  stopScheduler?: () => void;
  /** Rewrites the on-disk assets; the task XML among them is rendered in the given launch mode. */
  writeSchedulerAssets?: (runtime: DurableBunRuntime, extension: WindowsLauncherExtension, mode: WindowsTaskLaunchMode) => void;
  /** Reads the registration an install over an existing task replaces; empty when absent. */
  readSchedulerXml?: () => string;
  /** Proves fixed-name task presence when that registration reads empty or unreadable. */
  probeScheduler?: () => WindowsSchedulerTaskProbe;
  /** Captures the current scheduler assets and returns their restore; see snapshotWindowsSchedulerAssets. */
  snapshotSchedulerAssets?: () => () => void;
  schedulerCommand?: typeof schtasks;
  writeState?: (backend: "scheduler" | "native", runtime: DurableBunRuntime) => void;
  assertNativeAccount?: () => void;
  prepareNativeConfig?: () => void;
  uninstallScheduler?: () => void;
  installNativeService?: typeof installWinswService;
}

export function installWindows(selected?: DurableBunRuntime, deps: WindowsServiceInstallDeps = {}): void {
  const chosen = Object.freeze({ ...(selected ?? (deps.selectRuntime ?? (() => selectServiceRuntime("scheduler")))()) });
  const configDir = (deps.configDir ?? getConfigDir)();
  const runtime = admitServiceRuntime(chosen, configDir, { platform: deps.platform, rootWasAbsent: !existsSync(configDir) }, deps.assertRuntimeWritable);
  commitWindowsInstall(runtime, deps);
}

/**
 * What an install over the fixed-name task keeps, decided before anything is stopped.
 *
 * `install` replaces whatever is registered under the fixed task name. A recognized headless
 * (S4U, at-startup) OpenCodex task of this account stays headless: replacing it with the
 * interactive shape leaves a host nobody signs into with a task that cannot launch (0x41303).
 * Absent, interactive and foreign registrations get the interactive shape, as before.
 *
 * Refused, with nothing stopped or changed:
 * - a registration that exists (or whose presence is unknown) but whose definition could not be
 *   read: its launch mode cannot be preserved, and overwriting it blind could turn a boot-started
 *   service into one that needs a sign-in. Only proven absence takes the fresh shape;
 * - a headless registration with start triggers besides its single boot trigger: the rewrite
 *   renders only the canonical trigger set and would silently drop the operator's other starts.
 */
export interface WindowsSchedulerReinstallPlan {
  mode: WindowsTaskLaunchMode;
  /** The definition read before the stop; empty only when the task is proven absent. */
  registeredXml: string;
}

export interface WindowsSchedulerReinstallPlanDeps {
  readSchedulerXml?: () => string;
  probeScheduler?: () => WindowsSchedulerTaskProbe;
}

export const WINDOWS_SCHEDULER_UNREADABLE_REINSTALL = "The registered opencodex-proxy task exists, but its definition could not be read from this terminal, so its launch mode (interactive, or headless at startup) cannot be preserved. "
  + "Nothing was stopped or changed. Run 'ocx service install' from an elevated terminal, where the definition is readable.";

export const WINDOWS_SCHEDULER_EXTRA_TRIGGERS_REINSTALL = "The registered opencodex-proxy task runs headless (S4U at startup) and has start triggers besides its boot trigger; re-registering it would drop them. "
  + "It was preserved for manual review, and nothing was stopped or changed.";

export function planWindowsSchedulerReinstall(deps: WindowsSchedulerReinstallPlanDeps = {}): WindowsSchedulerReinstallPlan {
  let registeredXml = "";
  try { registeredXml = (deps.readSchedulerXml ?? statusWindowsXml)(); } catch { registeredXml = ""; }
  if (!registeredXml.trim()) {
    // statusWindowsXml answers "" for a failed query too, so empty is not absence: probe it.
    let probe: WindowsSchedulerTaskProbe;
    try {
      probe = (deps.probeScheduler ?? (() => probeWindowsSchedulerTask(TASK)))();
    } catch {
      probe = { status: "unknown", detail: "presence probe failed" };
    }
    if (probe.status === "absent") return { mode: WINDOWS_TASK_INTERACTIVE_MODE, registeredXml: "" };
    throw new Error(probe.status === "present"
      ? WINDOWS_SCHEDULER_UNREADABLE_REINSTALL
      : `The opencodex-proxy task's definition could not be read and its presence could not be verified (${probe.detail}), so its launch mode cannot be preserved. Nothing was stopped or changed.`);
  }
  // Only a headless shape needs the account, so nothing else pays for the identity lookup.
  if (windowsTaskLaunchMode(registeredXml).kind !== "headless") return { mode: WINDOWS_TASK_INTERACTIVE_MODE, registeredXml };
  const mode = windowsTaskPreservedLaunchMode(registeredXml, cachedWindowsTaskUserIds() ?? [resolvedWindowsTaskSid()]);
  if (mode.kind === "headless" && !windowsTaskHeadlessRewriteKeepsTriggers(registeredXml)) {
    throw new Error(WINDOWS_SCHEDULER_EXTRA_TRIGGERS_REINSTALL);
  }
  return { mode, registeredXml };
}

/** The launch mode an install over the registration keeps; see planWindowsSchedulerReinstall. */
export function existingWindowsSchedulerLaunchMode(readXml: () => string = statusWindowsXml): WindowsTaskLaunchMode {
  return planWindowsSchedulerReinstall({ readSchedulerXml: readXml }).mode;
}

/**
 * Refuse, before install preparation stops anything, a reinstall that cannot keep what is
 * registered (planWindowsSchedulerReinstall), or that must re-register a headless task from a
 * token that cannot: a BootTrigger + S4U task can only be registered by an administrator, and
 * finding that out at `/create` leaves the proxy stopped. An unknown token state proceeds;
 * `commitWindowsInstall` then recovers the predecessor if the reinstall fails after the stop.
 */
export function assertHeadlessSchedulerReinstallAllowed(
  deps: WindowsSchedulerReinstallPlanDeps & { elevated?: () => boolean | null } = {},
): void {
  if (planWindowsSchedulerReinstall(deps).mode.kind !== "headless") return;
  if ((deps.elevated ?? isCurrentWindowsProcessElevated)() !== false) return;
  throw new Error(
    "The registered opencodex-proxy task runs headless (S4U at startup), and re-registering that shape requires administrator rights. "
      + "Run 'ocx service install' from an elevated terminal; nothing was stopped or changed.",
  );
}

/** Internal commit boundary: the caller has admitted this frozen runtime before cleanup. */
export function commitWindowsInstall(runtime: DurableBunRuntime, deps: WindowsServiceInstallDeps = {}): void {
  // Decided before any change: the mode decides the XML the assets below are rendered with, and a
  // registration that cannot be kept is refused while it still runs and nothing else was touched.
  const readXml = deps.readSchedulerXml ?? statusWindowsXml;
  const { mode, registeredXml } = planWindowsSchedulerReinstall({ readSchedulerXml: readXml, probeScheduler: deps.probeScheduler });
  (deps.recordSchedulerOwnership ?? recordWindowsSchedulerOwnership)();
  (deps.removeNativeService ?? removeNativeWindowsServiceForScheduler)();
  // A headless reinstall can still fail after the stop (a /create denied when the token state was
  // unknown up front, a failed asset write); keep what the predecessor runs so it can be put back.
  const restoreAssets = mode.kind === "headless" ? (deps.snapshotSchedulerAssets ?? snapshotWindowsSchedulerAssets)() : null;
  // End a running task BEFORE rewriting the assets it is executing — cmd.exe reading the
  // script mid-rewrite runs a torn batch file, and its open handle can fail the write.
  try { (deps.stopScheduler ?? stopWindows)(); } catch { /* not running */ }
  const command = deps.schedulerCommand ?? schtasks;
  try {
    (deps.writeSchedulerAssets ?? writeWindowsSchedulerAssets)(runtime, preferredWindowsLauncherExtension(), mode);
    command(buildWindowsSchtasksCreateArgs(windowsServiceScriptPath()));
  } catch (error) {
    if (!restoreAssets) throw error;
    recoverHeadlessWindowsReinstall(error, registeredXml, readXml, restoreAssets, command);
  }
  command(["/run", "/tn", TASK]);
  if (deps.writeState) deps.writeState("scheduler", runtime);
  else writeServiceInstallState("scheduler", undefined, {}, runtime);
}

/**
 * A headless reinstall failed after the stop: whatever failed (the asset write or /create), the
 * predecessor was stopped and may be running torn assets. Put back the assets it runs and start it
 * again, but only while the live registration is still the one read before the stop: checked
 * before the restore, so a /create that did replace it or another writer's registration is never
 * touched, and again before /run. Every message follows that verified state; nothing claims the
 * registration survived before the check has shown it. Always throws: the install did not happen.
 */
function recoverHeadlessWindowsReinstall(
  error: unknown,
  registeredXml: string,
  readXml: () => string,
  restoreAssets: () => void,
  command: typeof schtasks,
): never {
  const failure = error instanceof Error ? error : new Error(String(error));
  // A BootTrigger + S4U task can only be registered by an administrator, so name that for a denial.
  // The structured error is kept, so callers still recognize the access denial.
  if (failure instanceof WindowsSchtasksError && failure.reason === "access-denied") {
    failure.message += " The registered task runs headless (S4U at startup), and re-registering that shape requires administrator rights; "
      + "run 'ocx service install' from an elevated terminal.";
  }
  const assertPredecessorUnchanged = (assets: string) => {
    let currentXml = "";
    try { currentXml = readXml(); } catch { /* unreadable: refused below */ }
    if (!windowsSchedulerRegistrationMatchesSnapshot(currentXml, registeredXml)) {
      throw new Error(`The Task Scheduler registration changed or became unreadable during the install; it was preserved and not restarted, and ${assets}.`);
    }
  };
  try {
    assertPredecessorUnchanged("the scheduler assets were not restored over it");
    restoreAssets();
    assertPredecessorUnchanged("the previous scheduler assets had already been restored");
    command(["/run", "/tn", TASK]);
  } catch (recoveryError) {
    // The CLI prints only the outer message, so it carries both the guidance and the cause.
    const cause = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
    throw new AggregateError([failure, recoveryError], `${failure.message} The previous registration was not restarted: ${cause}`);
  }
  failure.message += " The existing registration was not replaced; its previous assets were restored and it was restarted.";
  throw failure;
}

/** Permit UAC unless an explicit unattended-session signal is present. */
export function windowsRepairAllowsUac(
  env: NodeJS.ProcessEnv = process.env,
  _stdinIsTTY?: boolean,
): boolean {
  return !(env.OCX_UPDATE_NO_UAC === "1" || env.CI || env.SSH_CONNECTION !== undefined || env.SSH_CLIENT !== undefined || env.SSH_TTY !== undefined);
}

/**
 * Re-register an already-installed scheduler task from a freshly staged definition.
 *
 * Reuses the fresh-install staging and registration path, so the same ownership and shape
 * validation applies. An access-denied `schtasks /create` escalates through UAC only when
 * interactive UAC is permitted (`windowsRepairAllowsUac()`); explicitly unattended sessions fail fast
 * so `repairService` can immediately restart the previous task instead of hanging on UAC.
 */
export async function reregisterWindowsSchedulerTask(
  attemptNonce: string,
  expectedExistingXml: string,
  launcherExtension = preferredWindowsLauncherExtension(),
  mode: WindowsTaskLaunchMode = WINDOWS_TASK_INTERACTIVE_MODE,
  options: { allowUac?: boolean } = {},
): Promise<void> {
  const allowUac = options.allowUac ?? windowsRepairAllowsUac();
  const stagedXml = stageWindowsSchedulerRegistrationXml(attemptNonce, { launcherExtension }, mode);
  try {
    await registerFreshWindowsSchedulerTask(stagedXml, attemptNonce, { allowUac, launcherExtension }, expectedExistingXml);
  } finally {
    removeWindowsSchedulerRegistrationStage(stagedXml);
  }
}

function stageWindowsSchedulerRestoreXml(registeredXml: string): string {
  if (!registeredXml.trim()) {
    throw new Error("Cannot restore an empty Task Scheduler registration.");
  }
  const stageDir = mkdtempSync(join(tmpdir(), WINDOWS_SCHEDULER_STAGE_PREFIX));
  const xmlPath = join(stageDir, "task.xml");
  try {
    try { chmodSync(stageDir, 0o700); } catch { /* required Windows ACL is authoritative */ }
    hardenSecretDir(stageDir, { required: true });
    writeFileSync(
      xmlPath,
      `\uFEFF${registeredXml.replace(/^\uFEFF/, "")}`,
      { encoding: "utf16le", flag: "wx", mode: 0o600 },
    );
    hardenSecretPath(xmlPath, { required: true });
    ownedWindowsSchedulerStages.add(xmlPath);
    return xmlPath;
  } catch (error) {
    try {
      cleanupWindowsSchedulerStage(stageDir, xmlPath, path => { rmdirSync(path); });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Task Scheduler rollback staging failed and could not be cleaned up.",
      );
    }
    throw error;
  }
}

/** Compare two live scheduler snapshots conservatively without treating formatting as mutation. */
export function windowsSchedulerRegistrationMatchesSnapshot(currentXml: string, previousXml: string): boolean {
  const normalize = (xml: string) => xml
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  const current = normalize(currentXml);
  const previous = normalize(previousXml);
  return current.length > 0 && previous.length > 0 && current === previous;
}

/**
 * Restore the captured registration only while the fixed task name is still absent.
 *
 * Both publication paths deliberately omit force: another writer appearing after the
 * absence probe must make this operation fail instead of being overwritten. Exact live
 * XML readback is required before the caller may restart the recovered task.
 */
export async function restoreWindowsSchedulerTaskIfAbsent(registeredXml: string): Promise<void> {
  const before = probeWindowsSchedulerTask(TASK);
  if (before.status !== "absent") {
    throw new Error(before.status === "present"
      ? "A Task Scheduler registration appeared before recovery and was preserved."
      : `Task Scheduler absence could not be re-verified before recovery (${before.detail}).`);
  }
  const stagedXml = stageWindowsSchedulerRestoreXml(registeredXml);
  try {
    const args = buildWindowsSchtasksCreateArgsForXml(stagedXml, false);
    try {
      schtasks(args);
    } catch (error) {
      if (
        !(error instanceof WindowsSchtasksError)
        || error.operation !== "create"
        || error.reason !== "access-denied"
      ) {
        throw error;
      }
      await runStagedElevatedSchedulerRegistration(
        TASK,
        registeredXml,
        false,
        undefined,
        "Task Scheduler rollback failed",
      );
    }
    const recoveredXml = statusWindowsXml();
    if (!windowsSchedulerRegistrationMatchesSnapshot(recoveredXml, registeredXml)) {
      throw new Error("The recovered Task Scheduler registration did not match the captured definition.");
    }
  } finally {
    removeWindowsSchedulerRegistrationStage(stagedXml);
  }
}

/**
 * Opt-in native backend (`ocx service install --native`). Transactional: removes the
 * scheduler backend first; on failure the machine is left with NO service (explicitly
 * reported) — never a silent fallback to the scheduler.
 */
/** Refuse WinSW when the interactive user is a Microsoft account (SCM cannot authenticate it). */
export function assertWindowsNativeServiceAccountSupported(): void {
  if (process.platform !== "win32") return;
  const source = readWindowsPrincipalSource();
  if (source?.toLowerCase() === "microsoftaccount") {
    throw new Error(
      "The native (WinSW) service backend cannot run under a Microsoft-account Windows login. "
        + "Keep the Task Scheduler backend (`ocx service install`) or sign in with a local/domain account before `ocx service install --native`.",
    );
  }
}

/** True when the bounded principal lookup was stopped by its timeout rather than failing on its own. */
export function principalLookupTimedOut(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    || Boolean((error as { signal?: unknown } | undefined)?.signal);
}

function readWindowsPrincipalSource(): string | null {
  if (process.platform !== "win32") return null;
  const ps = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!existsSync(ps)) return null;
  try {
    const out = execFileSync(ps, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-LocalUser -Name $env:USERNAME -ErrorAction SilentlyContinue).PrincipalSource",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 10_000 }).trim();
    return out || null;
  } catch (error) {
    // A lookup that ran out of time proves nothing about the account type. Without the
    // timeout this call would have blocked, never reaching the WinSW conversion, so refuse.
    if (principalLookupTimedOut(error)) {
      throw new Error(
        "Could not determine within 10 seconds whether this Windows login is a Microsoft account, so the native (WinSW) "
          + "service backend was not installed. Keep the Task Scheduler backend (`ocx service install`) or retry `ocx service install --native`.",
      );
    }
    return null;
  }
}

export async function installWindowsNative(selected?: DurableBunRuntime, deps: WindowsServiceInstallDeps = {}): Promise<void> {
  const runtime = Object.freeze({ ...(selected ?? (deps.selectRuntime ?? durableBunRuntime)()) });
  const configDir = (deps.configDir ?? getConfigDir)();
  (deps.assertRuntimeWritable ?? assertSelectedRuntimeWritable)(runtime, configDir, { platform: deps.platform, rootWasAbsent: !existsSync(configDir) });
  await commitWindowsNativeInstall(runtime, deps);
}

/** Internal commit boundary; direct native installs go through the public admission gate. */
export async function commitWindowsNativeInstall(runtime: DurableBunRuntime, deps: WindowsServiceInstallDeps = {}): Promise<void> {
  (deps.assertNativeAccount ?? assertWindowsNativeServiceAccountSupported)();
  if (deps.prepareNativeConfig) deps.prepareNativeConfig();
  else {
    recordOwnedConfigPath(getConfigDir(), serviceStatePath());
    if (!existsSync(getConfigDir())) mkdirSync(getConfigDir(), { recursive: true });
    writeServiceApiTokenFile();
  }
  const command = deps.schedulerCommand ?? schtasks;
  let hadScheduler = false;
  try {
    hadScheduler = command(["/query", "/tn", TASK]).includes(TASK);
  } catch { /* task absent */ }
  if (hadScheduler) {
    console.log("🔁 Removing the Task Scheduler backend before installing the native (WinSW) service...");
    try { (deps.stopScheduler ?? stopWindows)(); } catch { /* not running */ }
    try {
      (deps.uninstallScheduler ?? uninstallWindows)();
    } catch (err) {
      throw new Error(`Cannot remove the Task Scheduler backend before switching to native: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Verify removal — schtasks /delete can silently fail if UAC or policy blocks it.
    try {
      if (command(["/query", "/tn", TASK]).includes(TASK)) {
        throw new Error("Task Scheduler backend still present after removal — aborting switch.");
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("still present")) throw e;
      /* query failure = task absent, which is what we want */
    }
  }
  try {
    await (deps.installNativeService ?? installWinswService)(defaultWinswEntry(serviceSourceDir, runtime));
  } catch (err) {
    if (hadScheduler) console.error("⚠️  Native install failed AFTER removing the Task Scheduler backend — no service is installed now. Run `ocx service install` to restore the scheduler backend, or retry `--native`.");
    throw err;
  }
  if (deps.writeState) deps.writeState("native", runtime);
  else writeServiceInstallState("native", undefined, {}, runtime);
}

export function startWindows(): void { schtasks(["/run", "/tn", TASK]); }

export function isWindowsSchedulerEndBenign(error: unknown): boolean {
  const detail = schtasksErrorDetail(error).toLowerCase();
  return detail.includes("no running instance")
    || detail.includes("not currently running")
    || detail.includes("0x41330");
}

/**
 * End the scheduler task. "Already stopped" is success; other `/end` failures are
 * swallowed so callers can still run tracked-proxy + live-proxy cleanup.
 *
 * Do not key a restart-window wait on `/end` failure: the #764 case is an `/end`
 * that *succeeds* while the wrapper survives and respawns. That verification lives
 * on the stop-verification path (poll across the restart window), not here.
 */
export function stopWindows(beforeMutation?: () => void): void {
  let refused = false;
  const gate = beforeMutation && (() => { try { beforeMutation(); } catch (error) { refused = true; throw error; } });
  try {
    schtasks(["/end", "/tn", TASK], gate);
  } catch (error) {
    if (refused) throw error;
    if (isWindowsSchedulerEndBenign(error)) return;
  }
}

export function statusWindows(): string { try { return schtasks(["/query", "/tn", TASK]); } catch { return ""; } }

export function statusWindowsXml(): string { try { return schtasks(["/query", "/tn", TASK, "/xml"]); } catch { return ""; } }

export function uninstallWindows(): void {
  const probe = probeWindowsSchedulerTask(TASK);
  if (probe.status === "present") {
    try {
      schtasks(["/delete", "/tn", TASK, "/f"]);
    } catch (error) {
      throw new Error(`Failed to delete Task Scheduler task ${TASK}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const afterDelete = probeWindowsSchedulerTask(TASK);
    if (afterDelete.status === "present") {
      throw new Error(`Task Scheduler task ${TASK} is still present after delete — refusing to remove service assets. Run this command from an elevated terminal (Run as administrator): schtasks /delete /tn ${TASK} /f`);
    }
    if (afterDelete.status === "unknown") {
      throw new Error(`Task Scheduler task ${TASK} presence could not be verified after delete — refusing to remove service assets.`);
    }
  } else if (probe.status === "unknown") {
    throw new Error(`Task Scheduler task ${TASK} presence could not be verified — refusing to remove service assets.`);
  }
  if (existsSync(windowsServiceScriptPath())) unlinkSync(windowsServiceScriptPath());
  for (const path of windowsLauncherPaths()) if (existsSync(path)) unlinkSync(path);
  if (existsSync(windowsTaskXmlPath())) unlinkSync(windowsTaskXmlPath());
}
