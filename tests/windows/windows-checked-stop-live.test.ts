/**
 * The live adapters of the checked Windows stop (#7771): parsing of the capped schtasks and
 * sc.exe answers, the ARM64 strict gate on the terminate, the whole-millisecond timeouts, the
 * Part B port sampler and listener identity, and the stopper-ancestry check. Hermetic: no
 * command is spawned and no FFI is loaded.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyScStop,
  identifyWindowsStopListener,
  liveWindowsStopCommandRunner,
  parseScQueryState,
  parseTaskCsvState,
  sampleWindowsStopPort,
  stopperUnderHomeWrapper,
  wholeTimeoutMs,
  windowsStopSnapshot,
  windowsStopTerminate,
  winswStatusFromScState,
  windowsCheckedStopLiveDeps,
} from "../../src/service/windows-checked-stop-live";
import { windowsProcessNative, type WindowsProcessNativeApi } from "../../src/service/windows-process-native";
import { windowsLauncherPaths, windowsLauncherVbsPath } from "../../src/service/state";
import { stopWindowsServiceChecked } from "../../src/service/windows-checked-stop";
import { windowsTaskInstanceStopScript } from "../../src/service/windows-task-instance-stop";
import { buildWindowsTaskXml, classifyWindowsTaskXmlOwnership, windowsTaskRegistrationHealthy } from "../../src/service/windows-taskxml";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";
import { routeServiceStop } from "../../src/server/stop-service-route";
import { winswExePath } from "../../src/lib/winsw";
import { PATHS, entry, launcher, loop, proxy, supervisedTree } from "../helpers/windows-checked-stop-fixtures";

const result = (status: number | null, stdout = "", stderr = "", timedOut = false) => ({ status, stdout, stderr, timedOut });

describe("ARM64 strict variant (050, 060 'ARM64 decision for PR2')", () => {
  test("without the native primitive the terminate is unavailable and the fallback is never called", async () => {
    let fallbackCalls = 0;
    const terminate = async () => { fallbackCalls++; return { status: "terminated" as const, exited: true }; };
    // ARM64 has no native API; an x64 whose DLL load failed is the same case.
    expect(await windowsStopTerminate(30, 5_100, 3_000, { native: () => null, terminate })).toEqual({ status: "unavailable" });
    expect(fallbackCalls).toBe(0);
  });

  test("with the native primitive the checked terminate runs", async () => {
    const calls: unknown[] = [];
    const native = {} as WindowsProcessNativeApi;
    const terminate = async (pid: number, start: number, options: { timeoutMs: number }) => {
      calls.push([pid, start, options.timeoutMs]);
      return { status: "terminated" as const, exited: true };
    };
    expect(await windowsStopTerminate(30, 5_100, 2_500, { native: () => native, terminate }))
      .toEqual({ status: "terminated", exited: true });
    expect(calls).toEqual([[30, 5_100, 2_500]]);
  });
});

describe("whole-millisecond timeouts (execFile reads 0 as unlimited)", () => {
  test("a fraction is floored and a value below 1 ms spawns nothing", async () => {
    expect(wholeTimeoutMs(1999.9)).toBe(1999);
    expect(wholeTimeoutMs(0.9)).toBeNull();
    expect(wholeTimeoutMs(0)).toBeNull();
    expect(wholeTimeoutMs(-5)).toBeNull();
    // The runner answers a sub-millisecond cap as timed out without resolving any program.
    expect(await liveWindowsStopCommandRunner("sc", ["query", "x"], 0.4)).toEqual(result(null, "", "", true));
    // The snapshot reads nothing (unreadable) rather than running with no timeout.
    expect(await windowsStopSnapshot(0.7)).toBeNull();
  });

  test("the test-home guard refuses the mutating PowerShell exchange before starting it", async () => {
    const result = await liveWindowsStopCommandRunner("powershell", [], 2_000, () => {
      throw new Error("the helper must never be started");
    });
    expect(result.stderr).toContain("refusing a machine-global service mutation");
  });
});

describe("capped command answers", () => {
  test("an owned disabled task can prove it is idle without qualifying as a healthy installation", async () => {
    const sid = "S-1-5-21-100-200-300-1001";
    const launcher = windowsLauncherVbsPath();
    const xml = buildWindowsTaskXml(undefined, launcher, undefined, sid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
    const disabled = xml.replace("    <Enabled>true</Enabled>\n    <Hidden>", "    <Enabled>false</Enabled>\n    <Hidden>");
    expect(windowsTaskRegistrationHealthy(xml, undefined, launcher, sid)).toBe(true);
    expect(windowsTaskRegistrationHealthy(disabled, undefined, launcher, sid)).toBe(false);

    const endTaskFor = (taskXml: string) => windowsCheckedStopLiveDeps({ run: async (_program, _args, _timeout, authorizeProof) => {
      const proof = Buffer.from(JSON.stringify({ xml: taskXml, sid })).toString("base64");
      const approved = await authorizeProof?.(proof);
      return result(0, proof + "\n" + (approved ? "not-running" : "unverified-registration"));
    } }).endTask(2_000);

    expect(await endTaskFor(disabled)).toBe("not-running");
    expect(await endTaskFor(disabled.replace(`<Principal id="Author"><UserId>${sid}</UserId>`,
      '<Principal id="Author"><UserId>S-1-5-21-100-200-300-1002</UserId>'))).toBe("unverified-registration");
    expect(await endTaskFor(disabled.replace(/(<Arguments>.*?)<\/Arguments>/, "$1 extra</Arguments>")))
      .toBe("unverified-registration");
  });

  test.each(["Queued", "已排队", "PowerShell"])("final task state is active when a replacement is queued (%s)", async status => {
    const programs: string[] = [];
    const deps = windowsCheckedStopLiveDeps({ run: async program => {
      programs.push(program);
      if (program === "powershell") return result(0, "2\r\n");
      const word = status === "PowerShell" ? "Wird ausgeführt" : status;
      return result(0, `"\\opencodex-proxy","N/A","${word}"\r\n`);
    } });
    expect(await deps.taskState(1_000)).toBe("running");
    expect(programs).toEqual(status === "PowerShell" ? ["schtasks", "powershell"] : ["schtasks"]);
  });

  test.each([
    [result(0, "1"), "not-running"], [result(0, "3"), "not-running"],
    [result(0, "4"), "running"], [result(0, "0"), "unknown"],
    [result(1, "3"), "unknown"], [result(0, "3", "", true), "unknown"],
  ] as const)("reads the numeric scheduler state for an unrecognized CSV label", async (probe, expected) => {
    const deps = windowsCheckedStopLiveDeps({ run: async program => program === "schtasks"
      ? result(0, '"\\opencodex-proxy","N/A","Prêt"') : probe });
    expect(await deps.taskState(1_000)).toBe(expected);
  });

  test("the numeric state read gets only the time the CSV query left, and none once it is spent", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      for (const [csvMs, expectedTimeout, expected] of [[900, 100, "not-running"], [1_000, null, "unknown"]] as const) {
        const calls: Array<[string, number]> = [];
        const deps = windowsCheckedStopLiveDeps({ run: async (program, _args, timeout) => {
          calls.push([program, timeout]);
          if (program === "schtasks") { now += csvMs; return result(0, '"\\opencodex-proxy","N/A","Prêt"'); }
          return result(0, "3");
        } });
        expect(await deps.taskState(1_000)).toBe(expected);
        expect(calls).toEqual(expectedTimeout === null ? [["schtasks", 1_000]] : [["schtasks", 1_000], ["powershell", expectedTimeout]]);
      }
    } finally { clock.mockRestore(); }
  });

  test("the #3064 launcher survives the task stop proof round trip", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const sid = "S-1-5-21-100-200-300-1001";
    try {
      process.env.OPENCODEX_HOME = join(previousHome ?? tmpdir(), "김병준");
      const launcher = windowsLauncherVbsPath();
      const xml = buildWindowsTaskXml(undefined, launcher, undefined, sid)
        .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
      // The console export loses information before the decoder sees it (#3064).
      const lossyXml = xml.replaceAll("김병준", "???");
      let reportedXml = xml;
      const programs: string[] = [];
      const deps = windowsCheckedStopLiveDeps({
        run: async (program, args, _timeout, authorizeProof) => {
          programs.push(program);
          if (args.includes("/xml")) return result(0, lossyXml);
          const proof = Buffer.from(JSON.stringify({ xml: reportedXml, sid }), "utf8").toString("base64");
          return await authorizeProof?.(proof) ? result(0, proof + "\nended") : result(0, "unverified-registration");
        },
      });
      expect(await deps.endTask(2_000)).toBe("ended");
      expect(programs).toEqual(["powershell"]);
      reportedXml = lossyXml;
      expect(await deps.endTask(2_000)).toBe("unverified-registration");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("a task stop never falls back to a name-based end when instance proof fails", async () => {
    const sid = "S-1-5-21-100-200-300-1001";
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, sid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
    const programs: string[] = [];
    const deps = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        programs.push(program + " " + args[0]);
        if (args.includes("/xml")) return result(0, xml);
        if (args[0] === "/end") return result(0);
        return result(0, "unverified-registration");
      },
    });
    expect(await deps.endTask(2_000)).toBe("unverified-registration");
    expect(programs).toEqual(["powershell -NoProfile"]);
  });

  test("schtasks CSV state reads English values and leaves a localized word unknown", () => {
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","Running"')).toBe("running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","Ready"')).toBe("not-running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","Wird ausgeführt"')).toBe("unknown");
    expect(parseTaskCsvState('"\\Tools\\opencodex-proxy","N/A","Running"')).toBe("unknown");
  });

  test("schtasks CSV state reads the zh-CN and ko-KR status words (#8863)", () => {
    // System32\zh-CN\schtasks.exe.mui: Running, Ready, Disabled, Queued.
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","正在运行"')).toBe("running");
    expect(parseTaskCsvState('"\\opencodex-proxy","2026/11/17 9:00:00","就绪"')).toBe("not-running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","已禁用"')).toBe("not-running");
    // System32\ko-KR\schtasks.exe.mui: Running, Ready, Queued (534), Disabled (535).
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","실행 중"')).toBe("running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","준비"')).toBe("not-running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","대기"')).toBe("running");
    expect(parseTaskCsvState('"\\opencodex-proxy","N/A","사용 안 함"')).toBe("not-running");
    // Another task path still does not count, whatever the word.
    expect(parseTaskCsvState('"\\Tools\\opencodex-proxy","N/A","正在运行"')).toBe("unknown");
  });

  test("a zh-CN task state is read from the CSV without starting PowerShell (#8863)", async () => {
    const programs: string[] = [];
    const deps = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        programs.push(program + " " + args[0]);
        if (program === "powershell") throw new Error("PowerShell cannot start inside the 1 s manager-state cap");
        return result(0, '"\\opencodex-proxy","N/A","正在运行"\r\n');
      },
    });
    expect(await deps.taskState(1_000)).toBe("running");
    expect(programs).toEqual(["schtasks /query"]);
  });

  test.each([
    // #9728: es-ES status strings must fit the same one-second budget.
    ["Listo", "not-running"],
    ["Deshabilitado", "not-running"],
    ["En ejecución", "running"],
    ["EN EJECUCIO\u0301N", "running"],
    ["En ejecucion", "running"],
    ["En cola", "running"],
    ["準備完了", "not-running"],
    ["無効", "not-running"],
    ["実行中", "running"],
    ["キューに登録済み", "running"],
  ])("es-ES or ja-JP task state %s is read from the CSV without starting PowerShell", async (status, expected) => {
    const deps = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        expect(program).toBe("schtasks");
        expect(args).toEqual(["/query", "/tn", "opencodex-proxy", "/fo", "CSV", "/nh"]);
        return result(0, `"\\opencodex-proxy","N/A","${status}"\r\n`);
      },
    });
    expect(await deps.taskState(1_000)).toBe(expected);
  });

  // System32\zh-TW\schtasks.exe.mui: Running, Ready, Queued, Disabled. A zh-TW
  // `schtasks /query /fo CSV /nh` prints the first, second and fourth.
  test.each([
    ["就緒", "not-running"],
    ["已停用", "not-running"],
    ["執行中", "running"],
    ["已排入佇列", "running"],
  ])("zh-TW task state %s is read from the CSV without starting PowerShell", async (status, expected) => {
    const deps = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        expect(program).toBe("schtasks");
        expect(args).toEqual(["/query", "/tn", "opencodex-proxy", "/fo", "CSV", "/nh"]);
        return result(0, `"\\opencodex-proxy","N/A","${status}"\r\n`);
      },
    });
    expect(await deps.taskState(1_000)).toBe(expected);
  });

  test("the helper must finish successfully and receive proof approval before reporting success", async () => {
    const sid = "S-1-5-21-100-200-300-1001";
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, sid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
    const proof = Buffer.from(JSON.stringify({ xml, sid }), "utf8").toString("base64");
    let open = true;
    let approved = false;
    const deps = (answer: ReturnType<typeof result>, line = proof, closeGate = false) => windowsCheckedStopLiveDeps({
      gate: () => open,
      run: async (_program, _args, _timeout, authorizeProof) => {
        if (closeGate) open = false;
        approved = (await authorizeProof?.(line)) ?? false;
        return answer;
      },
    });
    expect(await deps(result(0, proof + "\nnot-running")).endTask(2_000)).toBe("not-running");
    expect(approved).toBe(true);
    expect(await deps(result(0, "ended"), "invalid").endTask(2_000)).toBe("failed");
    expect(approved).toBe(false);
    expect(await deps(result(0, "ended", "", true)).endTask(2_000)).toBe("timed-out");
    expect(await deps(result(0, "denied")).endTask(2_000)).toBe("denied");
    expect(await deps(result(0, "unverified-registration"), proof, true).endTask(2_000)).toBe("unverified-registration");
    expect(approved).toBe(false);
  });

  test("an authorizer that spends the helper deadline cannot approve dispatch", async () => {
    const sid = "S-1-5-21-100-200-300-1001";
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, sid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
    const proof = Buffer.from(JSON.stringify({ xml, sid })).toString("base64");
    let elapsed = 0;
    const now = spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      const deps = windowsCheckedStopLiveDeps({ run: async (_program, _args, _timeout, authorizeProof) => {
        const approved = await authorizeProof?.(proof);
        return result(0, proof + "\n" + (approved ? "ended" : "unverified-registration"));
      } });
      const verdict = await deps.endTask(2_000, async () => {
        await Promise.resolve();
        elapsed = 2_000;
      });
      expect(verdict).toBe("unverified-registration");
      expect(elapsed).toBe(2_000);
    } finally {
      now.mockRestore();
    }
  });

  test("native engine proof matches every captured instance before releasing the Scheduler helper", async () => {
    const sid = "S-1-5-21-100-200-300-1001";
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, sid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + sid + '</UserId>');
    const ticks = 638628778070001230n;
    const first = { id: "00000000-0000-0000-0000-000000000001", pid: 41, ticks: String(ticks) };
    const second = { ...first, id: "00000000-0000-0000-0000-000000000002", pid: 42 };
    const elapsed = { now: 0 };
    const now = spyOn(performance, "now").mockImplementation(() => elapsed.now);
    const check = async (fields: Record<string, unknown>, capture: (pid: number) => bigint | null,
      verdict = "ended") => {
      elapsed.now = 0;
      const pids: number[] = [];
      let releases = 0;
      const deps = windowsCheckedStopLiveDeps({ taskEngineIdentity: (pid, withCommand, callerSid) => {
        expect([withCommand, callerSid]).toEqual([false, sid]);
        pids.push(pid);
        const sample = capture(pid);
        return sample === null ? null : { ticks: sample };
      }, run: async (_program, args, _timeout, authorizeProof) => {
        expect(Buffer.from(args.at(-1)!, "base64").toString("utf16le")).toStartWith("$nativeOwners = $true");
        const line = Buffer.from(JSON.stringify({ xml, sid, ...fields })).toString("base64");
        return result(0, await authorizeProof!(line) ? verdict : "unverified-registration");
      } });
      const status = await deps.endTask(2_000, () => { releases++; });
      return [status, pids, releases];
    };
    const live = { count: 2, engines: [first, second] };
    try {
      expect(await check(live, () => ticks)).toEqual(["ended", [41, 42], 1]);
      expect(await check(live, pid => pid === 42 ? null : ticks)).toEqual(["unverified-registration", [41, 42], 0]);
      expect(await check(live, () => ticks + 10n)).toEqual(["unverified-registration", [41], 0]);
      expect(await check(live, () => { elapsed.now = 2_000; return ticks; })).toEqual(["unverified-registration", [41], 0]);
      for (const fields of [{}, { ...live, engines: [] }, { ...live, engines: [first] }, { ...live, sid: "S-1-5-18" },
        { ...live, xml: "<Task/>" }, { count: 33, engines: Array(33).fill(first) },
        ...[{ id: "00000000-0000-0000-0000-000000000000" }, { pid: 0 }, { ticks: "3e18" }].map(invalid => ({
          count: 1, engines: [{ ...first, ...invalid }],
        }))]) {
        expect(await check(fields, () => ticks)).toEqual(["unverified-registration", [], 0]);
      }
      expect(await check({ ...live, engines: [first, first] }, () => ticks)).toEqual(["unverified-registration", [41], 0]);
      const idle = { count: 0, engines: [] };
      expect(await check(idle, () => null, "not-running")).toEqual(["not-running", [], 1]);
      expect(await check(idle, () => null, "unverified-registration")).toEqual(["unverified-registration", [], 1]);
      expect(await check(idle, () => null, "ended")).toEqual(["failed", [], 1]);
    } finally { now.mockRestore(); }
  });

  test("sc.exe query and stop", () => {
    expect(parseScQueryState(result(1060, "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:"))).toBe("nonexistent");
    expect(parseScQueryState(result(0, "        STATE              : 4  RUNNING"))).toBe("running");
    expect(parseScQueryState(result(0, "        STATE              : 1  STOPPED"))).toBe("stopped");
    expect(parseScQueryState(result(0, "        STATE              : 3  STOP_PENDING"))).toBe("pending");
    expect(parseScQueryState(result(5, "[SC] OpenService FAILED 5:"))).toBe("unknown");
    expect(winswStatusFromScState("pending")).toBe("started");
    expect(winswStatusFromScState("unknown")).toBe("unknown");
    expect(classifyScStop(result(0))).toBe("sent");
    expect(classifyScStop(result(1062, "[SC] ControlService FAILED 1062:"))).toBe("sent");
    expect(classifyScStop(result(5, "[SC] OpenService FAILED 5:"))).toBe("denied");
    expect(classifyScStop(result(null, "", "", true))).toBe("failed");
  });
});

const portablePowerShell = Bun.which("pwsh");

describe("the bounded Scheduler registration query", () => {
  const sid = "S-1-5-21-100-200-300-1001";
  const ownXml = () => buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, sid)
    .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
  const foreignLauncher = "C:\\Users\\other-home\\.opencodex\\opencodex-service-launcher.vbs";
  const foreignXml = () => buildWindowsTaskXml("C:\\Users\\other-home\\.opencodex\\opencodex-service.cmd", foreignLauncher, undefined, sid)
    .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
  const b64 = (xml: string) => Buffer.from(xml, "utf8").toString("base64");

  test("a direct hit avoids PowerShell; only a completed, exact fallback answer is accepted", async () => {
    const directHit = result(0, '"\\opencodex-proxy","N/A","Disabled"');
    const missing = result(1, "", "지정된 파일을 찾을 수 없습니다.");
    const own = ownXml();
    const foreign = foreignXml();
    for (const [direct, xmlReply, fallback, expected] of [
      [directHit, result(0, own), null, "present"],
      [directHit, result(0, foreign), null, "absent"],
      [directHit, result(5, "", "Access is denied."), null, "unknown"],
      [directHit, result(0, "<Task/>"), null, "unknown"],
      [directHit, result(null, "", "", true), null, "unknown"],
      [{ ...result(2), windowsExitCode: 0x80070002 }, null, null, "absent"],
      [{ ...result(-2147024894), windowsExitCode: 0x80070002 }, null, null, "absent"],
      [{ ...result(1), windowsExitCode: 0x80070002 }, null, null, "unknown"],
      [{ ...result(2), windowsExitCode: 0x80041302 }, null, null, "unknown"],
      [{ ...result(5), windowsExitCode: 0x80070005 }, null, null, "unknown"],
      [{ ...result(null), windowsExitCode: 0x80070002 }, null, null, "unknown"],
      [result(2), null, result(0, "unknown"), "unknown"],
      [result(1, "", "", true), null, null, "unknown"],
      [missing, null, result(0, "absent\r\n"), "absent"],
      [missing, null, result(0, `present ${b64(own)}`), "present"],
      [missing, null, result(0, `present ${b64(foreign)}`), "absent"],
      [missing, null, result(0, "present"), "unknown"],
      [missing, null, result(0, "present !!!bad-base64!!!"), "unknown"],
      [missing, null, result(0, `present ${b64("<Task/>")}`), "unknown"],
      [missing, null, result(0, "unknown"), "unknown"],
      [missing, null, result(0, "noise\nabsent"), "unknown"],
      [missing, null, result(1, "absent"), "unknown"],
      [missing, null, result(null, "absent", "", true), "unknown"],
    ] as const) {
      const calls: string[] = [];
      const deps = windowsCheckedStopLiveDeps({ run: async (program, args, timeout) => {
        calls.push(program === "schtasks" && args.includes("/xml") ? "schtasks:xml" : program);
        if (program === "schtasks" && args.includes("/xml")) {
          expect(args).toEqual(["/query", "/tn", "\\opencodex-proxy", "/xml"]);
          expect(timeout).toBeGreaterThan(0);
          expect(timeout).toBeLessThanOrEqual(2_000);
          return xmlReply!;
        }
        if (program === "schtasks") {
          expect(args).toEqual(["/query", "/tn", "\\opencodex-proxy", "/fo", "CSV", "/nh", "/hresult"]);
          return direct;
        }
        expect(timeout).toBeGreaterThan(0);
        expect(timeout).toBeLessThanOrEqual(2_000);
        return fallback!;
      } });
      expect((await deps.probeScheduler(2_000)).status).toBe(expected);
      const expectedCalls = [
        "schtasks",
        ...(xmlReply ? ["schtasks:xml"] : []),
        ...(fallback ? ["powershell"] : []),
      ];
      expect(calls).toEqual(expectedCalls);
    }
  });

  test.skipIf(process.platform !== "win32" || process.arch !== "x64")("the child handle preserves distinct HRESULTs with the same low byte", async () => {
    const native = windowsProcessNative();
    expect(native?.captureChildExitCode).toBeFunction();
    for (const code of [0x80070002, 0x80041302]) {
      const child = Bun.spawn([resolveTrustedWindowsPowerShellExe(), "-NoProfile", "-NonInteractive", "-Command",
        `[Environment]::Exit(${code | 0})`], { stdout: "ignore", stderr: "ignore", windowsHide: true, timeout: SPAWN_BUDGET_MS });
      const readExitCode = native!.captureChildExitCode!(child.pid);
      await child.exited;
      expect(readExitCode?.()).toBe(code);
    }
  }, 2 * SPAWN_BUDGET_MS + 1_000);

  test("the fallback uses only the remaining time and a late answer is unknown", async () => {
    let now = 100;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const deps = windowsCheckedStopLiveDeps({ run: async (program, _args, timeout) => {
        if (program === "schtasks") { now += 750; return result(1); }
        expect(timeout).toBe(1_250);
        now += timeout;
        return result(0, "absent");
      } });
      expect((await deps.probeScheduler(2_000)).status).toBe("unknown");
    } finally { clock.mockRestore(); }
  });

  test.skipIf(process.platform !== "win32" && !portablePowerShell)("only a missing task in an accessible root is absent", async () => {
    let script = "";
    await windowsCheckedStopLiveDeps({ run: async (program, args) => {
      if (program === "schtasks") return result(1);
      script = args.at(-1)!;
      return result(0, "unknown");
    } }).probeScheduler(2_000);
    const activation = "[Activator]::CreateInstance([type]::GetTypeFromProgID('Schedule.Service', $true))";
    expect(script).toContain(activation);
    const fixture = String.raw`
class SchedulerFixture {
  [string] $Xml = '<Task/>'
  [void] Connect() { if ($global:scenario -eq 'connect') { throw [IO.FileNotFoundException]::new() } }
  [object] GetFolder([string] $path) {
    if ($path -cne '\' -or $global:scenario -eq 'folder') { throw [IO.FileNotFoundException]::new() }
    return $this
  }
  [object] GetTask([string] $name) {
    if ($name -cne 'opencodex-proxy') { throw 'wrong name' }
    if ($global:scenario -eq 'missing') { throw [Runtime.InteropServices.COMException]::new('missing', -2147024894) }
    if ($global:scenario -eq 'denied') { throw [UnauthorizedAccessException]::new() }
    if ($global:scenario -eq 'empty') { return $null }
    if ($global:scenario -eq 'blank-xml') { return [pscustomobject]@{ Xml = '   ' } }
    return $this
  }
}`;
    const command = fixture + "\nforeach ($global:scenario in 'found','missing','denied','connect','folder','empty','blank-xml') { & {\n"
      + script.replace(activation, "[SchedulerFixture]::new()") + "\n} }";
    const powershell = process.platform === "win32" ? resolveTrustedWindowsPowerShellExe() : portablePowerShell!;
    const child = Bun.spawn([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(command, "utf16le").toString("base64")], { stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: SPAWN_BUDGET_MS });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err, lines: out.trim().split(/\r?\n/) }).toEqual({
      code: 0, err: "",
      lines: [`present ${b64("<Task/>")}`, "absent", "unknown", "unknown", "unknown", "unknown", "unknown"],
    });
  }, SPAWN_BUDGET_MS + 1_000);
});

describe("Scheduler registration ownership before Part A stops it", () => {
  const sid = "S-1-5-21-100-200-300-1001";
  const otherSid = "S-1-5-21-100-200-300-1002";
  const homeA = "C:\\Users\\Alice\\.opencodex";
  const homeB = "C:\\Users\\Alice\\.opencodex-b";
  const homeBLaunchers = [
    `${homeB}\\opencodex-service-launcher.vbs`,
    `${homeB}\\opencodex-service-launcher.js`,
  ] as const;
  const wscript = "C:\\Windows\\System32\\wscript.exe";
  const taskXml = (launcherPath: string, opts: {
    userId?: string;
    disabled?: boolean;
    legacy?: boolean;
    headless?: boolean;
    command?: string;
  } = {}) => {
    let xml = buildWindowsTaskXml(
      `${homeA}\\opencodex-service.cmd`,
      launcherPath,
      undefined,
      opts.userId ?? sid,
      opts.headless ? { kind: "headless", bootDelay: "PT30S" } : undefined,
    );
    if (!opts.headless) {
      xml = xml.replace('<Principal id="Author">', `<Principal id="Author"><UserId>${opts.userId ?? sid}</UserId>`);
    }
    if (opts.disabled) {
      xml = xml.replace("<Enabled>true</Enabled>\n    <Hidden>", "<Enabled>false</Enabled>\n    <Hidden>");
    }
    if (opts.legacy) {
      xml = xml
        .replace(/<SessionStateChangeTrigger>[\s\S]*?<\/SessionStateChangeTrigger>/g, "")
        .replace(/(<LogonTrigger>[\s\S]*?)<UserId>[^<]+<\/UserId>/, "$1");
    }
    xml = xml.replace(/<Command>[^<]+<\/Command>/, `<Command>${opts.command ?? wscript}</Command>`);
    return xml;
  };

  test("classifies own valid shapes as ours and positively verified foreign shapes as foreign", () => {
    // Own shapes (interactive .vbs/.js, disabled, legacy, headless, another user's SID pointing at our home, slash/prefix variants)
    for (const xml of [
      taskXml(homeBLaunchers[0]),
      taskXml(homeBLaunchers[1]),
      taskXml(homeBLaunchers[0], { disabled: true }),
      taskXml(homeBLaunchers[0], { legacy: true }),
      taskXml(homeBLaunchers[0], { headless: true }),
      taskXml(homeBLaunchers[0], { headless: true, disabled: true }),
      taskXml(homeBLaunchers[0], { userId: otherSid }),
      taskXml(homeBLaunchers[0], { userId: "DESKTOP-7ITA50E\\Administrator" }),
      taskXml(`\\\\?\\${homeBLaunchers[0]}`),
      taskXml(homeBLaunchers[0].replaceAll("\\", "/")),
    ]) {
      expect(classifyWindowsTaskXmlOwnership(xml, homeBLaunchers, wscript)).toBe("ours");
    }

    // Foreign valid shapes (interactive .vbs/.js, disabled, legacy, headless, another Windows user, Administrator account, sibling %TEMP% with RUNNER~1)
    for (const xml of [
      taskXml(`${homeA}\\opencodex-service-launcher.vbs`),
      taskXml(`${homeA}\\opencodex-service-launcher.js`),
      taskXml(`${homeA}\\opencodex-service-launcher.vbs`, { disabled: true }),
      taskXml(`${homeA}\\opencodex-service-launcher.vbs`, { legacy: true }),
      taskXml(`${homeA}\\opencodex-service-launcher.vbs`, { headless: true }),
      taskXml("C:\\Users\\Bob\\.opencodex\\opencodex-service-launcher.vbs", { userId: otherSid }),
      taskXml("C:\\Users\\Administrator\\.opencodex\\opencodex-service-launcher.vbs", { userId: "DESKTOP-7ITA50E\\Administrator" }),
    ]) {
      expect(classifyWindowsTaskXmlOwnership(xml, homeBLaunchers, wscript)).toBe("foreign");
    }

    // Sibling homes under %TEMP% with Windows 8.3 short-name prefix remain distinguishable.
    const tempHomeB = [
      "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\home-b\\opencodex-service-launcher.vbs",
      "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\home-b\\opencodex-service-launcher.js",
    ];
    expect(classifyWindowsTaskXmlOwnership(
      taskXml("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\home-a\\opencodex-service-launcher.vbs"),
      tempHomeB, wscript,
    )).toBe("foreign");
  });

  test("fails closed as unknown on tampered, corrupt, non-OpenCodex, traversal, UNC, and 8.3 alias XML", () => {
    const validForeign = taskXml(`${homeA}\\opencodex-service-launcher.vbs`);
    const badSamples: ReadonlyArray<[string, string]> = [
      ["empty", ""],
      ["whitespace", "   "],
      ["minimal tag", "<Task/>"],
      ["truncated", validForeign.replace("</Task>", "")],
      ["non-wscript command", taskXml(`${homeA}\\opencodex-service-launcher.vbs`, { command: "C:\\Windows\\System32\\cmd.exe" })],
      ["missing /nologo", validForeign.replace("/b /nologo ", "/b ")],
      ["trailing argument injection", validForeign.replace("</Arguments>", " &amp; calc.exe</Arguments>")],
      ["non-canonical basename", validForeign.replace("opencodex-service-launcher.vbs", "evil.vbs")],
      ["trailing backslash", validForeign.replace("opencodex-service-launcher.vbs", "opencodex-service-launcher.vbs\\")],
      ["second Exec action", validForeign.replace("</Actions>", "<Exec><Command>C:\\Windows\\System32\\cmd.exe</Command></Exec></Actions>")],
      ["extra WorkingDirectory", validForeign.replace("</Exec>", "<WorkingDirectory>C:\\Temp</WorkingDirectory></Exec>")],
      ["Data shadowing block", validForeign.replace("</Task>", "<Data><Actions/></Data></Task>")],
      ["prefixed Arguments", validForeign.replace("<Arguments>", "<t:Arguments>").replace("</Arguments>", "</t:Arguments>")],
      ["prefixed Settings", validForeign.replace("<Settings>", "<t:Settings>").replace("</Settings>", "</t:Settings>")],
      ["Parallel instances", validForeign.replace("IgnoreNew", "Parallel")],
      ["non-zero execution limit", validForeign.replace("PT0S", "PT72H")],
      ["SYSTEM principal", validForeign.replace(`<Principal id="Author"><UserId>${sid}</UserId>`, '<Principal id="Author"><UserId>S-1-5-18</UserId>')],
      ["SYSTEM logon trigger", validForeign.replace(`<UserId>${sid}</UserId>`, "<UserId>S-1-5-18</UserId>")],
      ["Virtual Service Account SID", validForeign.replaceAll(sid, "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")],
      ["Virtual Service Account name", validForeign.replaceAll(sid, "NT SERVICE\\TrustedInstaller")],
      ["Built-in group SID", validForeign.replaceAll(sid, "S-1-5-32-544")],
      ["Built-in Administrators group", validForeign.replaceAll(sid, "BUILTIN\\Administrators")],
      ["Bare Administrators group", validForeign.replaceAll(sid, "Administrators")],
      ["Everyone SID", validForeign.replaceAll(sid, "S-1-1-0")],
      ["German localized SYSTEM", validForeign.replaceAll(sid, "NT-AUTORITÄT\\SYSTEM")],
      ["French localized SYSTEM", validForeign.replaceAll(sid, "AUTORITE NT\\Système")],
      ["elevated headless S4U", taskXml(`${homeA}\\opencodex-service-launcher.vbs`, { headless: true }).replace("LeastPrivilege", "HighestAvailable")],
      ["GroupId principal", validForeign.replace(`<Principal id="Author"><UserId>${sid}</UserId>`, '<Principal id="Author"><GroupId>S-1-5-32-544</GroupId>')],
      ["interactive RequiredPrivileges", validForeign.replace("</Principal>", "<RequiredPrivileges><Privilege>SeDebugPrivilege</Privilege></RequiredPrivileges></Principal>")],
      ["interactive ProcessTokenSidType", validForeign.replace("</Principal>", "<ProcessTokenSidType>Unrestricted</ProcessTokenSidType></Principal>")],
      ["self-closing session trigger", validForeign.replace("</Triggers>", "<SessionStateChangeTrigger /></Triggers>")],
      ["unscoped logon with recovery triggers", validForeign.replace(/(<LogonTrigger>[\s\S]*?)<UserId>[^<]+<\/UserId>/, "$1")],
      ["disabled session trigger", validForeign.replace(/(<SessionStateChangeTrigger>\s*)<Enabled>true<\/Enabled>/, "$1<Enabled>false</Enabled>")],
      ["bogus session StateChange", validForeign.replace("<StateChange>RemoteConnect</StateChange>", "<StateChange>Bogus</StateChange>")],
      ["missing ConsoleConnect recovery trigger", validForeign.replace(/<SessionStateChangeTrigger>(?:(?!<\/SessionStateChangeTrigger>)[\s\S])*?ConsoleConnect[\s\S]*?<\/SessionStateChangeTrigger>/, "")],
      ["mismatched recovery trigger UserId", validForeign.replace(/(<SessionStateChangeTrigger>[\s\S]*?<UserId>)[^<]+/, `$1${otherSid}`)],
      ["disabled LogonTrigger", validForeign.replace("<LogonTrigger>\n      <Enabled>true</Enabled>", "<LogonTrigger>\n      <Enabled>false</Enabled>")],
      ["numeric hex XML entity", validForeign.replace("Alice", "&#x41;lice")],
      ["numeric traversal XML entity", validForeign.replace(homeA, `${homeA}\\&#x2e;&#x2e;\\${homeB.split("\\").pop()}`)],
      ["uppercase malformed XML entity", validForeign.replace("Alice", "R&AMP;D")],
      ["unknown XML entity", validForeign.replace("Alice", "&custom;lice")],
      ["relative launcher", taskXml("opencodex-service-launcher.vbs")],
      ["drive-relative launcher", taskXml("C:other\\opencodex-service-launcher.vbs")],
      ["dot segment", taskXml(`${homeA}\\.\\opencodex-service-launcher.vbs`)],
      ["dotdot traversal", taskXml(`${homeA}\\..\\${homeB.split("\\").pop()}\\opencodex-service-launcher.vbs`)],
      ["Win32 trailing dot segment", taskXml(`${homeB}.\\opencodex-service-launcher.vbs`)],
      ["Win32 trailing space segment", taskXml("C:\\Users\\Alice \\.opencodex-b\\opencodex-service-launcher.vbs")],
      ["NTFS ADS colon segment", taskXml(`${homeA}\\opencodex-service-launcher.vbs:stream`)],
      ["UNC path", taskXml("\\\\server\\share\\.opencodex\\opencodex-service-launcher.vbs")],
      ["extended UNC path", taskXml("\\\\?\\UNC\\server\\share\\.opencodex\\opencodex-service-launcher.vbs")],
      ["nested inside own configDir", taskXml(`${homeB}\\sub\\opencodex-service-launcher.vbs`)],
      ["lossless COM ? substitution", taskXml("C:\\Users\\???\\.opencodex\\opencodex-service-launcher.vbs")],
      ["lossless COM U+FFFD substitution", taskXml("C:\\Users\\\uFFFD\\.opencodex\\opencodex-service-launcher.vbs")],
    ];
    for (const [label, sample] of badSamples) {
      expect(classifyWindowsTaskXmlOwnership(sample, homeBLaunchers, wscript, { allowLossyPaths: false }), label).toBe("unknown");
    }

    // Equal-depth 8.3 short-name alias of THIS home must fail closed as unknown (never foreign).
    const adminLaunchers = [
      "C:\\Users\\Administrator\\.opencodex\\opencodex-service-launcher.vbs",
      "C:\\Users\\Administrator\\.opencodex\\opencodex-service-launcher.js",
    ];
    expect(classifyWindowsTaskXmlOwnership(
      taskXml("C:\\Users\\ADMINI~1\\.opencodex\\opencodex-service-launcher.vbs"),
      adminLaunchers, wscript,
    )).toBe("unknown");
  });

  test("console non-ASCII mojibake and best-fit ASCII mapping force bounded COM UTF-8 verification instead of false foreign", () => {
    // P0: OEM CP437/CP850 `é` decoded under windows-1252 (`Jos‚`), WideCharToMultiByte best-fit
    // (`Jānis` -> `Janis`), and CP949-as-1252 (`김병준` -> `±èº´ÁØ`) never emit `?`/U+FFFD.
    // Under allowLossyPaths=true all three MUST return "lossy-other", never "foreign".
    const cases: ReadonlyArray<[string, string, string]> = [
      ["OEM/1252 José -> Jos‚", "C:\\Users\\José\\.opencodex", "C:\\Users\\Jos\u201A\\.opencodex\\opencodex-service-launcher.vbs"],
      ["best-fit ASCII Jānis -> Janis", "C:\\Users\\Jānis\\.opencodex", "C:\\Users\\Janis\\.opencodex\\opencodex-service-launcher.vbs"],
      ["CP949-as-1252 김병준 -> ±èº´ÁØ", "C:\\Users\\김병준\\.opencodex", "C:\\Users\\±èº´ÁØ\\.opencodex\\opencodex-service-launcher.vbs"],
      ["non-ASCII foreign when own home is ASCII", "C:\\Users\\Alice\\.opencodex-b", "C:\\Users\\José\\.opencodex\\opencodex-service-launcher.vbs"],
    ];
    for (const [label, ownHome, consoleReportedLauncher] of cases) {
      const ownLaunchers = [
        `${ownHome}\\opencodex-service-launcher.vbs`,
        `${ownHome}\\opencodex-service-launcher.js`,
      ];
      const consoleXml = taskXml(consoleReportedLauncher);
      expect(classifyWindowsTaskXmlOwnership(consoleXml, ownLaunchers, wscript, { allowLossyPaths: true }), label).toBe("lossy-other");
    }

    // Once COM returns lossless UTF-8 XML, exact Unicode ownership decides cleanly.
    const joseLaunchers = ["C:\\Users\\José\\.opencodex\\opencodex-service-launcher.vbs", "C:\\Users\\José\\.opencodex\\opencodex-service-launcher.js"];
    expect(classifyWindowsTaskXmlOwnership(taskXml(joseLaunchers[0]!), joseLaunchers, wscript, { allowLossyPaths: false })).toBe("ours");
    expect(classifyWindowsTaskXmlOwnership(taskXml("C:\\Users\\Jānis\\.opencodex\\opencodex-service-launcher.vbs"), joseLaunchers, wscript, { allowLossyPaths: false })).toBe("foreign");
  });

  test("Windows 10/11 exported XML variants and realpath/symlink aliases classify safely", () => {
    // Exported Windows 10/11 variants: UTF-16 BOM, CRLF, <RegistrationInfo><URI>, <DisplayName>,
    // HighestAvailable on interactive task, omitted <Enabled>/<RunLevel>, <Arguments> before <Command>,
    // attributes on Exec/Triggers, and empty <WorkingDirectory /> / <WorkingDirectory></WorkingDirectory>.
    const win11Variant = (launcherPath: string, workDir: string) => `\uFEFF<?xml version="1.0" encoding="UTF-16"?>\r
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\r
  <RegistrationInfo>\r
    <URI>\\opencodex-proxy</URI>\r
    <Description>OpenCodex proxy service wrapper</Description>\r
  </RegistrationInfo>\r
  <Triggers>\r
    <LogonTrigger id="t0"><UserId>${sid}</UserId></LogonTrigger>\r
    <SessionStateChangeTrigger id="t1"><UserId>${sid}</UserId><StateChange>RemoteConnect</StateChange></SessionStateChangeTrigger>\r
    <SessionStateChangeTrigger id="t2"><UserId>${sid}</UserId><StateChange>SessionUnlock</StateChange></SessionStateChangeTrigger>\r
    <SessionStateChangeTrigger id="t3"><UserId>${sid}</UserId><StateChange>ConsoleConnect</StateChange></SessionStateChangeTrigger>\r
  </Triggers>\r
  <Principals>\r
    <Principal id="Author">\r
      <UserId>DESKTOP-7ITA50E\\Alice</UserId>\r
      <LogonType>InteractiveToken</LogonType>\r
      <RunLevel>HighestAvailable</RunLevel>\r
      <DisplayName>Alice</DisplayName>\r
    </Principal>\r
  </Principals>\r
  <Settings>\r
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\r
  </Settings>\r
  <Actions Context="Author">\r
    <Exec id="e0">\r
      <Arguments>/b /nologo "${launcherPath}"</Arguments>\r
      <Command>${wscript}</Command>${workDir}\r
    </Exec>\r
  </Actions>\r
</Task>\r\n`;

    for (const workDir of ["", "<WorkingDirectory />", "<WorkingDirectory></WorkingDirectory>"]) {
      expect(classifyWindowsTaskXmlOwnership(win11Variant(homeBLaunchers[0], workDir), homeBLaunchers, wscript)).toBe("ours");
      expect(classifyWindowsTaskXmlOwnership(win11Variant(`${homeA}\\opencodex-service-launcher.vbs`, workDir), homeBLaunchers, wscript)).toBe("foreign");
    }

    // Reverse symlink / junction aliasing: task XML names a symlink pointing to THIS real home.
    const root = mkdtempSync(join(tmpdir(), "ocx-taskxml-link-"));
    try {
      const realHome = join(root, "real-home");
      const realSub = join(realHome, "sub");
      const otherHome = join(root, "other-home");
      const dirLink = join(root, "link-to-home");
      const subLink = join(root, "link-to-sub");
      mkdirSync(realSub, { recursive: true });
      mkdirSync(otherHome, { recursive: true });
      const realVbs = join(realHome, "opencodex-service-launcher.vbs");
      writeFileSync(realVbs, "' launcher\n");
      symlinkSync(realHome, dirLink, "dir");
      symlinkSync(realSub, subLink, "dir");
      const ownRealLaunchers = [realVbs, join(realHome, "opencodex-service-launcher.js")];
      expect(classifyWindowsTaskXmlOwnership(taskXml(join(dirLink, "opencodex-service-launcher.vbs")), ownRealLaunchers, wscript)).toBe("ours");
      // Even when the launcher file was removed, resolving the symlinked parent directory catches it as ours.
      expect(classifyWindowsTaskXmlOwnership(taskXml(join(dirLink, "opencodex-service-launcher.js")), ownRealLaunchers, wscript)).toBe("ours");
      // A symlink targeting a subdirectory inside our home fails closed as unknown, never foreign.
      expect(classifyWindowsTaskXmlOwnership(taskXml(join(subLink, "opencodex-service-launcher.vbs")), ownRealLaunchers, wscript)).toBe("unknown");
      // A distinct real directory remains foreign.
      expect(classifyWindowsTaskXmlOwnership(taskXml(join(otherHome, "opencodex-service-launcher.vbs")), ownRealLaunchers, wscript)).toBe("foreign");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("routeServiceStop agrees with Part A absent receipt when a foreign home owns the Task Scheduler task", async () => {
    const foreignXml = buildWindowsTaskXml(undefined, "C:\\Users\\home-a\\.opencodex\\opencodex-service-launcher.vbs", undefined, sid)
      .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
    const live = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        if (program === "schtasks" && args.includes("/xml")) return result(0, foreignXml);
        if (program === "schtasks") return result(0, '"\\opencodex-proxy","N/A","Running"');
        throw new Error(`unexpected helper ${program} ${args.join(" ")}`);
      },
      snapshot: async () => [],
    });
    const partA = await stopWindowsServiceChecked({
      ...live,
      probeWinsw: () => "nonexistent",
      scheduleServicePid: () => null,
      endTask: () => { throw new Error("must not call endTask"); },
      terminate: () => { throw new Error("must not terminate"); },
    });
    expect(partA.outcome).toBe("absent");
    const routeStops: unknown[] = [];
    const outcome = await routeServiceStop(
      new URL("http://127.0.0.1:10100/api/stop?deferSharedTeardown=1&teardownNonce=" + "a".repeat(32)),
      true,
      {
        platform: "win32",
        assertEnvironment: () => {},
        readRecord: () => ({ partA: "absent", manager: { scheduler: false, winsw: false }, wrappers: [] }),
        registration: async () => ({ scheduler: (await live.probeScheduler(2_000)).status, winsw: "nonexistent" }),
        stop: async request => { routeStops.push(request); return "stopped"; },
      },
    );
    expect(outcome).toBe("absent");
    expect(routeStops).toEqual([]);
  });

  test("#3064 lossy console XML keeps own home present without PowerShell and uses bounded COM fallback for foreign non-ASCII paths", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const base = previousHome ?? tmpdir();
    try {
      process.env.OPENCODEX_HOME = join(base, "김병준");
      const [ownVbs] = windowsLauncherPaths();
      const ownLossyXml = buildWindowsTaskXml(undefined, ownVbs.replaceAll("김병준", "???"), undefined, sid)
        .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
      const ownCalls: string[] = [];
      const ownDeps = windowsCheckedStopLiveDeps({ run: async (program, args) => {
        ownCalls.push(program + ":" + (args.includes("/xml") ? "xml" : args[0]));
        if (program === "schtasks" && args.includes("/xml")) return result(0, ownLossyXml);
        if (program === "schtasks") return result(0, '"\\opencodex-proxy","N/A","Running"');
        throw new Error("own lossy match must not invoke PowerShell");
      } });
      expect((await ownDeps.probeScheduler(2_000)).status).toBe("present");
      expect(ownCalls).toEqual(["schtasks:/query", "schtasks:xml"]);

      // Foreign non-ASCII home mangled by schtasks /xml falls back to bounded COM XML for lossless verification.
      const foreignReal = "C:\\Users\\홍길동\\.opencodex\\opencodex-service-launcher.vbs";
      const foreignLossyXml = buildWindowsTaskXml(undefined, foreignReal.replaceAll("홍길동", "???"), undefined, sid)
        .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
      const foreignLosslessXml = buildWindowsTaskXml(undefined, foreignReal, undefined, sid)
        .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
      const foreignCalls: string[] = [];
      const foreignDeps = windowsCheckedStopLiveDeps({ run: async (program, args) => {
        foreignCalls.push(program + ":" + (args.includes("/xml") ? "xml" : args[0]));
        if (program === "schtasks" && args.includes("/xml")) return result(0, foreignLossyXml);
        if (program === "schtasks") return result(0, '"\\opencodex-proxy","N/A","Running"');
        return result(0, "present " + Buffer.from(foreignLosslessXml, "utf8").toString("base64"));
      } });
      expect((await foreignDeps.probeScheduler(2_000)).status).toBe("absent");
      expect(foreignCalls).toEqual(["schtasks:/query", "schtasks:xml", "powershell:-NoProfile"]);

      // If COM fallback fails or times out, lossy non-matching XML fails closed as unknown.
      const timedOutDeps = windowsCheckedStopLiveDeps({ run: async (program, args) => {
        if (program === "schtasks" && args.includes("/xml")) return result(0, foreignLossyXml);
        if (program === "schtasks") return result(0, '"\\opencodex-proxy","N/A","Running"');
        return result(null, "", "", true);
      } });
      expect((await timedOutDeps.probeScheduler(2_000)).status).toBe("unknown");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("probeScheduler shares the single 2 s budget and outer cap/signal across CSV, XML, and COM reads", async () => {
    let now = 1_000;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    try {
      const timeouts: number[] = [];
      const foreignXml = buildWindowsTaskXml(undefined, "C:\\Users\\other\\.opencodex\\opencodex-service-launcher.vbs", undefined, sid)
        .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
      const shared = windowsCheckedStopLiveDeps({
        remainingMs: () => Math.max(0, 1_500 - now),
        run: async (_program, args, timeout) => {
          timeouts.push(timeout);
          if (args.includes("/xml")) return result(0, foreignXml);
          now += 200;
          return result(0, '"\\opencodex-proxy","N/A","Running"');
        },
      });
      expect((await shared.probeScheduler(2_000)).status).toBe("absent");
      expect(timeouts).toEqual([500, 300]);

      // Exhausted budget after CSV skips the XML query and fails closed as unknown.
      let xmlCalls = 0;
      const exhausted = windowsCheckedStopLiveDeps({
        run: async (_program, args) => {
          if (args.includes("/xml")) { xmlCalls++; return result(0, foreignXml); }
          now += 2_000;
          return result(0, '"\\opencodex-proxy","N/A","Running"');
        },
      });
      expect((await exhausted.probeScheduler(2_000)).status).toBe("unknown");
      expect(xmlCalls).toBe(0);

      // An already-aborted outer signal spawns nothing and returns unknown.
      const abort = new AbortController();
      abort.abort();
      let spawned = 0;
      const aborted = windowsCheckedStopLiveDeps({
        signal: abort.signal,
        run: async () => { spawned++; return result(0); },
      });
      expect((await aborted.probeScheduler(2_000)).status).toBe("unknown");
      expect(spawned).toBe(0);
    } finally { clock.mockRestore(); }
  });

  test("Part A maps a foreign home's valid Task Scheduler task to absent without ever calling endTask()", async () => {
    const foreignXml = buildWindowsTaskXml(undefined, "C:\\Users\\home-a\\.opencodex\\opencodex-service-launcher.vbs", undefined, sid)
      .replace('<Principal id="Author">', `<Principal id="Author"><UserId>${sid}</UserId>`);
    let endTaskCalls = 0;
    let terminateCalls = 0;
    const live = windowsCheckedStopLiveDeps({
      run: async (program, args) => {
        if (program === "schtasks" && args.includes("/xml")) return result(0, foreignXml);
        if (program === "schtasks") return result(0, '"\\opencodex-proxy","N/A","Running"');
        throw new Error(`unexpected helper ${program} ${args.join(" ")}`);
      },
      snapshot: async () => [],
    });
    const stop = await stopWindowsServiceChecked({
      ...live,
      probeWinsw: () => "nonexistent",
      scheduleServicePid: () => null,
      endTask: () => { endTaskCalls++; return "ended"; },
      terminate: () => { terminateCalls++; return { status: "terminated", exited: true }; },
    });
    expect(stop.outcome).toBe("absent");
    expect(stop.registration).toEqual({ scheduler: "absent", winsw: "nonexistent" });
    expect(stop.changed).toBe(false);
    expect(endTaskCalls).toBe(0);
    expect(terminateCalls).toBe(0);
  });
});

test.skipIf(process.platform !== "win32" && !portablePowerShell)("the PowerShell helper stops captured instances only after every proof succeeds", async () => {
  const powershell = process.platform === "win32" ? resolveTrustedWindowsPowerShellExe() : portablePowerShell!;
  const fixture = String.raw`
$script:scenario = $args[0]
$script:sid = 'S-1-5-21-100-200-300-1001'
$script:taskReads = 0
$script:elapsed = 0
function Start-FixtureClock {
  $clock = [pscustomobject]@{ Started = $script:elapsed }
  $clock | Add-Member ScriptProperty ElapsedMilliseconds { $script:elapsed - $this.Started }
  $clock
}
function Read-FixtureApproval {
  if ($script:scenario -eq 'late-approval') { $script:elapsed = 2000 }
  [Console]::ReadLine()
}
$script:stopped = [Collections.Generic.List[int]]::new()
function New-Instance($enginePid) {
  $obj = [pscustomobject]@{ EnginePID = $enginePid; State = 4; InstanceGuid = [Guid]::NewGuid(); Reads = 0 }
  $obj | Add-Member ScriptMethod Refresh {
    $this.Reads++
    if ($script:scenario -eq 'engine-changed' -and $this.Reads -eq 2) { $this.EnginePID++ }
    if ($script:scenario -eq 'deadline-before-first' -and $this.Reads -eq 2) { $script:elapsed = 2000 }
  }
  $obj | Add-Member ScriptMethod Stop {
    $script:stopped.Add($this.EnginePID)
    if ($script:scenario -eq 'deadline-between-stops') { $script:elapsed = 2000 }
  }
  return $obj
}
$instances = [pscustomobject]@{ Rows = @((New-Instance 42), (New-Instance 43)) }
$instances | Add-Member ScriptProperty Count { $this.Rows.Count }
$instances | Add-Member ScriptMethod Item { param($index) $this.Rows[$index - 1] }
$script:task = [pscustomobject]@{ Xml = 'original'; State = 4; Instances = $instances }
if ($script:scenario -in @('hidden', 'idle', 'idle-state-deadline')) { $instances.Rows = @() }
if ($script:scenario -eq 'idle') { $script:task.State = 3 }
if ($script:scenario -in @('native-idle', 'native-queued')) {
  $instances.Rows = @()
  $script:task | Add-Member -Force ScriptProperty State {
    if ($script:taskReads -eq 1) { throw 'state read before registration recheck' }
    if ($script:scenario -eq 'native-queued') { 2 } else { 3 }
  }
}
if ($script:scenario -eq 'idle-state-deadline') {
  $script:task | Add-Member -Force ScriptProperty State {
    if ($script:taskReads -eq 2) { $script:elapsed = 2000 }
    3
  }
}
$script:task | Add-Member ScriptMethod GetInstances { param($flags) $this.Instances }
$script:folder = [pscustomobject]@{}
$script:folder | Add-Member ScriptMethod GetTask {
  param($taskName)
  if ($taskName -cne 'opencodex-proxy') { throw 'wrong task' }
  $script:taskReads++
  if ($script:scenario -eq 'replaced' -and $script:taskReads -eq 2) {
    return [pscustomobject]@{ Xml = 'replacement'; State = 4 }
  }
  $script:task
}
function New-Object {
  param($ComObject)
  if ($ComObject -ne 'FixtureScheduler') { throw 'wrong COM service' }
  $obj = [pscustomobject]@{}
  $obj | Add-Member ScriptMethod Connect {}
  $obj | Add-Member ScriptMethod GetFolder { param($path) if ($path -cne '\') { throw 'wrong folder' }; $script:folder }
  $obj
}
function Get-CimInstance {
  param($ClassName, $Filter, $InputObject, $OperationTimeoutSec)
  if ($InputObject) {
    if ($script:scenario -eq 'pid-reused') { return @{ CreationDate = 2 } }
    return $InputObject
  }
  return @{ CreationDate = 1; Pid = [int]($Filter -replace '^ProcessId = ', '') }
}
function Invoke-CimMethod {
  param($InputObject, $MethodName, $OperationTimeoutSec)
  if ($script:scenario -like 'native-*') { throw 'native proof must not use WMI owner lookup' }
  if ($MethodName -ne 'GetOwnerSid') { throw 'wrong method' }
  $owner = if ($script:scenario -eq 'foreign' -and $InputObject.Pid -eq 43) { $script:sid + '1' } else { $script:sid }
  @{ ReturnValue = 0; Sid = $owner }
}
function Get-FixtureProcess([int]$enginePid) {
  $ticks = [long]638628778070001237 + $enginePid * 10
  if ($script:scenario -eq 'native-reused' -and $script:taskReads -eq 2 -and $enginePid -eq 43) { $ticks++ }
  $obj = [pscustomobject]@{ StartTime = [datetime]::new($ticks, [DateTimeKind]::Utc) }
  $obj | Add-Member ScriptMethod Dispose {}
  $obj
}
`;
  const fixtureHelper = (native: boolean) => windowsTaskInstanceStopScript(native)
    .replace("[Diagnostics.Stopwatch]::StartNew()", "Start-FixtureClock")
    .replace("[Console]::ReadLine()", "Read-FixtureApproval")
    .replace(/^\s*Import-Module .*'CimCmdlets\.psd1'.*$/m, "")
    .replaceAll("CimCmdlets\\", "")
    .replace("Microsoft.PowerShell.Utility\\New-Object -ComObject Schedule.Service", "New-Object -ComObject FixtureScheduler")
    .replace("[Diagnostics.Process]::GetProcessById($enginePid)", "Get-FixtureProcess $enginePid")
    .replace("[Security.Principal.WindowsIdentity]::GetCurrent()",
      "([pscustomobject]@{ User = @{ Value = $script:sid }; Name = 'HOST\\test' })");
  // All launches share one 60 s window (each capped at the spawn budget), so a hang fails here
  // with the active scenario named, inside the 120 s Linux batch deadline.
  const deadline = Date.now() + 60_000;
  for (const [scenario, status, stopped] of [
    ["verified", "ended", "42,43"],
    ["replaced", "unverified-registration", ""],
    ["foreign", "unverified-registration", ""],
    ["pid-reused", "unverified-registration", ""],
    ["engine-changed", "unverified-registration", ""],
    ["rejected", "unverified-registration", ""],
    ["hidden", "unverified-registration", ""],
    ["idle", "not-running", ""],
    ["native-verified", "ended", "42,43"],
    ["native-reused", "unverified-registration", ""],
    ["native-idle", "not-running", ""],
    ["native-queued", "unverified-registration", ""],
    ["late-approval", "timed-out", ""],
    ["deadline-before-first", "timed-out", ""],
    ["deadline-between-stops", "timed-out", "42"],
    ["idle-state-deadline", "timed-out", ""],
  ]) {
    const native = scenario!.startsWith("native-");
    const helper = fixtureHelper(native);
    expect(helper).toContain("$service = New-Object -ComObject FixtureScheduler");
    expect(helper).not.toContain("Schedule.Service");
    expect(helper).not.toContain("::GetProcessById");
    // Production runs the helper alone, which silences progress before its first module use. The fixture
    // runs first here and its Add-Member/[pscustomobject] calls autoload Microsoft.PowerShell.Utility, which
    // writes a "Preparing modules for first use" CLIXML progress record to stderr on a cold runner.
    const script = "$ProgressPreference = 'SilentlyContinue'; $args = @('" + scenario + "'); " + fixture + "\n& {\n" + helper + "\n}\n'Stopped=' + ($script:stopped -join ',')";
    const child = Bun.spawn([powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      timeout: Math.max(1_000, Math.min(SPAWN_BUDGET_MS, deadline - Date.now())),
    });
    child.stdin.write(scenario === "rejected" ? "\n" : "stop-before 2000\n");
    child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ scenario, stderr, code, output: stdout.trim().split(/\r?\n/).slice(-2) })
      .toEqual({ scenario, stderr: "", code: 0, output: [status, "Stopped=" + stopped] });
    if (native) {
      const line = stdout.trim().split(/\r?\n/)[0]!;
      const proof = JSON.parse(Buffer.from(line, "base64").toString("utf8"));
      if (scenario === "native-idle" || scenario === "native-queued") {
        expect(proof).toMatchObject({ count: 0, engines: [] });
        expect(proof).not.toHaveProperty("state");
      } else {
        expect(proof).toMatchObject({ count: 2,
          engines: [{ pid: 42, ticks: "638628778070001650" }, { pid: 43, ticks: "638628778070001660" }] });
      }
    }
  }
}, 65_000);

describe("Part B port sampler and listener identity", () => {
  test("free, listening, unreadable, and an exited owner's row is cleared", async () => {
    expect(await sampleWindowsStopPort(10100, 400, { scan: () => ({ ok: true, pids: [] }) })).toEqual({ state: "free" });
    expect(await sampleWindowsStopPort(10100, 400, { scan: () => ({ ok: false }) })).toEqual({ state: "unknown" });
    expect(await sampleWindowsStopPort(10100, 400, { scan: () => ({ ok: true, pids: [77] }), alive: () => true }))
      .toEqual({ state: "listening", ownerPid: 77 });
    const drops: Array<[number, readonly number[]]> = [];
    expect(await sampleWindowsStopPort(10100, 400, { scan: () => ({ ok: true, pids: [77] }), alive: () => false, drop: (port, pids) => drops.push([port, pids]) }))
      .toEqual({ state: "listening", ownerPid: 77 });
    // Only the exited owner's rows may be cleared: a program that took the port between
    // scans owns its own rows, and resetting them would break a connection this stop does
    // not own.
    expect(drops).toEqual([[10100, [77]]]);
    // The stopping process's own socket is not a listener on the stopped port.
    expect(await sampleWindowsStopPort(10100, 400, { scan: () => ({ ok: true, pids: [5] }), selfPid: 5 })).toEqual({ state: "free" });
  });

  test("the sample honors its timeout: an unfinished scan is unknown, never a hung part", async () => {
    const seen: number[] = [];
    const started = Date.now();
    // The scan never answers; the sample must give up on the timeout.
    const sample = await sampleWindowsStopPort(10100, 60, {
      scan: (_port, timeoutMs) => {
        seen.push(timeoutMs);
        return new Promise(() => undefined);
      },
    });
    expect(sample).toEqual({ state: "unknown" });
    expect(seen).toEqual([60]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a sub-millisecond timeout samples nothing: execFile reads 0 as unlimited", async () => {
    let scans = 0;
    expect(await sampleWindowsStopPort(10100, 0.4, { scan: () => { scans++; return { ok: true, pids: [] }; } }))
      .toEqual({ state: "unknown" });
    expect(await sampleWindowsStopPort(10100, 0, { scan: () => { scans++; return { ok: true, pids: [] }; } }))
      .toEqual({ state: "unknown" });
    expect(scans).toBe(0);
  });

  test("the scan sees a floored whole-millisecond budget", async () => {
    let seen = -1;
    expect(await sampleWindowsStopPort(10100, 499.9, {
      scan: (_port, timeoutMs) => { seen = timeoutMs; return { ok: true, pids: [] }; },
    })).toEqual({ state: "free" });
    expect(seen).toBe(499);
  });

  test("ours, foreign, exited, unknown", () => {
    expect(identifyWindowsStopListener(42, { alive: () => true, identity: () => "match" })).toBe("ours");
    expect(identifyWindowsStopListener(42, { alive: () => true, identity: () => "mismatch" })).toBe("foreign");
    // Unreadable is not foreign (#7771): a probe that cannot answer must not let the caller
    // conclude that another program holds the port.
    expect(identifyWindowsStopListener(42, { alive: () => true, identity: () => "unverifiable" })).toBe("unknown");
    expect(identifyWindowsStopListener(42, { alive: () => false, identity: () => "match" })).toBe("exited");
    expect(identifyWindowsStopListener(null)).toBe("unknown");
    // A throwing probe is unreadable too, never foreign.
    expect(identifyWindowsStopListener(42, {
      alive: () => true,
      identity: () => { throw new Error("denied"); },
    })).toBe("unknown");
  });
});

describe("who may run Part A: the stopper's ancestry", () => {
  test("a stopper under this home's wrapper is detected; one under a plain shell is not", () => {
    const tree = supervisedTree();
    // ocx launched as a child of the looping cmd.exe (or of the proxy it supervises).
    expect(stopperUnderHomeWrapper([...tree, entry(70, 30, "ocx.exe", "ocx stop", 6_000)], PATHS, 70)).toBe(true);
    expect(stopperUnderHomeWrapper([...tree, entry(71, 42, "bun.exe", "bun worker", 6_000)], PATHS, 71)).toBe(true);
    // ocx launched from a terminal.
    const shell = [launcher(), loop(), proxy(), entry(60, 1, "pwsh.exe", "pwsh", 100), entry(61, 60, "ocx.exe", "ocx stop", 6_000)];
    expect(stopperUnderHomeWrapper(shell, PATHS, 61)).toBe(false);
  });
});

describe("WinSW ownership before Part A stops it (#7771 follow-up)", () => {
  // `sc stop opencodex-proxy-native` names a fixed ID. A registration that runs another
  // installation's WinSW executable must never be stopped by this home's Part A.
  const qc = (binaryPathName: string) => result(0, [
    "SERVICE_NAME: opencodex-proxy-native",
    "        TYPE               : 10  WIN32_OWN_PROCESS",
    "        BINARY_PATH_NAME   : " + binaryPathName,
  ].join("\r\n"));

  const probe = (answers: { query: ReturnType<typeof result>; qc?: ReturnType<typeof result> }) =>
    windowsCheckedStopLiveDeps({
      run: async program => {
        if (program !== "sc") throw new Error("unexpected program " + program);
        return answers.query;
      },
      scQcRun: async () => answers.qc ?? result(1),
    }).probeWinsw(2_000);

  test("a service registered against another installation is not this home's manager", async () => {
    const foreign = "C:\\Users\\other\\.opencodex\\winsw\\opencodex-proxy-native.exe";
    expect(await probe({ query: result(0, "        STATE              : 4  RUNNING"), qc: qc(foreign) }))
      .toBe("nonexistent");
  });

  test("this home's registered executable is the manager Part A may stop", async () => {
    expect(await probe({ query: result(0, "        STATE              : 4  RUNNING"), qc: qc(`"${winswExePath()}"`) }))
      .toBe("started");
  });

  test("an unreadable registration fails closed instead of claiming or stopping it", async () => {
    expect(await probe({ query: result(0, "        STATE              : 4  RUNNING"), qc: result(5, "", "Access is denied.") }))
      .toBe("unknown");
    expect(await probe({ query: result(0, "        STATE              : 4  RUNNING") })).toBe("unknown");
  });

  test("the ownership read gets only the time the state query left of one cap", async () => {
    const running = result(0, "        STATE              : 4  RUNNING");
    let qcTimeout = -1;
    const status = await windowsCheckedStopLiveDeps({
      run: async () => { await Bun.sleep(120); return running; },
      scQcRun: async timeoutMs => { qcTimeout = timeoutMs; return qc(`"${winswExePath()}"`); },
    }).probeWinsw(400);
    expect(status).toBe("started");
    expect(qcTimeout).toBeGreaterThan(0);
    expect(qcTimeout).toBeLessThanOrEqual(400 - 100);
    // A state query that spent the whole cap leaves nothing: unknown, and no ownership read.
    let qcCalls = 0;
    const spent = await windowsCheckedStopLiveDeps({
      run: async () => { await Bun.sleep(60); return running; },
      scQcRun: async () => { qcCalls++; return qc(`"${winswExePath()}"`); },
    }).probeWinsw(40);
    expect(spent).toBe("unknown");
    expect(qcCalls).toBe(0);
  });

  test("a service that does not exist needs no ownership read", async () => {
    let qcCalls = 0;
    const status = await windowsCheckedStopLiveDeps({
      run: async () => result(1060, "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:"),
      scQcRun: async () => { qcCalls++; return result(0); },
    }).probeWinsw(2_000);
    expect(status).toBe("nonexistent");
    expect(qcCalls).toBe(0);
  });
});
