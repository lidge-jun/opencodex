import { describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import * as childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STOP_HISTORY_DEFERRED_EXIT_CODE, STOP_HISTORY_INCOMPLETE_EXIT_CODE } from "../../src/update/stop-contract.mjs";
import { probeProxyEndpoint, probeProxyLiveness } from "../../src/update/proxy-liveness-probe.mjs";
import { decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance } from "../../src/update/stop-decision.mjs";
import { DASHBOARD_STOP_ARG, dashboardStopFailureMessage, dashboardStopMarker, readDashboardProxyDown, readDashboardProxyRestored, readDashboardStopReason, takeDashboardStopToken } from "../../src/update/update-failure-guidance.mjs";
import { runGuiUpdateWorker, UPDATE_TIMEOUT_MS, updateJobPath, WINDOWS_SERVICE_REPAIR_TIMEOUT_MS } from "../../src/update/job";
import { WINDOWS_NPM_INSTALL_TIMEOUT_MS } from "../../src/update/npm-install.mjs";
import { WINDOWS_UPDATE_STOP_DEADLINE_MS } from "../../src/service/windows-stop-budget";
import { createTempHome } from "../helpers/temp-home";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";

describe("a failed pre-update stop with the proxy down (#9273)", () => {
  test("only a refused stop whose endpoint was proved dead gets the guidance", () => {
    const failed = decidePostStopUpdate({ status: 1, hasRuntimeState: false, liveness: "dead" });
    expect(stopFailedWithProxyDown(failed, "dead")).toBe(true);
    expect(stopFailedWithProxyDown(decidePostStopUpdate({ status: null, hasRuntimeState: false, liveness: "dead" }), "dead")).toBe(true);
    expect(stopFailedWithProxyDown(decidePostStopUpdate({ status: 0, hasRuntimeState: true, liveness: "dead" }), "dead")).toBe(true);
    expect(stopFailedWithProxyDown(failed, "live")).toBe(false);
    expect(stopFailedWithProxyDown(failed, "unknown")).toBe(false);
    expect(stopFailedWithProxyDown(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "dead", teardownOutstanding: true }), "dead")).toBe(false);
    expect(stopFailedWithProxyDown(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "unknown" }), "unknown")).toBe(false);
    expect(stopFailedWithProxyDown(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "dead" }), "dead")).toBe(false);
  });

  test("the guidance names the restart for how the proxy was run and the native restore", () => {
    expect(stoppedProxyGuidance({ hostname: "127.0.0.1", port: 10100, serviceInstalled: true })).toBe(
      "The proxy on 127.0.0.1:10100 is no longer answering, and Codex may still be routed to it. Run 'ocx service restart' to serve again, or 'ocx stop' to return Codex to its native setup; then check 'ocx status' and retry the update.");
    expect(stoppedProxyGuidance({ hostname: "127.0.0.1", port: 10100, serviceInstalled: false })).toContain("Run 'ocx start' to serve again");
  });

  test("settlement is read only from a matching, complete ocx-stop/1 report", () => {
    const settlement = { version: 1, ownership: "verified", manager: "settled", teardown: "certified", endpoint: "dead" };
    const report = { schema: "ocx-stop/1", ok: false, outcome: "failed", exitCode: 1, settlement };
    expect(readStopSettlement(JSON.stringify(report), 1)).toEqual(settlement);
    expect(readStopSettlement(JSON.stringify(report), 0)).toBeNull();
    expect(readStopSettlement(JSON.stringify({ ...report, schema: "ocx-stop/2" }), 1)).toBeNull();
    expect(readStopSettlement(JSON.stringify({ ...report, settlement: undefined }), 1)).toBeNull();
    expect(readStopSettlement(JSON.stringify({ ...report, ok: true }), 1)).toBeNull();
    expect(readStopSettlement(JSON.stringify({ ...report, settlement: { ...settlement, version: 2 } }), 1)).toBeNull();
    for (const field of [
      { teardown: "maybe" }, { manager: "idle" }, { endpoint: "gone" }, { ownership: "foreign" },
    ]) {
      expect(readStopSettlement(JSON.stringify({ ...report, settlement: { ...settlement, ...field } }), 1)).toBeNull();
    }
    expect(readStopSettlement("not json", 1)).toBeNull();
    expect(readStopSettlement(JSON.stringify(report), null)).toBeNull();
  });

  test("only a certified settled Windows service stop may restore automatically", () => {
    const settlement = { version: 1 as const, ownership: "verified" as const, manager: "settled" as const, teardown: "certified" as const, endpoint: "dead" as const };
    const failed = decidePostStopUpdate({ status: 1, hasRuntimeState: false, liveness: "dead" });
    expect(canRecoverServiceAfterStop(failed, "dead", settlement, true, false)).toBe(true);
    const runtimeState = decidePostStopUpdate({ status: 0, hasRuntimeState: true, liveness: "dead" });
    expect(canRecoverServiceAfterStop(runtimeState, "dead", settlement, true, false)).toBe(true);
    expect(canRecoverServiceAfterStop(failed, "unknown", settlement, true, false)).toBe(false);
    expect(canRecoverServiceAfterStop(failed, "live", settlement, true, false)).toBe(false);
    expect(canRecoverServiceAfterStop(failed, "dead", settlement, false, false)).toBe(false);
    expect(canRecoverServiceAfterStop(failed, "dead", settlement, true, true)).toBe(false);
    expect(canRecoverServiceAfterStop({ proceed: true, reason: "ok" }, "dead", settlement, true, false)).toBe(false);
    expect(canRecoverServiceAfterStop(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "dead" }), "dead", settlement, true, false)).toBe(false);
    expect(canRecoverServiceAfterStop(failed, "dead", null, true, false)).toBe(false);
    for (const changed of [
      { ownership: "unknown" }, { manager: "unsettled" }, { manager: "unknown" },
      { teardown: "outstanding" }, { teardown: "unknown" },
      { endpoint: "live" }, { endpoint: "foreign" }, { endpoint: "unknown" },
    ]) {
      expect(canRecoverServiceAfterStop(failed, "dead", { ...settlement, ...changed }, true, false)).toBe(false);
    }
    expect(canRecoverServiceAfterStop({ proceed: false, reason: "teardown-outstanding" }, "dead", settlement, true, false)).toBe(false);
  });
});

