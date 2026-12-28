import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER,
  WindowsSchtasksError,
  assertTrustedSystemExecutableForTests,
  buildWindowsElevatedArgumentList,
  formatWindowsSchtasksError,
  isAlwaysElevatedWindowsTokenForTests,
  isAlwaysElevatedWindowsUser,
  isCurrentWindowsProcessElevated,
  isOrdinaryUnelevatedWindowsTokenForTests,
  isOrdinaryUnelevatedWindowsUser,
  isWindowsAccessDenied,
  isWindowsAccessDeniedError,
  isWindowsSchtasksCreateAccessDenied,
  resolveTrustedWindowsIcaclsExe,
  resolveTrustedWindowsPowerShellExe,
  resolveTrustedWindowsRegExe,
  resolveTrustedWindowsSchtasksExe,
  schtasksOperationFromArgs,
  setTrustedWindowsElevationExecutablesForTests,
  setTrustedWindowsSystemDirectoryResolverForTests,
  setWindowsElevationProbeForTests,
  toWindowsSchtasksError,
  windowsCmdQuote,
} from "../../src/lib/windows-elevation";
import { buildWindowsSchtasksCreateArgsForXml } from "../../src/service/windows-taskxml";
import { schtasks } from "../../src/service/windows-scheduler";

function failedSchedulerCreate(args: string[], failure: unknown, freshRegistration?: boolean): WindowsSchtasksError {
  try {
    schtasks(args, { freshRegistration, run: () => { throw failure; } });
  } catch (error) {
    if (error instanceof WindowsSchtasksError) return error;
    throw error;
  }
  throw new Error("Expected scheduler create failure");
}

