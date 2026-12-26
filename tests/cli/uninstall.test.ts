import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  setUninstallServiceHooksForTests,
  uninstallServiceDetailed,
  uninstallServiceIfInstalled,
} from "../../src/service";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/repo-root";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeOwnedConfigAfterDesktopCleanup, type UninstallClientStateDeps } from "../../src/cli/uninstall-client-state";
import { cleanupOwnedIntegrationsBeforeUninstall } from "../../src/cli/uninstall-integrations";
import { connectColabClient, disconnectRecordedColabClients } from "../../src/colab/client-connect";
import { assertClientLifecycleHeld, withClientLifecycle, withClientLifecycleSync, type ClientLifecycleHeld } from "../../src/client/lifecycle-lock";
import { captureUninstallEndpointProof, type UninstallObservation } from "../../src/cli/uninstall-plan";
import type { DesktopDisconnectReceipt } from "../../src/claude/desktop-remote-store";
import type { ExportModel } from "../../src/clients/config-export";
import { GATEWAY_CLIENTS, connectGatewayClient } from "../../src/integrations/gateway-clients";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { initializeConfigOwnership, removeOwnedConfigState, type ConfigRemovalResult } from "../../src/lib/config-ownership";
import { setUninstallElevationProbeForTests } from "../../src/lib/config-ownership-removal";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { applyIntegration, disableIntegrationCoordinated } from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";
import { stopUninstallProxy } from "../../src/cli/uninstall-stop";

const root = pathToFileURL(repoRoot() + "/");

async function readText(path: string): Promise<string> {
  return await Bun.file(new URL(path, root)).text();
}