describe("Windows dashboard pre-update stop reporting", () => {
  const token = "a".repeat(32);
  const report = { schema: "ocx-stop/1", exitCode: 1, ok: false, outcome: "failed", serviceStopReason: "evidence-unreadable" };
  const failure = { status: 1, signal: null, stdout: JSON.stringify(report) };

  test("only the worker launcher consumes the private argument", () => {
    const argv = ["node", "launcher", "update", "--tag", "latest", "--update-worker-home", "same", "--update-worker-result"];
    const requested = [...argv, DASHBOARD_STOP_ARG + token];
    expect(takeDashboardStopToken([...requested], "linux")).toBeNull();
    expect(takeDashboardStopToken([...argv.slice(0, -1), DASHBOARD_STOP_ARG + token], "win32")).toBeNull();
    expect(takeDashboardStopToken([...argv, DASHBOARD_STOP_ARG + "invalid"], "win32")).toBeNull();
    expect(takeDashboardStopToken(requested, "win32")).toBe(token);
    expect(requested).toEqual(argv);
  });

  test("extracts only the four declared reasons from the failed stop", () => {
    for (const reason of ["access-denied", "evidence-unreadable", "unbound-wrapper", "unverified-budget"]) {
      const stdout = JSON.stringify({ ...report, serviceStopReason: reason, message: "private-message", detail: "private-detail" });
      const marker = dashboardStopMarker(token, { ...failure, stdout });
      expect(marker).not.toBeNull();
      expect(marker).not.toContain("private");
      expect(readDashboardStopReason(token, { ...failure, stdout: "launcher preamble\n" + marker + "\r\n" })).toBe(reason);
      const message = dashboardStopFailureMessage(reason);
      expect(message).toContain("before package replacement");
      expect(message?.includes("--deadline-ms")).toBe(reason === "unverified-budget");
      // A refused stop may already have ended the task or a wrapper; never promise it changed nothing.
      expect(message).not.toMatch(/nothing\s+(?:was\s+|has\s+been\s+)?(?:changed|replaced)/i);
    }
    expect(dashboardStopFailureMessage("private-message")).toBeNull();
    for (const extra of [{ schema: "other" }, { ok: true }, { outcome: "stopped" }, { exitCode: 0 },
      { serviceStopReason: "timeout" }, { serviceStopReason: ["access-denied"] }, { message: "x".repeat(8192) }]) {
      expect(dashboardStopMarker(token, { ...failure, stdout: JSON.stringify({ ...report, ...extra }) })).toBeNull();
    }
    expect(dashboardStopMarker(token, { ...failure, stdout: "vendor output\n" + failure.stdout })).toBeNull();
  });

  test("each Windows stop refusal carries its safe recovery step in the dashboard", () => {
    // The dashboard withholds the stop child's raw message, so the fixed job error must carry
    // the same reason-specific action the CLI documents instead of only "run ocx stop".
    expect(dashboardStopFailureMessage("access-denied")).toContain(
      "Run 'ocx stop' from an elevated terminal in the same Windows account.");
    expect(dashboardStopFailureMessage("unbound-wrapper")).toContain(
      "End the wscript.exe/cmd.exe wrapper running the service script for this installation, then run 'ocx stop' in the same Windows account.");
    expect(dashboardStopFailureMessage("evidence-unreadable")).toContain(
      "Check 'ocx service status' and the stop message, then run 'ocx stop' in the same Windows account.");
    expect(dashboardStopFailureMessage("unverified-budget")).toContain(
      "Run 'ocx stop --deadline-ms <ms>' with a longer total deadline from a terminal in the same Windows account.");
    const down = dashboardStopFailureMessage("access-denied", "service")!;
    expect(down).toContain("elevated terminal");
    expect(down).toContain("ocx service restart");
    expect(down.indexOf("elevated terminal")).toBeLessThan(down.indexOf("ocx service restart"));
  });

  test("a vendor line, another attempt, and abnormal exits keep the generic failure", () => {
    const marker = dashboardStopMarker(token, failure)!;
    for (const stdout of [failure.stdout, marker.replace(token, "b".repeat(32)), "vendor: " + marker,
      marker + "\nmore output", marker.replace("evidence-unreadable", "unknown")]) {
      expect(readDashboardStopReason(token, { ...failure, stdout })).toBeNull();
    }
    for (const exit of [{ status: 0 }, { status: 79 }, { status: 80 }, { status: 81 }, { status: 2 },
      { status: null, signal: "SIGTERM" }, { signal: "SIGTERM" }, { error: new Error("spawn failure") }]) {
      expect(dashboardStopMarker(token, { ...failure, ...exit })).toBeNull();
      expect(readDashboardStopReason(token, { ...failure, stdout: marker, ...exit })).toBeNull();
    }
    expect(readDashboardStopReason(null, { ...failure, stdout: marker })).toBeNull();
  });

  // #9273: the dashboard withholds launcher output, so a failed stop that left the proxy proven
  // down tells the worker on the same token-bound marker line, and the job error says so.
  test("the stop marker carries a proven proxy-down beside the reason, or alone as unclassified", () => {
    expect(dashboardStopMarker(token, failure, "service")).toBe(`ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-down=service`);
    const bare = { status: 1, signal: null, stdout: "not a stop report" };
    expect(dashboardStopMarker(token, bare, "direct")).toBe(`ocx-dashboard-pre-stop/1 ${token} unclassified proxy-down=direct`);
    expect(dashboardStopMarker(token, { status: 0, signal: null, stdout: "" }, "service")).toBe(`ocx-dashboard-pre-stop/1 ${token} unclassified proxy-down=service`);
    expect(dashboardStopMarker(token, bare)).toBeNull();
    expect(dashboardStopMarker(token, bare, "elsewhere" as never)).toBeNull();
    expect(dashboardStopMarker(null, failure, "service")).toBeNull();
    expect(dashboardStopMarker(token, bare, null, "service")).toBe(`ocx-dashboard-pre-stop/1 ${token} unclassified proxy-restored=service`);
    expect(dashboardStopMarker(token, failure, null, "service")).toBe(`ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-restored=service`);
    expect(dashboardStopMarker(token, failure, "service", "service")).toBe(`ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-down=service proxy-restored=service`);
  });

  test("the worker reads the reason and proxy-down only from the exact token-bound line", () => {
    const withDown = { ...failure, stdout: "launcher preamble\n" + dashboardStopMarker(token, failure, "service")! };
    expect(readDashboardStopReason(token, withDown)).toBe("evidence-unreadable");
    expect(readDashboardProxyDown(token, withDown)).toBe("service");
    const unclassified = { ...failure, stdout: `ocx-dashboard-pre-stop/1 ${token} unclassified proxy-down=direct` };
    expect(readDashboardStopReason(token, unclassified)).toBeNull();
    expect(readDashboardProxyDown(token, unclassified)).toBe("direct");
    expect(readDashboardProxyDown(token, { ...failure, stdout: dashboardStopMarker(token, failure)! })).toBeNull();
    const restored = { ...failure, stdout: "launcher preamble\n" + dashboardStopMarker(token, failure, null, "service")! };
    expect(readDashboardStopReason(token, restored)).toBe("evidence-unreadable");
    expect(readDashboardProxyRestored(token, restored)).toBe("service");
    expect(readDashboardProxyDown(token, restored)).toBeNull();
    for (const line of [
      `ocx-dashboard-pre-stop/1 ${token} unclassified`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-down=elsewhere`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-down=service extra`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable  proxy-down=service`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-down=service proxy-restored=service`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-restored=elsewhere`,
      `ocx-dashboard-pre-stop/1 ${token} evidence-unreadable proxy-restored=service extra`,
      `ocx-dashboard-pre-stop/1 ${"b".repeat(32)} unclassified proxy-down=service`,
    ]) {
      expect(readDashboardStopReason(token, { ...failure, stdout: line })).toBeNull();
      expect(readDashboardProxyDown(token, { ...failure, stdout: line })).toBeNull();
      expect(readDashboardProxyRestored(token, { ...failure, stdout: line })).toBeNull();
    }
  });

  test("the dashboard failure names the restart and the native restore when the proxy is down", () => {
    const down = (restart: string) => `The proxy is no longer answering, and Codex may still be routed to it. Run '${restart}' to serve again, or 'ocx stop' to return Codex to its native setup; then check 'ocx status' and retry the update.`;
    expect(dashboardStopFailureMessage("evidence-unreadable", "service")).toBe(`${dashboardStopFailureMessage("evidence-unreadable")} ${down("ocx service restart")}`);
    expect(dashboardStopFailureMessage(null, "direct")).toBe(`Update stopped before package replacement. ${down("ocx start")}`);
    expect(dashboardStopFailureMessage(null, null)).toBeNull();
    expect(dashboardStopFailureMessage("private-message", null)).toBeNull();
    expect(dashboardStopFailureMessage(null, null, "service")).toBe(
      "Update stopped before package replacement. The previous background service was restored and is healthy at the unchanged version; the package was not replaced. Run 'ocx update' again to install the update.");
    expect(dashboardStopFailureMessage("evidence-unreadable", null, "service")).toBe(
      "Update stopped before package replacement. OpenCodex could not read the Windows service or process state needed to verify the stop. The previous background service was restored and is healthy at the unchanged version; the package was not replaced. Run 'ocx update' again to install the update.");
    expect(dashboardStopFailureMessage("evidence-unreadable", "service", "service")).toContain("previous background service was restored");
    expect(dashboardStopFailureMessage("evidence-unreadable", "service", "service")).not.toContain("is no longer answering");
  });

  test("a dashboard job whose update stop left the proxy down shows the recovery", async () => {
    const temp = createTempHome("ocx-stop-proxy-down-");
    try {
      await runGuiUpdateWorker("stop-proxy-down", "latest", true, {
        checkForUpdateFn: () => ({
          currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest", installer: "pnpm",
          updateAvailable: true, canUpdate: true, command: "node /old/bin/ocx.mjs update --tag latest",
          releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
        }),
        resolvePnpmOwnerFn: () => ({ ok: true as const, owner: {
          commandPath: "/pnpm/owner/bin/pnpm", packagePath: "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex",
          globalDir: "/pnpm/owner/global", globalRoot: "/pnpm/owner/global/v11", globalBinDir: "/pnpm/owner/bin",
        } }),
        resolvePnpmActiveLauncherFn: () => "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs",
        integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
        serviceHomeAuthorityFn: () => ({ kind: "absent" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false,
          refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
        runCommandFn: () => ({ status: 1, signal: null, stopReason: null, proxyDown: "service" as const }),
      });
      const job = JSON.parse(readFileSync(updateJobPath(), "utf8"));
      expect(job).toMatchObject({ status: "failed", exitCode: 1, error: dashboardStopFailureMessage(null, "service") });
    } finally {
      temp.remove();
    }
  });

  test("a dashboard job keeps the unbound-wrapper recovery text through persisted job sanitization", async () => {
    const temp = createTempHome("ocx-stop-unbound-wrapper-");
    try {
      await runGuiUpdateWorker("stop-unbound-wrapper", "latest", true, {
        checkForUpdateFn: () => ({
          currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest", installer: "pnpm",
          updateAvailable: true, canUpdate: true, command: "node /old/bin/ocx.mjs update --tag latest",
          releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
        }),
        resolvePnpmOwnerFn: () => ({ ok: true as const, owner: {
          commandPath: "/pnpm/owner/bin/pnpm", packagePath: "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex",
          globalDir: "/pnpm/owner/global", globalRoot: "/pnpm/owner/global/v11", globalBinDir: "/pnpm/owner/bin",
        } }),
        resolvePnpmActiveLauncherFn: () => "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs",
        integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
        serviceHomeAuthorityFn: () => ({ kind: "absent" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false,
          refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
        runCommandFn: () => ({ status: 1, signal: null, stopReason: "unbound-wrapper" as const }),
      });
      const job = JSON.parse(readFileSync(updateJobPath(), "utf8"));
      expect(job).toMatchObject({ status: "failed", exitCode: 1, error: dashboardStopFailureMessage("unbound-wrapper") });
      expect(job.error).toContain("service script for this installation");
      expect(job.error).not.toContain("<withheld");
    } finally {
      temp.remove();
    }
  });

  test("a dashboard job whose update recovered the service reports the restored package-untouched outcome", async () => {
    const temp = createTempHome("ocx-stop-service-restored-");
    try {
      await runGuiUpdateWorker("stop-service-restored", "latest", true, {
        checkForUpdateFn: () => ({
          currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest", installer: "pnpm",
          updateAvailable: true, canUpdate: true, command: "node /old/bin/ocx.mjs update --tag latest",
          releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
        }),
        resolvePnpmOwnerFn: () => ({ ok: true as const, owner: {
          commandPath: "/pnpm/owner/bin/pnpm", packagePath: "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex",
          globalDir: "/pnpm/owner/global", globalRoot: "/pnpm/owner/global/v11", globalBinDir: "/pnpm/owner/bin",
        } }),
        resolvePnpmActiveLauncherFn: () => "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs",
        integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
        serviceHomeAuthorityFn: () => ({ kind: "absent" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false,
          refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
        runCommandFn: () => ({ status: 1, signal: null, stopReason: null, proxyRestored: "service" as const }),
      });
      const job = JSON.parse(readFileSync(updateJobPath(), "utf8"));
      expect(job).toMatchObject({ status: "failed", exitCode: 1, error: dashboardStopFailureMessage(null, null, "service") });
    } finally {
      temp.remove();
    }
  });

  test("the dashboard worker's limit covers the update's own steps in the order the launcher runs them", () => {
    // The launcher stops the proxy, installs (the supervisor then confirms the process tree), runs
    // one service repair and only then reads the updated status. A worker limit below that sum killed
    // a slow host's update after the proxy had stopped and before recovery ran. The repair has no
    // timeout of its own in the launcher, so it is counted at the worker's own repair cap.
    expect(read("src/update/npm-install.mjs")).toContain("const JOIN_MS = 10000;");
    expect(read("bin/ocx.mjs")).toContain("const UPDATED_STATUS_PROBE_MS = 60_000;");
    expect(UPDATE_TIMEOUT_MS).toBeGreaterThanOrEqual(
      WINDOWS_UPDATE_STOP_DEADLINE_MS + WINDOWS_NPM_INSTALL_TIMEOUT_MS + 10_000 + WINDOWS_SERVICE_REPAIR_TIMEOUT_MS + 60_000,
    );
    // Both Windows install entry points take their default from that one constant.
    const npmInstall = read("src/update/npm-install.mjs");
    expect(npmInstall.split("timeoutMs = WINDOWS_NPM_INSTALL_TIMEOUT_MS").length - 1).toBe(2);
    expect(npmInstall).not.toMatch(/timeoutMs = \d/);
  });

  test("a dashboard job the worker had to stop at its limit says the proxy may be down and how to recover", async () => {
    const temp = createTempHome("ocx-update-timed-out-");
    try {
      await runGuiUpdateWorker("update-timed-out", "latest", true, {
        checkForUpdateFn: () => ({
          currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest", installer: "pnpm",
          updateAvailable: true, canUpdate: true, command: "node /old/bin/ocx.mjs update --tag latest",
          releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
        }),
        resolvePnpmOwnerFn: () => ({ ok: true as const, owner: {
          commandPath: "/pnpm/owner/bin/pnpm", packagePath: "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex",
          globalDir: "/pnpm/owner/global", globalRoot: "/pnpm/owner/global/v11", globalBinDir: "/pnpm/owner/bin",
        } }),
        resolvePnpmActiveLauncherFn: () => "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs",
        integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
        serviceHomeAuthorityFn: () => ({ kind: "absent" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false,
          refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
        // A killed spawn: no exit status, no token-bound stop line, only the timeout.
        runCommandFn: () => ({ status: null, signal: "SIGTERM" as const, timedOut: true }),
      });
      const job = JSON.parse(readFileSync(updateJobPath(), "utf8"));
      expect(job.status).toBe("failed");
      expect(job.error).toBe(
        `The update did not finish within the dashboard's ${UPDATE_TIMEOUT_MS / 1000} s limit and was stopped before it could finish or recover. `
        + "If it had already stopped the proxy, it did not start it again, and Codex may still be routed to it. "
        + "Run 'ocx status'; if the proxy is not answering, run 'ocx service restart' (or 'ocx start' without a background service) to serve again, "
        + "or 'ocx stop' to return Codex to its native setup. Then run 'ocx update' in a terminal to see each step.",
      );
    } finally {
      temp.remove();
    }
  });
});

