import { sameHomeRestartIo, absentHomeRestartIo } from "../helpers/update-home-fixtures";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkForUpdate,
  confirmRestartAfterUpdateForTests,
  finishGuiUpdateRestart,
  npmSelfUpdateRestartEvidence,
  readUpdateJob,
  restartCommand,
  restartAfterUpdateForTests,
  runGuiUpdateWorker,
  summarizeCommandOutput,
  staleActiveUpdateJobReason,
  startUpdateJob,
  UPDATE_JOB_LEGACY_STALE_MS,
  updateExecutionCommand,
  updateJobPath,
  type UpdateJobState,
} from "../../src/update/job";
import { checkUpdatePackageIntegrity, updateCommand, updateCommandStr } from "../../src/update/index";
import { dashboardStopMarker, takeDashboardStopToken } from "../../src/update/update-failure-guidance.mjs";
import { planWindowsTrayUpdate } from "../../src/update/tray-update-plan.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { HOST_FREE_RECOVERY_IO, withoutHostProcesses } from "../helpers/update-recovery-host-free";

type SpawnResult = { status: number | null; stdout: string };
function fakeSpawn(result: SpawnResult): typeof import("node:child_process").spawnSync {
  return (() => ({ ...result, stderr: "", pid: 1, output: [], signal: null })) as never;
}