describe("full uninstall command", () => {
  afterEach(() => setUninstallServiceHooksForTests(null));

  test("CLI exposes a one-shot local state cleanup command", async () => {
    const dispatch = await readText("src/cli/dispatch.ts");

    expect(dispatch).toContain("uninstall: async");
    const cli = await readText("src/cli/index.ts");
    expect(cli).toContain("async function handleUninstall()");
    expect(cli).toContain("uninstallServiceIfInstalled");
    expect(cli).toContain("uninstallCodexShim");
    expect(cli).toContain("restoreNativeCodex");
    expect(cli).toContain("await removeOwnedConfigAfterDesktopCleanup(observed)");
    expect(cli).not.toContain("removeOwnedConfigState(getConfigDir())");
    expect(cli).not.toContain("rmSync(getConfigDir()");
  });

  test("an elevated-run refusal exits before the first teardown step", async () => {
    const cli = await readText("src/cli/index.ts");
    const body = cli.slice(cli.indexOf("async function handleUninstall()"));
    const refusal = body.indexOf("const privilegeRefusal = uninstallPrivilegeRefusal(getConfigDir());");
    const exit = body.indexOf("if (privilegeRefusal) { console.error(`❌ ${privilegeRefusal}`); process.exit(1); }");
    expect(refusal).toBeGreaterThan(0);
    expect(exit).toBeGreaterThan(refusal);
    // Nothing before the check: every step that stops, removes or rewrites anything comes after the exit.
    expect(body.slice(0, refusal).split("\n").filter(line => line.trim() && !line.trim().startsWith("//"))).toEqual(["async function handleUninstall() {"]);
    for (const step of ["await runStep(", "stopServiceForUninstall", "uninstallServiceDetailed", "restoreNativeCodexAsync", "revertSystemEnv", "uninstallCodexShimAsync", "removeOwnedConfigAfterDesktopCleanup"]) {
      expect(body.indexOf(step)).toBeGreaterThan(exit);
    }
  });

  test("CLI exposes explicit legacy history recovery command", async () => {
    const dispatch = await readText("src/cli/dispatch.ts");
    const cli = await readText("src/cli/index.ts");

    expect(dispatch).toContain('"recover-history": async');
    expect(cli).toContain("ocx recover-history --legacy-openai");
    expect(cli).toContain("async function handleRecoverHistory()");
    // The command still performs legacy recovery, but through the serialized
    // history job rather than by calling the writer inline — the operation name
    // is what keeps it distinct from a generic restore, which must not touch the
    // backup manifest this one deliberately leaves alone.
    expect(cli).toContain("recover-legacy-openai");
    expect(cli).toContain("runCodexHistoryJob");
  });

  test("service cleanup has a quiet best-effort helper", async () => {
    const service = await readText("src/service/orchestration.ts");

    expect(service).toContain("export function uninstallServiceIfInstalled()");
    expect(service).toContain("uninstallLaunchd");
    expect(service).toContain("uninstallWindows");
    expect(service).toContain("uninstallSystemd");
  });

  test("native service removal failure propagates without deleting install state", () => {
    const calls: string[] = [];
    let stateRemovals = 0;
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "present" }),
      uninstallWindowsTask: () => { calls.push("scheduler"); },
      nativeStatus: () => "started",
      nativeOwnership: () => "owned",
      uninstallNative: () => {
        calls.push("native");
        throw new Error("native removal failed");
      },
      removeInstallState: () => { stateRemovals++; },
    });

    expect(() => uninstallServiceIfInstalled()).toThrow("native removal failed");
    expect(calls).toEqual(["scheduler", "native"]);
    expect(stateRemovals).toBe(0);
  });

  test("a foreign WinSW registration is left alone and an unreadable one refuses removal", () => {
    const calls: string[] = [];
    let stateRemovals = 0;
    const hooks = (ownership: "owned" | "foreign" | "unknown") => ({
      platform: "win32" as const,
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "absent" }) as never,
      uninstallWindowsTask: () => { calls.push("scheduler"); },
      nativeStatus: () => "started" as const,
      nativeOwnership: () => ownership,
      uninstallNative: () => { calls.push("native"); },
      removeInstallState: () => { stateRemovals++; },
    });

    // `sc stop/delete opencodex-proxy-native` names a fixed ID, so a registration under it
    // is not proof it is this home's. Another installation's WinSW service must survive.
    setUninstallServiceHooksForTests(hooks("foreign"));
    expect(uninstallServiceDetailed()).toBe("absent");
    expect(calls).toEqual([]);
    expect(stateRemovals).toBe(0);

    // Unreadable ownership is not absence: refuse and keep install state for a retry.
    setUninstallServiceHooksForTests(hooks("unknown"));
    expect(() => uninstallServiceDetailed()).toThrow("could not be verified");
    expect(calls).toEqual([]);
    expect(stateRemovals).toBe(0);

    setUninstallServiceHooksForTests(hooks("owned"));
    expect(uninstallServiceDetailed()).toBe("removed");
    expect(calls).toEqual(["native"]);
    expect(stateRemovals).toBe(1);
  });

  test("an unreadable WinSW ownership removes nothing, scheduler task included", () => {
    // #7771 round 9: the scheduler task was deleted before the ownership probe ran, so an
    // `sc qc` that could not be read left a half-removed install: task gone, native
    // registration still there, no retry that can put the task back. Every probe now runs
    // before the first destructive step.
    const calls: string[] = [];
    let stateRemovals = 0;
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "present" }),
      uninstallWindowsTask: () => { calls.push("uninstall:task"); },
      nativeStatus: () => "stopped",
      nativeOwnership: () => "unknown",
      uninstallNative: () => { calls.push("uninstall:native"); },
      removeInstallState: () => { stateRemovals++; },
    });
    expect(() => uninstallServiceDetailed()).toThrow("could not be verified");
    expect(calls).toEqual([]);
    expect(stateRemovals).toBe(0);

    // An unreadable native status is the same refusal, and it also precedes the task delete.
    calls.length = 0;
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "present" }),
      uninstallWindowsTask: () => { calls.push("uninstall:task"); },
      nativeStatus: () => "unknown",
      nativeOwnership: () => "owned",
      uninstallNative: () => { calls.push("uninstall:native"); },
      removeInstallState: () => {},
    });
    expect(() => uninstallServiceDetailed()).toThrow("could not be verified");
    expect(calls).toEqual([]);

    // Both probes answer: the task and the owned service are removed.
    calls.length = 0;
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "present" }),
      uninstallWindowsTask: () => { calls.push("uninstall:task"); },
      nativeStatus: () => "started",
      nativeOwnership: () => "owned",
      uninstallNative: () => { calls.push("uninstall:native"); },
      removeInstallState: () => { calls.push("state"); },
    });
    expect(uninstallServiceDetailed()).toBe("removed");
    expect(calls).toEqual(["uninstall:task", "uninstall:native", "state"]);
  });

  test("scheduler removal failure propagates without deleting install state", () => {
    let stateRemovals = 0;
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "present" }),
      uninstallWindowsTask: () => { throw new Error("scheduler removal failed"); },
      nativeStatus: () => "nonexistent",
      uninstallNative: () => {},
      removeInstallState: () => { stateRemovals++; },
    });

    expect(() => uninstallServiceIfInstalled()).toThrow("scheduler removal failed");
    expect(stateRemovals).toBe(0);
  });

  test("full uninstall kills the tracked proxy before deleting service assets", async () => {
    const cli = await readText("src/cli/index.ts");
    const uninstallBody = cli.slice(cli.indexOf("async function handleUninstall()"), cli.indexOf("type HealthCheck"));

    expect(uninstallBody).toContain('runStep("service stopped"');
    expect(uninstallBody).toContain('runStep("proxy stopped"');
    expect(uninstallBody).toContain('runStep("service removed"');
    // #7771 round 7: the stop itself lives in `uninstall-stop`, which the step calls.
    expect(uninstallBody).toContain("await stopUninstallProxy({");
    // The removal runs through the gate that keeps a Part A failure from deleting the
    // registration; the gate's rule is exercised in the removal test below.
    expect(uninstallBody).toContain("uninstallServiceRemoval(observed, uninstallServiceDetailed)");
    expect(uninstallBody.indexOf('runStep("service stopped"')).toBeLessThan(uninstallBody.indexOf('runStep("proxy stopped"'));
    expect(uninstallBody.indexOf('runStep("proxy stopped"')).toBeLessThan(uninstallBody.indexOf('runStep("service removed"'));
    expect(uninstallBody.indexOf("await stopUninstallProxy({")).toBeLessThan(uninstallBody.indexOf("uninstallServiceRemoval(observed, uninstallServiceDetailed)"));
  });

  test("Windows uninstall leaves the port wait to Part B instead of stopProxy's legacy 15 s", async () => {
    const cli = await readText("src/cli/index.ts");
    const uninstallBody = cli.slice(cli.indexOf("async function handleUninstall()"), cli.indexOf("type HealthCheck"));
    // #7771: after a stopped Part A on Windows the respawn-window step IS Part B, which
    // owns the port wait; running stopProxy's 15 s waitForStoppedPort on top of it spends
    // the stop budget twice. Both tracked and orphan stops pass the port-wait predicate
    // itself (not `windowsPartBDue`, which additionally gates the legacy re-poll): the
    // uninstall step must keep asking the question it means, so a later change to the
    // snapshotless rule cannot silently bring the 15 s wait back.
    expect(uninstallBody).toContain("portWaitOwned: windowsPartBOwnsPortWait,");
    const stopHelper = await readText("src/cli/uninstall-stop.ts");
    // The helper asks the port-wait question itself rather than re-deciding it.
    expect(stopHelper).toContain("skipPortWait: io.portWaitOwned(),");
    expect(stopHelper).not.toContain("windowsPartBDue");
    const checked = await readText("src/cli/stop-windows-checked.ts");
    // The predicate is about the port wait only; the legacy re-poll key stays snapshotless.
    const portWait = checked.slice(checked.indexOf("export function windowsPartBOwnsPortWait"));
    expect(portWait).toContain('return windows() && state.result?.outcome === "stopped";');
    const partBDue = checked.slice(checked.indexOf("export function windowsPartBDue"), checked.indexOf("export function windowsPartBOwnsPortWait"));
    expect(partBDue).toContain("state.snapshotless");
  });

  test("restore forwards the explicit provider-table removal flag and warns before mutation", async () => {
    const dispatch = await readText("src/cli/dispatch.ts");
    const restoreStart = dispatch.indexOf("restore: async deps => {");
    const restoreBody = dispatch.slice(restoreStart, dispatch.indexOf('"recover-history": async', restoreStart));

    expect(restoreBody).toContain('takeFlag(restoreArgs, "--remove-codex-provider-table")');
    expect(restoreBody).toContain("conversations already tagged opencodex will stop opening");
    expect(restoreBody).toContain("restoreNativeCodexAsync({ revalidateDesiredState: true, removeProviderTable })");
  });
});
describe("uninstall gates shared teardown on a proven service stop", () => {
  test("the authorization rule, exercised for every failure permutation", async () => {
    const { sharedTeardownAuthorized } = await import("../../src/cli/uninstall-plan");
    const base = {
      serviceStop: "stopped" as const,
      proxyProvenDown: true,
      serviceRemoval: "removed" as const,
      respawnWindowVerified: false,
    };
    // The platform is explicit in every expectation below. It is an input to the rule, not
    // an ambient fact: a clean Windows stop is Part B of the checked stop (#7771) and owes a
    // verified restart window, while a clean stop elsewhere owes nothing more. Asserting on
    // the default platform made this test's verdict depend on the machine it ran on.
    for (const platform of ["linux", "darwin"] as const) {
      expect(sharedTeardownAuthorized(base, platform)).toBe(true);
      expect(sharedTeardownAuthorized({ ...base, serviceStop: "absent" }, platform)).toBe(true);
      expect(sharedTeardownAuthorized({ ...base, serviceRemoval: "absent" }, platform)).toBe(true);
      // Removing the registration does not prove an already-running wrapper died; killing it
      // is best-effort (#764), so the restart window has to be polled first.
      expect(sharedTeardownAuthorized({ ...base, serviceStop: "stopped-respawnable" }, platform)).toBe(false);
      expect(sharedTeardownAuthorized({ ...base, serviceStop: "stopped-respawnable", respawnWindowVerified: true }, platform)).toBe(true);
      // A manager that refused to stop, or one we could not read, may still be running.
      expect(sharedTeardownAuthorized({ ...base, serviceStop: "failed" }, platform)).toBe(false);
      expect(sharedTeardownAuthorized({ ...base, serviceStop: "state-unknown" }, platform)).toBe(false);
      // The step itself threw: we know nothing.
      expect(sharedTeardownAuthorized({ ...base, serviceStop: null }, platform)).toBe(false);
      // A proxy that could not be PROVEN down — a live orphan with no pid, or an endpoint
      // that would not answer — blocks it. A findLiveProxy miss is not proof.
      expect(sharedTeardownAuthorized({ ...base, proxyProvenDown: false }, platform)).toBe(false);
      // A removal that failed used to look like absence on darwin and linux.
      expect(sharedTeardownAuthorized({ ...base, serviceRemoval: "failed" }, platform)).toBe(false);
      expect(sharedTeardownAuthorized({ ...base, serviceRemoval: null }, platform)).toBe(false);
    }
    // On Windows a clean stop is only half the proof: Part B has to have shown the port free
    // and no wrapper back. Without that window the same input is refused.
    expect(sharedTeardownAuthorized(base, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, respawnWindowVerified: true }, "win32")).toBe(true);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "absent" }, "win32")).toBe(true);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "absent", respawnWindowVerified: true }, "win32")).toBe(true);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "stopped-respawnable" }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "stopped-respawnable", respawnWindowVerified: true }, "win32")).toBe(true);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "failed" }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: "state-unknown" }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, serviceStop: null }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, proxyProvenDown: false, respawnWindowVerified: true }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, serviceRemoval: "failed", respawnWindowVerified: true }, "win32")).toBe(false);
    expect(sharedTeardownAuthorized({ ...base, serviceRemoval: null, respawnWindowVerified: true }, "win32")).toBe(false);
  });

  test("a removal failure is distinguishable from nothing being installed", async () => {
    const { setUninstallServiceHooksForTests, uninstallServiceDetailed } = await import("../../src/service");
    // An absent Windows service remains distinguishable from a failed removal.
    setUninstallServiceHooksForTests({
      platform: "win32",
      assertEnvironment: () => {},
      probeWindowsTask: () => ({ status: "absent" }) as never,
      uninstallWindowsTask: () => {},
      nativeStatus: () => "nonexistent",
      uninstallNative: () => {},
      removeInstallState: () => {},
    } as never);
    expect(uninstallServiceDetailed()).toBe("absent");

    const serviceSource = await readText("src/service/orchestration.ts");
    // Darwin removal failure is exercised through the real cleanup in launchd-repair.test.ts.
    // Keep the unchanged Linux fallback's failure outcome covered here.
    expect(serviceSource).toContain('try { unlinkSync(unitPath()); removeServiceInstallState(); return "removed"; } catch { return "failed"; }');
  });

  test("a live orphan with no pid file blocks the teardown", async () => {
    const helper = await readText("src/cli/uninstall-stop.ts");
    const fn = helper.slice(helper.indexOf("export async function stopUninstallProxy("));
    // A missing pid file is not proof that nothing is serving — the same discovery
    // `ocx stop` performs. Without it, uninstall restored shared config under a live proxy.
    expect(fn).toContain("const live = await io.findLiveProxy();");
    expect(fn).toContain("const provenDown = await io.endpointProvenDown();");
    expect(fn).toContain("no process id could be resolved for it");
    // The orphan-with-no-pid branch THROWS, so `proxyProvenDown` stays false and the
    // authorization rule refuses the shared teardown.
    const orphanBranch = fn.slice(fn.indexOf("const live = await io.findLiveProxy();"), fn.indexOf("const live = await io.findLiveProxy();") + 600);
    expect(orphanBranch).toContain("throw new Error(");
    // A findLiveProxy miss is not proof either: it goes through the tri-state probe first.
    expect(orphanBranch).toContain("could not be confirmed down either");
  });

  async function uninstallFn(): Promise<string> {
    const cli = await readText("src/cli/index.ts");
    const at = cli.indexOf("async function handleUninstall(");
    expect(at).toBeGreaterThan(-1);
    return cli.slice(at, at + 9000);
  }

  test("Windows removal is gated on a Part A that ended stopped or absent", async () => {
    const { serviceRemovalAllowed } = await import("../../src/cli/uninstall-plan");
    for (const outcome of ["stopped", "absent"] as const) {
      expect(serviceRemovalAllowed({ serviceStop: outcome }, "win32")).toBe(true);
    }
    // A Part A that failed, could not read the state, or left a respawnable wrapper still
    // has a manager that can relaunch the proxy; `ocx service uninstall` refuses there, and
    // deleting the registration would remove the evidence without stopping the wrapper.
    for (const outcome of ["failed", "state-unknown", "stopped-respawnable", null] as const) {
      expect(serviceRemovalAllowed({ serviceStop: outcome }, "win32")).toBe(false);
    }
    // Non-Windows removal is unchanged.
    for (const platform of ["linux", "darwin"] as const) {
      for (const outcome of ["stopped", "absent", "stopped-respawnable", "failed", "state-unknown", null] as const) {
        expect(serviceRemovalAllowed({ serviceStop: outcome }, platform)).toBe(true);
      }
    }
    const fn = await uninstallFn();
    const step = fn.slice(fn.indexOf('runStep("service removed"'), fn.indexOf('runStep("service removed"') + 800);
    // The command body calls the gate; the rule itself is exercised above.
    expect(step).toContain("uninstallServiceRemoval(observed, uninstallServiceDetailed)");
    // A refused gate throws before the removal runs, and the step records the failure.
    const { uninstallServiceRemoval } = await import("../../src/cli/uninstall-plan");
    let removed = 0;
    expect(() => uninstallServiceRemoval({ serviceStop: "failed" }, () => { removed++; return "removed"; }, "win32"))
      .toThrow("could not be proven stopped");
    expect(removed).toBe(0);
    expect(uninstallServiceRemoval({ serviceStop: "stopped" }, () => { removed++; return "removed"; }, "win32")).toBe("removed");
    expect(removed).toBe(1);
  });

  test("the detailed outcome is consumed, not the boolean collapse", async () => {
    const fn = await uninstallFn();
    // stopServiceIfInstalled returns false for "not installed", "refused to stop" and
    // "state could not be read" alike, so this step reported "not installed" for a manager
    // that might still be running (#3008).
    // #7771: through the stop wiring, which is stopServiceIfInstalledDetailed off Windows and
    // Part A of the checked stop on Windows; both return the detailed outcome.
    expect(fn).toContain("const outcome = await stopServiceForUninstall();");
    expect(fn).not.toContain("stopServiceIfInstalled()");
    expect(fn).toContain('if (outcome === "absent") return false;');
    expect(fn).toContain('if (outcome === "failed")');
    expect(fn).toContain('if (outcome === "state-unknown")');
    expect(fn).toContain("throw new Error(windowsPartAFailureMessage() ??");
    expect(fn).not.toContain("the Windows Task Scheduler state could not be read");
  });

  test("shared teardown runs only when nothing that could still serve is unaccounted for", async () => {
    const fn = await uninstallFn();
    // The rule itself is exercised by calling it above; this pins the wiring.
    expect(fn).toContain("if (sharedTeardownAuthorized(observed)) {");
    // Every step that could leave something serving records what it observed, and the
    // fields start pessimistic so a step that throws cannot look like a success.
    expect(fn).toContain("serviceStop: null,");
    expect(fn).toContain("proxyProvenDown: false,");
    expect(fn).toContain("serviceRemoval: null,");
    expect(fn).toContain("respawnWindowVerified: false,");
    expect(fn).toContain("observed.serviceStop = outcome;");
    expect(fn).toContain("observed.serviceRemoval = outcome;");
    // A legacy respawnable stop and, on Windows, every stopped one (Part B, #7771).
    expect(fn).toContain("if (respawnWindowRequired(observed)) {");
    expect(fn).toContain("await verifyUninstallStopWindow();");
    expect(fn).toContain("observed.respawnWindowVerified = true;");
    const gateAt = fn.indexOf("if (sharedTeardownAuthorized(observed)) {");
    expect(gateAt).toBeLessThan(fn.indexOf("native Codex restored", gateAt));
    const nativeRestoreStep = fn.slice(
      fn.indexOf('runStep("native Codex restored"', gateAt),
      fn.indexOf('runStep("Grok Build config restored"', gateAt),
    );
    // A partial config artifact with success=true discharged routing. Uninstall must report
    // the retained table and continue, rather than adding this step to the failure list.
    expect(nativeRestoreStep).toContain("if (!r.success) throw new Error(r.message);");
    expect(nativeRestoreStep).toContain("if (r.retainedCodexProviderTable)");
    expect(nativeRestoreStep).not.toContain('state === "partial"');
    // The skip is a failure, not a silent pass: the command must exit nonzero and say what
    // to run once the blocker is resolved.
    expect(fn).toContain('failures.push("native Codex restored", "Grok Build config restored");');
    expect(fn).toContain("Skipping shared teardown");
    // Naming only `ocx restore` was wrong: it restores client routing but leaves the
    // service removal and local cleanup this command had not reached.
    expect(fn).toContain("rerun 'ocx uninstall'");
    expect(fn).toContain("interim step");
  });
});
  test("proof covers every distinct endpoint, not just the preferred one", async () => {
    const { endpointsToProve, everyEndpointProvenDown, everyEndpointProvenDownAsync } = await import("../../src/cli/uninstall-plan");

    // A stale runtime record pointing at a closed port, and the live proxy on the
    // configured one. Probing only the runtime candidate reports "dead" for a port nobody
    // is using and authorizes the teardown (#3008).
    const endpoints = endpointsToProve({ port: 10999, hostname: "127.0.0.1" }, { port: 10100, hostname: "127.0.0.1" });
    expect(endpoints).toEqual([
      { hostname: "127.0.0.1", port: 10999 },
      { hostname: "127.0.0.1", port: 10100 },
    ]);
    const closedRuntimeLiveConfig = (e: { port: number }) => (e.port === 10999 ? "dead" as const : "live" as const);
    expect(everyEndpointProvenDown(endpoints, closedRuntimeLiveConfig)).toBe(false);
    // A silent listener is not absence either.
    expect(everyEndpointProvenDown(endpoints, e => (e.port === 10999 ? "dead" : "unknown"))).toBe(false);
    // Both definitively dead is the only proof.
    expect(everyEndpointProvenDown(endpoints, () => "dead")).toBe(true);

    // Identical candidates collapse to one; a missing runtime record leaves the config one.
    expect(endpointsToProve({ port: 10100, hostname: "127.0.0.1" }, { port: 10100 })).toHaveLength(1);
    expect(endpointsToProve(null, { port: 10100 })).toEqual([{ hostname: "127.0.0.1", port: 10100 }]);
    // No configured port still yields the default, so the set is never empty in practice.
    expect(endpointsToProve(null, {})).toEqual([{ hostname: "127.0.0.1", port: 10100 }]);
    // An empty set is not proof of anything.
    expect(everyEndpointProvenDown([], () => "dead")).toBe(false);
    expect(await everyEndpointProvenDownAsync(endpoints, async () => "dead")).toBe(true);
    expect(await everyEndpointProvenDownAsync([], async () => "dead")).toBe(false);
    // A nonsense runtime port is skipped rather than probed.
    expect(endpointsToProve({ port: 0 }, { port: 10100 })).toEqual([{ hostname: "127.0.0.1", port: 10100 }]);
  });

  test("the respawn window is verified by evidence, not by a silent poll", async () => {
    const cli = await readText("src/cli/index.ts");
    const at = cli.indexOf("async function handleUninstall(");
    const fn = cli.slice(at, at + 9000);
    // proxyStillLiveAfterStop returns null on a timeout as well as on a genuinely dead
    // endpoint, so a respawned-but-unresponsive proxy looked verified-down.
    const windowStep = fn.slice(fn.indexOf('runStep("respawn window verified"'), fn.indexOf('runStep("respawn window verified"') + 900);
    expect(windowStep).toContain("if (!await proxyEndpointProvenDown())");
    expect(windowStep).toContain("could not be confirmed down either");
    expect(windowStep.indexOf("if (!await proxyEndpointProvenDown())"))
      .toBeLessThan(windowStep.indexOf("observed.respawnWindowVerified = true;"));
    // And the proof itself asks every candidate, captured before the proxy stop removes the
    // runtime record; the helper requires every captured candidate to answer dead.
    expect(fn).toContain("captureUninstallEndpointProof(() => endpointsToProve(readRuntimePort(), loadConfig()), probeEndpointLiveness)");
    expect(fn.indexOf("captureUninstallEndpointProof(")).toBeLessThan(fn.indexOf('runStep("proxy stopped"'));
    const plan = await readText("src/cli/uninstall-plan.ts");
    const helper = plan.slice(plan.indexOf("export function captureUninstallEndpointProof("));
    expect(helper).toContain("everyEndpointProvenDownAsync(candidates, probe)");
  });