const repoRoot = resolveRepoRoot();
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

/**
 * #3008: `ocx update` aborted after a stop that had already succeeded.
 *
 * `handleStop` sets a failure code AFTER history restoration — that is, after the proxy
 * and service are already down — so a failed Codex-history cleanup was indistinguishable
 * from a proxy that refused to die. The update aborted with the service stopped, no
 * listener, and the old package still installed.
 *
 * The distinguishing signal has to survive `spawnSync`, so it is an exit code rather than
 * a type. These assertions pin the contract at both ends of that process boundary, and the
 * decision table each end implements.
 */
describe("stop failure classification (#3008)", () => {
  test("the history-only code is outside every code this CLI already uses", () => {
    // Picking an occupied code would make a history-only stop indistinguishable from
    // whatever else emits it, and `bin/ocx.mjs` mirrors the child's status faithfully
    // enough to propagate the confusion.
    expect(STOP_HISTORY_INCOMPLETE_EXIT_CODE).toBe(79);
    // sysexits.h occupies 64-78; 128+signal starts at 129.
    expect(STOP_HISTORY_INCOMPLETE_EXIT_CODE).toBeGreaterThan(78);
    expect(STOP_HISTORY_INCOMPLETE_EXIT_CODE).toBeLessThan(128);

    const cliCodes = [...read("src/cli/index.ts").matchAll(/process\.exit(?:Code)?\s*(?:=|\()\s*(\d+)/g)]
      .map(match => Number(match[1]));
    const dispatchCodes = ["src/cli/dispatch.ts", "src/cli/sync-command.ts"].flatMap(path => [...read(path).matchAll(/return (\d+);/g)])
      .map(match => Number(match[1]));
    expect(cliCodes).not.toContain(STOP_HISTORY_INCOMPLETE_EXIT_CODE);
    expect(dispatchCodes).not.toContain(STOP_HISTORY_INCOMPLETE_EXIT_CODE);

    // #4718 adds a second code, and it has to be distinct from the first as well as from
    // everything else. Reusing 79 would tell a caller "teardown ran, only history metadata
    // is outstanding" about a stop that restored nothing, and that caller discharges the
    // receipt on the strength of it.
    expect(STOP_HISTORY_DEFERRED_EXIT_CODE).toBe(80);
    expect(STOP_HISTORY_DEFERRED_EXIT_CODE).not.toBe(STOP_HISTORY_INCOMPLETE_EXIT_CODE);
    expect(STOP_HISTORY_DEFERRED_EXIT_CODE).toBeGreaterThan(78);
    expect(STOP_HISTORY_DEFERRED_EXIT_CODE).toBeLessThan(128);
    expect(cliCodes).not.toContain(STOP_HISTORY_DEFERRED_EXIT_CODE);
    expect(dispatchCodes).not.toContain(STOP_HISTORY_DEFERRED_EXIT_CODE);
  });

  test("the shared contract is plain ESM so the Node launcher can import it", () => {
    // A .ts module would be unusable from bin/ocx.mjs, and inlining the number in two
    // places is how the two ends drift.
    const contract = read("src/update/stop-contract.mjs");
    expect(contract).toContain("export const STOP_HISTORY_INCOMPLETE_EXIT_CODE");
    expect(contract).toContain("export const STOP_HISTORY_DEFERRED_EXIT_CODE");
    expect(read("bin/ocx.mjs")).toContain("stop-contract.mjs");
    expect(read("src/update/index.ts")).toContain("stop-contract.mjs");
  });

  test("the liveness probe sees a surviving proxy, and fails open when nothing is there", async () => {
    // Behavioural, not textual: absent PID and runtime files are weak evidence, so the
    // updaters ask the endpoint. The listener runs in a SEPARATE process because the probe
    // uses spawnSync - an in-process server could never answer while the parent's event
    // loop is blocked, which is also why the probe speaks node:http rather than fetch.
    const listener = spawn(process.execPath, ["-e", [
      "const http = require('node:http');",
      "const server = http.createServer((req, res) => {",
      "  if (req.url !== '/healthz') { res.writeHead(404); res.end(); return; }",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ service: 'opencodex', pid: process.pid, version: 'test' }));",
      "});",
      "server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });

    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });

    try {
      expect(probeProxyLiveness(port)).toBe("live");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }

    // A refused connection is the one error that proves nothing is listening.
    expect(probeProxyLiveness(port)).toBe("dead");
    // Nothing to ask is not ambiguity.
    expect(probeProxyLiveness(0)).toBe("dead");
    expect(probeProxyLiveness(Number.NaN)).toBe("dead");
  });

  test("identity decides live, and an unexpected status is unknown", async () => {
    // Mirrors isOpencodexHealthz: a foreign server exposing /healthz is not our proxy, a
    // pre-identity build of ours is, and any status other than 200 says the endpoint is
    // answering without telling us what it is - which is not evidence of absence.
    const cases: Array<[string, string, "live" | "dead" | "unknown"]> = [
      ["canonical", "{ service: 'opencodex', pid: 1 }", "live"],
      ["legacy pre-identity", "{ status: 'ok', version: '2.0.0', uptime: 12 }", "live"],
      ["foreign", "{ service: 'other', status: 'ok' }", "dead"],
      ["foreign lookalike", "{ status: 'ok' }", "dead"],
    ];
    for (const [name, body, expected] of cases) {
      const listener = spawn(process.execPath, ["-e", [
        "const http = require('node:http');",
        "const server = http.createServer((req, res) => {",
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        `  res.end(JSON.stringify(${body}));`,
        "});",
        "server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));",
      ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${name} listener did not report a port`)), 10_000);
        listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
        listener.once("error", error => { clearTimeout(timer); reject(error); });
      });
      try {
        expect(probeProxyLiveness(port)).toBe(expected);
        expect(probeProxyEndpoint(port)).toBe(expected === "dead" ? "foreign" : expected);
      } finally {
        listener.kill();
        await new Promise<void>(resolve => listener.once("exit", () => resolve()));
      }
    }
  });

  test("a non-200 from our own endpoint is unknown, never dead", async () => {
    const listener = spawn(process.execPath, ["-e", [
      "const http = require('node:http');",
      "const server = http.createServer((req, res) => {",
      "  res.writeHead(500, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ service: 'opencodex' }));",
      "});",
      "server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });
    try {
      expect(probeProxyLiveness(port)).toBe("unknown");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }
  });

  test("the shared probe normalizes wildcard and bracketed IPv6 hosts", async () => {
    // Normalization lives in the probe, not at each call site: doing it per-lane fixed
    // the npm launcher and left the TypeScript updater passing a bracketed literal
    // straight to node:http, which answers nothing - read as "unknown", which aborts a
    // healthy update and leaves the service down. That is the original failure shape.
    const listener = spawn(process.execPath, ["-e", [
      "const http = require('node:http');",
      "const server = http.createServer((req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ service: 'opencodex', pid: process.pid }));",
      "});",
      "server.listen(0, () => process.stdout.write(String(server.address().port)));",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });

    try {
      // A wildcard bind cannot be dialled as a wildcard; it answers on loopback.
      expect(probeProxyLiveness(port, "0.0.0.0")).toBe("live");
      expect(probeProxyLiveness(port, "*")).toBe("live");
      // A URL-spelled literal is unwrapped rather than handed to the socket layer.
      expect(probeProxyLiveness(port, "[127.0.0.1]")).toBe("live");
      // Empty falls back to loopback rather than dialling "".
      expect(probeProxyLiveness(port, "")).toBe("live");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }
  });

  test("an unreachable or silent endpoint is unknown, not dead", async () => {
    // Fail-open was the wrong default: a listener that accepts connections but withholds
    // /healthz, or a probe that times out, is exactly the state where replacing package
    // files is most dangerous. "We could not tell" is not evidence the proxy is gone.
    const listener = spawn(process.execPath, ["-e", [
      "const net = require('node:net');",
      // Accepts the connection and never answers, so the request times out.
      "const server = net.createServer(() => {});",
      "server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });

    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });

    try {
      expect(probeProxyLiveness(port, "127.0.0.1", 400)).toBe("unknown");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }
  });

  test.each([false, true])("a silent dial uses a real bind fallback (port held=%s)", held => {
    // Inject only the HTTP timeout to avoid depending on platform-specific accepted-socket
    // port reuse. The child reserves its own port,
    // then runs the unchanged production script against real released/held listeners.
    const realSpawn = childProcess.spawnSync;
    let events: Array<{ event: string; host?: string; port?: number; exclusive?: boolean }> = [];
    const run = spyOn(childProcess, "spawnSync").mockImplementation(((file: string, args: readonly string[], options: childProcess.SpawnSyncOptionsWithStringEncoding) => {
      const bootstrap = [
        "const net = require('node:net'), http = require('node:http');",
        "const { EventEmitter } = require('node:events');",
        "const emit = data => process.stderr.write(JSON.stringify(data) + '\\n');",
        "const reservation = net.createServer();",
        "reservation.listen(0, '127.0.0.1', () => {",
        "  const port = reservation.address().port; process.argv[2] = String(port);",
        "  const start = () => {",
        "    const createServer = net.createServer;",
        "    net.createServer = (...args) => {",
        "      const server = createServer(...args), listen = server.listen;",
        "      server.listen = function(options, callback) {",
        "        emit({ event: 'bind', ...options });",
        "        return listen.call(this, options, callback);",
        "      };",
        "      server.once('listening', () => emit({ event: 'bound' }));",
        "      server.once('error', () => { emit({ event: 'bind-error' }); reservation.close(); });",
        "      return server;",
        "    };",
        "    http.get = options => {",
        "      emit({ event: 'dial', host: options.host, port: options.port });",
        "      const request = new EventEmitter(); request.destroy = () => {};",
        "      queueMicrotask(() => { emit({ event: 'timeout' }); request.emit('timeout'); });",
        "      return request;",
        "    };",
        `    eval(${JSON.stringify(args[1])});`,
        "  };",
        held ? "  start();" : "  reservation.close(start);",
        "});",
      ].join("\n");
      const result = realSpawn(file, [args[0]!, bootstrap, ...args.slice(2)], options);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      events = String(result.stderr).trim().split("\n").map(line => JSON.parse(line));
      return result;
    }) as typeof childProcess.spawnSync);
    try {
      expect(probeProxyLiveness(12345, "127.0.0.1", 400)).toBe(held ? "unknown" : "dead");
      expect(run).toHaveBeenCalledTimes(1);
      expect(events.map(item => item.event)).toEqual(["dial", "timeout", "bind", held ? "bind-error" : "bound"]);
      expect(events[0]!.port).toBeGreaterThan(0);
      expect(events[0]!.host).toBe("127.0.0.1");
      expect(events[2]).toEqual({ event: "bind", host: "127.0.0.1", port: events[0]!.port, exclusive: true });
    } finally {
      run.mockRestore();
    }
  });

  test("a hostname never gets the bind fallback, because the dial and the bind may resolve differently", async () => {
    // Keep a real connection silent, but address it by name: timeout must stay unknown
    // without attempting a bind, regardless of whether the accepted socket permits reuse.
    // A name can resolve differently for dial and bind. The fixture listens
    // dual-stack (`::`, falling back to `0.0.0.0` where IPv6 is unavailable) so the dial
    // is silent whichever address `localhost` resolves to first, instead of being refused
    // on `::1` and returning `dead` before the hostname rule is reached.
    const listener = spawn(process.execPath, ["-e", [
      "const net = require('node:net');",
      "const server = net.createServer(socket => { server.close(); socket.on('error', () => {}); });",
      "const report = () => process.stdout.write(String(server.address().port));",
      "server.once('error', () => { server.removeAllListeners('error'); server.listen(0, '0.0.0.0', report); });",
      "server.listen({ port: 0, host: '::', ipv6Only: false }, report);",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });
    try {
      expect(probeProxyLiveness(port, "localhost", 400)).toBe("unknown");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }
  });

  test("a reset dial to a held local port stays unknown", async () => {
    const listener = spawn(process.execPath, ["-e", [
      "const net = require('node:net');",
      "const server = net.createServer(socket => socket.destroy());",
      "server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port)));",
    ].join("\n")], { stdio: ["ignore", "pipe", "ignore"] });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listener did not report a port")), 10_000);
      listener.stdout.once("data", chunk => { clearTimeout(timer); resolve(Number(String(chunk))); });
      listener.once("error", error => { clearTimeout(timer); reject(error); });
    });
    try {
      expect(probeProxyLiveness(port, "127.0.0.1", 400)).toBe("unknown");
    } finally {
      listener.kill();
      await new Promise<void>(resolve => listener.once("exit", () => resolve()));
    }
  });

  test("the shared decision covers the whole post-stop matrix", () => {
    // This is THE predicate both updaters call, not a copy of it: src/update/index.ts and
    // bin/ocx.mjs each import decidePostStopUpdate. Testing a local reimplementation would
    // stay green while either lane drifted, which is how #3008 shipped fixed on one side.
    const dead = { hasRuntimeState: false, liveness: "dead" } as const;

    // Proceed: a clean stop, or the history-only code with everything else quiet.
    expect(decidePostStopUpdate({ status: 0, ...dead })).toEqual({ proceed: true, reason: "ok" });
    expect(decidePostStopUpdate({ status: STOP_HISTORY_INCOMPLETE_EXIT_CODE, ...dead }))
      .toEqual({ proceed: true, reason: "history-only" });

    // Abort: a stop that did not finish. A signal kill carries no evidence that it did.
    for (const status of [1, 2, 4, 64, 130, null]) {
      expect(decidePostStopUpdate({ status, ...dead }))
        .toEqual({ proceed: false, reason: "stop-failed" });
    }

    // Abort: records survived the stop, even on a clean exit.
    expect(decidePostStopUpdate({ status: 0, hasRuntimeState: true, liveness: "dead" }))
      .toEqual({ proceed: false, reason: "runtime-state" });

    // Abort: something still answers as our proxy, or the probe could not tell. Absence of
    // proof is not proof of absence when the cost is a server running mixed modules.
    expect(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "live" }))
      .toEqual({ proceed: false, reason: "proxy-live" });
    expect(decidePostStopUpdate({ status: 0, hasRuntimeState: false, liveness: "unknown" }))
      .toEqual({ proceed: false, reason: "proxy-unknown" });
    // The history-only code does not buy past a live or unclear proxy either.
    expect(decidePostStopUpdate({ status: STOP_HISTORY_INCOMPLETE_EXIT_CODE, hasRuntimeState: false, liveness: "unknown" }))
      .toEqual({ proceed: false, reason: "proxy-unknown" });
  });

  /**
   * #4718: the same abort, from the opposite direction.
   *
   * A paginated Codex history store makes the shared teardown refuse before it changes
   * anything, so `ocx stop` restores nothing and keeps its receipt. Under #3008 that came
   * out as exit 1 and a surviving obligation, which reads identically to a proxy that
   * refused to die — so the update aborted with the service already stopped and the old
   * package still installed, exactly the shape #3008 was opened about.
   *
   * The receipt genuinely IS outstanding here, so the fix cannot be "ignore the receipt".
   * It is the child saying which obligations it deliberately kept, and that claim only
   * buys past the teardown gate — never past runtime records or a proxy that might live.
   */
  test("a history-deferred stop proceeds past its own receipt and nothing else", () => {
    const dead = { hasRuntimeState: false, liveness: "dead" } as const;

    // The reported case: receipt outstanding because the stop chose to keep it.
    expect(decidePostStopUpdate({ status: STOP_HISTORY_DEFERRED_EXIT_CODE, teardownOutstanding: true, ...dead }))
      .toEqual({ proceed: true, reason: "history-deferred" });
    // And with no receipt at all, which is the same decision for the same reason.
    expect(decidePostStopUpdate({ status: STOP_HISTORY_DEFERRED_EXIT_CODE, ...dead }))
      .toEqual({ proceed: true, reason: "history-deferred" });

    // It is a distinct reason, not a second spelling of history-only: the two mean
    // different things about whether the obligation was discharged.
    expect(decidePostStopUpdate({ status: STOP_HISTORY_INCOMPLETE_EXIT_CODE, teardownOutstanding: true, ...dead }))
      .toEqual({ proceed: false, reason: "teardown-outstanding" });

    // Every other gate still stands. Replacing package files under a server that may be
    // live is the danger this function exists to prevent, and a history refusal is
    // evidence about history — it says nothing about whether the proxy is gone.
    expect(decidePostStopUpdate({ status: STOP_HISTORY_DEFERRED_EXIT_CODE, hasRuntimeState: true, liveness: "dead" }))
      .toEqual({ proceed: false, reason: "runtime-state" });
    expect(decidePostStopUpdate({ status: STOP_HISTORY_DEFERRED_EXIT_CODE, hasRuntimeState: false, liveness: "live" }))
      .toEqual({ proceed: false, reason: "proxy-live" });
    expect(decidePostStopUpdate({ status: STOP_HISTORY_DEFERRED_EXIT_CODE, hasRuntimeState: false, liveness: "unknown" }))
      .toEqual({ proceed: false, reason: "proxy-unknown" });

    // And no neighbouring status inherits the exemption.
    // 81 is the update handover code (#7423), pinned in update-teardown-handover.test.ts.
    for (const status of [1, 2, 4, 64, 78, 82, 130, null]) {
      expect(decidePostStopUpdate({ status, teardownOutstanding: true, ...dead }))
        .toEqual({ proceed: false, reason: "stop-failed" });
    }
  });

  test("both updater lanes report the deferred teardown as its own outcome", () => {
    // The reported #4718 path is the npm launcher. A lane that proceeded without saying
    // the teardown is still owed would leave the operator believing the restore happened.
    for (const lane of ["src/update/index.ts", "bin/ocx.mjs"]) {
      const source = read(lane);
      expect(source).toContain('decision.reason === "history-deferred"');
      // Not folded into the manifest warning: that one says history metadata is
      // incomplete, which implies config and catalog already came back.
      expect(source).toMatch(/restored nothing/);
    }
  });

  test("both updater lanes call the shared decision", () => {
    // The reported path is a dashboard npm update through the plain-Node launcher. Fixing
    // only the Bun updater would leave that lane broken while every focused test went
    // green, which is exactly how #3008 reached a release.
    for (const lane of ["src/update/index.ts", "bin/ocx.mjs"]) {
      const source = read(lane);
      expect(source).toContain("decidePostStopUpdate({");
      // And neither lane keeps a private copy of the rule it was supposed to delegate.
      expect(source).not.toMatch(/status !== 0 && !historyOnlyStop/);
    }
  });

  test("handleStop emits the code only for a history-only failure and still returns", () => {
    const cli = read("src/cli/index.ts");
    // Ordinary failure wins: it is the stronger signal.
    expect(cli).toMatch(/if \(stopFailed\) process\.exitCode = 1;\s*\n\s*else if \(historyOnlyFailure\) process\.exitCode = STOP_HISTORY_INCOMPLETE_EXIT_CODE;/);
    // The code is set rather than exited inline so the dispatcher still receives the
    // return value and decides what happens next. The deferred code (#4718) sits between
    // them and obeys the same rule, so the function still ends by returning. The return
    // is a structured outcome since the stop summary landed: ok preserves the old
    // boolean exactly, and the summary derives from the same signals.
    expect(cli).toMatch(/process\.exitCode = STOP_HISTORY_INCOMPLETE_EXIT_CODE;[\s\S]*?\n\s*return \{ ok: !stopFailed, summary \};\n\}/);
    // The deferred code never outranks an ordinary failure, and it is only reachable when
    // this run can still prove the obligations left behind are the ones it chose to keep.
    expect(cli).toMatch(/else if \(historyDeferredNonces\) \{/);
    expect(cli).toMatch(/pendingTeardownsAreExactly\(historyDeferredNonces\)\s*\n?\s*\? STOP_HISTORY_DEFERRED_EXIT_CODE\s*\n?\s*: 1;/);
    // Config and catalog failures are real teardown failures: a client reads those. The
    // classification lives in the restore helper handleStop calls.
    expect(cli).toContain("restoreSharedClientStateAfterStop(");
    expect(read("src/cli/stop-restore.ts")).toMatch(/artifacts\.config\.state === "failed" \|\| artifacts\.catalog\.state === "failed"/);
  });
});