const prevHome = process.env.OPENCODEX_HOME;
let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `ocx-update-job-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  process.env.OPENCODEX_HOME = dir;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  removeTreeWithRetry(dir);
});

describe("pinned-start child cleanup", () => {
  // exitCode/signalCode are readonly on ChildProcess, but these fakes must move a child from
  // "running" to "exited" mid-test. Redeclare them as mutable rather than widening each
  // assignment with a cast, so the transitions stay type-checked.
  type FakeChild = EventEmitter & Pick<ChildProcess, "pid"> & {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  };

  async function exhaustRetries(options: {
    spawned?: (child: FakeChild) => void;
    healthWait?: (children: FakeChild[]) => void;
    reusePid?: boolean;
    healthyOnLastAttempt?: boolean;
  } = {}) {
    let now = 0;
    const children: FakeChild[] = [];
    const killed: number[] = [];
    const livenessChecks: number[] = [];
    const job: UpdateJobState = {
      id: "pinned-child-cleanup", status: "restarting",
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      currentVersion: "2.49.0", latestVersion: "2.50.0", channel: "latest",
      installer: "npm", restart: true, command: "", releaseNotesUrl: "", log: [],
    };
    writeFileSync(updateJobPath(), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 19111, hostname: "127.0.0.1" }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      waitForPort: async () => true,
      listListenPidsFn: () => [],
      preparePortForPinnedStartFn: () => {},
      waitForGhostListenClearFn: async () => ({ ok: true, accessDenied: false }),
      probeProxyIdentity: async () => null,
      probeProxy: async () => !!options.healthyOnLastAttempt && children.length === 3,
      now: () => now,
      sleepMs: async ms => {
        options.healthWait?.(children);
        now += ms;
      },
      isAliveFn: pid => {
        livenessChecks.push(pid);
        // A reused numeric PID may be live even after our own child has exited.
        return true;
      },
      spawnDetachedStartFn: () => {
        const child: FakeChild = Object.assign(new EventEmitter(), {
          pid: options.reusePid ? 4241 : 4241 + children.length, exitCode: null, signalCode: null,
        });
        children.push(child);
        options.spawned?.(child);
        return child as ChildProcess;
      },
      killProxyFn: pid => { killed.push(pid); },
    });
    expect(children).toHaveLength(3);
    return { killed, livenessChecks };
  }

  test.each([
    { name: "successful exit", exitCode: 0, signalCode: null },
    { name: "failed exit", exitCode: 1, signalCode: null },
    { name: "signal exit", exitCode: null, signalCode: "SIGTERM" as const },
  ])("never reuses a child PID after $name", async ({ exitCode, signalCode }) => {
    const result = await exhaustRetries({
      spawned: child => { child.exitCode = exitCode; child.signalCode = signalCode; },
    });
    expect(result.killed).toEqual([]);
    expect(result.livenessChecks).toEqual([]);
  });

  test("retires a child when its exit event is observed during the health wait", async () => {
    const observed = new Set<FakeChild>();
    const result = await exhaustRetries({
      healthWait: children => {
        const child = children.at(-1)!;
        if (observed.has(child)) return;
        observed.add(child);
        // Keep the fixture fields unset to exercise the event retirement independently.
        child.emit("exit", 0, null);
      },
    });
    expect(observed.size).toBe(3);
    expect(result.killed).toEqual([]);
    expect(result.livenessChecks).toEqual([]);
  });

  test("still cleans up live children before retries and after the final health timeout", async () => {
    const result = await exhaustRetries();
    expect(result.killed).toEqual([4241, 4242, 4243]);
    expect(result.livenessChecks).toEqual([4241, 4242, 4243]);
  });

  test.each(["exit", "error", "close"])("a previous child's late %s does not retire the current live child", async event => {
    const observed = new Set<FakeChild>();
    const result = await exhaustRetries({
      reusePid: true,
      healthWait: children => {
        const previous = children.at(-2);
        if (!previous || observed.has(previous)) return;
        observed.add(previous);
        previous.exitCode = 0;
        if (event === "error") previous.emit(event, new Error("late spawn error"));
        else previous.emit(event, 0, null);
      },
    });
    expect(observed.size).toBe(2);
    expect(result.killed).toEqual([4241, 4241, 4241]);
  });

  test("failed spawns retire on error and close without an exit event", async () => {
    const observed = new Set<FakeChild>();
    const result = await exhaustRetries({
      spawned: child => { Object.defineProperty(child, "pid", { value: undefined }); },
      healthWait: children => {
        const child = children.at(-1)!;
        if (observed.has(child)) return;
        observed.add(child);
        child.emit("error", new Error("spawn ENOENT"));
        // Retirement also releases this attempt's closure; an absent-PID check alone
        // would pass the kill assertions while keeping the exit handler installed.
        expect(child.listenerCount("exit")).toBe(0);
        expect(child.listenerCount("close")).toBe(0);
        child.emit("close", -1, null);
      },
    });
    expect(observed.size).toBe(3);
    expect(result.killed).toEqual([]);
    expect(result.livenessChecks).toEqual([]);
  });

  test("leaves the current child running when its health probe succeeds", async () => {
    const result = await exhaustRetries({ healthyOnLastAttempt: true });
    expect(result.killed).toEqual([4241, 4242]);
  });
});

describe("GUI update check", () => {
  test("surfaces an npm update with the launcher-safe command", () => {
    const result = checkForUpdate("latest", {
      currentVersion: () => "2.6.17",
      detectInstall: () => "npm",
      latestVersion: () => "2.6.18",
    });

    expect(result.canUpdate).toBe(true);
    expect(result.updateAvailable).toBe(true);
    expect(result.command).toContain("ocx.mjs update --tag latest");
  });

  test("reports source checkouts as manual-only", () => {
    const result = checkForUpdate("latest", {
      currentVersion: () => "2.6.17",
      detectInstall: () => "source",
      latestVersion: () => "2.6.18",
    });

    expect(result.canUpdate).toBe(false);
    expect(result.reason).toBe("source_checkout");
    expect(result.command).toBe("git pull && bun install && bun run build:gui");
  });

  test("handles registry lookup failures without claiming an update", () => {
    const result = checkForUpdate("latest", {
      currentVersion: () => "2.6.17",
      detectInstall: () => "npm",
      latestVersion: () => null,
    });

    expect(result.canUpdate).toBe(false);
    expect(result.reason).toBe("latest_unavailable");
  });

  test("treats equal versions as already current", () => {
    const result = checkForUpdate("latest", {
      currentVersion: () => "2.6.17",
      detectInstall: () => "npm",
      latestVersion: () => "2.6.17",
    });

    expect(result.canUpdate).toBe(false);
    expect(result.reason).toBe("already_latest");
  });

  test("offers a stable update from an older preview but not the same base", () => {
    const olderPreview = checkForUpdate("latest", {
      currentVersion: () => "2.8.2-preview.20260731",
      detectInstall: () => "npm",
      latestVersion: () => "2.9.1",
    });
    expect(olderPreview.updateAvailable).toBe(true);
    expect(olderPreview.canUpdate).toBe(true);

    const sameBasePreview = checkForUpdate("latest", {
      currentVersion: () => "2.9.1-preview.20260731",
      detectInstall: () => "npm",
      latestVersion: () => "2.9.1",
    });
    expect(sameBasePreview.updateAvailable).toBe(false);
    expect(sameBasePreview.canUpdate).toBe(false);
  });
});

describe("GUI update execution decisions", () => {
  test("the persistence boundary redacts profile/cache paths and UID/GID from every field", () => {
    const privateOutput = [
      String.raw`profile C:\Users\Mary Jane van der Berg\Documents\private.txt`,
      String.raw`cache C:\Users\Mary Jane van der Berg\AppData\Local\npm-cache\_logs\debug.log`,
      "/Users/Mary Jane van der Berg/.npm/_cacache/content-v2/entry",
      "uid=501 gid: 20",
    ].join("\n");

    expect(() => startUpdateJob("latest", true, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: privateOutput,
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw new Error(privateOutput); },
    })).toThrow("Could not start update worker");

    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("Mary Jane van der Berg");
    expect(persisted).not.toContain("AppData");
    expect(persisted).not.toContain("_cacache");
    expect(persisted).not.toContain("Users");
    expect(persisted).not.toMatch(/\buid\s*[=:]\s*501\b/i);
    expect(persisted).not.toMatch(/\bgid\s*[=:]\s*20\b/i);
    // Multi-line vendor output no longer crosses the boundary at all — it is replaced by a
    // shape note. The secrets are what matter here, and none of them survive.
    expect(persisted).toContain("withheld");
    expect(persisted).not.toContain("private.txt");
  });

  test("the persistence boundary survives wrapped paths and profile expansions", () => {
    // Every input here defeated the first version of the sanitizer. npm and the OS wrap long
    // paths, so a line-bound regex saw `C:\Users\` and `Mary Jane...` as unrelated fragments
    // and passed the username straight through.
    const privateOutput = [
      "profile C:\\Users\\\nMary Jane van der Berg\\Documents\\private.txt",
      String.raw`expanded %USERPROFILE%\Documents\private.txt`,
      String.raw`unc \\fileserver\share\Users\Mary Jane van der Berg\notes.txt`,
      "root /root/private.txt",
      "home $HOME/private.txt",
      // Wraps that do NOT land on a separator — these defeated the first collapse.
      "midsegment C:\\Us\\\nners\\Zoe [Admin]+\\Documents\\private.txt",
      "midname C:\\Users\\Zo\\\ne Admin\\Documents\\private.txt",
      // Indented continuations: the wrap leaves leading whitespace, which blocked keyword
      // reconstruction until the scan copy learned to drop it too.
      "unc-wrap \\\\fileserver\\share\\Us\n  ers\\Zoe [Admin]+\\notes.txt",
      "docs-wrap \\\\fileserver\\share\\Documents and Set\n\ttings\\A+B (Ops)\\notes.txt",
      "posix-wrap /Us\n  ers/\ud64d \uae38\ub3d9/private.txt",
      // A redacted path must not swallow the lines after it: the persisted log is what a user
      // reads when an update fails, and eating the diagnostics is its own kind of damage.
      "unc \\\\server\\share\\Us\n  ers\\Jane\\x",
      "KEEP diagnostic code E42",
      // Ends INSIDE the account name with no separator on the continuation.
      "terminal C:\\Users\\Z\n  oe [Admin]+",
      // A genuinely new record that contains a separator must survive.
      "unc2 \\\\server\\share\\Users\\Jane\\x",
      "UNC FOLLOW /usr/local/lib/node_modules",
      // Three consecutive wraps, and an empty continuation line — a single carry bit could not
      // cover either. These are why raw output is no longer persisted at all.
      "three C:\\Us\n  ers\\Ja\n  ne [Admin]+\\Documents\\x",
      "empty C:\\Users\\Z\n\n  oe (Blank)+",
    ].join("\n");

    expect(() => startUpdateJob("latest", true, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: privateOutput,
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw new Error(privateOutput); },
    })).toThrow("Could not start update worker");

    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("Mary Jane van der Berg");
    expect(persisted).not.toContain("USERPROFILE");
    expect(persisted).not.toContain("fileserver");
    expect(persisted).not.toMatch(/\/root\b/);
    expect(persisted).not.toMatch(/\$HOME/);
    expect(persisted).not.toContain("Zoe [Admin]+");
    expect(persisted).not.toContain("e Admin");
    expect(persisted).not.toContain("Zoe [Admin]+");
    expect(persisted).not.toContain("A+B (Ops)");
    expect(persisted).not.toContain("\ud64d \uae38\ub3d9");
    expect(persisted).not.toContain("Jane");
    expect(persisted).not.toContain("oe [Admin]+");
    expect(persisted).not.toContain("ne [Admin]+");
    expect(persisted).not.toContain("oe (Blank)+");
  });

  test.each(["npm", "pnpm"] as const)("a failed %s dashboard update reports the checked Windows stop before package replacement", async installer => {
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
      spawnUpdateFn: ((node: string, args: string[]) => {
        const argv = [node, ...args];
        token = takeDashboardStopToken(argv, "win32");
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        expect(argv.at(-1)).toBe("--update-worker-result");
        const report = { schema: "ocx-stop/1", ok: false, outcome: "failed", exitCode: 1,
          serviceStopReason: "unverified-budget", message: "private-child-detail" };
        const marker = dashboardStopMarker(token, { status: 1, signal: null, stdout: JSON.stringify(report) });
        return { status: 1, signal: null, stdout: "private-launcher-output\n" + marker + "\n", stderr: "private-vendor-output" };
      }) as typeof import("node:child_process").spawnSync,
    });
    const job = readUpdateJob("stop-report");
    expect(job?.error).toContain("remaining time");
    expect(job?.exitCode).toBe(1);
    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain(token!);
    expect(persisted).not.toMatch(/private-(child|launcher|vendor)-/);
  });

  test("a failed cache pre-flight leaves the install command unrun", async () => {
    // Behavioral proof of gate ordering. The previous version of this check compared source
    // string positions, which stays green even if the gate is unreachable or disconnected from
    // the stop. Here the install step is a spy: if the pre-flight aborts, it must never be
    // called, because reaching it means the proxy was already being torn down.
    writeFileSync(updateJobPath(), JSON.stringify({
      id: "gate-job",
      status: "running",
      channel: "latest",
      startedAt: new Date().toISOString(),
      log: [],
    }));

    let installRan = false;
    let preflightRan = false;
    await runGuiUpdateWorker("gate-job", "latest", false, {
      // Force the npm installer: this worktree is a source checkout, so the real
      // checkForUpdate aborts before the npm branch and the gate would never be reached.
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: "npm i -g opencodex@latest",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
      cachePreflightFn: () => { preflightRan = true; return { ok: false, reason: "cache_entry_foreign_owner" }; },
      runCommandFn: () => { installRan = true; return { status: 0, signal: null }; },
    });

    expect(preflightRan).toBe(true);
    expect(installRan).toBe(false);
    const job = readUpdateJob("gate-job");
    expect(job?.status).toBe("failed");
    expect(job?.error ?? "").toMatch(/cache/i);
    expect(JSON.stringify(job?.log ?? [])).toContain("before stopping the proxy");
    // Leave no job file behind: sibling tests in this file assert on the same shared path.
    rmSync(updateJobPath(), { force: true });
  });

  test("single-line UNC and custom profile roots do not leak account names", () => {
    // A shape-based code pattern let `C:\\Users\\ERROR\\.npm` echo back as a "code", and the
    // single-line path still carried `\\\\server\\home$\\Jane Doe` and `D:\\Profiles\\Mary Jane`.
    const oneLine = String.raw`unc \\server\home$\Jane Doe\private.txt; custom D:\Profiles\Mary Jane\private.txt`;

    expect(() => startUpdateJob("latest", true, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: oneLine,
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw new Error(oneLine); },
    })).toThrow("Could not start update worker");

    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("Jane Doe");
    expect(persisted).not.toContain("Mary Jane");
  });

  test("an error message naming a person is never persisted, path or not", () => {
    // The leak that survived nine rounds of path-based redaction: `spawn denied for Jane Doe`
    // contains no path, so every content test passed it through. Error text does not cross the
    // boundary at all now — only the type, a recognized code, and a byte count.
    expect(() => startUpdateJob("latest", false, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: "npm install -g opencodex@2.7.41",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw new Error("spawn denied for Jane Doe"); },
    })).toThrow("Could not start update worker");

    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("Jane Doe");
    expect(persisted).toContain("bytes withheld");
    // The command shape survives: it is rendered from validated parts, not copied.
    expect(persisted).toContain("opencodex@2.7.41");
  });

  test("a renamed error cannot smuggle a name through the type field", () => {
    // `Error.name` is writable, so it is external text exactly like the message. Reporting it
    // verbatim put the caller's chosen string straight into the persisted record.
    const renamed = new Error("spawn denied for Jane Doe");
    renamed.name = "Jane Doe";

    expect(() => startUpdateJob("latest", false, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "npm",
        updateAvailable: true,
        canUpdate: true,
        command: "npm install -g opencodex@2.7.41",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw renamed; },
    })).toThrow("Could not start update worker");

    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("Jane Doe");
    expect(persisted).toContain("bytes withheld");
  });

  test("npm failures stay diagnosable: named fields survive, paths do not", () => {
    // Captured from real `npm install` failures. npm's output is STRUCTURED —
    // `npm error <field> <value>`, one field per line — so the useful parts can be read by
    // name instead of reproduced as text. Withholding the whole stream made a failed update
    // undebuggable; this keeps the cause and drops the paths.
    const eacces = [
      "npm error code EACCES",
      "npm error syscall mkdir",
      "npm error path /Users/Jane Doe/.npm/_cacache/tmp/x",
      "npm error errno -13",
      "npm error Error: EACCES: permission denied, mkdir '/Users/Jane Doe/.npm/x'",
      "npm error     at async mkdir (node:internal/fs/promises:859:10)",
    ].join("\n");

    const summary = summarizeCommandOutput("", eacces, 1, null);

    // The cause is legible.
    expect(summary).toContain("code: EACCES");
    expect(summary).toContain("syscall: mkdir");
    expect(summary).toContain("errno: -13");
    // The paths and the account name are not.
    expect(summary).not.toContain("Jane Doe");
    expect(summary).not.toContain("_cacache");
    expect(summary).not.toContain("promises:859");

    // A registry URL is a legitimate diagnostic and carries no local path.
    const e404 = [
      "npm error code E404",
      "npm error 404 Not Found - GET https://registry.npmjs.org/nope - Not found",
      "npm error A complete log of this run can be found in: /Users/Jane Doe/.npm/_logs/x.log",
    ].join("\n");
    const notFound = summarizeCommandOutput("", e404, 1, null);
    expect(notFound).toContain("code: E404");
    expect(notFound).not.toContain("Jane Doe");

    // An unrecognized code is not echoed: `npm error code TOTALLY-MADE-UP` must not pass.
    const bogus = summarizeCommandOutput("", "npm error code NOTAREALCODE", 1, null);
    expect(bogus).not.toContain("NOTAREALCODE");

    // The registry host survives — that is the diagnostic — but never the URL path, which can
    // name a private scope, and never userinfo, which is a credential.
    expect(notFound).toContain("registry.npmjs.org");
    const scoped = summarizeCommandOutput("", "npm error 404 Not Found - GET https://registry.npmjs.org/@janedoe-private/pkg", 1, null);
    expect(scoped).not.toContain("janedoe-private");
    // Userinfo in a registry URL is a credential. Assembled rather than written literally so
    // the privacy scanner does not read the fixture itself as an embedded secret.
    const userinfoUrl = `https://Jane:secret${"@"}registry.npmjs.org/x`;
    const credentialed = summarizeCommandOutput("", `npm error 404 GET ${userinfoUrl}`, 1, null);
    expect(credentialed).not.toContain("Jane");
    expect(credentialed).not.toContain("secret");
  });

  test("an allowlisted field name does not make its value safe", () => {
    // The gap after the first attempt: field NAMES were allowlisted while VALUES stayed
    // free-form, so `npm error syscall janedoe` walked straight through a recognized field.
    // Every field is now rendered from a validated value, never echoed.
    const forged = [
      "npm error syscall janedoe",
      "npm error errno JaneDoe",
      "npm error notarget No matching version found for Jane Doe",
      "NpM ErRoR SyScAlL JaneDoe",
    ].join("\n");

    const summary = summarizeCommandOutput("", forged, 1, null);
    expect(summary).not.toContain("janedoe");
    expect(summary).not.toContain("JaneDoe");
    expect(summary).not.toContain("Jane Doe");
    // The one field that still reports does so as a fixed phrase with no borrowed text.
    expect(summary).toContain("no matching version");

    // No package spec is echoed at all. `name@version` matches an email address; pinning the
    // name to our own package still left the VERSION free, and a semver prerelease identifier
    // can encode anything (`@bitkyc08/opencodex@99.99.99-JaneDoe`). `code: ETARGET` plus the
    // bare fact is the diagnostic that matters.
    for (const line of [
      "npm error notarget No matching version found for jane.doe@example.com",
      "npm error notarget No matching version found for @bitkyc08/opencodex@99.99.99-JaneDoe",
    ]) {
      const out = summarizeCommandOutput("", line, 1, null);
      expect(out).toContain("no matching version");
      expect(out).not.toContain("JaneDoe");
      expect(out).not.toContain("jane.doe");
    }

    // Registry hosts are an allowlist, not a shape: an arbitrary hostname is a disclosure
    // channel even when it parses cleanly.
    const foreign = summarizeCommandOutput("", "npm error 404 GET https://janedoe.example/private", 1, null);
    expect(foreign).not.toContain("janedoe");
    expect(foreign).toContain("HTTP 404");

    // Node exceptions use the same vocabulary rather than a shape check.
    const hostile = Object.assign(new Error("boom"), { syscall: "janedoe", errno: "JaneDoe" });
    expect(() => startUpdateJob("latest", false, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest", installer: "npm",
        updateAvailable: true, canUpdate: true, command: "npm install -g opencodex@2.7.41",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw hostile; },
    })).toThrow("Could not start update worker");
    const persisted = readFileSync(updateJobPath(), "utf8");
    expect(persisted).not.toContain("janedoe");
    expect(persisted).not.toContain("JaneDoe");
  });

  test("npm worker uses the Node launcher update path", () => {
    const cmd = updateExecutionCommand("npm", "preview", "/pkg/bin/ocx.mjs");
    expect(cmd.bin).toMatch(/^node/);
    expect(cmd.args).toEqual(["/pkg/bin/ocx.mjs", "update", "--tag", "preview"]);
  });

  test("pnpm worker uses the Node launcher update path", () => {
    const cmd = updateExecutionCommand("pnpm", "latest", "/pkg/bin/ocx.mjs");
    expect(cmd.bin).toMatch(/^node/);
    expect(cmd.args).toEqual(["/pkg/bin/ocx.mjs", "update", "--tag", "latest"]);
  });

  test("pnpm GUI worker passes the verified active launcher into restart recovery", async () => {
    const activeLauncher = "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs";
    let restartLauncher = "";
    let now = 0;
    await runGuiUpdateWorker("pnpm-active-launcher", "latest", true, {
      launcherSupportsUpdateHomeFn: () => true,
      // Pin the worker's home policy the way the restart IO already does: without this the
      // real inspector answers foreign on any host with a registered service and the job
      // fails before the restart path this test measures.
      serviceHomeAuthorityFn: () => ({ kind: "absent" }),
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "pnpm",
        updateAvailable: true,
        canUpdate: true,
        command: "node /old/bin/ocx.mjs update --tag latest",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      resolvePnpmOwnerFn: () => ({
        ok: true as const,
        owner: {
          commandPath: "/pnpm/owner/bin/pnpm",
          packagePath: "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex",
          globalDir: "/pnpm/owner/global",
          globalRoot: "/pnpm/owner/global/v11",
          globalBinDir: "/pnpm/owner/bin",
        },
      }),
      resolvePnpmActiveLauncherFn: () => activeLauncher,
      integrityFn: () => ({ ok: true as const, integrity: "sha512-testfixturevalue000000000" }),
      runCommandFn: () => ({ status: 0, signal: null }),
      restartIo: {
        ...absentHomeRestartIo,
        serviceInstalledFn: () => false,
        restartAfterUpdateFn: async (_job, _captured, io) => {
          restartLauncher = io?.packageLauncherPathFn?.() ?? "";
        },
        probeProxy: async () => true,
        probeProxyIdentity: async () => ({ pid: 4242, version: "2.7.41" }),
        now: () => now,
        sleepMs: async ms => { now += ms; },
      },
    });
    expect(restartLauncher).toBe(activeLauncher);
    expect(readUpdateJob("pnpm-active-launcher")?.status).toBe("succeeded");
  });

  test("restart command separates service and direct proxy modes", () => {
    expect(restartCommand(true, "npm", "/pkg/bin/ocx.mjs")).toMatchObject({
      mode: "service",
      args: ["/pkg/bin/ocx.mjs", "service", "repair"],
    });
    expect(restartCommand(false, "npm", "/pkg/bin/ocx.mjs")).toMatchObject({
      mode: "proxy",
      args: ["/pkg/bin/ocx.mjs", "start"],
    });
    expect(restartCommand(true, "pnpm", "/pkg/bin/ocx.mjs")).toMatchObject({
      mode: "service",
      args: ["/pkg/bin/ocx.mjs", "service", "repair"],
    });
  });

  test("restart recovery uses the verified active launcher for direct and service paths", async () => {
    const activeLauncher = "/pnpm/owner/global/v11/node_modules/@bitkyc08/opencodex/bin/ocx.mjs";
    const directJob: UpdateJobState = {
      id: "restart-active-launcher-direct",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "pnpm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(directJob.id), JSON.stringify(directJob));
    let directLauncher = "";
    await restartAfterUpdateForTests(directJob, { port: 19001, hostname: "127.0.0.1" }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      packageLauncherPathFn: () => activeLauncher,
      listListenPidsFn: () => [],
      waitForPort: async () => true,
      spawnStart: (_job, _installer, _port, launcher) => { directLauncher = launcher ?? ""; },
    });
    expect(directLauncher).toBe(activeLauncher);

    const serviceJob = { ...directJob, id: "restart-active-launcher-service" };
    writeFileSync(updateJobPath(serviceJob.id), JSON.stringify(serviceJob));
    let serviceArgs: string[] = [];
    await restartAfterUpdateForTests(serviceJob, { port: 19002, hostname: "127.0.0.1" }, {
      ...sameHomeRestartIo,
      serviceInstalledFn: () => true,
      packageLauncherPathFn: () => activeLauncher,
      listListenPidsFn: () => [],
      waitForPort: async () => true,
      runService: (_job, _bin, args) => {
        serviceArgs = args;
        return { status: 0 };
      },
      serviceViableFn: () => true,
      probeProxy: async () => true,
      serviceHealthTimeoutMs: 1_000,
    });
    expect(serviceArgs).toEqual([activeLauncher, "service", "repair"]);
  });

  test("service restart is not skipped when the listener scan fails", async () => {
    let serviceRuns = 0;
    const serviceArgs: string[][] = [];
    const job: UpdateJobState = {
      id: "svc-scan-failure",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.10.2",
      latestVersion: "2.10.3",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
      releaseNotesUrl: "",
    };
    writeFileSync(updateJobPath(), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 19997, hostname: "127.0.0.1" }, {
      ...sameHomeRestartIo,
      serviceInstalledFn: () => true,
      serviceViableFn: () => true,
      waitForPort: async () => false,
      listListenPidsFn: () => [],
      scanListenPidsFn: () => ({ ok: false, error: "listener tools unavailable" }),
      runService: (_job, _bin, args) => {
        serviceRuns += 1;
        serviceArgs.push(args);
        return { status: 0 };
      },
      spawnStart: () => {},
      probeProxy: async () => true,
    });
    expect(serviceRuns).toBe(1);
    expect(serviceArgs[0]).toContain("repair");
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("Skipping service reinstall after reclaim timeout"),
    )).toBe(false);
  });

  test("proxy restart pins --port so post-update start does not hop to an ephemeral port", () => {
    const proxy = restartCommand(false, "npm", "/pkg/bin/ocx.mjs", 10100);
    expect(proxy.mode).toBe("proxy");
    expect(proxy.args).toEqual(["/pkg/bin/ocx.mjs", "start", "--port", "10100"]);
    expect(proxy.display).toContain("start --port 10100");
    // The service refresh takes no --port at the argv level; wrappers bake it via OCX_BAKE_PORT.
    expect(restartCommand(true, "npm", "/pkg/bin/ocx.mjs", 10100).args).toEqual([
      "/pkg/bin/ocx.mjs", "service", "repair",
    ]);
  });

  test("restart waits on the captured pre-update port unconditionally and pins the spawn to it", async () => {
    // The stop-first update flow clears pid/runtime state before restartAfterUpdate runs,
    // so the wait must fire even with no readable pid — driven here via the io seam.
    const waited: Array<{ port: number; hostname: string; opts?: { killOcxHolders?: boolean; onlyKillPids?: number[]; killAllOcxOnPort?: boolean } }> = [];
    const spawned: Array<{ port?: number }> = [];
    const job: UpdateJobState = {
      id: "restart-io",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.6.17",
      latestVersion: "2.6.18",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 12345, hostname: "127.0.0.1" }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false, // drive the proxy-mode branch regardless of host state
      listListenPidsFn: () => [],
      waitForPort: async (port, hostname, opts) => {
        waited.push({
          port,
          hostname: hostname ?? "",
          opts: {
            killOcxHolders: opts?.killOcxHolders,
            onlyKillPids: opts?.onlyKillPids,
            killAllOcxOnPort: (opts as { killAllOcxOnPort?: boolean } | undefined)?.killAllOcxOnPort,
          },
        });
        return true;
      },
      spawnStart: (_job, _installer, port) => {
        spawned.push({ port });
      },
    });
    expect(waited).toEqual([{
      port: 12345,
      hostname: "127.0.0.1",
      opts: { killOcxHolders: true, onlyKillPids: [], killAllOcxOnPort: true },
    }]);
    expect(spawned).toEqual([{ port: 12345 }]);
  });

  test("restart reclaim allowlists the trusted oldPid and kills any ocx on the port", async () => {
    const optsSeen: Array<{ killOcxHolders?: boolean; onlyKillPids?: number[]; killAllOcxOnPort?: boolean }> = [];
    const job: UpdateJobState = {
      id: "restart-oldpid",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.39",
      latestVersion: "2.7.40",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1", oldPid: 4242 }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      listListenPidsFn: () => [],
      waitForPort: async (_port, _hostname, opts) => {
        optsSeen.push({
          killOcxHolders: opts?.killOcxHolders,
          onlyKillPids: opts?.onlyKillPids,
          killAllOcxOnPort: (opts as { killAllOcxOnPort?: boolean } | undefined)?.killAllOcxOnPort,
        });
        return true;
      },
      spawnStart: () => {},
    });
    expect(optsSeen).toEqual([{ killOcxHolders: true, onlyKillPids: [4242], killAllOcxOnPort: true }]);
  });

  test("restart reclaim also allowlists leftover ocx listeners on the captured port", async () => {
    const optsSeen: number[][] = [];
    const job: UpdateJobState = {
      id: "restart-leftover-ocx",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.39",
      latestVersion: "2.7.40",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 19111, hostname: "127.0.0.1", oldPid: 100 }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      // Simulate a respawned bun child that is not the pre-update PID.
      listListenPidsFn: () => [100, 200],
      verifyOcxFn: (pid) => (pid === 100 || pid === 200 ? pid : null),
      waitForPort: async (_port, _hostname, opts) => {
        optsSeen.push([...(opts?.onlyKillPids ?? [])].sort((a, b) => a - b));
        return true;
      },
      spawnStart: () => {},
    });
    expect(optsSeen).toEqual([[100, 200]]);
  });

  test("restart refuses to spawn when a live holder still owns the captured port", async () => {
    const spawned: Array<{ port?: number }> = [];
    const job: UpdateJobState = {
      id: "restart-busy",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.39",
      latestVersion: "2.7.40",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1", oldPid: 100 }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      waitForPort: async () => false,
      listListenPidsFn: () => [555],
      isAliveFn: pid => pid === 555,
      spawnStart: (_job, _installer, port) => {
        spawned.push({ port });
      },
    });
    expect(spawned).toEqual([]);
    const saved = readUpdateJob(job.id);
    expect(saved?.log.some(line => line.includes("Live holder(s) remain"))).toBe(true);
  });

  test("restart attempts pinned start when reclaim times out with only dead holders", async () => {
    const spawned: Array<{ port?: number }> = [];
    const job: UpdateJobState = {
      id: "restart-busy-dead",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.39",
      latestVersion: "2.7.40",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    await restartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1", oldPid: 100 }, {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      waitForPort: async () => false,
      listListenPidsFn: () => [100],
      isAliveFn: () => false,
      spawnStart: (_job, _installer, port) => {
        spawned.push({ port });
      },
    });
    expect(spawned).toEqual([{ port: 10100 }]);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("waiting for ghost LISTEN rows to clear before pinned start"))).toBe(true);
  });

  test("service restart waits on the captured port and clears OCX_BAKE_PORT after install", async () => {
    const waited: Array<{ port: number; hostname: string }> = [];
    const bakeDuringInstall: string[] = [];
    const job: UpdateJobState = {
      id: "restart-svc",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.26",
      latestVersion: "2.7.28",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const prev = process.env.OCX_BAKE_PORT;
    delete process.env.OCX_BAKE_PORT;
    try {
      await withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 18765, hostname: "127.0.0.1" }, {
        ...HOST_FREE_RECOVERY_IO,
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        serviceViableFn: () => true,
        // The service-recovery gate now asks the port before skipping the direct-start
        // fallback. This test is about the OCX_BAKE_PORT lifecycle, not the recovery
        // decision, so answer the probe rather than letting it reach a real socket:
        // without it the run falls through to the direct-start path, calls waitFn a
        // second time, and times out on the ghost-LISTEN wait.
        probeProxy: async () => true,
        waitForPort: async (port, hostname) => {
          waited.push({ port, hostname: hostname ?? "" });
          expect(process.env.OCX_BAKE_PORT).toBeUndefined();
          return true;
        },
        runService: () => {
          bakeDuringInstall.push(process.env.OCX_BAKE_PORT ?? "");
          return { status: 0 };
        },
      }));
      expect(waited).toEqual([{ port: 18765, hostname: "127.0.0.1" }]);
      expect(bakeDuringInstall).toEqual(["18765"]);
      expect(process.env.OCX_BAKE_PORT).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.OCX_BAKE_PORT;
      else process.env.OCX_BAKE_PORT = prev;
    }
  });

  test("service reinstall failure falls back to a direct proxy start", async () => {
    const spawned: Array<{ port: number }> = [];
    const job: UpdateJobState = {
      id: "svc-fallback",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.26",
      latestVersion: "2.7.28",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const prevService = process.env.OCX_SERVICE;
    delete process.env.OCX_SERVICE;
    try {
      await withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 19999, hostname: "127.0.0.1" }, {
        ...HOST_FREE_RECOVERY_IO,
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        serviceViableFn: () => false,
        waitForPort: async () => true,
        runService: () => ({ status: 1 }),
        spawnStart: (_job, _installer, port) => {
          spawned.push({ port: port ?? 0 });
        },
      }));
      // The fallback must fire: direct proxy start instead of throwing.
      expect(spawned).toEqual([{ port: 19999 }]);
    } finally {
      if (prevService === undefined) delete process.env.OCX_SERVICE;
      else process.env.OCX_SERVICE = prevService;
    }
  });

  // 260804 #970: the Windows GUI update worker (OCX_SERVICE=1, never elevated) used to
  // skip the service refresh entirely, because it ran `service install` whose scheduler
  // path always reaches `schtasks /create`. `repair` never calls /create, so the skip's
  // reason is gone and the dashboard-triggered update — the most common Windows path —
  // must actually refresh the service. Ablate by restoring the unconditional skip:
  // runService is then never called and this goes red.
  test("a non-elevated Windows update worker repairs the service instead of skipping it", async () => {
    const ranService: string[][] = [];
    const serviceTimeouts: number[] = [];
    const spawned: Array<{ port: number }> = [];
    const job: UpdateJobState = {
      id: "svc-win-repair",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const prevService = process.env.OCX_SERVICE;
    process.env.OCX_SERVICE = "1";
    try {
      await withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 19998, hostname: "127.0.0.1" }, {
        ...HOST_FREE_RECOVERY_IO,
        platform: "win32",
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        serviceViableFn: () => true,
        waitForPort: async () => true,
        probeProxy: async () => true,
        runService: (_j, _bin, args, timeoutMs) => {
          ranService.push(args);
          serviceTimeouts.push(timeoutMs);
          return { status: 0 };
        },
        spawnStart: (_job, _installer, port) => {
          spawned.push({ port: port ?? 0 });
        },
      }));
      // The refresh ran, and it ran the non-registering subcommand.
      expect(ranService.length).toBe(1);
      expect(ranService[0]).toContain("repair");
      expect(ranService[0]).not.toContain("install");
      expect(serviceTimeouts).toEqual([150_000]);
    } finally {
      if (prevService === undefined) delete process.env.OCX_SERVICE;
      else process.env.OCX_SERVICE = prevService;
    }
  });

  test("a timed-out Windows repair never starts a competing foreground proxy", async () => {
    const spawned: number[] = [];
    const job: UpdateJobState = {
      id: "svc-win-timeout",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
      releaseNotesUrl: "",
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));

    await expect(withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 19010, hostname: "127.0.0.1" }, {
      ...HOST_FREE_RECOVERY_IO,
      platform: "win32",
      ...sameHomeRestartIo,
      serviceInstalledFn: () => true,
      serviceViableFn: () => true,
      waitForPort: async () => true,
      runService: () => ({ status: null, signal: "SIGTERM", timedOut: true }),
      spawnStart: (_job, _installer, port) => { spawned.push(port ?? 0); },
      probeProxy: async () => false,
    }))).rejects.toThrow(/state unknown.*refusing a competing direct start/i);
    expect(spawned).toEqual([]);
    const log = readUpdateJob(job.id)?.log.join("\n") ?? "";
    expect(log).toContain("refusing a competing direct start");
    expect(log).not.toContain("falling back to a direct proxy start");
  });

  test("service reinstall exit 0 with non-viable assets falls back to direct start", async () => {
    const spawned: Array<{ port: number }> = [];
    const job: UpdateJobState = {
      id: "svc-stale-fallback",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const prevService = process.env.OCX_SERVICE;
    delete process.env.OCX_SERVICE;
    try {
      await withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 19100, hostname: "127.0.0.1" }, {
        ...HOST_FREE_RECOVERY_IO,
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        // Installed but stale/missing assets — the status line users see after a dead update.
        serviceViableFn: () => false,
        waitForPort: async () => true,
        runService: () => ({ status: 0 }),
        spawnStart: (_job, _installer, port) => {
          spawned.push({ port: port ?? 0 });
        },
      }));
      expect(spawned).toEqual([{ port: 19100 }]);
      expect(readUpdateJob(job.id)?.log.some(line =>
        line.includes("not viable") && line.includes("direct proxy start"),
      )).toBe(true);
    } finally {
      if (prevService === undefined) delete process.env.OCX_SERVICE;
      else process.env.OCX_SERVICE = prevService;
    }
  });

  test("dashboard update recovery does not require a Background Service", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "no-bg-service-recovery",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await withoutHostProcesses(() => finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 501 },
      "npm",
      {
        ...HOST_FREE_RECOVERY_IO,
        // No Background Service installed — interactive dashboard update must still recover.
        ...absentHomeRestartIo,
        serviceInstalledFn: () => false,
        serviceViableFn: () => false,
        waitForPort: async () => true,
        spawnStart: () => { restartCalls += 1; },
        probeProxy: async () => restartCalls > 0,
        probeProxyIdentity: async () => (
          restartCalls > 0 ? { pid: 777, version: "2.7.43" } : null
        ),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
      },
    ));
    expect(ok).toBe(true);
    expect(restartCalls).toBe(1);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("skipping redundant restart"))).toBe(false);
  });

  test("restart confirmation fails when the proxy never becomes healthy", async () => {
    let now = 0;
    const job: UpdateJobState = {
      id: "restart-health-timeout",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.32",
      latestVersion: "2.7.33",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await confirmRestartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1" }, {
      probeProxy: async () => false,
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
    });
    expect(ok).toBe(false);
    expect(readUpdateJob(job.id)).toMatchObject({
      status: "failed",
      restarted: false,
      error: "proxy restart never became healthy on 127.0.0.1:10100",
    });
  });

  test("restart confirmation fails when the proxy dies during the stability window", async () => {
    let now = 0;
    const job: UpdateJobState = {
      id: "restart-health-flap",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.32",
      latestVersion: "2.7.33",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await confirmRestartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1" }, {
      probeProxy: async () => now < 12_000,
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
    });
    expect(ok).toBe(false);
    expect(readUpdateJob(job.id)).toMatchObject({
      status: "failed",
      restarted: false,
      error: "proxy restart became unhealthy on 127.0.0.1:10100",
    });
  });

  test("restart confirmation succeeds only after the proxy stays healthy through the stability window", async () => {
    let now = 0;
    const job: UpdateJobState = {
      id: "restart-health-ok",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.32",
      latestVersion: "2.7.33",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await confirmRestartAfterUpdateForTests(job, { port: 10100, hostname: "127.0.0.1" }, {
      probeProxy: async () => now >= 1_000,
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
    });
    expect(ok).toBe(true);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("stayed healthy for 15s after restart"))).toBe(true);
  });

  test("restart confirmation makes a final health probe at the arrival deadline", async () => {
    let now = 0;
    const job: UpdateJobState = {
      id: "restart-health-deadline",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));

    const ok = await confirmRestartAfterUpdateForTests(
      job,
      { port: 10100, hostname: "127.0.0.1" },
      {
        probeProxy: async () => now >= 30_000,
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
      },
    );

    expect(ok).toBe(true);
    expect(now).toBe(45_000);
  });

  test("npm finish accepts a replacement that becomes healthy after the old cutoff", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "npm-late-self-restart",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.42",
      latestVersion: "2.7.43",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));

    const ok = await finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 111 },
      "npm",
      {
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        // Soft-probe path only runs when a live listen owner exists.
        listListenPidsFn: () => [222],
        isAliveFn: () => true,
        probeProxy: async () => now >= 15_250,
        probeProxyIdentity: async () => (
          now >= 15_250 ? { pid: 222, version: "2.7.43" } : null
        ),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
        restartAfterUpdateFn: async () => { restartCalls += 1; },
      },
    );

    expect(ok).toBe(true);
    expect(restartCalls).toBe(0);
    expect(now).toBe(30_250);
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("stayed healthy for 15s after restart"),
    )).toBe(true);
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("skipping redundant restart") && line.includes("pid changed"),
    )).toBe(true);
  });

  test("npm finish skips redundant restart when service self-update left a replaced healthy proxy", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "npm-skip-redundant",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 111 },
      "npm",
      {
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        listListenPidsFn: () => [222],
        isAliveFn: () => true,
        probeProxy: async () => true,
        probeProxyIdentity: async () => ({ pid: 222, version: "2.7.41" }),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
        restartAfterUpdateFn: async () => { restartCalls += 1; },
      },
    );
    expect(ok).toBe(true);
    expect(restartCalls).toBe(0);
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("skipping redundant restart") && line.includes("10100") && line.includes("pid changed"),
    )).toBe(true);
  });

  test("npm finish fails when stale PID survives a no-op explicit restart", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "npm-stale-healthy",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 111 },
      "npm",
      {
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        listListenPidsFn: () => [111],
        isAliveFn: pid => pid === 111,
        // Soft probe stays healthy (old process). Explicit restart is a no-op.
        probeProxy: async () => true,
        probeProxyIdentity: async () => ({ pid: 111, version: "2.7.40" }),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
        restartAfterUpdateFn: async () => {
          restartCalls += 1;
          now = 0;
        },
      },
    );
    expect(ok).toBe(false);
    expect(restartCalls).toBe(1);
    expect(readUpdateJob(job.id)).toMatchObject({
      status: "failed",
      restarted: false,
    });
    expect(readUpdateJob(job.id)?.error).toContain("still the pre-update PID");
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("still the pre-update PID") && line.includes("performing explicit restart"),
    )).toBe(true);
  });

  test("npm finish succeeds when explicit restart yields a new PID at the target version", async () => {
    let now = 0;
    let restartCalls = 0;
    let livePid = 111;
    let liveVersion = "2.7.40";
    const job: UpdateJobState = {
      id: "npm-explicit-replaced",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 111 },
      "npm",
      {
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        listListenPidsFn: () => [livePid],
        isAliveFn: () => true,
        probeProxy: async () => true,
        probeProxyIdentity: async () => ({ pid: livePid, version: liveVersion }),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
        restartAfterUpdateFn: async () => {
          restartCalls += 1;
          livePid = 222;
          liveVersion = "2.7.41";
          now = 0;
        },
      },
    );
    expect(ok).toBe(true);
    expect(restartCalls).toBe(1);
    expect(readUpdateJob(job.id)?.status).not.toBe("failed");
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("Proxy restart confirmed") && line.includes("pid changed"),
    )).toBe(true);
  });

  test("npm finish fails when port reclaim leaves a live pre-update holder", async () => {
    let now = 0;
    const job: UpdateJobState = {
      id: "npm-reclaim-stale",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(
      job,
      { port: 10100, hostname: "127.0.0.1", oldPid: 111 },
      "npm",
      {
        // Live holder after reclaim timeout — must not spawn a second listener.
        ...absentHomeRestartIo,
        serviceInstalledFn: () => false,
        waitForPort: async () => false,
        listListenPidsFn: () => [111],
        isAliveFn: pid => pid === 111,
        spawnStart: () => {
          throw new Error("must not spawn when a live holder remains");
        },
        probeProxy: async () => true,
        probeProxyIdentity: async () => ({ pid: 111, version: "2.7.40" }),
        now: () => now,
        sleepMs: async (ms) => { now += ms; },
      },
    );
    expect(ok).toBe(false);
    expect(readUpdateJob(job.id)).toMatchObject({
      status: "failed",
      restarted: false,
    });
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("Live holder(s) remain"))).toBe(true);
  });

  test("npm finish skips the soft probe for direct installs and restarts immediately", async () => {
    let now = 0;
    let restartCalls = 0;
    let nowBeforeRestart = -1;
    const job: UpdateJobState = {
      id: "npm-direct-immediate",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(job, { port: 10100, hostname: "127.0.0.1" }, "npm", {
      ...absentHomeRestartIo,
      serviceInstalledFn: () => false,
      probeProxy: async () => {
        // Only becomes healthy after the explicit restart (launcher printed `ocx start` only).
        return restartCalls > 0;
      },
      probeProxyIdentity: async () => (
        restartCalls > 0 ? { pid: 333, version: "2.7.41" } : null
      ),
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
      restartAfterUpdateFn: async () => {
        nowBeforeRestart = now;
        restartCalls += 1;
        now = 0;
      },
    });
    expect(ok).toBe(true);
    expect(restartCalls).toBe(1);
    // Soft probe-first must not run — otherwise the clock would advance before restart.
    expect(nowBeforeRestart).toBe(0);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("skipping redundant restart"))).toBe(false);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("npm self-update did not leave"))).toBe(false);
  });

  test("npm finish falls back to explicit restart when self-update left the proxy down", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "npm-fallback-restart",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(job, { port: 10100, hostname: "127.0.0.1" }, "npm", {
      ...sameHomeRestartIo,
      serviceInstalledFn: () => true,
      listListenPidsFn: () => [],
      // Soft probe times out (proxy down after npm update); confirm after explicit restart succeeds.
      probeProxy: async () => restartCalls > 0,
      probeProxyIdentity: async () => (
        restartCalls > 0 ? { pid: 444, version: "2.7.41" } : null
      ),
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
      restartAfterUpdateFn: async () => {
        restartCalls += 1;
        now = 0; // reset clock so post-restart health wait has a fresh window
      },
    });
    expect(ok).toBe(true);
    expect(restartCalls).toBe(1);
    expect(readUpdateJob(job.id)?.log.some(line =>
      line.includes("performing explicit restart"),
    )).toBe(true);
  });

  test("npm finish probes /healthz when listener scan fails instead of assuming no listener", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "npm-scan-fail-probe",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(job, { port: 10100, hostname: "127.0.0.1", oldPid: 111 }, "npm", {
      ...sameHomeRestartIo,
      serviceInstalledFn: () => true,
      scanListenPidsFn: () => ({ ok: false, error: "lsof/netstat unavailable" }),
      probeProxy: async () => true,
      probeProxyIdentity: async () => ({ pid: 222, version: "2.7.41" }),
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
      restartAfterUpdateFn: async () => { restartCalls += 1; },
    });
    expect(ok).toBe(true);
    expect(restartCalls).toBe(0);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("Listener scan inconclusive"))).toBe(true);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("skipping redundant restart"))).toBe(true);
  });

  test("bun finish always runs explicit restart even if a proxy is already healthy", async () => {
    let now = 0;
    let restartCalls = 0;
    const job: UpdateJobState = {
      id: "bun-always-restart",
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "bun",
      restart: true,
      command: "",
      releaseNotesUrl: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    const ok = await finishGuiUpdateRestart(job, { port: 10100, hostname: "127.0.0.1" }, "bun", {
      probeProxy: async () => true,
      now: () => now,
      sleepMs: async (ms) => { now += ms; },
      restartAfterUpdateFn: async () => { restartCalls += 1; },
    });
    expect(ok).toBe(true);
    expect(restartCalls).toBe(1);
    expect(readUpdateJob(job.id)?.log.some(line => line.includes("skipping redundant restart"))).toBe(false);
  });

  test("a hostile /healthz version never reaches a persisted reason", () => {
    // `2.7.41-JaneDoe` is valid semver, so shape validation alone let it through — and the
    // mismatch reason echoed it. /healthz is answered by whatever holds the port, so its
    // version is external input: we report THAT it mismatched and name only our own expectation.
    const hostile = npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      { oldPid: 111 },
      { pid: 222, version: "2.7.41-JaneDoe" },
    );
    expect(hostile.ok).toBe(false);
    expect(JSON.stringify(hostile)).not.toContain("JaneDoe");
    expect(JSON.stringify(hostile)).toContain("2.7.41");

    // A genuine match still reports the version, rendered from the trusted expectation.
    const matched = npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      {},
      { pid: 222, version: "2.7.41" },
    );
    expect(matched.ok).toBe(true);
  });

  test("npmSelfUpdateRestartEvidence requires a PID change or target version", () => {
    expect(npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      { oldPid: 111 },
      { pid: 111, version: "2.7.41" },
    )).toMatchObject({ ok: false, reason: "still the pre-update PID" });

    expect(npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      { oldPid: 111 },
      { pid: 222, version: "2.7.41" },
    )).toMatchObject({ ok: true });

    expect(npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      {},
      { pid: null, version: "2.7.41" },
    )).toMatchObject({ ok: true });

    expect(npmSelfUpdateRestartEvidence(
      { latestVersion: "2.7.41" },
      {},
      { pid: 222, version: "2.7.40" },
    )).toMatchObject({ ok: false });
  });

  test("a running job prevents a second update job", () => {
    const now = new Date().toISOString();
    const job: UpdateJobState = {
      id: "running",
      status: "running",
      startedAt: now,
      updatedAt: now,
      currentVersion: "2.6.17",
      latestVersion: "2.6.18",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "node /pkg/bin/ocx.mjs update --tag latest",
      releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      log: [],
    };
    writeFileSync(updateJobPath(), `${JSON.stringify(job)}\n`);

    expect(() => startUpdateJob("latest", true)).toThrow("already running");
  });

  test("stale detection trusts a live PID and recovers dead or legacy workers", () => {
    const now = Date.now();
    const active = { status: "running" as const, pid: 321, updatedAt: new Date(0).toISOString() };
    expect(staleActiveUpdateJobReason(active, now, () => true)).toBeNull();
    expect(staleActiveUpdateJobReason(active, now, () => false)).toContain("PID 321");
    expect(staleActiveUpdateJobReason({
      status: "restarting",
      updatedAt: new Date(now - UPDATE_JOB_LEGACY_STALE_MS).toISOString(),
    }, now)).toContain("no worker PID");
    expect(staleActiveUpdateJobReason({
      status: "running",
      updatedAt: new Date(now - UPDATE_JOB_LEGACY_STALE_MS + 1).toISOString(),
    }, now)).toBeNull();
  });

  test("recovers a dead worker and persists the replacement worker PID", () => {
    const now = Date.now();
    const oldJob: UpdateJobState = {
      id: "dead-worker",
      status: "running",
      startedAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 60_000).toISOString(),
      currentVersion: "2.7.40",
      latestVersion: "2.7.41",
      channel: "latest",
      installer: "bun",
      restart: true,
      command: "bun add -g @bitkyc08/opencodex@2.7.41",
      releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      log: [],
      pid: 777,
    };
    writeFileSync(updateJobPath(), `${JSON.stringify(oldJob)}\n`);
    let unrefCalled = false;

    const started = startUpdateJob("latest", true, {
      nowMs: () => now,
      isProcessAliveFn: () => false,
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "bun",
        updateAvailable: true,
        canUpdate: true,
        command: "bun add -g @bitkyc08/opencodex@2.7.41",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => ({
        pid: 888,
        unref: () => { unrefCalled = true; },
        once: () => undefined,
      }),
    });

    expect(started.pid).toBe(888);
    expect(readUpdateJob(started.id)?.pid).toBe(888);
    expect(readUpdateJob(started.id)?.log.at(-1)).toContain("PID 888");
    expect(unrefCalled).toBe(true);
  });

  test("records a failed job when spawning the worker throws", () => {
    expect(() => startUpdateJob("latest", false, {
      checkForUpdateFn: () => ({
        currentVersion: "2.7.40",
        latestVersion: "2.7.41",
        channel: "latest",
        installer: "bun",
        updateAvailable: true,
        canUpdate: true,
        command: "bun add -g @bitkyc08/opencodex@2.7.41",
        releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
      }),
      spawnWorkerFn: () => { throw new Error("spawn denied"); },
    })).toThrow("Could not start update worker");
    expect(readUpdateJob()?.status).toBe("failed");
    // The message itself is deliberately NOT persisted: `spawn denied for Jane Doe` carries no
    // path and still names a person, so no content test can separate diagnostic from identity.
    // The error's type and size are what the record keeps.
    expect(readUpdateJob()?.error).not.toContain("spawn denied");
    expect(readUpdateJob()?.error).toContain("Error");
    expect(readUpdateJob()?.error).toContain("bytes withheld");
  });
});