const safeTeardown: UninstallObservation = {
  serviceStop: "stopped", serviceRemoval: "removed", proxyProvenDown: true, respawnWindowVerified: true,
};
const cleanupOwner = {
  serverUrl: "https://hub.example", apiKeyId: "fixture-client", connectedAt: "2026-09-06T00:00:00.000Z",
};
const connectedFixture: ReturnType<UninstallClientStateDeps["readConnection"]> = {
  kind: "connected",
  value: {
    ...cleanupOwner, managementUrl: "https://hub.example", managementTransport: "direct",
    selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
    tokenFingerprint: "a".repeat(64), protocolVersion: 1,
  },
};
function disconnectReceipt(phase: DesktopDisconnectReceipt["phase"], keepCatalog = false): DesktopDisconnectReceipt {
  return { version: 1, owner: cleanupOwner, tokenFingerprint: "a".repeat(64), phase, keepCatalog };
}

function uninstallFixture() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-uninstall-client-"));
  const configDir = join(fixtureRoot, "config");
  const lockPath = join(fixtureRoot, "runtime", "lifecycle.sqlite");
  mkdirSync(join(configDir, "desktop-remote"), { recursive: true });
  const sentinels = ["config.json", "service-api-token", "desktop-remote/state.json", "desktop-remote/baseline.json", "desktop-remote/disconnect.json"];
  for (const [index, path] of sentinels.entries()) writeFileSync(join(configDir, path), `fixture-sentinel-${index}\n`, { mode: 0o600 });
  const fixture: {
    connection: ReturnType<UninstallClientStateDeps["readConnection"]>;
    desktop: ReturnType<UninstallClientStateDeps["inspectDesktop"]>;
    receipt: ReturnType<UninstallClientStateDeps["readReceipt"]>;
    beforeFinalLock?: () => void;
    beforeDisconnectLock?: () => void;
    duringCleanup?: () => Promise<void>;
    duringIntegrationCleanup?: () => Promise<void>;
    duringRemove?: () => void;
    finishCleanup: boolean;
    lease?: ClientLifecycleHeld;
    aclReapPending: boolean;
    picker: { ok: boolean; residual?: string[] };
    pickerCleanup: Array<{ disconnectsBefore: number; finalLocksBefore: number }>;
    calls: { read: number; cleanup: number; integrations: number; remove: number; finalLock: number };
    cleanupOptions: Array<Parameters<UninstallClientStateDeps["disconnect"]>[0]>;
  } = {
    connection: { kind: "disconnected" }, desktop: { kind: "absent" }, receipt: { kind: "absent" },
    finishCleanup: true, aclReapPending: false,
    picker: { ok: true }, pickerCleanup: [],
    calls: { read: 0, cleanup: 0, integrations: 0, remove: 0, finalLock: 0 }, cleanupOptions: [],
  };
  const deps: UninstallClientStateDeps = {
    readConnection: () => { fixture.calls.read++; return fixture.connection; },
    inspectDesktop: () => fixture.desktop,
    readReceipt: () => fixture.receipt,
    // This is a callable cleanup seam, with the same REAL SQLite L as the final
    // removal. If uninstall incorrectly holds L over disconnect, this fails busy.
    disconnect: async options => {
      fixture.calls.cleanup++;
      fixture.cleanupOptions.push(options);
      fixture.beforeDisconnectLock?.();
      await withClientLifecycle(async held => {
        assertClientLifecycleHeld(held);
        const actualOwner = fixture.connection.kind === "connected" ? fixture.connection.value
          : fixture.receipt.kind === "valid" ? fixture.receipt.value.owner : undefined;
        if (options?.expectedOwner && (!actualOwner
          || actualOwner.apiKeyId !== options.expectedOwner.apiKeyId
          || actualOwner.serverUrl !== options.expectedOwner.serverUrl
          || actualOwner.connectedAt !== options.expectedOwner.connectedAt)) throw new Error("client_disconnect_expected_owner_changed");
        await fixture.duringCleanup?.();
        if (!fixture.finishCleanup) return;
        fixture.connection = { kind: "disconnected" };
        fixture.desktop = { kind: "absent" };
        fixture.receipt = { kind: "valid", value: disconnectReceipt("complete", options?.keepCatalog) };
      }, { lockPath });
    },
    withLifecycle: async work => {
      fixture.calls.finalLock++;
      fixture.beforeFinalLock?.();
      return withClientLifecycle(async held => {
        fixture.lease = held;
        try { return await work(held); }
        finally { fixture.lease = undefined; }
      }, { lockPath });
    },
    cleanupIntegrations: async () => {
      fixture.calls.integrations++;
      await fixture.duringIntegrationCleanup?.();
      return { attempted: 0, changed: 0 };
    },
    gatewayContext: () => ({ home: fixtureRoot, platform: "linux", env: {}, stateDir: configDir }),
    disconnectColabClients: async () => undefined,
    remove: () => {
      // Real destructive work is confined to this fixture, never getConfigDir().
      assertClientLifecycleHeld(fixture.lease!);
      fixture.calls.remove++;
      fixture.duringRemove?.();
      rmSync(configDir, { recursive: true });
      return { status: "removed", residualPaths: [] };
    },
    aclReapPending: () => fixture.aclReapPending,
    removePickerArtifacts: async () => {
      // Picker cleanup takes the same L; reaching it here proves uninstall does not hold L yet.
      withClientLifecycleSync(held => assertClientLifecycleHeld(held), { lockPath });
      fixture.pickerCleanup.push({ disconnectsBefore: fixture.calls.cleanup, finalLocksBefore: fixture.calls.finalLock });
      return fixture.picker;
    },
  };
  const bytes = () => sentinels.map(path => readFileSync(join(configDir, path), "utf8"));
  return { fixtureRoot, configDir, lockPath, fixture, deps, bytes };
}

