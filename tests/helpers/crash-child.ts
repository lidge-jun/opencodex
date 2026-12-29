/**
 * A child process that dies the way a crash or a power cut does: at once, without any cleanup. The test bodies run in it with
 * "bun -e", so they load this file themselves.
 */
import { writeSync } from "node:fs";

const KILLED = "ocx-test-child-killed-itself";

export function killSelf(): never {
  writeSync(2, KILLED + "\n");
  process.kill(process.pid, "SIGKILL");
  for (;;) Bun.sleepSync(1_000);
}

/**
 * Whether the child got to its killSelf(). Windows has no signals: a killed process ends with an exit code there, like one that
 * failed for another reason. So the child announces it, and a child that failed before that point does not count.
 */
export function killedItself(child: { signalCode?: string | null; exitCode: number | null; stderr?: Uint8Array | null }): boolean {
  if (!child.stderr || !Buffer.from(child.stderr).toString().includes(KILLED)) return false;
  return process.platform === "win32" ? child.exitCode !== null && child.exitCode !== 0 : child.signalCode === "SIGKILL";
}

/** Call it first in the child. launchd is asked by user ID, so no temporary home hides the OpenCodex service of a Mac. */
export function prepareCrashChild(): void {
  if (process.platform !== "darwin") return;
  const probe = require("../../src/service-manager-probe") as typeof import("../../src/service-manager-probe");
  (require("bun:test") as typeof import("bun:test")).spyOn(probe, "inspectServiceManagerInstallation").mockImplementation(() => ({ kind: "absent" }));
}