describe("immutable update target (WP160)", () => {
  test("a resolved version pins the install target instead of the movable tag", () => {
    expect(updateCommand("bun", "latest", "2.7.24").args).toEqual(["add", "-g", "@bitkyc08/opencodex@2.7.24"]);
    // npm 12 blocks dependency lifecycle scripts by default; see update-npm-allow-scripts.test.ts.
    expect(updateCommand("npm", "latest", "2.7.24").args).toEqual(["install", "-g", "--allow-scripts=bun", "@bitkyc08/opencodex@2.7.24"]);
    expect(updateCommandStr("bun", "latest", "2.7.24")).toContain("@bitkyc08/opencodex@2.7.24");
    // Unknown version falls back to the tag (best-effort lane).
    expect(updateCommand("bun", "latest").args).toEqual(["add", "-g", "@bitkyc08/opencodex@latest"]);
    expect(updateCommand("bun", "latest", null).args).toEqual(["add", "-g", "@bitkyc08/opencodex@latest"]);
  });

  test("bun worker execution pins the resolved version through updateExecutionCommand", () => {
    const cmd = updateExecutionCommand("bun", "latest", "/pkg/bin/ocx.mjs", "2.7.24");
    expect(cmd.bin).toBe(process.platform === "win32" ? process.execPath : "bun");
    expect(cmd.args).toEqual(["add", "-g", "@bitkyc08/opencodex@2.7.24"]);
    expect(cmd.display).toContain("@2.7.24");
  });

  test("integrity pre-flight passes on a valid sha512 SRI and on multi-token metadata", () => {
    const single = checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: 0, stdout: "sha512-AbC123+/=\n" }));
    expect(single).toEqual({ ok: true, integrity: "sha512-AbC123+/=" });

    const multi = checkUpdatePackageIntegrity("2.7.24", fakeSpawn({
      status: 0,
      stdout: '"sha1-old sha512-GoodToken+/= sha256-other"\n',
    }));
    expect(multi).toEqual({ ok: true, integrity: "sha512-GoodToken+/=" });
  });

  test("transient registry failure skips the gate; anomalous metadata fails closed", () => {
    // Unknown version — registry unavailable lane.
    expect(checkUpdatePackageIntegrity(null).ok).toBe("skipped");

    // Nonzero exit and timeout (status null) are transient — skip, never abort.
    expect(checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: 1, stdout: "" })).ok).toBe("skipped");
    expect(checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: null, stdout: "" })).ok).toBe("skipped");

    // Successful query with missing or non-sha512 metadata is the fail-closed lane.
    expect(checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: 0, stdout: "" })).ok).toBe(false);
    expect(checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: 0, stdout: "sha1-only" })).ok).toBe(false);
    expect(checkUpdatePackageIntegrity("2.7.24", fakeSpawn({ status: 0, stdout: "garbage!!" })).ok).toBe(false);
  });

  test("GUI worker gates integrity before spawning and fails the job on anomalous metadata", async () => {
    const source = await Bun.file(new URL("../../src/update/job.ts", import.meta.url)).text();
    const gateAt = source.indexOf("checkUpdatePackageIntegrity(check.latestVersion, probeSpawnSync, check.installer, pnpmOwner)");
    const cacheGateAt = source.indexOf("const cachePreflight = (io.cachePreflightFn ?? runNpmCachePreflight)();");
    const trayStopAt = source.indexOf("io.trayHandoffFn ?? defaultWorkerTrayHandoff");
    const failAt = source.indexOf('updateJob(job, { status: "failed", error: integrity.reason });');
    const spawnAt = source.indexOf('const result = (io.runCommandFn ?? runLoggedCommand)(job, cmd.bin, cmd.args, UPDATE_TIMEOUT_MS, updateEnv, homePolicy.authorizeMutation, "package", io);');
    expect(gateAt).toBeGreaterThan(-1);
    expect(cacheGateAt).toBeGreaterThan(-1);
    expect(trayStopAt).toBeGreaterThan(-1);
    expect(failAt).toBeGreaterThan(-1);
    expect(spawnAt).toBeGreaterThan(-1);
    // Gate and its failure return both precede the installer spawn.
    expect(gateAt).toBeLessThan(spawnAt);
    expect(failAt).toBeLessThan(spawnAt);
    expect(cacheGateAt).toBeLessThan(trayStopAt);
    expect(cacheGateAt).toBeLessThan(spawnAt);
    // The job log records the verified-or-skipped integrity line at handoff.
    expect(source).toContain("integrity metadata ${integrity.integrity.slice(0, 24)}");
    expect(source).toContain("Integrity pre-flight skipped");
    // The bun lane pins the resolved version through updateExecutionCommand.
    expect(source).toContain("updateExecutionCommand(check.installer, channel, undefined, check.latestVersion)");
  });
});

