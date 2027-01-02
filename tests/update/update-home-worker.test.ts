import { expect, test } from "bun:test";
import { spawnWithResult } from "../helpers/update-mutation-spawn";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createTempHome } from "../helpers/temp-home";
import { automaticUpdateLauncherSupported, packageOnlyUpdateSucceeded, prepareWorkerUpdateHome } from "../../src/update/job-update-home";
import { join } from "node:path";
import { readUpdateJob, runGuiUpdateWorker, updateJobPath } from "../../src/update/job";
import {
  DASHBOARD_FAILURE_ARG,
  dashboardFailureMarker,
  dashboardFailureMessage,
  dashboardStopFailureMessage,
  dashboardStopMarker,
  GUI_UPDATE_FAILURE_NEXT_STEP,
  npmPhaseFailureReason,
  readDashboardFailure,
  takeDashboardFailureToken,
  takeDashboardStopToken,
} from "../../src/update/update-failure-guidance.mjs";
import { sanitizePersistedUpdateJob } from "../../src/update/job-text";
import { summarizeCommandOutput } from "../../src/update/job-command-summary";
import { planWindowsTrayUpdate } from "../../src/update/tray-update-plan.mjs";
import type { UpdateServiceHomeAuthority } from "../../src/update/service-home-policy.mjs";

// Without the check under test the worker goes on to stop and replace things. So this asks for no restart, whose
// default would end every OpenCodex process on the configured port, names a dead port, and records every seam.
// The finished snapshot shows that only the check stops the worker, and that what follows it is all replaced here.
test.each([
  ["npm", "stops nothing while a state restore is unfinished", "in-progress", []],
  ["bun", "stops nothing while a state restore is unfinished", "in-progress", []],
  ["npm", "goes on after a finished snapshot", "complete", ["tray", "update"]],
  ["bun", "goes on after a finished snapshot", "complete", ["tray", "update"]],
] as const)("a %s dashboard update %s", async (installer, _name, state, expected) => {
  const box = createTempHome("ocx-update-unfinished-restore-");
  try {
    const attempt = join(box.root, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state }));
    writeFileSync(join(box.root, "config.json"), JSON.stringify({ port: 1 }));
    const reached: string[] = [];
    const reach = <T>(name: string, value: T) => () => { reached.push(name); return value; };
    await runGuiUpdateWorker("unfinished-restore", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
        installer, updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
      platform: "win32",
      integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
      cachePreflightFn: () => ({ ok: true, reason: "" }),
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      launcherSupportsUpdateHomeFn: () => true,
      trayHandoffFn: reach("tray", planWindowsTrayUpdate({})),
      trayCommandFn: reach("tray command", { status: 0, signal: null }),
      runCommandFn: reach("update", { status: 0, signal: null }),
      spawnMutationFn: spawnWithResult(reach("spawn", { status: 0, signal: null })),
      restartIo: {
        serviceInstalledFn: () => false, listListenPidsFn: () => [], readPidFn: () => null,
        waitForPort: async () => { reached.push("port reclaim"); return false; },
        killProxyFn: reach("kill", undefined) as never,
        runService: reach("service", { status: 0 }),
        stopServiceWrappersFn: reach("service stop", false),
        restartServiceManagerFn: async () => { reached.push("service manager"); return "refused"; },
        restartAfterUpdateFn: async () => { reached.push("restart"); return false; },
      },
    });
    expect(reached).toEqual([...expected]);
    expect(readUpdateJob("unfinished-restore")).toMatchObject(expected.length ? { status: "succeeded", restarted: false }
      : { status: "failed", restarted: false, error: expect.stringContaining("Update refused") });
  } finally { box.remove(); }
});

test.each(["npm", "pnpm"] as const)("a failed %s dashboard update reports the checked Windows stop before package replacement", async installer => {
  const box = createTempHome("ocx-update-stop-report-");
  try {
    let token: string | null = null;
    await runGuiUpdateWorker("stop-report", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
        installer, updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
      platform: "win32",
      integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
      cachePreflightFn: () => ({ ok: true, reason: "" }),
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      launcherSupportsUpdateHomeFn: () => true,
      resolvePnpmOwnerFn: () => ({ ok: true, owner: { commandPath: "/fixture/pnpm", packagePath: "/fixture/package",
        globalDir: "/fixture/global", globalRoot: "/fixture/root", globalBinDir: "/fixture/bin" } }),
      resolvePnpmActiveLauncherFn: () => null,
      trayHandoffFn: () => planWindowsTrayUpdate({}),
      spawnMutationFn: spawnWithResult((node, args) => {
        const argv = [node, ...args];
        token = takeDashboardStopToken(argv, "win32");
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        expect(takeDashboardFailureToken(argv)).toMatch(/^[0-9a-f]{32}$/);
        expect(argv.at(-1)).toBe("--update-worker-result");
        const report = { schema: "ocx-stop/1", ok: false, outcome: "failed", exitCode: 1,
          serviceStopReason: "unverified-budget", message: "private-child-detail" };
        const marker = dashboardStopMarker(token, { status: 1, signal: null, stdout: JSON.stringify(report) });
        return { status: 1, signal: null, stdout: "private-launcher-output\n" + marker + "\n", stderr: "private-vendor-output" };
      }),
    });
    const job = readUpdateJob("stop-report");
    expect(job?.error).toContain("remaining time");
    expect(job?.exitCode).toBe(1);
    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain(token!);
    expect(persisted).not.toMatch(/private-(child|launcher|vendor)-/);
  } finally { box.remove(); }
});