async function withUninstallFixture(work: (f: ReturnType<typeof uninstallFixture>) => Promise<void>) {
  const f = uninstallFixture();
  try { await work(f); }
  finally { rmSync(f.fixtureRoot, { recursive: true, force: true }); }
}

describe("uninstall client cleanup before owner-state deletion", () => {
  test("injected uninstall dependencies require a gateway context before resolving the OS home", async () => {
    await withUninstallFixture(async f => {
      const { gatewayContext: _omitted, ...incompleteDeps } = f.deps;
      const configHome = process.env.OPENCODEX_HOME;
      process.env.OPENCODEX_HOME = f.configDir;
      const homedir = spyOn(os, "homedir").mockImplementation(() => {
        throw new Error("uninstall attempted to resolve the OS home");
      });
      try {
        await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, incompleteDeps as UninstallClientStateDeps))
          .rejects.toThrow("injected dependencies require a gateway context");
        expect(homedir).not.toHaveBeenCalled();
        expect(f.fixture.calls).toEqual({ read: 0, cleanup: 0, integrations: 0, remove: 0, finalLock: 0 });
        expect(existsSync(f.lockPath)).toBe(false);
      } finally {
        homedir.mockRestore();
        if (configHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = configHome;
      }
    });
  });

  test("teardown refusal occurs before even reading or cleaning client state", async () => {
    await withUninstallFixture(async f => {
      f.fixture.connection = connectedFixture;
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup({ ...safeTeardown, proxyProvenDown: false }, f.deps))
        .rejects.toThrow("teardown is not proven");
      expect(f.fixture.calls).toEqual({ read: 0, cleanup: 0, integrations: 0, remove: 0, finalLock: 0 });
      expect(f.bytes()).toEqual(before);
      expect(existsSync(f.lockPath)).toBe(false);
    });
  });

  test.each(["invalid", "mismatched", "unsafe-desktop", "unsafe-receipt", "orphan-active", "orphan-pending", "orphan-restored", "foreign-desktop", "foreign-receipt"] as const)(
    "%s refuses cleanup/removal and preserves config, token and journal bytes", async scenario => {
      await withUninstallFixture(async f => {
        const before = f.bytes();
        if (scenario === "invalid" || scenario === "mismatched") f.fixture.connection = { kind: scenario, reason: "fixture" };
        else if (scenario === "unsafe-desktop") f.fixture.desktop = { kind: "unsafe" };
        else if (scenario === "unsafe-receipt") f.fixture.receipt = { kind: "unsafe" };
        else if (scenario.startsWith("orphan-")) {
          f.fixture.desktop = { kind: scenario === "orphan-active" ? "active" : scenario === "orphan-pending" ? "pending" : "restored", owner: cleanupOwner };
        } else {
          f.fixture.connection = connectedFixture;
          const foreign = { ...cleanupOwner, apiKeyId: "different-client" };
          if (scenario === "foreign-desktop") f.fixture.desktop = { kind: "active", owner: foreign };
          else f.fixture.receipt = { kind: "valid", value: { ...disconnectReceipt("prepared"), owner: foreign } };
        }
        await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("Client cleanup refused");
        expect(f.fixture.calls.cleanup).toBe(0);
        expect(f.fixture.calls.remove).toBe(0);
        expect(f.bytes()).toEqual(before);
      });
    },
  );

  test("a cleanup exception propagates, preserves sentinels and releases L", async () => {
    await withUninstallFixture(async f => {
      f.fixture.connection = connectedFixture;
      f.fixture.desktop = { kind: "active", owner: cleanupOwner };
      f.fixture.duringCleanup = async () => { throw new Error("fixture cleanup failed"); };
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("fixture cleanup failed");
      expect(f.fixture.calls.cleanup).toBe(1);
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
      withClientLifecycleSync(held => assertClientLifecycleHeld(held), { lockPath: f.lockPath });
    });
  });

  test("a cleanup that returns while connected does not authorize removal", async () => {
    await withUninstallFixture(async f => {
      f.fixture.connection = connectedFixture;
      f.fixture.finishCleanup = false;
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("changed before removal");
      expect(f.fixture.calls.cleanup).toBe(1);
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
    });
  });

  test("a pending ACL reap under the config directory refuses removal instead of waiting", async () => {
    await withUninstallFixture(async f => {
      // The async ACL belt releases its caller on a stalled icacls.exe so startup and shutdown
      // stay bounded. That release is not evidence the child let go of the directory, and on
      // Windows removing a tree it still holds fails partway. Refusing is the honest answer:
      // waiting here would let a stuck child hang `ocx uninstall`.
      f.fixture.aclReapPending = true;
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("ACL hardening still owns a path under the config directory");
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
    });
  });

  test("an integration cleanup failure preserves OpenCodex recovery state and skips removal", async () => {
    await withUninstallFixture(async f => {
      const before = f.bytes();
      f.fixture.duringIntegrationCleanup = async () => { throw new Error("fixture integration conflict"); };
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("fixture integration conflict");
      expect(f.fixture.calls.integrations).toBe(1);
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
    });
  });

  test("picker trust is retired after disconnect and outside L, before config removal", async () => {
    await withUninstallFixture(async f => {
      f.fixture.connection = connectedFixture;
      f.fixture.desktop = { kind: "active", owner: cleanupOwner };
      await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps);
      expect(f.fixture.pickerCleanup).toEqual([{ disconnectsBefore: 1, finalLocksBefore: 0 }]);
      expect(f.fixture.calls.remove).toBe(1);
    });
  });

  test("a picker trust residual preserves the records naming the root and skips removal", async () => {
    await withUninstallFixture(async f => {
      f.fixture.picker = { ok: false, residual: ["trust"] };
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("Claude Desktop picker cleanup left trust behind");
      expect(f.fixture.calls.integrations).toBe(0);
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
    });
  });

  test("a replacement connection before disconnect claims L survives uninstall", async () => {
    await withUninstallFixture(async f => {
      f.fixture.connection = connectedFixture;
      const replacement = { ...connectedFixture.value, apiKeyId: "replacement-client" };
      f.fixture.beforeDisconnectLock = () => withClientLifecycleSync(() => {
        f.fixture.connection = { kind: "connected", value: replacement };
        f.fixture.desktop = { kind: "active", owner: replacement };
      }, { lockPath: f.lockPath });
      const before = f.bytes();
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("client_disconnect_expected_owner_changed");
      expect(f.fixture.connection).toEqual({ kind: "connected", value: replacement });
      expect(f.fixture.calls.remove).toBe(0);
      expect(f.bytes()).toEqual(before);
      expect(f.fixture.cleanupOptions[0]?.expectedOwner).toEqual(cleanupOwner);
    });
  });

  test.each([false, true])("an interrupted disconnect resumes its frozen keepCatalog=%s choice", async keepCatalog => {
    await withUninstallFixture(async f => {
      f.fixture.receipt = { kind: "valid", value: disconnectReceipt("connection_cleared", keepCatalog) };
      f.fixture.desktop = { kind: "pending", owner: cleanupOwner };
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).toEqual({ status: "removed", residualPaths: [] });
      expect(f.fixture.cleanupOptions).toEqual([{ keepCatalog, expectedOwner: cleanupOwner }]);
      expect(f.fixture.calls.cleanup).toBe(1);
      expect(f.fixture.calls.remove).toBe(1);
      expect(f.fixture.receipt).toEqual({ kind: "valid", value: disconnectReceipt("complete", keepCatalog) });
    });
  });

  test.each(["connected", "invalid", "mismatched", "desktop-pending", "unsafe-desktop", "unsafe-receipt", "pending-receipt"] as const)(
    "the final L-held recheck refuses racing %s state", async scenario => {
      await withUninstallFixture(async f => {
        f.fixture.connection = connectedFixture;
        const before = f.bytes();
        f.fixture.beforeFinalLock = () => withClientLifecycleSync(held => {
          assertClientLifecycleHeld(held);
          if (scenario === "connected") f.fixture.connection = connectedFixture;
          else if (scenario === "invalid" || scenario === "mismatched") f.fixture.connection = { kind: scenario, reason: "fixture race" };
          else if (scenario === "desktop-pending") f.fixture.desktop = { kind: "pending", owner: cleanupOwner };
          else if (scenario === "unsafe-desktop") f.fixture.desktop = { kind: "unsafe" };
          else if (scenario === "unsafe-receipt") f.fixture.receipt = { kind: "unsafe" };
          else f.fixture.receipt = { kind: "valid", value: disconnectReceipt("prepared") };
        }, { lockPath: f.lockPath });
        await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("changed before removal");
        expect(f.fixture.calls.cleanup).toBe(1);
        expect(f.fixture.calls.remove).toBe(0);
        expect(f.bytes()).toEqual(before);
      });
    },
  );

  test.each(["standalone", "connected"] as const)("an already-held real L refuses %s cleanup/removal", async mode => {
    await withUninstallFixture(async f => {
      if (mode === "connected") f.fixture.connection = connectedFixture;
      const before = f.bytes();
      await withClientLifecycle(async () => {
        await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("client_lifecycle_busy");
        expect(f.fixture.calls.read).toBe(1); // preflight only
        expect(f.fixture.calls.remove).toBe(0);
        expect(f.bytes()).toEqual(before);
      }, { lockPath: f.lockPath });
    });
  });

  test.each(["standalone", "connected", "terminal"] as const)("%s removes exactly once under L and excludes connect/recovery until removal finishes", async mode => {
    await withUninstallFixture(async f => {
      if (mode === "connected") {
        f.fixture.connection = connectedFixture;
        f.fixture.desktop = { kind: "active", owner: cleanupOwner };
      }
      if (mode === "terminal") f.fixture.receipt = { kind: "valid", value: disconnectReceipt("complete", true) };
      let contendersRan = 0;
      let removingLease: ClientLifecycleHeld | undefined;
      f.fixture.duringRemove = () => {
        removingLease = f.fixture.lease;
        assertClientLifecycleHeld(removingLease!);
        for (const operation of ["connect", "recovery"]) {
          expect(() => withClientLifecycleSync(() => {
            contendersRan++;
            writeFileSync(join(f.configDir, "service-api-token"), `fixture-${operation}`);
          }, { lockPath: f.lockPath })).toThrow("client_lifecycle_busy");
        }
        expect(contendersRan).toBe(0);
        expect(f.bytes()).toHaveLength(5);
      };
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).toEqual({ status: "removed", residualPaths: [] });
      expect(f.fixture.calls.cleanup).toBe(mode === "connected" ? 1 : 0);
      expect(f.fixture.calls.integrations).toBe(1);
      expect(f.fixture.calls.remove).toBe(1);
      expect(existsSync(f.configDir)).toBe(false);
      expect(existsSync(f.lockPath)).toBe(true); // L is outside the directory being removed.
      expect(() => assertClientLifecycleHeld(removingLease!)).toThrow("client_lifecycle_lease_invalid");
      withClientLifecycleSync(held => assertClientLifecycleHeld(held), { lockPath: f.lockPath });
    });
  });
});

