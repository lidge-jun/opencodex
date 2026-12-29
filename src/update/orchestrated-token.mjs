import { createHash } from "node:crypto";

/** Hash only the explicitly bound fields in a fixed order, never a runtime proof key. */
export function createUpdatePlanToken(input) {
  const runtime = input.runtime === null ? null : {
    pid: input.runtime.pid,
    port: input.runtime.port,
    hostname: input.runtime.hostname,
    command: [...input.runtime.command],
  };
  const canonical = {
    currentVersion: input.currentVersion,
    targetVersion: input.targetVersion,
    installer: input.installer,
    cliRoot: input.cliRoot,
    servingRoot: input.servingRoot,
    runtimeOwner: input.runtimeOwner,
    runtime,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("base64url");
}

/**
 * The plan after the update itself started the previous version again, or undefined when anything but the process
 * is different. "admitted" is what the last accepted check saw. With that process, the fields of now have to give
 * the token of the plan, which covers the version, both folders, the installer and the owner.
 * "startedPid" is the launcher that this update started. It serves itself or through its direct child. Any other
 * process, or one whose parent cannot be read, was not part of the plan.
 */
export function planAfterOwnRestart(expected, admitted, observed, { currentVersion, targetVersion, installer, startedPid, parentPid }) {
  if (observed?.kind !== "live" || observed.permits !== true || !admitted?.runtime || !observed.runtime) return undefined;
  if (!Number.isSafeInteger(startedPid) || startedPid <= 0) return undefined;
  if (observed.runtime.pid !== startedPid && parentPid(observed.runtime.pid) !== startedPid) return undefined;
  if (observed.cliRoot !== expected.cliRoot || observed.servingRoot !== expected.servingRoot) return undefined;
  if (observed.runtime.port !== admitted.runtime.port || observed.runtime.hostname !== admitted.runtime.hostname) return undefined;
  // The program and its entry file, without arguments. The previous version starts with the same two.
  if (JSON.stringify(observed.runtime.command) !== JSON.stringify(admitted.runtime.command)) return undefined;
  const tokenFor = runtime => createUpdatePlanToken({ currentVersion, targetVersion, installer, cliRoot: observed.cliRoot,
    servingRoot: observed.servingRoot, runtimeOwner: observed.runtimeOwner, runtime });
  if (tokenFor(admitted.runtime) !== expected.planToken || tokenFor(observed.runtime) !== observed.planToken) return undefined;
  return { ...expected, runtimePid: observed.runtime.pid, planToken: observed.planToken };
}