test.each(["access-denied", "evidence-unreadable", "unbound-wrapper"] as const)(
  "a %s stop refusal keeps fixed guidance and claims no unchanged package state",
  async reason => {
    const box = createTempHome("ocx-update-stop-partial-");
    try {
      await runGuiUpdateWorker(`stop-partial-${reason}`, "latest", false, {
        checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
          installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
        platform: "win32",
        integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
        cachePreflightFn: () => ({ ok: true, reason: "" }),
        serviceHomeAuthorityFn: () => ({ kind: "same" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => planWindowsTrayUpdate({}),
        spawnMutationFn: spawnWithResult((node, args) => {
          const argv = [node, ...args];
          const token = takeDashboardStopToken(argv, "win32");
          expect(token).toMatch(/^[0-9a-f]{32}$/);
          const report = { schema: "ocx-stop/1", ok: false, outcome: "failed", exitCode: 1, serviceStopReason: reason };
          const marker = dashboardStopMarker(token, { status: 1, signal: null, stdout: JSON.stringify(report) });
          return { status: 1, signal: null, stdout: "C:\\Users\\private\\launcher\n" + marker + "\n", stderr: "private-stderr-detail" };
        }),
      });
      const job = readUpdateJob(`stop-partial-${reason}`);
      expect(job).toMatchObject({ status: "failed", exitCode: 1, error: dashboardStopFailureMessage(reason) });
      expect(job?.error).not.toMatch(/nothing\s+(?:was\s+|has\s+been\s+)?(?:changed|replaced)/i);
      const persisted = readFileSync(updateJobPath(), "utf8");
      expect(persisted).not.toContain("private");
      expect(persisted).not.toContain("C:\\\\Users");
    } finally { box.remove(); }
  },
);

test("unknown dashboard update output keeps the generic CLI fallback without leaking raw output", async () => {
  const box = createTempHome("ocx-update-unknown-output-");
  try {
    await runGuiUpdateWorker("unknown-output", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
      platform: "win32",
      integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
      cachePreflightFn: () => ({ ok: true, reason: "" }),
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      launcherSupportsUpdateHomeFn: () => true,
      trayHandoffFn: () => planWindowsTrayUpdate({}),
      spawnMutationFn: spawnWithResult((node, args) => {
        const argv = [node, ...args];
        expect(takeDashboardStopToken(argv, "win32")).toMatch(/^[0-9a-f]{32}$/);
        return { status: 1, signal: null, stdout: "C:\\Users\\private\\path vendor output", stderr: "private-stderr-detail" };
      }),
    });
    const job = readUpdateJob("unknown-output");
    expect(job).toMatchObject({ status: "failed", exitCode: 1, error: `update command failed (1). ${GUI_UPDATE_FAILURE_NEXT_STEP}` });
    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("private");
    expect(persisted).not.toContain("C:\\\\Users");
  } finally { box.remove(); }
});

test("an old delegated launcher is refused before automatic update starts", async () => {
  const box = createTempHome("ocx-update-home-worker-");
  const priorHome = process.env.HOME;
  process.env.HOME = box.root;
  mkdirSync(box.codexHome, { recursive: true });
  try {
    const events: string[] = [];
    await runGuiUpdateWorker("old-launcher", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      launcherSupportsUpdateHomeFn: (launcher, node) => {
        expect(launcher).toMatch(/bin[\\/]ocx\.mjs$/); expect(node).toBeTruthy(); events.push("probe"); return false;
      },
      runCommandFn: () => { events.push("update"); return { status: 0, signal: null }; },
    });
    expect(events).toEqual(["probe"]);
    expect(readUpdateJob("old-launcher")?.status).toBe("failed");
    expect(readUpdateJob("old-launcher")?.error).toContain("guarded recovery protocol");
  } finally {
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome;
    box.remove();
  }
});