describe("uninstall restores recorded third-party integrations before deleting recovery state", () => {
  const models: ExportModel[] = [
    { namespaced: "fixture/model", provider: "fixture", id: "model", contextWindow: 128_000 },
  ];
  const config = {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "fixture",
    providers: { fixture: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
  } as unknown as OcxConfig;

  async function fixture({ gatewayOnly = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "ocx-uninstall-integrations-"));
    const home = join(root, "home");
    const configDir = join(root, "opencodex");
    const lockPath = join(root, "runtime", "lifecycle.sqlite");
    const env = {} as NodeJS.ProcessEnv;
    mkdirSync(home);
    mkdirSync(configDir, { recursive: true });
    const clientConfig = INTEGRATION_CLIENTS.pi.configPath(env, home);
    const store = createIntegrationStateStore(join(configDir, "integrations"));
    if (!gatewayOnly) {
      mkdirSync(INTEGRATION_CLIENTS.pi.detectDir(env, home), { recursive: true });
      mkdirSync(dirname(clientConfig), { recursive: true });
      writeFileSync(clientConfig, '{"userSetting":"keep"}\n');
      expect(applyIntegration({ clientId: "pi", models, config, port: config.port, env, home, store }).ok).toBe(true);
    }
    const deps = {
      readConnection: () => ({ kind: "disconnected" }),
      inspectDesktop: () => ({ kind: "absent" }),
      readReceipt: () => ({ kind: "absent" }),
      disconnect: async () => undefined,
      withLifecycle: work => withClientLifecycle(work, { lockPath }),
      cleanupIntegrations: () => cleanupOwnedIntegrationsBeforeUninstall({
        createStore: () => store,
        loadConfig: () => config,
        loadModels: async () => models,
        disable: value => disableIntegrationCoordinated(value),
        env,
        home,
      }),
      gatewayContext: () => ({ home, platform: "linux", env: { SHELL: "/bin/bash" },
        stateDir: configDir, adminSettingsPath: join(root, "admin.json"), lifecycleLockPath: lockPath }),
      disconnectColabClients: async () => disconnectRecordedColabClients({ homeDir: home, configDir }),
      remove: (): ConfigRemovalResult => {
        rmSync(configDir, { recursive: true });
        return { status: "removed", residualPaths: [] };
      },
      aclReapPending: () => false,
      removePickerArtifacts: async () => ({ ok: true }),
    } satisfies UninstallClientStateDeps;
    return { root, home, env, configDir, clientConfig, store, deps };
  }

  function connectGateways(f: Awaited<ReturnType<typeof fixture>>) {
    const context = f.deps.gatewayContext();
    const settings = join(f.home, ".antigravity", "settings.json");
    const profile = join(f.home, ".bashrc");
    const oldSettings = '{"models":{"list":[{"modelId":"prior"}]}}';
    const oldProfile = "# existing shell profile\n";
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, oldSettings);
    writeFileSync(profile, oldProfile);
    const gateway = { url: "http://127.0.0.1:10100", apiKey: "opencodex-local" };
    for (const client of Object.values(GATEWAY_CLIENTS)) expect(client.connect(context, gateway).ok).toBe(true);
    return { settings, profile, oldSettings, oldProfile };
  }

  function removeGatewayFixtureConfig(configDir: string) {
    if (process.platform !== "win32") return removeOwnedConfigState(configDir);
    // These fixtures exercise owned-state cleanup independently of the runner's elevation.
    setUninstallElevationProbeForTests(() => false);
    try { return removeOwnedConfigState(configDir); }
    finally { setUninstallElevationProbeForTests(null); }
  }

  test("uninstall disconnects every recorded gateway client before deleting config", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      const { settings, profile, oldSettings, oldProfile } = connectGateways(f);
      f.deps.remove = () => {
        expect(readFileSync(settings, "utf8")).toBe(oldSettings);
        expect(readFileSync(profile, "utf8")).toBe(oldProfile);
        const reconnect = connectGatewayClient("agy", f.deps.gatewayContext(), config, config.port);
        expect(reconnect).toMatchObject({ ok: false, code: "io-error" });
        return removeGatewayFixtureConfig(f.configDir);
      };
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(f.configDir)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("uninstall takes the Google Colab tools out of every client first, and names one that refuses", async () => {
    const f = await fixture({ gatewayOnly: true });
    const configHome = process.env.OPENCODEX_HOME;
    // Files in the OpenCodex home are registered for removal only in the home in use.
    process.env.OPENCODEX_HOME = f.configDir;
    try {
      expect(initializeConfigOwnership(f.configDir)).toBe(true);
      const [codex, claude] = [join(f.home, ".codex", "config.toml"), join(f.home, ".claude.json")];
      const original = { codex: 'model = "x"\n', claude: '{ "theme": "dark" }\n' };
      mkdirSync(dirname(codex));
      writeFileSync(codex, original.codex);
      writeFileSync(claude, original.claude);
      for (const id of ["codex", "claude"] as const) connectColabClient(id, { homeDir: f.home, configDir: f.configDir });
      const connected = readFileSync(claude, "utf8");
      writeFileSync(claude, `// mine\n${connected}`);
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("Claude Code was not changed");
      expect(readFileSync(codex, "utf8")).toBe(original.codex);
      expect(existsSync(f.configDir)).toBe(true);

      writeFileSync(claude, connected);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).toEqual({ status: "removed", residualPaths: [] });
      expect(readFileSync(claude, "utf8")).toBe(original.claude);
    } finally {
      if (configHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = configHome;
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("uninstall removes an empty gateway directory left by an earlier restore", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      expect(initializeConfigOwnership(f.configDir)).toBe(true);
      mkdirSync(join(f.configDir, "gateway-clients"));
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test.skipIf(process.platform === "win32")("uninstall restores agy beside a dangling untracked profile", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      const profile = join(f.home, ".zshrc");
      const bash = join(f.home, ".bashrc");
      const missing = join(f.home, "missing-profile");
      const original = "# existing zsh profile\n";
      writeFileSync(profile, original);
      const zshContext = { ...f.deps.gatewayContext(), env: { SHELL: "/bin/zsh" } };
      expect(connectGatewayClient("agy", zshContext, config, config.port).ok).toBe(true);
      expect(readFileSync(profile, "utf8")).toContain("opencodex agy");
      symlinkSync(missing, bash);
      const remove = f.deps.remove;
      f.deps.remove = () => {
        expect(readFileSync(profile, "utf8")).toBe(original);
        expect(existsSync(join(f.configDir, "gateway-clients", "agy.json"))).toBe(false);
        return remove();
      };
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(readlinkSync(bash)).toBe(missing);
      expect(existsSync(missing)).toBe(false);
      expect(existsSync(f.configDir)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("uninstall preserves unknown entries beside the retired gateway records", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      connectGateways(f);
      const dir = join(f.configDir, "gateway-clients");
      const unknown = join(dir, "user-file");
      writeFileSync(unknown, "keep\n");
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toMatchObject({ status: "partial", residualPaths: [dir] });
      expect(readFileSync(unknown, "utf8")).toBe("keep\n");
      expect(existsSync(join(dir, "antigravity.json"))).toBe(false);
      expect(existsSync(join(dir, "agy.json"))).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("uninstall aborts when a recorded gateway client refuses restoration", async () => {
    const f = await fixture();
    try {
      const { settings } = connectGateways(f);
      const edited = "{ invalid json";
      writeFileSync(settings, edited);
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps)).rejects.toThrow("antigravity");
      expect(existsSync(join(f.configDir, "gateway-clients", "antigravity.json"))).toBe(true);
      expect(existsSync(join(f.configDir, "gateway-clients", "agy.json"))).toBe(true);
      expect(readFileSync(settings, "utf8")).toBe(edited);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("uninstall refuses a CRLF lone agy marker after a reconnect attempt", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      const context = f.deps.gatewayContext();
      const profile = join(f.home, ".bashrc");
      const record = join(f.configDir, "gateway-clients", "agy.json");
      const original = "# existing shell profile\r\n";
      writeFileSync(profile, original);
      expect(connectGatewayClient("agy", context, config, config.port).ok).toBe(true);
      const connected = readFileSync(profile, "utf8");
      const damaged = connected.replace("# <<< opencodex agy <<<\r\n", "");
      const saved = readFileSync(record, "utf8");
      expect(damaged).not.toBe(connected);
      writeFileSync(profile, damaged);
      expect(GATEWAY_CLIENTS.agy.disconnect(context)).toMatchObject({ ok: false, code: "agy-profile-restore-required" });
      const reconnect = connectGatewayClient("agy", context, config, config.port + 1);
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);

      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("Gateway client cleanup refused for agy");
      expect(reconnect).toMatchObject({ ok: false, code: "agy-profile-restore-required", changed: false });
      expect(readFileSync(profile, "utf8")).toBe(damaged);
      expect(readFileSync(record, "utf8")).toBe(saved);

      writeFileSync(profile, connected);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(readFileSync(profile, "utf8")).toBe(original);
      expect(existsSync(record)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("uninstall can retry after the whole agy block is restored beside an unrelated edit", async () => {
    const f = await fixture({ gatewayOnly: true });
    try {
      const profile = join(f.home, ".bashrc");
      const record = join(f.configDir, "gateway-clients", "agy.json");
      const original = "# existing shell profile\n";
      writeFileSync(profile, original);
      expect(connectGatewayClient("agy", f.deps.gatewayContext(), config, config.port).ok).toBe(true);
      const connected = readFileSync(profile, "utf8");
      const completeBlock = connected.slice(connected.indexOf("# >>> opencodex agy >>>"));
      expect(completeBlock).toContain("# <<< opencodex agy <<<");
      const saved = readFileSync(record, "utf8");
      const edited = original + "export USER_EDIT=1\n";
      writeFileSync(profile, edited);
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);

      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("OpenCodex could not verify the agy profile at ~/.bashrc. Restore the complete marked agy block or the saved original profile, then retry.");
      expect(readFileSync(profile, "utf8")).toBe(edited);
      expect(readFileSync(record, "utf8")).toBe(saved);

      writeFileSync(profile, edited + completeBlock);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(readFileSync(profile, "utf8")).toBe(edited);
      expect(existsSync(record)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test.each([
    ["partial wrapper", "agy() { AGY_LLM_GATEWAY_URL='http://127.0.0.1:10100' AGY_LLM_GATEWAY_API_KEY='opencodex-local' command agy \"$@\"; }"],
    ["URL variable", "AGY_LLM_GATEWAY_URL='http://127.0.0.1:10100'"],
    ["key variable", "AGY_LLM_GATEWAY_API_KEY='opencodex-local'"],
    ["protocol variable", "AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai'"],
    ["URL value", "redirect='http://127.0.0.1:10100'"],
  ])("uninstall preserves the agy journal when a markerless profile keeps the %s", async (_label, remnant) => {
    const f = await fixture({ gatewayOnly: true });
    try {
      const context = f.deps.gatewayContext();
      const profile = join(f.home, ".bashrc");
      const record = join(f.configDir, "gateway-clients", "agy.json");
      const original = "# existing shell profile\n";
      writeFileSync(profile, original);
      expect(connectGatewayClient("agy", context, config, config.port).ok).toBe(true);
      const saved = readFileSync(record, "utf8");
      const damaged = original + "\n" + remnant + "\n";
      writeFileSync(profile, damaged);
      f.deps.remove = () => removeGatewayFixtureConfig(f.configDir);

      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("Gateway client cleanup refused for agy");
      expect(readFileSync(profile, "utf8")).toBe(damaged);
      expect(readFileSync(record, "utf8")).toBe(saved);

      writeFileSync(profile, original);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(readFileSync(profile, "utf8")).toBe(original);
      expect(existsSync(record)).toBe(false);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  function addAsideProfiles(f: Awaited<ReturnType<typeof fixture>>) {
    const asideRoot = join(f.home, ".aside");
    const profiles = [0, 1].map(id => {
      const detectDir = join(asideRoot, "u", String(id));
      const configPath = join(detectDir, "models.json");
      mkdirSync(detectDir, { recursive: true });
      writeFileSync(configPath, '{"userSetting":"keep"}\n');
      const store = id === 0 ? f.store
        : createIntegrationStateStore(join(f.store.root, "aside-profiles", String(id)));
      return { id, detectDir, configPath, store };
    });
    // The legacy owner is not the current profile; uninstall must use its recorded path.
    writeFileSync(join(asideRoot, "accounts.json"), JSON.stringify({
      currentAccountId: 1, accounts: profiles.map(({ id }) => ({ id })),
    }));
    for (const profile of profiles) {
      expect(applyIntegration({ clientId: "aside", models, config, port: config.port,
        env: f.env, home: f.home, store: profile.store,
        resolvedPaths: { configPath: profile.configPath, detectDir: profile.detectDir },
      }).ok).toBe(true);
    }
    return profiles;
  }

  test("restores the external file before removing the records that authorize restoration", async () => {
    const f = await fixture();
    try {
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(f.configDir)).toBe(false);
      const restored = JSON.parse(readFileSync(f.clientConfig, "utf8")) as Record<string, unknown>;
      expect(restored.userSetting).toBe("keep");
      expect((restored.providers as Record<string, unknown> | undefined)?.opencodex).toBeUndefined();
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("a conflicting external edit retains both the file and recovery records", async () => {
    const f = await fixture();
    try {
      const edited = JSON.parse(readFileSync(f.clientConfig, "utf8")) as {
        providers: Record<string, Record<string, unknown>>;
      };
      edited.providers.opencodex!.baseUrl = "http://user-edited.invalid/v1";
      writeFileSync(f.clientConfig, `${JSON.stringify(edited, null, 2)}\n`);
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("integration cleanup refused for pi");
      expect(existsSync(f.configDir)).toBe(true);
      expect(f.store.readRecordsStrict().pi).toBeDefined();
      expect(readFileSync(f.clientConfig, "utf8")).toContain("user-edited.invalid");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  test("restores legacy and child Aside profiles before deleting all recovery stores", async () => {
    const f = await fixture();
    try {
      const profiles = addAsideProfiles(f);
      expect(await removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(f.configDir)).toBe(false);
      for (const profile of profiles) {
        expect(JSON.parse(readFileSync(profile.configPath, "utf8")))
          .toEqual({ userSetting: "keep" });
      }
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("an unreadable Aside child record prevents every disable and config removal", async () => {
    const f = await fixture();
    try {
      const profiles = addAsideProfiles(f);
      const originals = profiles.map(profile => readFileSync(profile.configPath, "utf8"));
      const childRecords = join(profiles[1]!.store.root, "records.json");
      writeFileSync(childRecords, "invalid JSON");
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("integration ownership is invalid for recovery");
      expect(existsSync(f.configDir)).toBe(true);
      expect(f.store.readRecordsStrict().pi).toBeDefined();
      expect(profiles.map(profile => readFileSync(profile.configPath, "utf8"))).toEqual(originals);
      expect(readFileSync(childRecords, "utf8")).toBe("invalid JSON");
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("a conflicted Aside child retains recovery state without undoing earlier disables", async () => {
    const f = await fixture();
    try {
      const profiles = addAsideProfiles(f);
      const child = profiles[1]!;
      const edited = JSON.parse(readFileSync(child.configPath, "utf8"));
      edited.providers.opencodex.baseUrl = "http://user-edited.invalid/v1";
      writeFileSync(child.configPath, `${JSON.stringify(edited)}\n`);
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("integration cleanup refused for aside");
      expect(existsSync(f.configDir)).toBe(true);
      expect(child.store.readRecordsStrict().aside).toBeDefined();
      expect(readFileSync(child.configPath, "utf8")).toContain("user-edited.invalid");
      expect(f.store.readRecordsStrict().pi).toBeUndefined();
      expect(f.store.readRecordsStrict().aside).toBeUndefined();
      expect(JSON.parse(readFileSync(profiles[0]!.configPath, "utf8"))).toEqual({ userSetting: "keep" });
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });

  test("an unregistered owned Aside profile refuses cleanup rather than dropping its proof", async () => {
    const f = await fixture();
    try {
      const profiles = addAsideProfiles(f);
      writeFileSync(join(f.home, ".aside", "accounts.json"), JSON.stringify({
        currentAccountId: 0, accounts: [{ id: 0 }],
      }));
      await expect(removeOwnedConfigAfterDesktopCleanup(safeTeardown, f.deps))
        .rejects.toThrow("Aside profile ownership is missing or mismatched");
      expect(existsSync(f.configDir)).toBe(true);
      expect(f.store.readRecordsStrict().pi).toBeDefined();
      expect(profiles[1]!.store.readRecordsStrict().aside).toBeDefined();
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  });
});

describe("uninstall proxy stop defers the shared teardown through a receipt (#7771)", () => {
  // Round 7 (A/B): the uninstall POST used to carry no deferral, so the proxy performed the
  // shared client teardown itself BEFORE the Windows respawn window ran. If that window then
  // failed, client config had already been restored under a wrapper that could relaunch the
  // proxy. And when the service stop itself failed, the step could still fall through to
  // taskkill /T /F. Both are decided here so they can be exercised without a machine.
  const NONCE = "c".repeat(32);
  const io = (over: Partial<Parameters<typeof stopUninstallProxy>[0]> = {}): Parameters<typeof stopUninstallProxy>[0] => ({
    platform: "win32",
    serviceStop: "stopped",
    readPid: () => 4242,
    runtimeEndpointFor: pid => (pid === 4242 ? { hostname: "127.0.0.1", port: 10100 } : null),
    findLiveProxy: async () => null,
    endpointProvenDown: async () => true,
    claim: () => ({ nonce: NONCE }),
    stop: async () => true,
    removeTracked: () => {},
    portWaitOwned: () => true,
    ...over,
  });

  test("Windows: the receipt is claimed before the child stop and its nonce travels on the POST", async () => {
    const steps: string[] = [];
    const seen: unknown[] = [];
    const result = await stopUninstallProxy(io({
      claim: () => { steps.push("claim"); return { nonce: NONCE }; },
      stop: async (pid, stopIo) => { steps.push("stop:" + pid); seen.push(stopIo); return true; },
      removeTracked: pid => { steps.push("remove:" + pid); },
    }));
    expect(steps).toEqual(["claim", "stop:4242", "remove:4242"]);
    expect(seen).toEqual([{ skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 10100 } }]);
    expect(result).toEqual({ changed: true, provenDown: true, nonce: NONCE });
  });

  test("an orphan stop carries the same nonce and leaves the tracked records alone", async () => {
    const seen: unknown[] = [];
    const removed: number[] = [];
    const result = await stopUninstallProxy(io({
      readPid: () => null,
      findLiveProxy: async () => ({ pid: 777, port: 12000 }),
      stop: async (pid, stopIo) => { seen.push([pid, stopIo]); return true; },
      removeTracked: pid => { removed.push(pid); },
    }));
    expect(seen).toEqual([[777, { skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 12000 } }]]);
    expect(removed).toEqual([]);
    expect(result.nonce).toBe(NONCE);
  });

  test("Part A not stopped: the graceful POST still goes out, but the forced fallback is forbidden", async () => {
    for (const serviceStop of ["failed", "state-unknown", null] as const) {
      const seen: unknown[] = [];
      await stopUninstallProxy(io({ serviceStop, stop: async (_pid, stopIo) => { seen.push(stopIo); return false; } }));
      expect(seen).toEqual([{ skipPortWait: true, deferSharedTeardownNonce: NONCE, allowForcedFallback: false, runtimeEndpoint: { hostname: "127.0.0.1", port: 10100 } }]);
    }
    // A Part A that ended stopped (or found nothing) keeps today's fallback available.
    const allowed: unknown[] = [];
    for (const serviceStop of ["stopped", "absent"] as const) {
      await stopUninstallProxy(io({ serviceStop, stop: async (_pid, stopIo) => { allowed.push(stopIo); return false; } }));
    }
    expect(allowed).toEqual([
      { skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 10100 } },
      { skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 10100 } },
    ]);
  });

  test("a forbidden fallback that does not confirm withholds the proof of a stopped proxy", async () => {
    // The graceful POST may stop the proxy, but when it does not and the ladder was
    // forbidden there is no proof left: the caller's recorded Part A failure is what keeps
    // shared config up. Off Windows an unconfirmed stop keeps today's proof (the respawn
    // window follows).
    const windows = await stopUninstallProxy(io({ serviceStop: "failed", stop: async () => false }));
    expect(windows.provenDown).toBe(false);
    const stopped = await stopUninstallProxy(io({ serviceStop: "failed", stop: async () => true }));
    expect(stopped.provenDown).toBe(true);
    const elsewhere = await stopUninstallProxy(io({ platform: "linux", serviceStop: "failed", stop: async () => false }));
    expect(elsewhere.provenDown).toBe(true);
  });

  test("an unconfirmed tracked stop asks the endpoint before claiming the proxy is down", async () => {
    // #7771 round 9: `stopProxy` returns false without contacting anything when the tracked
    // pid is already dead. `confirmed(false)` then reported provenDown:true on the strength of
    // Part A alone, so a DIFFERENT proxy on the configured port was never probed and shared
    // config could be restored under it. The tri-state probe is what the discovery path
    // already requires; the tracked path has to ask the same question.
    let probed = 0;
    const dead = await stopUninstallProxy(io({
      serviceStop: "absent",
      stop: async () => false,
      endpointProvenDown: async () => { probed++; return true; },
    }));
    expect(probed).toBe(1);
    expect(dead.provenDown).toBe(true);

    // A live or unreadable endpoint is not proof, and the record stays for the next run.
    for (const answer of [false]) {
      const removed: number[] = [];
      const result = await stopUninstallProxy(io({
        serviceStop: "stopped",
        stop: async () => false,
        endpointProvenDown: async () => answer,
        removeTracked: pid => { removed.push(pid); },
      }));
      expect(result.provenDown).toBe(false);
      expect(result.changed).toBe(false);
      expect(removed).toEqual([]);
    }

    // A confirmed stop needs no second opinion.
    let asked = 0;
    const stopped = await stopUninstallProxy(io({
      stop: async () => true,
      endpointProvenDown: async () => { asked++; return false; },
    }));
    expect(stopped.provenDown).toBe(true);
    expect(asked).toBe(0);
  });

  test("a receipt that cannot be recorded refuses the stop instead of sending an undeferred POST", async () => {
    let stopped = 0;
    await expect(stopUninstallProxy(io({
      claim: () => { throw new Error("disk full"); },
      stop: async () => { stopped++; return true; },
    }))).rejects.toThrow(/deferred-teardown receipt could not be recorded[\s\S]*disk full/);
    expect(stopped).toBe(0);
  });

  test("off Windows nothing changes: no receipt, no fallback narrowing, today's port wait", async () => {
    const seen: unknown[] = [];
    let claimed = 0;
    const result = await stopUninstallProxy(io({
      platform: "linux", serviceStop: "failed",
      claim: () => { claimed++; return { nonce: NONCE }; },
      portWaitOwned: () => false,
      stop: async (_pid, stopIo) => { seen.push(stopIo); return true; },
    }));
    expect(claimed).toBe(0);
    expect(seen).toEqual([{ skipPortWait: false, runtimeEndpoint: { hostname: "127.0.0.1", port: 10100 } }]);
    expect(result).toEqual({ changed: true, provenDown: true });
  });

  test("the receipt names the endpoint the stop actually contacts (tracked pid)", async () => {
    // #7771 round 8: the receipt used to be claimed from `readRuntimePort()` with no
    // expectation, so a stale record could name an endpoint the stop never contacted, and
    // `stopProxy` re-read the record on its own. The receipt and the POST now carry the one
    // endpoint resolved for the target.
    const claimed: unknown[] = [];
    const seen: unknown[] = [];
    await stopUninstallProxy(io({
      runtimeEndpointFor: pid => (pid === 4242 ? { hostname: "127.0.0.1", port: 12000 } : null),
      claim: (endpoint, source) => { claimed.push([endpoint, source]); return { nonce: NONCE }; },
      stop: async (_pid, stopIo) => { seen.push(stopIo); return true; },
    }));
    expect(claimed).toEqual([[{ hostname: "127.0.0.1", port: 12000 }, "exact"]]);
    expect(seen).toEqual([{ skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 12000 } }]);
  });

  test("a stale runtime record does not become the receipt for a proxy found on another port", async () => {
    // The pid file is gone but a stale runtime record survives; discovery finds the live
    // proxy elsewhere. Claiming the stale record marked it "exact" while the stop went to
    // the discovered endpoint, so the obligation named an address nobody contacted.
    const claimed: unknown[] = [];
    const seen: unknown[] = [];
    await stopUninstallProxy(io({
      readPid: () => null,
      runtimeEndpointFor: () => ({ hostname: "127.0.0.1", port: 10999 }),
      findLiveProxy: async () => ({ pid: 777, port: 12000, hostname: "127.0.0.1" }),
      claim: (endpoint, source) => { claimed.push([endpoint, source]); return { nonce: NONCE }; },
      stop: async (_pid, stopIo) => { seen.push(stopIo); return true; },
    }));
    expect(claimed).toEqual([[{ hostname: "127.0.0.1", port: 12000 }, "exact"]]);
    expect(seen).toEqual([{ skipPortWait: true, deferSharedTeardownNonce: NONCE, runtimeEndpoint: { hostname: "127.0.0.1", port: 12000 } }]);
  });

  test("no target means no receipt: a guessed obligation recovery cannot resolve is not claimed", async () => {
    // A missing pid file, no live proxy, and a definitively dead endpoint: nothing will be
    // stopped, so nothing may be deferred. The old order claimed a "guessed" receipt first
    // and left it outstanding, which recovery then refused to finish.
    let claimed = 0;
    const result = await stopUninstallProxy(io({
      readPid: () => null,
      findLiveProxy: async () => null,
      endpointProvenDown: async () => true,
      claim: () => { claimed++; return { nonce: NONCE }; },
    }));
    expect(claimed).toBe(0);
    expect(result).toEqual({ changed: false, provenDown: true });
  });

  test("a tracked target with no runtime record claims nothing rather than a guessed endpoint", async () => {
    let claimed = 0;
    const seen: unknown[] = [];
    await stopUninstallProxy(io({
      runtimeEndpointFor: () => null,
      claim: () => { claimed++; return { nonce: NONCE }; },
      stop: async (_pid, stopIo) => { seen.push(stopIo); return true; },
    }));
    // With no endpoint there is no graceful POST to defer, so no receipt may name one.
    expect(claimed).toBe(0);
    expect(seen).toEqual([{ skipPortWait: true }]);
  });

  test("the tracked record is removed only for a stop that was proven", async () => {
    // Keeping a record the stop did not clear leaves a live pid for the next command to
    // chase; removing it on a failed POST claims a state change that did not happen.
    const removed: number[] = [];
    // Part A failed and the forced ladder was forbidden: nothing proves the proxy exited, so
    // the record it names must stay for the next command to chase, and the step reports no
    // change (the caller records the failure and keeps the shared teardown up).
    const failed = await stopUninstallProxy(io({
      serviceStop: "failed",
      stop: async () => false,
      removeTracked: pid => { removed.push(pid); },
    }));
    expect(removed).toEqual([]);
    expect(failed.changed).toBe(false);
    expect(failed.provenDown).toBe(false);

    const stopped = await stopUninstallProxy(io({
      stop: async () => true,
      removeTracked: pid => { removed.push(pid); },
    }));
    expect(removed).toEqual([4242]);
    expect(stopped.changed).toBe(true);
    expect(stopped.provenDown).toBe(true);
  });

  test("the receipt is finished only after the shared restore ran", async () => {
    const { completeWindowsServiceStopReceipt } = await import("../../src/service/cli-windows-stop");
    const cleared: string[] = [];
    completeWindowsServiceStopReceipt(NONCE, nonce => { cleared.push(nonce); return true; });
    expect(cleared).toEqual([NONCE]);
  });

  test("after an absent Part A a confirmed tracked stop still proves every candidate endpoint dead", async () => {
    // A confirmed stop proves the tracked proxy down, not that nothing else serves on this
    // home's ports; with no manager registered no Part B follows, so a second proxy on the
    // configured endpoint would otherwise go unseen and shared config be restored under it.
    let probes = 0;
    const live = await stopUninstallProxy(io({
      serviceStop: "absent",
      stop: async () => true,
      endpointProvenDown: async () => { probes++; return false; },
    }));
    expect(probes).toBe(1);
    expect(live.provenDown).toBe(false);
    const dead = await stopUninstallProxy(io({ serviceStop: "absent", stop: async () => true, endpointProvenDown: async () => true }));
    expect(dead.provenDown).toBe(true);
    // After a stopped Part A, Part B confirms the port, so the stop's own proof stands.
    probes = 0;
    const stopped = await stopUninstallProxy(io({ serviceStop: "stopped", stop: async () => true, endpointProvenDown: async () => { probes++; return false; } }));
    expect(probes).toBe(0);
    expect(stopped.provenDown).toBe(true);
  });

  test("the uninstall endpoint proof reads its candidates once, before the stop removes the runtime record", async () => {
    let reads = 0;
    const probed: number[] = [];
    let runtime: { port: number } | null = { port: 12000 };
    const proof = captureUninstallEndpointProof(() => { reads++; return runtime ? [{ hostname: "127.0.0.1", port: runtime.port }, { hostname: "127.0.0.1", port: 10100 }] : [{ hostname: "127.0.0.1", port: 10100 }]; },
      endpoint => { probed.push(endpoint.port); return endpoint.port === 12000 ? "dead" : "dead"; });
    runtime = null; // the tracked stop removed the runtime record
    expect(await proof()).toBe(true);
    expect(reads).toBe(1);
    expect(probed).toEqual([12000, 10100]);
    const unreadable = captureUninstallEndpointProof(() => { throw new Error("config unreadable"); }, () => "dead");
    expect(await unreadable()).toBe(false);
  });
});
