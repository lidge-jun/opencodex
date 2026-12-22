import { describe, expect, test } from "bun:test";
import { classifyDesktopCheck, DESKTOP_HINTS, DESKTOP_OUTPUT_MAX_BYTES, parseDesktopDocument, remoteDesktopApplyArgv,
  remoteDesktopCheckArgv } from "../../src/link/child-desktop-update";
import { LinkSshArgumentError, remoteGatedOcxArgv } from "../../src/link/ssh-argv";

// #9395: the Home's reading of the Child's ocx.desktop.headless-update/1 document and the two commands it sends.
const doc = (overrides: Record<string, unknown> = {}) => ({ schema: "ocx.desktop.headless-update/1", outcome: "available", exitCode: 0,
  platform: "macos", installKind: "app-bundle", installedVersion: "2.99.0", targetVersion: "2.100.0", artifact: null,
  capability: { supported: true, elevation: "not-required", reason: null }, pendingRecovery: [], runtime: { pid: 7, port: 10100, version: "2.99.0" },
  installer: null, backup: null, reason: null, message: "m", ...overrides });
const line = (value: unknown) => JSON.stringify(value);

describe("parseDesktopDocument", () => {
  test("reads closed values and versions; remote text never survives", () => {
    expect(parseDesktopDocument(line(doc({ reason: "Update refused: signature is not \"ok\"", artifact: { name: "x", sha256: "c".repeat(64) } })))).toEqual({
      outcome: "available", exitCode: 0, platform: "macos", installKind: "app-bundle", installedVersion: "2.99.0", targetVersion: "2.100.0",
      artifactSha256: "c".repeat(64), capability: { supported: true, elevation: "not-required" }, runtimeVersion: "2.99.0", reason: null });
    expect(parseDesktopDocument(line(doc({ reason: "version_mismatch" })))?.reason).toBe("version_mismatch");
    expect(parseDesktopDocument(line(doc({ installedVersion: "unknown", runtime: { pid: null, port: 1, version: "weird" } })))).toMatchObject({ installedVersion: null, runtimeVersion: null });
    // A later Child's extra key is ignored.
    expect(parseDesktopDocument(line({ ...doc(), future: { anything: true } }))).not.toBeNull();
  });

  test("refuses anything outside the contract", () => {
    const { message: _message, ...missing } = doc();
    for (const bad of [line(missing), line(doc({ schema: "ocx.desktop.headless-update/2" })), line(doc({ outcome: "installed" })), line(doc({ exitCode: 5 })),
      line(doc({ platform: "freebsd" })), line(doc({ targetVersion: "v2" })), line(doc({ artifact: { name: "x", sha256: "C".repeat(64) } })),
      line(doc({ capability: { supported: "yes", elevation: null, reason: null } })), line(doc({ capability: { supported: true, elevation: "root", reason: null } })),
      line(doc({ runtime: { pid: 7, port: 0, version: null } })), line(doc({ pendingRecovery: {} })), line([doc()]), "", "not json",
      line(doc()) + "\n" + line(doc()), JSON.stringify(doc(), null, 2), line(doc({ message: "x".repeat(DESKTOP_OUTPUT_MAX_BYTES) }))]) {
      expect(parseDesktopDocument(bad)).toBeNull();
    }
  });
});

describe("commands", () => {
  test("check and apply always carry --json and the Home's version, run the gated script on POSIX only, and name no URL", () => {
    const check = remoteDesktopCheckArgv("2.100.0");
    const apply = remoteDesktopApplyArgv("2.100.0");
    expect(check.slice(-7)).toEqual(["ocx", "update", "--desktop", "--check", "--json", "--version", "2.100.0"]);
    expect(apply.slice(-6)).toEqual(["ocx", "update", "--desktop", "--json", "--version", "2.100.0"]);
    for (const argv of [check, apply]) {
      expect(argv[0]).toBe("sh");
      expect(argv.join(" ")).not.toContain("--yes");
      expect(argv.join(" ")).not.toContain("https://");
    }
    expect(() => remoteDesktopApplyArgv("latest")).toThrow(LinkSshArgumentError);
    expect(() => remoteDesktopCheckArgv("2.100")).toThrow(LinkSshArgumentError);
    // The Windows builder never builds an update without --plan.
    expect(() => remoteGatedOcxArgv({ minVersion: "2.97.0", lacksMarker: "child-ocx-lacks-orchestrated-update", acceptEphemeral: false, reportEntry: false,
      reportClock: false, launcher: "none", args: ["update", "--desktop", "--json", "--version", "2.100.0"] }, "windows")).toThrow("unsupported:windows-apply");
  });

  test("the check needs a run whose document exit code is the process exit code", () => {
    const run = (code: number, value: unknown) => ({ code, stdout: "ocx-fanout:stdout-begin\n" + line(value) + "\n", stderr: "ocx-fanout:selected:2.100.4\n" });
    expect(classifyDesktopCheck(run(0, doc()), "2.100.0")).toEqual({ updateRoute: "desktop-request", updateReason: "desktop-app-owned" });
    expect(classifyDesktopCheck(run(1, doc()), "2.100.0")).toEqual({ updateRoute: "owner-action", updateReason: "desktop-app-owned" });
    expect(classifyDesktopCheck({ code: 0, stdout: line(doc()), stderr: "" }, "2.100.0")).toEqual({ updateRoute: "owner-action", updateReason: "desktop-app-owned" });
  });

  test("every Desktop hint fits the job document's 256-character strings", () => {
    for (const hint of Object.values(DESKTOP_HINTS)) {
      expect(hint.length).toBeLessThanOrEqual(256);
      expect(hint.endsWith(".")).toBe(true);
    }
  });
});