test("package-only capability can be verified without home or Bun inspection", () => {
  const box = createTempHome("ocx-update-home-protocol-");
  try {
    mkdirSync(join(box.root, "bin")); mkdirSync(join(box.root, "src", "update"), { recursive: true });
    writeFileSync(join(box.root, "src", "update", "service-home-protocol.json"), JSON.stringify({
      schemaVersion: 1, launcherProtocolVersion: 1, entry: "__update-home-probe",
    }));
    writeFileSync(join(box.root, "src", "update", "service-home-package-only-protocol.json"), JSON.stringify({
      schemaVersion: 1, packageOnlyProtocolVersion: 2, entry: "__update-package-only-probe",
    }));
    const launcher = join(box.root, "bin", "ocx.mjs");
    writeFileSync(launcher, 'console.log(JSON.stringify({schemaVersion:1,packageOnlyProtocolVersion:2}));');
    expect(automaticUpdateLauncherSupported(launcher, process.execPath)).toBe(true);
    // A v1 launcher cannot enforce a pinned baseline; mixed-version delegation fails closed.
    writeFileSync(launcher, 'console.log(JSON.stringify({schemaVersion:1,packageOnlyProtocolVersion:1}));');
    expect(automaticUpdateLauncherSupported(launcher, process.execPath)).toBe(false);
    writeFileSync(launcher, 'console.log("malformed");');
    expect(automaticUpdateLauncherSupported(launcher, process.execPath)).toBe(false);
    writeFileSync(join(box.root, "src", "update", "service-home-package-only-protocol.json"), JSON.stringify({
      schemaVersion: 1, packageOnlyProtocolVersion: 1, entry: "__update-package-only-probe",
    }));
    const bootMarker = join(box.root, "bootstrap-ran");
    writeFileSync(launcher, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(bootMarker)}, 'executed');`);
    expect(automaticUpdateLauncherSupported(launcher, process.execPath)).toBe(false);
    expect(existsSync(bootMarker)).toBe(false); // A v1 child's bootstrap is never executed.
  } finally { box.remove(); }
});

for (const installer of ["npm", "bun"] as const) test(`worker ${installer} installs with initial unknown but never restarts`, async () => {
  const box = createTempHome("ocx-update-home-unknown-worker-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    const events: string[] = [];
    await runGuiUpdateWorker(`unknown-${installer}`, "latest", true, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer, updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => ({ kind: "unknown" }),
      resolveOwnershipFn: () => { throw new Error("restart must not acquire runtime authority"); },
      runCommandFn: (_job, bin, args) => {
        expect(args).toEqual([expect.stringMatching(/bin[\\/]ocx\.mjs$/), "update", "--tag", "latest", "--update-package-only",
          "--update-worker-home", "unknown", "--update-worker-result"]);
        expect(bin).toBeTruthy(); events.push("update"); return { status: 0, signal: null };
      },
      trayHandoffFn: () => { throw new Error("package-only must never touch the tray"); },
      trayCommandFn: () => { throw new Error("package-only must never run tray commands"); },
    });
    expect(events).toEqual(["update"]);
    const job = readUpdateJob(`unknown-${installer}`);
    expect(job).toMatchObject({ status: "succeeded", restarted: false });
    // The persisted command must survive renderSafeCommand: bare node name plus the launcher
    // path placeholder, like the ordinary npm/pnpm worker display — never an ocx literal that
    // would be withheld as an unrecognized shape.
    expect(job?.command).toBe("node <path> update --tag latest --update-package-only");
    expect(JSON.stringify(job?.log)).toContain("ownership could not be verified");
    expect(JSON.stringify(job?.log)).toContain("Restart the proxy manually");
  } finally { box.remove(); }
});

test("a child package-only success vetoes parent restart even when its own home remains matching", async () => {
  const box = createTempHome("ocx-update-home-child-result-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    let restartChecks = 0;
    await runGuiUpdateWorker("child-package-only", "latest", true, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }), launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      resolveOwnershipFn: () => { restartChecks++; throw new Error("runtime recovery forbidden"); },
      runCommandFn: (_job, _bin, args) => {
        expect(args).toContain("--update-worker-result"); return { status: 75, signal: null };
      },
    });
    expect(restartChecks).toBe(0);
    expect(readUpdateJob("child-package-only")).toMatchObject({ status: "succeeded", restarted: false });
  } finally { box.remove(); }
});

test("a spaced Windows launcher path still yields a recognizable package-only display", () => {
  // renderSafeCommand splits on \s and only accepts bare tool tokens: a raw `C:\Program Files\...`
  // display would withhold on both counts (split path, `node.exe` tool). The persisted display
  // must carry the pre-sanitized `<path>` placeholder while bin/args keep the real spaced path.
  const command = { bin: "placeholder", args: [] as string[], display: "" };
  const reports: string[] = [];
  const policy = prepareWorkerUpdateHome(command, "npm",
    "C:\\Program Files\\OpenCodex\\bin\\ocx.mjs", "node.exe", "latest",
    message => reports.push(message),
    () => ({ kind: "unknown" }),
    () => true);
  expect(policy?.packageOnly).toBe(true);
  expect(command.bin).toBe("node.exe");
  expect(command.args).toEqual([
    "C:\\Program Files\\OpenCodex\\bin\\ocx.mjs", "update", "--tag", "latest",
    "--update-package-only", "--update-worker-home", "unknown", "--update-worker-result",
  ]);
  expect(command.display).toBe("node <path> update --tag latest --update-package-only");
});

test("a home authority change after install persists the refusal as the job error", async () => {
  const box = createTempHome("ocx-update-home-late-refusal-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    let flipped = false;
    await runGuiUpdateWorker("late-refusal", "latest", true, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => flipped ? { kind: "foreign", subject: "b".repeat(64) } : { kind: "same" },
      runCommandFn: () => { flipped = true; return { status: 0, signal: null }; },
    });
    const job = readUpdateJob("late-refusal");
    expect(job).toMatchObject({ status: "failed", restarted: false });
    // The refusal text the policy reported must reach `error`, not only `log` — the dashboard
    // surfaces `error` as the failure reason.
    expect(job?.error).toContain("Automatic update restart refused");
    expect(job?.error).toContain("ocx service status");
  } finally { box.remove(); }
});

test("package-only success status is never accepted from an unmarked package manager", () => {
  expect(packageOnlyUpdateSucceeded({ args: ["add", "-g"] }, 75, false)).toBe(false);
  expect(packageOnlyUpdateSucceeded({ args: ["--update-worker-result"] }, 1, true)).toBe(false);
});

test("a home flip during the worker preflight refuses before any command is shaped", () => {
  const reports: string[] = [];
  let calls = 0;
  const command = { bin: "placeholder", args: [] as string[], display: "" };
  const policy = prepareWorkerUpdateHome(command, "npm", "C:\\ocx\\bin\\ocx.mjs", "node", "latest",
    message => reports.push(message),
    () => (calls++, calls === 1 ? { kind: "same" } : { kind: "foreign", subject: "b".repeat(64) }),
    () => true);
  // The first probe is the baseline; the flipped second probe already fails checkPackage
  // inside prepareWorkerUpdateHome, so this must refuse before any command is shaped.
  expect(policy).toBeNull();
  expect(reports.join()).toContain("Automatic update restart refused");
});

test("the guarded launcher argv carries the parent baseline; the raw bun lane stays raw", () => {
  const foreign = { kind: "foreign", subject: "b".repeat(64) } as const;
  const npm = { bin: "placeholder", args: ["C:\\ocx\\bin\\ocx.mjs", "update", "--tag", "latest"], display: "" };
  expect(prepareWorkerUpdateHome(npm, "npm", "C:\\ocx\\bin\\ocx.mjs", "node", "latest",
    () => {}, () => foreign, () => true)?.initial).toEqual(foreign);
  expect(npm.args).toEqual(["C:\\ocx\\bin\\ocx.mjs", "update", "--tag", "latest",
    "--update-worker-home", `foreign:${foreign.subject}`, "--update-worker-result"]);
  const bun = { bin: "bun", args: ["add", "-g", "@bitkyc08/opencodex@latest"], display: "" };
  expect(prepareWorkerUpdateHome(bun, "bun", "C:\\ocx\\bin\\ocx.mjs", "node", "latest",
    () => {}, () => ({ kind: "same" }), () => true)?.initial).toEqual({ kind: "same" });
  expect(bun.args).toEqual(["add", "-g", "@bitkyc08/opencodex@latest"]);
});

test("a home flip between the tray handoff and the update command refuses before replacement", async () => {
  // The raw package-manager lane cannot carry the baseline argv; the worker's own recheck
  // at the replacement boundary is the only gate. Failing it must not run the command.
  const box = createTempHome("ocx-update-home-boundary-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    let handedOff = false;
    const events: string[] = [];
    const trayCommands: string[][] = [];
    await runGuiUpdateWorker("boundary-refusal", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "bun", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => handedOff ? { kind: "foreign", subject: "b".repeat(64) } : { kind: "same" },
      trayHandoffFn: () => { handedOff = true; return { installed: true, running: true, stopBeforeReplacement: true,
        refreshAfterReplacement: true, restoreOnFailure: true, installArgs: ["tray", "install"] }; },
      trayCommandFn: (_job, _bin, args) => { trayCommands.push(args.slice(1)); return { status: 0, signal: null }; },
      runCommandFn: () => { events.push("update"); return { status: 0, signal: null }; },
    });
    expect(events).toEqual([]);
    expect(trayCommands).toEqual([["tray", "start"]]); // Only the own stopped tray is restored.
    const job = readUpdateJob("boundary-refusal");
    expect(job).toMatchObject({ status: "failed", restarted: false });
    expect(job?.error).toContain("Automatic update restart refused");
  } finally { box.remove(); }
});

for (const wasRunning of [false, true]) test(`a home flip after a successful update installs no tray artifact (previously running: ${wasRunning})`, async () => {
  const box = createTempHome("ocx-update-home-tray-gate-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    let replaced = false;
    const trayCommands: string[][] = [];
    await runGuiUpdateWorker("tray-gate", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => replaced ? { kind: "foreign", subject: "b".repeat(64) } : { kind: "same" },
      trayHandoffFn: () => ({ installed: true, running: wasRunning, stopBeforeReplacement: wasRunning,
        refreshAfterReplacement: true, restoreOnFailure: wasRunning, installArgs: ["tray", "install"] }),
      trayCommandFn: (_job, _bin, args) => { trayCommands.push(args.slice(1)); return { status: 0, signal: null }; },
      runCommandFn: (_job, _bin, args) => {
        expect(args.slice(-3)).toEqual(["--update-worker-home", "same", "--update-worker-result"]);
        replaced = true;
        return { status: 0, signal: null };
      },
    });
    // Refusal restores only the own tray stopped before replacement — no install, no refresh.
    expect(replaced).toBe(true);
    expect(trayCommands).toEqual(wasRunning ? [["tray", "start"]] : []);
    const job = readUpdateJob("tray-gate");
    expect(job).toMatchObject({ status: "failed", restarted: false });
    expect(job?.error).toContain("Automatic update restart refused");
  } finally { box.remove(); }
});

test("a stable matching home still refreshes the own tray after the update command", async () => {
  const box = createTempHome("ocx-update-home-tray-ok-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    const trayCommands: string[][] = [];
    await runGuiUpdateWorker("tray-refresh", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      launcherSupportsUpdateHomeFn: () => true,
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      trayHandoffFn: () => ({ installed: true, running: true, stopBeforeReplacement: true,
        refreshAfterReplacement: true, restoreOnFailure: true, installArgs: ["tray", "install"] }),
      trayCommandFn: (_job, _bin, args) => { trayCommands.push(args.slice(1)); return { status: 0, signal: null }; },
      runCommandFn: () => ({ status: 0, signal: null }),
    });
    expect(trayCommands).toEqual([["tray", "install"]]);
    expect(readUpdateJob("tray-refresh")).toMatchObject({ status: "succeeded", restarted: false });
  } finally { box.remove(); }
});

for (const initial of [{ kind: "absent" }, { kind: "foreign", subject: "a".repeat(64) }] as const) test(`the actual worker pins ${initial.kind} authority across the recovery lease boundary`, async () => {
  const box = createTempHome("ocx-worker-recovery-baseline-");
  mkdirSync(box.codexHome, { recursive: true });
  try {
    let home: UpdateServiceHomeAuthority = initial;
    const events: string[] = [];
    const controls: string[] = [];
    await runGuiUpdateWorker("recovery-baseline", "latest", true, {
      checkForUpdateFn: () => ({ currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest",
        installer: "bun", updateAvailable: true, canUpdate: true, command: "fixture", releaseNotesUrl: "fixture" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => ({ ok: true, reason: "ok" }),
      serviceHomeAuthorityFn: () => home,
      trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false,
        refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
      runCommandFn: () => { events.push("replacement"); return { status: 0, signal: null }; },
      // This callback runs under the restart lease, AFTER the worker's last home check,
      // immediately before finishGuiUpdateRestart calls the real restartAfterUpdate.
      resolveOwnershipFn: () => {
        events.push("restart-lease");
        home = initial.kind === "absent" ? { kind: "same" } : { kind: "foreign", subject: "b".repeat(64) };
        return { kind: "none", revision: 0 };
      },
      restartIo: {
        serviceInstalledFn: () => true, serviceViableFn: () => false,
        stopServiceWrappersFn: () => { controls.push("wrappers"); },
        waitForPort: async () => { controls.push("reclaim"); return true; },
        runService: () => { controls.push("repair"); return { status: 1 }; },
        restartServiceManagerFn: async () => { controls.push("manager"); return "failed"; },
        spawnStart: () => { controls.push("start"); }, readPidFn: () => null, listListenPidsFn: () => [],
        probeProxy: async () => false, healthTimeoutMs: 0,
      },
    });
    expect(events).toEqual(["replacement", "restart-lease"]);
    expect(controls).toEqual([]);
    expect(readUpdateJob("recovery-baseline")).toMatchObject({ status: "failed", restarted: false });
    expect(readUpdateJob("recovery-baseline")?.error).toContain("Automatic update restart refused");
  } finally { box.remove(); }
});

test.each(["service", "direct", null] as const)(
  "post-stop runtime-ownership-refused surfaces reason and proxy-restored=%s without leaking token",
  async restored => {
    const box = createTempHome("ocx-update-failure-marker-");
    try {
      let failureToken: string | null = null;
      let stopToken: string | null = null;
      await runGuiUpdateWorker(`ownership-${restored ?? "none"}`, "latest", false, {
        checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
          installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
        platform: "win32",
        integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
        cachePreflightFn: () => ({ ok: true, reason: "" }),
        serviceHomeAuthorityFn: () => ({ kind: "same" }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => planWindowsTrayUpdate({}),
        spawnMutationFn: spawnWithResult((node, args) => {
          const argv = [node, ...args];
          stopToken = takeDashboardStopToken(argv, "win32");
          failureToken = takeDashboardFailureToken(argv);
          expect(stopToken).toMatch(/^[0-9a-f]{32}$/);
          expect(failureToken).toMatch(/^[0-9a-f]{32}$/);
          expect(argv.at(-1)).toBe("--update-worker-result");
          const marker = dashboardFailureMarker(failureToken, "runtime-ownership-refused", restored);
          return {
            status: 1,
            signal: null,
            stdout: "C:\\Users\\private\\launcher preamble\n" + marker + "\n",
            stderr: "opencodex: update stopped because runtime ownership changed\n",
          };
        }),
      });
      const job = readUpdateJob(`ownership-${restored ?? "none"}`);
      expect(job).toMatchObject({
        status: "failed",
        exitCode: 1,
        error: dashboardFailureMessage({ reason: "runtime-ownership-refused", proxyRestored: restored }),
      });
      expect(job?.error).toContain("runtime ownership");
      if (restored === "service") expect(job?.error).toContain("previous background service was restored");
      if (restored === "direct") expect(job?.error).toContain("previous proxy was restarted directly");
      expect(job?.error).toContain(GUI_UPDATE_FAILURE_NEXT_STEP);
      expect(job?.log.some(line => line.includes("reason: runtime-ownership-refused") && line.includes("bytes of output withheld"))).toBe(true);
      expect(job?.log.some(line => line.includes("no recognized diagnostic fields"))).toBe(false);
      expect(job?.error).not.toContain("<withheld");
      expect(job?.log.at(-1)).not.toContain("<withheld");
      const persisted = readFileSync(updateJobPath(), "utf8");
      expect(persisted).not.toContain(failureToken!);
      expect(persisted).not.toContain(stopToken!);
      expect(persisted).not.toContain("private");
    } finally { box.remove(); }
  },
);

test("forged, mid-stream, unknown-reason, or status-0 failure markers are rejected", async () => {
  const token = "a".repeat(32);
  const wrongToken = "b".repeat(32);
  const valid = dashboardFailureMarker(token, "runtime-ownership-refused", "service")!;
  expect(valid).toBe(`ocx-dashboard-failure/1 ${token} runtime-ownership-refused proxy-restored=service`);
  expect(readDashboardFailure(valid, 1, token)).toEqual({ reason: "runtime-ownership-refused", proxyRestored: "service" });
  expect(readDashboardFailure(`preamble\n${valid}\r\n\n`, 1, token)).toEqual({ reason: "runtime-ownership-refused", proxyRestored: "service" });
  for (const bad of [
    `ocx-dashboard-failure/1 ${wrongToken} runtime-ownership-refused`,
    `${valid}\nextra trailing line`,
    `vendor: ${valid}`,
    `ocx-dashboard-failure/1 ${token} unknown-reason`,
    `ocx-dashboard-failure/1 ${token} C:\\Users\\secret`,
    `ocx-dashboard-failure/1 ${token} runtime-ownership-refused proxy-restored=other`,
    `ocx-dashboard-failure/1 ${token} runtime-ownership-refused extra`,
    `ocx-dashboard-failure/1 ${token} runtime-ownership-refused  proxy-restored=service`,
  ]) {
    expect(readDashboardFailure(bad, 1, token)).toBeNull();
  }
  expect(readDashboardFailure(valid, 0, token)).toBeNull();
  expect(readDashboardFailure(valid, null, token)).toBeNull();
  expect(readDashboardFailure(valid, 1, "not-hex")).toBeNull();
  expect(readDashboardFailure(valid, 1, null)).toBeNull();
  expect(summarizeCommandOutput("out", "err", 1, null, "C:\\Users\\secret")).toContain("no recognized diagnostic fields");

  const box = createTempHome("ocx-update-forged-failure-");
  try {
    await runGuiUpdateWorker("forged-failure", "latest", false, {
      checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
        installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
      platform: "linux",
      integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
      cachePreflightFn: () => ({ ok: true, reason: "" }),
      serviceHomeAuthorityFn: () => ({ kind: "same" }),
      launcherSupportsUpdateHomeFn: () => true,
      spawnMutationFn: spawnWithResult(() => ({
        status: 1,
        signal: null,
        stdout: `ocx-dashboard-failure/1 ${wrongToken} runtime-ownership-refused proxy-restored=service\n`,
        stderr: "private-stderr",
      })),
    });
    const job = readUpdateJob("forged-failure");
    expect(job).toMatchObject({ status: "failed", exitCode: 1, error: `update command failed (1). ${GUI_UPDATE_FAILURE_NEXT_STEP}` });
    expect(job?.log.some(line => line.includes("no recognized diagnostic fields"))).toBe(true);
  } finally { box.remove(); }
});

test.each([
  ["linux", "same", "install-dir-not-writable"],
  ["darwin", "same", "npm-swap-failed"],
  ["win32", "unknown", "pending-teardown-outstanding"],
] as const)(
  "cross-platform (%s, home=%s) launcher failure marker surfaces %s",
  async (platform, homeKind, reason) => {
    const box = createTempHome("ocx-update-xplat-failure-");
    try {
      let failureToken: string | null = null;
      await runGuiUpdateWorker(`xplat-${platform}-${homeKind}`, "latest", false, {
        checkForUpdateFn: () => ({ currentVersion: "1.0.0", latestVersion: "1.0.1", channel: "latest",
          installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
        platform,
        integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
        cachePreflightFn: () => ({ ok: true, reason: "" }),
        serviceHomeAuthorityFn: () => ({ kind: homeKind }),
        launcherSupportsUpdateHomeFn: () => true,
        trayHandoffFn: () => planWindowsTrayUpdate({}),
        spawnMutationFn: spawnWithResult((node, args) => {
          const argv = [node, ...args];
          expect(takeDashboardStopToken(argv, platform)).toBeNull();
          failureToken = takeDashboardFailureToken(argv);
          expect(failureToken).toMatch(/^[0-9a-f]{32}$/);
          expect(argv.at(-1)).toBe("--update-worker-result");
          if (homeKind === "unknown") expect(argv).toContain("--update-package-only");
          return {
            status: 1,
            signal: null,
            stdout: dashboardFailureMarker(failureToken, reason) + "\n",
            stderr: "private-launcher-stderr",
          };
        }),
      });
      const job = readUpdateJob(`xplat-${platform}-${homeKind}`);
      expect(job).toMatchObject({
        status: "failed",
        exitCode: 1,
        error: dashboardFailureMessage({ reason, proxyRestored: null }),
      });
      expect(job?.log.some(line => line.includes(`reason: ${reason}`))).toBe(true);
      expect(readFileSync(updateJobPath(), "utf8")).not.toContain(failureToken!);
    } finally { box.remove(); }
  },
);

test("every closed launcher failure reason survives persisted job sanitization and argv parsing", () => {
  const token = "d".repeat(32);
  const base = ["node", "launcher", "update", "--tag", "latest", "--update-worker-result"];
  expect(takeDashboardFailureToken([...base.slice(0, -1), DASHBOARD_FAILURE_ARG + token])).toBeNull();
  expect(takeDashboardFailureToken([...base, DASHBOARD_FAILURE_ARG + "bad"])).toBeNull();
  expect(takeDashboardFailureToken([...base, DASHBOARD_FAILURE_ARG + token, DASHBOARD_FAILURE_ARG + token])).toBeNull();
  const reasons = [
    "runtime-ownership-refused", "proxy-still-running", "home-authority-refused", "update-in-flight",
    "install-dir-not-writable", "downgrade-refused", "downgrade-recovery-unavailable", "integrity-check-failed",
    "package-manager-unresolved", "npm-cache-preflight-failed", "activation-admission-refused",
    "tray-handoff-refused", "pending-teardown-outstanding", "npm-stage-failed", "npm-verify-failed",
    "npm-compatibility-failed", "npm-authorize-failed", "npm-swap-failed", "npm-state-restore-failed",
    "npm-install-failed", "pnpm-install-failed", "credential-drain-failed",
    "post-update-service-unsettled", "post-update-restart-failed",
  ] as const;
  for (const reason of reasons) {
    for (const proxyRestored of [null, "service", "direct"] as const) {
      const marker = dashboardFailureMarker(token, reason, proxyRestored);
      expect(readDashboardFailure(marker!, 1, token)).toEqual({ reason, proxyRestored });
      const msg = dashboardFailureMessage({ reason, proxyRestored })!;
      expect(msg).toContain(GUI_UPDATE_FAILURE_NEXT_STEP);
      const sanitized = sanitizePersistedUpdateJob({
        id: "san", status: "failed", startedAt: "", updatedAt: "", currentVersion: "1.0.0", latestVersion: "1.0.1",
        channel: "latest", installer: "npm", restart: false, command: "node <path> update --tag latest",
        releaseNotesUrl: "", log: [summarizeCommandOutput("x", "y", 1, null, reason)!], error: msg,
      });
      expect(sanitized.error).toBe(msg);
      const expectedLogReason = reason === "home-authority-refused" ? "service-authority-refused" : reason;
      expect(sanitized.log[0]).toContain(`reason: ${expectedLogReason}`);
      expect(sanitized.log[0]).not.toContain("<withheld");
    }
  }
  expect(npmPhaseFailureReason("stage")).toBe("npm-stage-failed");
  expect(npmPhaseFailureReason("verify")).toBe("npm-verify-failed");
  expect(npmPhaseFailureReason("compatibility")).toBe("npm-compatibility-failed");
  expect(npmPhaseFailureReason("authorize")).toBe("npm-authorize-failed");
  expect(npmPhaseFailureReason("swap")).toBe("npm-swap-failed");
  expect(npmPhaseFailureReason("state-restore")).toBe("npm-state-restore-failed");
  expect(npmPhaseFailureReason("other")).toBe("npm-install-failed");
});

test("production bin/ocx.mjs post-stop refusal emits token-bound failure marker with proxy-restored", async () => {
  const { repoPath } = await import("../helpers/repo-root");
  const { updateSourceFunction } = await import("../helpers/update-source-body");
  const { createUpdateServiceHomePolicy } = await import("../../src/update/service-home-policy.mjs");
  const { planUpdateRuntimeHandling } = await import("../../src/update/runtime-ownership.mjs");
  const { mayLowerVersion } = await import("../../src/update/plain-downgrade-guard.mjs");
  const launcherSource = readFileSync(repoPath("bin/ocx.mjs"), "utf8");
  const start = launcherSource.indexOf("    const replacementOwnership =");
  const end = launcherSource.indexOf("    } catch (error) {", start);
  const section = launcherSource.slice(start, end);
  const token = "e".repeat(32);
  const cases = [
    ["ownership", "runtime-ownership-refused", "service"],
    ["liveness", "proxy-still-running", "direct"],
    ["home", "home-authority-refused", null],
    ["drain", "credential-drain-failed", "service"],
  ] as const;
  for (const [scenario, expectedReason, restored] of cases) {
    const stdout: string[] = [];
    const exits: number[] = [];
    let homeReads = 0;
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function run() { ${section} }`);
    await updateSourceFunction("deps", `with (deps) { ${js}; return run(); }`)({
      readOwnership: () => ({ ownership: null, ownershipUnknown: false, subjectToken: scenario === "ownership" ? "changed" : "original" }),
      planUpdateRuntimeHandling,
      serviceWasInstalled: true,
      observeSupervision: () => false,
      currentPackageRuntimeLiveness: () => (scenario === "liveness" ? "live" : "dead"),
      homePolicy: createUpdateServiceHomePolicy(() => ({ kind: scenario === "home" && ++homeReads > 1 ? "unknown" : "same" }), () => {}),
      admittedToken: "original",
      canRecoverDowngrade: () => true,
      mayLowerVersion,
      current: scenario === "drain" ? "2.0.0" : "1.0.0",
      latest: scenario === "drain" ? "1.0.0" : "2.0.0",
      drainCredentials: () => (scenario === "drain" ? "pending OAuth refresh" : null),
      closeActivationBestEffort: () => {},
      recoverStoppedRuntimeAfterFailure: () => ({ action: restored ?? "none", reason: "ok", restored }),
      releaseUpdateLease: () => {},
      trayBeforeUpdate: { restoreOnFailure: false },
      launcher: "fixture",
      runTrayLifecycle: () => {},
      emitDashboardFailure: (reason: string, proxyRestored: "service" | "direct" | null = null) => {
        const marker = dashboardFailureMarker(token, reason, proxyRestored);
        if (marker) stdout.push("\n" + marker);
      },
      console: { warn: () => {}, error: () => {} },
      process: { exit: (code: number) => { exits.push(code); throw code; } },
    }).catch((error: unknown) => { if (error !== 1) throw error; });
    expect(exits).toEqual([1]);
    expect(readDashboardFailure(stdout.join("\n"), 1, token)).toEqual({ reason: expectedReason, proxyRestored: restored });
  }
});