describe("windows elevation helpers", () => {
  test("requires a default token without elevation", () => {
    const tokenIsOrdinary = (elevationType: number, elevated: number) =>
      isOrdinaryUnelevatedWindowsTokenForTests((informationClass, value, returnedBytes) => {
        expect([18, 20]).toContain(informationClass);
        value[0] = informationClass === 18 ? elevationType : elevated;
        returnedBytes[0] = 4;
        return 1;
      });

    expect(tokenIsOrdinary(1, 0)).toBe(true);
    expect(tokenIsOrdinary(1, 1)).toBe(false);
    expect(tokenIsOrdinary(2, 1)).toBe(false);
    expect(tokenIsOrdinary(3, 0)).toBe(false);
    expect(tokenIsOrdinary(0, 0)).toBe(false);
    expect(tokenIsOrdinary(1, 2)).toBe(false);
  });

  test("an account always has administrator rights only with an elevated token that has no linked one", () => {
    const always = (elevationType: number, elevated: number, success = 1) =>
      isAlwaysElevatedWindowsTokenForTests((informationClass, value, returnedBytes) => {
        value[0] = informationClass === 18 ? elevationType : elevated;
        returnedBytes[0] = 4;
        return success;
      });
    expect(always(1, 1)).toBe(true);
    // An administrator who elevated this process, his normal one, and an ordinary user.
    expect(always(2, 1)).toBe(false);
    expect(always(3, 0)).toBe(false);
    expect(always(1, 0)).toBe(false);
    expect(always(1, 1, 0)).toBe(false);
  });

  test("the token of this process gives one consistent answer", () => {
    const always = isAlwaysElevatedWindowsUser();
    if (always) expect(isCurrentWindowsProcessElevated()).toBe(true);
    expect(always && isOrdinaryUnelevatedWindowsUser()).toBe(false);
    if (process.platform !== "win32") expect(always).toBe(false);
  });

  test("fails closed when either token query fails or returns malformed data", () => {
    for (const failedClass of [18, 20]) {
      const tokenIsOrdinary = (success: number, byteLength: number, writeValue = true) =>
        isOrdinaryUnelevatedWindowsTokenForTests((informationClass, value, returnedBytes) => {
          if (informationClass !== failedClass || writeValue) {
            value[0] = informationClass === 18 ? 1 : 0;
          }
          returnedBytes[0] = informationClass === failedClass ? byteLength : 4;
          return informationClass === failedClass ? success : 1;
        });

      expect(tokenIsOrdinary(0, 4)).toBe(false);
      expect(tokenIsOrdinary(1, 0)).toBe(false);
      expect(tokenIsOrdinary(1, 2)).toBe(false);
      expect(tokenIsOrdinary(1, 8)).toBe(false);
      expect(tokenIsOrdinary(1, 4, false)).toBe(false);
    }
  });

  test.skipIf(process.platform === "win32")("does not classify a non-Windows process as an ordinary Windows user", () => {
    expect(isOrdinaryUnelevatedWindowsUser()).toBe(false);
  });

  test("detects English and German access-denied text", () => {
    expect(isWindowsAccessDenied("FEHLER: Zugriff verweigert")).toBe(true);
    expect(isWindowsAccessDenied("ERROR: Access is denied.")).toBe(true);
    expect(isWindowsAccessDenied("Windows denied access while running Task Scheduler.")).toBe(true);
    expect(isWindowsAccessDenied("service installed")).toBe(false);
  });

  test("detects access-denied exec errors from stderr", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "FEHLER: Zugriff verweigert\r\n",
      stdout: "",
      status: 1,
    });
    expect(isWindowsAccessDeniedError(error)).toBe(true);
  });

  test("formats schtasks create access-denied errors with marker and non-elevation guidance", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "FEHLER: Zugriff verweigert\r\n",
      stdout: "",
      status: 1,
    });
    const message = formatWindowsSchtasksError(error, [
      "/create",
      "/tn",
      "opencodex-proxy",
      "/xml",
      "task.xml",
      "/f",
    ]);
    expect(message).toContain("Windows access denied while running Task Scheduler.");
    expect(message).toContain("schtasks /create /tn opencodex-proxy /xml task.xml /f");
    // #4425: the scoped task definition registers without elevation, so the diagnostic
    // must not send the user to approve a UAC prompt as the fix.
    expect(message).toContain("normally registers without elevation");
    expect(message).not.toContain("Approve the Windows UAC prompt");
    expect(message).toContain(WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER);
    expect(isWindowsSchtasksCreateAccessDenied(message)).toBe(true);
  });

  test("does not emit create-access-denied marker for non-create operations", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "Access is denied.",
      stdout: "",
    });
    const message = formatWindowsSchtasksError(error, ["/run", "/tn", "opencodex-proxy"]);
    expect(message).toContain("Windows access denied while running Task Scheduler.");
    expect(message).not.toContain(WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER);
    expect(isWindowsSchtasksCreateAccessDenied(message)).toBe(false);
  });

  test("generic access-denied text alone does not classify as create denial", () => {
    expect(isWindowsSchtasksCreateAccessDenied("Access is denied.")).toBe(false);
    expect(isWindowsSchtasksCreateAccessDenied("Cannot remove the native service: Access is denied.")).toBe(false);
    expect(isWindowsSchtasksCreateAccessDenied("EACCES: permission denied, open 'token'")).toBe(false);
  });

  test("toWindowsSchtasksError preserves operation and reason", () => {
    const error = Object.assign(new Error("Command failed"), { stderr: "Access is denied." });
    const structured = toWindowsSchtasksError(error, [
      "/create",
      "/tn",
      "opencodex-proxy",
      "/xml",
      "task.xml",
      "/f",
    ]);
    expect(structured).toBeInstanceOf(WindowsSchtasksError);
    expect(structured.operation).toBe("create");
    expect(structured.reason).toBe("access-denied");
    expect(structured.machineMarker).toBe(WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER);
    expect(schtasksOperationFromArgs(["/delete", "/tn", "x"])).toBe("delete");
  });

  test("classifies an owned scheduler create failure without localized text", () => {
    setWindowsElevationProbeForTests(() => false);
    try {
      const error = Object.assign(new Error("Command failed"), {
        // A real non-English Windows install can arrive as mojibake here.
        stderr: "����: �ܾ����ʡ�\r\n",
        stdout: "",
        status: 1,
      });
      const structured = toWindowsSchtasksError(error, [
        "/create",
        "/tn",
        "opencodex-proxy",
        "/xml",
        "C:\\Users\\tester\\.opencodex\\opencodex-service-task.xml",
        "/f",
      ]);
      expect(structured.reason).toBe("access-denied");
      expect(structured.message).toContain("Windows access denied while running Task Scheduler.");
      expect(structured.machineMarker).toBe(WINDOWS_SCHTASKS_CREATE_ACCESS_DENIED_MARKER);
    } finally {
      setWindowsElevationProbeForTests(null);
    }
  });

  test("fresh XML registration recognizes explicit child denial without emitting the legacy dashboard marker", () => {
    const args = buildWindowsSchtasksCreateArgsForXml("staged task.xml", false);
    for (const result of [
      { status: 1, stderr: Buffer.from("ERROR: Access is denied.") },
      // Captured from Korean schtasks in a Windows session reporting en-US.
      { status: 1, stderr: Buffer.from("bfc0b7f93a20bed7bcbcbdbab0a120b0c5baceb5c7befabdc0b4cfb4d92e0d0d0a", "hex") },
      { status: 1, stdout: "FEHLER: Zugriff verweigert" },
      { status: 5, stderr: "" },
    ]) {
      const failure = Object.assign(new Error("Command failed"), result);
      const error = failedSchedulerCreate(args, failure, true);
      expect(error.operation).toBe("create");
      expect(error.reason).toBe("access-denied");
      expect(error.machineMarker).toBeNull();
      expect(isWindowsSchtasksCreateAccessDenied(error.message)).toBe(false);
      // Restoring a captured registration uses the same /create arguments but
      // the ordinary schtasks adapter. Its raw error must not newly start UAC.
      const restored = failedSchedulerCreate(args, failure);
      expect(restored.reason).toBe("other");
      expect(restored.machineMarker).toBeNull();
      expect(isWindowsSchtasksCreateAccessDenied(restored.message)).toBe(false);
    }
  });

  test("restoring a registration preserves an already classified scheduler failure", () => {
    const args = buildWindowsSchtasksCreateArgsForXml("restored task.xml", false);
    const denial = new WindowsSchtasksError("create", "access-denied", "checked scheduler denial");
    expect(failedSchedulerCreate(args, denial)).toBe(denial);
  });

  test("fresh create exit 1, collision and unstructured errors cannot request elevation", () => {
    const args = buildWindowsSchtasksCreateArgsForXml("C:\\Access Denied\\staged.xml", false);
    setWindowsElevationProbeForTests(() => false);
    try {
      for (const failure of [
        Object.assign(new Error(`Command failed: schtasks ${args.join(" ")}`), { status: 1, stderr: "" }),
        Object.assign(new Error("Command failed"), { status: 1, stderr: "The specified task already exists." }),
        Object.assign(new Error("Command failed"), { status: 1, stderr: Buffer.from("오류: 액세스가 거부되었습니다. (task.xml)") }),
        Object.assign(new Error("Command failed"), { status: 2, stderr: Buffer.from("오류: 액세스가 거부되었습니다.") }),
        new Error("Access is denied."),
        "Access is denied.",
      ]) {
        const error = failedSchedulerCreate(args, failure, true);
        expect(error.reason).toBe("other");
        expect(error.machineMarker).toBeNull();
        expect(isWindowsSchtasksCreateAccessDenied(error.message)).toBe(false);
      }
    } finally {
      setWindowsElevationProbeForTests(null);
    }
  });

  test("only the local owned XML-create shape accepts a child denial", () => {
    const args = buildWindowsSchtasksCreateArgsForXml("task.xml", false);
    const denied = Object.assign(new Error("Command failed"), { status: 1, stderr: "Access is denied." });
    for (const unrelated of [
      args.with(2, "someone-elses-task"),
      args.with(4, ""),
      args.with(4, "/f"),
      [...args, "/s", "remote-host"],
      [...args, "/f", "/s", "remote-host"],
    ]) {
      const error = failedSchedulerCreate(unrelated, denied, true);
      expect(error.reason).toBe("other");
      expect(error.machineMarker).toBeNull();
      expect(isWindowsSchtasksCreateAccessDenied(error.message)).toBe(false);
    }
  });

  test("locale-independent elevation fallback is scoped and fails closed", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "unrecognized localized output",
      status: 1,
    });
    setWindowsElevationProbeForTests(() => false);
    try {
      expect(toWindowsSchtasksError(error, ["/query", "/tn", "opencodex-proxy"]).reason).toBe("other");
      expect(toWindowsSchtasksError(error, [
        "/create",
        "/tn",
        "someone-elses-task",
        "/xml",
        "task.xml",
        "/f",
      ]).reason).toBe("other");

      const foreignDenied = toWindowsSchtasksError(
        Object.assign(new Error("Command failed"), { stderr: "Access is denied.", status: 1 }),
        ["/create", "/tn", "someone-elses-task", "/xml", "task.xml", "/f"],
      );
      expect(foreignDenied.reason).toBe("other");
      expect(foreignDenied.message).toContain("Windows access denied while running Task Scheduler.");
      expect(foreignDenied.machineMarker).toBeNull();
    } finally {
      setWindowsElevationProbeForTests(null);
    }

    setWindowsElevationProbeForTests(() => null);
    try {
      expect(toWindowsSchtasksError(error, [
        "/create",
        "/tn",
        "opencodex-proxy",
        "/xml",
        "task.xml",
        "/f",
      ]).reason).toBe("other");
    } finally {
      setWindowsElevationProbeForTests(null);
    }

    setWindowsElevationProbeForTests(() => true);
    try {
      expect(toWindowsSchtasksError(error, [
        "/create",
        "/tn",
        "opencodex-proxy",
        "/xml",
        "task.xml",
        "/f",
      ]).reason).toBe("other");
    } finally {
      setWindowsElevationProbeForTests(null);
    }
  });

  test("builds one Win32-quoted argument list for spaced paths", () => {
    expect(buildWindowsElevatedArgumentList([
      "/create",
      "/tn",
      "opencodex-proxy",
      "/xml",
      "C:\\Users\\Jane Doe\\.opencodex\\opencodex-service-task.xml",
      "/f",
    ])).toBe(
      '/create /tn opencodex-proxy /xml "C:\\Users\\Jane Doe\\.opencodex\\opencodex-service-task.xml" /f',
    );
  });

  test("quotes empty args, embedded quotes, trailing backslashes, and unicode paths", () => {
    expect(windowsCmdQuote("")).toBe('""');
    expect(windowsCmdQuote("simple")).toBe("simple");
    expect(windowsCmdQuote('say "hi"')).toBe('"say \\"hi\\""');
    // Unquoted paths keep a single trailing backslash; only quoted args double it.
    expect(windowsCmdQuote("C:\\temp\\")).toBe("C:\\temp\\");
    expect(windowsCmdQuote("C:\\temp dir\\")).toBe('"C:\\temp dir\\\\"');
    expect(windowsCmdQuote("C:\\Users\\한글\\task")).toBe("C:\\Users\\한글\\task");
    expect(windowsCmdQuote("task name with spaces")).toBe('"task name with spaces"');
    expect(buildWindowsElevatedArgumentList(["/tn", "Open Codex Proxy", ""])).toBe(
      '/tn "Open Codex Proxy" ""',
    );
  });

  test("passes through non-access-denied errors unchanged", () => {
    const error = new Error("schtasks is unavailable");
    expect(formatWindowsSchtasksError(error, ["/query"])).toBe("schtasks is unavailable");
  });

  test("elevated executables ignore a hostile SystemRoot and enforce path containment", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });

    const trustedRoot = mkdtempSync(join(tmpdir(), "ocx-trusted-sys-"));
    const trustedSystem32 = join(trustedRoot, "System32");
    mkdirSync(join(trustedSystem32, "WindowsPowerShell", "v1.0"), { recursive: true });
    writeFileSync(join(trustedSystem32, "schtasks.exe"), "");
    writeFileSync(join(trustedSystem32, "icacls.exe"), "");
    writeFileSync(join(trustedSystem32, "reg.exe"), "");
    writeFileSync(join(trustedSystem32, "WindowsPowerShell", "v1.0", "powershell.exe"), "");

    const evilRoot = mkdtempSync(join(tmpdir(), "ocx-evil-sys-"));
    const evilSystem32 = join(evilRoot, "System32");
    mkdirSync(join(evilSystem32, "WindowsPowerShell", "v1.0"), { recursive: true });
    writeFileSync(join(evilSystem32, "schtasks.exe"), "evil");
    writeFileSync(join(evilSystem32, "icacls.exe"), "evil");
    writeFileSync(join(evilSystem32, "reg.exe"), "evil");
    writeFileSync(join(evilSystem32, "WindowsPowerShell", "v1.0", "powershell.exe"), "evil");

    const previousSystemRoot = process.env.SystemRoot;
    const previousWindir = process.env.WINDIR;
    process.env.SystemRoot = evilRoot;
    process.env.WINDIR = evilRoot;
    try {
      setTrustedWindowsElevationExecutablesForTests(null);
      setTrustedWindowsSystemDirectoryResolverForTests(() => trustedSystem32);

      const powershell = resolveTrustedWindowsPowerShellExe();
      expect(resolveTrustedWindowsRegExe()).toBe(join(trustedSystem32, "reg.exe"));
      const schtasks = resolveTrustedWindowsSchtasksExe();
      const icacls = resolveTrustedWindowsIcaclsExe();
      expect(powershell.toLowerCase().includes("ocx-evil-sys")).toBe(false);
      expect(schtasks.toLowerCase().includes("ocx-evil-sys")).toBe(false);
      expect(icacls.toLowerCase().includes("ocx-evil-sys")).toBe(false);
      expect(powershell.toLowerCase()).toContain(trustedSystem32.toLowerCase());
      expect(schtasks.toLowerCase()).toContain(trustedSystem32.toLowerCase());
      expect(icacls.toLowerCase()).toContain(trustedSystem32.toLowerCase());

      // Containment must reject an existing executable outside the trusted system directory
      // (not merely a missing-file failure).
      expect(() => assertTrustedSystemExecutableForTests(join(evilSystem32, "schtasks.exe"), "schtasks.exe"))
        .toThrow(/outside the trusted/i);
      expect(() => assertTrustedSystemExecutableForTests(
        join(evilSystem32, "WindowsPowerShell", "v1.0", "powershell.exe"),
        "PowerShell",
      )).toThrow(/outside the trusted/i);
    } finally {
      setTrustedWindowsSystemDirectoryResolverForTests(null);
      setTrustedWindowsElevationExecutablesForTests(null);
      Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
      if (previousSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousSystemRoot;
      if (previousWindir === undefined) delete process.env.WINDIR;
      else process.env.WINDIR = previousWindir;
    }
  });
});