/**
 * `isServiceViable()` answers registration, not service: `launchctl list` reports a
 * job that bound nothing, and `schtasks` reports a task whose child exited at once.
 * Returning early on it skipped the direct-start fallback that exists so a dashboard
 * update never leaves the proxy dead.
 */
describe("service recovery is health-gated, not viability-gated", () => {
  function healthGateJob(id: string): UpdateJobState {
    const job: UpdateJobState = {
      id,
      status: "restarting",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentVersion: "2.7.26",
      latestVersion: "2.7.28",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "",
      log: [],
    };
    writeFileSync(updateJobPath(job.id), JSON.stringify(job));
    return job;
  }

  async function runGate(
    id: string,
    io: Parameters<typeof restartAfterUpdateForTests>[2],
  ): Promise<number[]> {
    const spawned: number[] = [];
    let now = 0;
    const prevService = process.env.OCX_SERVICE;
    delete process.env.OCX_SERVICE;
    try {
      await withoutHostProcesses(() => restartAfterUpdateForTests(healthGateJob(id), { port: 18765, hostname: "127.0.0.1" }, {
        ...HOST_FREE_RECOVERY_IO,
        ...sameHomeRestartIo,
        serviceInstalledFn: () => true,
        runService: () => ({ status: 0 }),
        waitForPort: async () => true,
        spawnStart: (_job, _installer, port) => { spawned.push(port ?? 0); },
        sleepMs: async ms => { now += ms; },
        now: () => now,
        ...io,
      }));
    } finally {
      if (prevService === undefined) delete process.env.OCX_SERVICE;
      else process.env.OCX_SERVICE = prevService;
    }
    return spawned;
  }

  // The regression: viable=true, service registered, nothing listening.
  test("falls through to a direct start when a viable service never serves", async () => {
    const spawned = await runGate("svc-health-dead", {
      serviceViableFn: () => true,
      probeProxy: async () => false,
      serviceHealthTimeoutMs: 1_000,
    });
    expect(spawned).toEqual([18765]);
  });

  test("returns without a direct start when the service does serve", async () => {
    const spawned = await runGate("svc-health-live", {
      serviceViableFn: () => true,
      probeProxy: async () => true,
    });
    expect(spawned).toEqual([]);
  });

  test("still falls back when the service is not viable at all", async () => {
    const spawned = await runGate("svc-health-nonviable", {
      serviceViableFn: () => false,
      probeProxy: async () => false,
      serviceHealthTimeoutMs: 1_000,
    });
    expect(spawned).toEqual([18765]);
  });
});

test("startUpdateJob uses injected prechecked result without a second registry call", () => {
  let checks = 0;
  const prechecked = {
    currentVersion: "2.7.40", latestVersion: "2.7.41", channel: "latest" as const,
    installer: "bun" as const, updateAvailable: true, canUpdate: true,
    command: "bun add -g @bitkyc08/opencodex@2.7.41",
    releaseNotesUrl: "https://github.com/lidge-jun/opencodex/releases/latest",
  };
  const job = startUpdateJob("latest", false, {
    checkForUpdateFn: channel => { checks++; expect(channel).toBe("latest"); return prechecked; },
    spawnWorkerFn: () => ({ pid: 8123, unref() {}, once() {} }),
  });
  expect(checks).toBe(1);
  expect(job.latestVersion).toBe(prechecked.latestVersion);
  expect(job.pid).toBe(8123);
});
