import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectWindowsInstallationFiles,
  ntCreateFileRefusal,
  retryWindowsSharingViolations,
  setWindowsInstallationFilesOpenedForTests,
  WINDOWS_SHARING_VIOLATION_RETRY_DELAYS_MS,
  type WindowsInstallationFilesAttempt,
} from "../../src/codex/windows-installation-files";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { MAX_NATIVE_BACKING_BYTES } from "../../src/codex/cli-installation-limits";

const nativeTest = process.platform === "win32" && process.arch === "x64" ? test : test.skip;
let fixture = "";
beforeEach(() => { fixture = mkdtempSync(join(tmpdir(), "ocx-install-files-")); });
afterEach(() => {
  setWindowsInstallationFilesOpenedForTests();
  removeTreeWithRetry(fixture);
});

describe("explicit Windows installation file snapshot", () => {
  test("only missing-object NTSTATUS values permit another candidate", () => {
    expect(ntCreateFileRefusal(0xc0000034 | 0)).toBe("not-found");
    expect(ntCreateFileRefusal(0xc000003a | 0)).toBe("not-found");
    for (const status of [0xc0000022, 0xc000050b]) {
      expect(ntCreateFileRefusal(status | 0)).toBe("open-refused");
    }
    // #9365: a conflicting opener is named apart so it can be retried, never treated as absence.
    expect(ntCreateFileRefusal(0xc0000043 | 0)).toBe("sharing-violation");
  });

  test("a sharing violation before finalize is observed again from scratch, a bounded number of times", async () => {
    const refused = (reason: "sharing-violation" | "open-refused" | "identity-changed", finalizeStarted = false):
      WindowsInstallationFilesAttempt => ({ result: { kind: "refused", reason }, finalizeStarted });
    const observed: WindowsInstallationFilesAttempt = { result: { kind: "observed", files: [] }, finalizeStarted: true };
    const run = async (attempts: WindowsInstallationFilesAttempt[]) => {
      const waits: number[] = []; let calls = 0;
      const result = await retryWindowsSharingViolations(async () => attempts[Math.min(calls++, attempts.length - 1)]!,
        WINDOWS_SHARING_VIOLATION_RETRY_DELAYS_MS, async milliseconds => { waits.push(milliseconds); });
      return { result, waits, calls };
    };
    // A conflict that clears is observed on the next attempt.
    expect(await run([refused("sharing-violation"), observed])).toEqual({ result: observed.result, waits: [25], calls: 2 });
    // A conflict that outlasts every wait still refuses, after exactly one attempt per wait plus the first.
    expect(await run([refused("sharing-violation")])).toEqual({
      result: { kind: "refused", reason: "sharing-violation" }, waits: [25, 75, 200], calls: 4,
    });
    // Once finalize has run, nothing is repeated: a finalize callback never runs twice.
    expect(await run([refused("sharing-violation", true), observed])).toEqual({
      result: { kind: "refused", reason: "sharing-violation" }, waits: [], calls: 1,
    });
    // Every other refusal stays immediate.
    for (const reason of ["open-refused", "identity-changed"] as const) {
      expect(await run([refused(reason), observed])).toEqual({ result: { kind: "refused", reason }, waits: [], calls: 1 });
    }
  });

  test.each([
    "relative\\package.json", "C:package.json", "\\\\host\\share\\package.json",
    "\\\\?\\C:\\package.json", "C:\\test\\..\\package.json", "C:\\test\\.\\package.json",
    "C:\\test\\package.json:secret", "C:\\test\\NUL.txt", "C:\\test\\COM¹",
    "C:\\test\\name.\\package.json", "C:\\test\\name \\package.json",
  ])("refuses ambiguous or device path %s before native inspection", async path => {
    expect(await inspectWindowsInstallationFiles([{ path, maxBytes: 1024 }]))
      .toEqual({ kind: "refused", reason: "invalid-request" });
  });

  test("bounds the request before native inspection", async () => {
    expect(await inspectWindowsInstallationFiles([])).toEqual({ kind: "refused", reason: "invalid-request" });
    expect(await inspectWindowsInstallationFiles([{ path: "C:\\package.json", maxBytes: 1024 * 1024 + 1 }]))
      .toEqual({ kind: "refused", reason: "invalid-request" });
    expect(await inspectWindowsInstallationFiles(Array.from({ length: 13 }, () => ({ path: "C:\\package.json", maxBytes: 10 }))))
      .toEqual({ kind: "refused", reason: "invalid-request" });
    expect(await inspectWindowsInstallationFiles([
      { path: "C:\\native.exe", maxBytes: MAX_NATIVE_BACKING_BYTES, hashOnly: true },
      { path: "C:\\other.exe", maxBytes: MAX_NATIVE_BACKING_BYTES, hashOnly: true },
    ])).toEqual({ kind: "refused", reason: "invalid-request" });
    expect(await inspectWindowsInstallationFiles([{ path: "C:\\native.exe", maxBytes: MAX_NATIVE_BACKING_BYTES + 1, hashOnly: true }]))
      .toEqual({ kind: "refused", reason: "invalid-request" });
  });

  nativeTest("reports absent leaf and ancestor as not-found", async () => {
    mkdirSync(join(fixture, "present"));
    for (const path of [
      join(fixture, "present", "missing.cmd"),
      join(fixture, "missing", "launcher.cmd"),
    ]) {
      expect(await inspectWindowsInstallationFiles([{ path, maxBytes: 0, metadataOnly: true }]))
        .toEqual({ kind: "refused", reason: "not-found" });
    }
  });

  nativeTest("reads real nested files under held ancestors and releases every handle", async () => {
    const nested = join(fixture, "npm", "node_modules", "fixture-package");
    mkdirSync(nested, { recursive: true });
    const manifest = join(nested, "package.json");
    const launcher = join(fixture, "npm", "fixture.cmd");
    writeFileSync(manifest, '{"name":"fixture-package","version":"1.0.0"}\n');
    writeFileSync(launcher, "@echo fixture\r\n");
    const result = await inspectWindowsInstallationFiles([
      { path: manifest, maxBytes: 1024 }, { path: launcher, maxBytes: 1024 },
    ]);
    expect(result.kind).toBe("observed");
    if (result.kind !== "observed") return;
    expect(result.files).toHaveLength(2);
    for (const file of result.files) {
      const bytes = readFileSync(file.path);
      expect(Buffer.from(file.bytes)).toEqual(bytes);
      expect(file.digest).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(file.identity.size).toBe(bytes.length);
      expect(file.identity.fileId).toMatch(/^[a-f0-9]{32}$/);
      expect(file.identity.changeTime).toMatch(/^\d+$/);
    }
    renameSync(join(fixture, "npm"), join(fixture, "renamed"));
    expect(readFileSync(join(fixture, "renamed", "fixture.cmd"), "utf8")).toBe("@echo fixture\r\n");
  });

  nativeTest("does not follow a junction in an intermediate component or at the leaf", async () => {
    const target = join(fixture, "target");
    mkdirSync(target);
    writeFileSync(join(target, "package.json"), "original");
    const junction = join(fixture, "junction");
    symlinkSync(target, junction, "junction");
    expect(await inspectWindowsInstallationFiles([{ path: join(junction, "package.json"), maxBytes: 1024 }]))
      .toEqual({ kind: "refused", reason: "reparse-point" });
    expect(await inspectWindowsInstallationFiles([{ path: junction, maxBytes: 1024 }]))
      .toEqual({ kind: "refused", reason: "reparse-point" });
    expect(readFileSync(join(target, "package.json"), "utf8")).toBe("original");
  });

  nativeTest("refuses an existing writer instead of reading a mutable file", async () => {
    const path = join(fixture, "package.json");
    writeFileSync(path, "original");
    const writer = openSync(path, "r+");
    try {
      // A writer held past the bounded retries still refuses.
      expect(await inspectWindowsInstallationFiles([{ path, maxBytes: 1024 }]))
        .toEqual({ kind: "refused", reason: "sharing-violation" });
    } finally { closeSync(writer); }
    expect((await inspectWindowsInstallationFiles([{ path, maxBytes: 1024 }])).kind).toBe("observed");
  });

  nativeTest("denies writes and ancestor renames throughout the multi-file observation window", async () => {
    const parent = join(fixture, "package");
    mkdirSync(parent);
    const first = join(parent, "package.json");
    const second = join(parent, "launcher.js");
    writeFileSync(first, "first-original");
    writeFileSync(second, "second-original");
    const blocked: boolean[] = [];
    setWindowsInstallationFilesOpenedForTests(() => {
      for (const action of [() => writeFileSync(first, "changed"), () => writeFileSync(second, "changed"),
        () => renameSync(parent, join(fixture, "moved"))]) {
        try { action(); blocked.push(false); } catch { blocked.push(true); }
      }
    });
    const result = await inspectWindowsInstallationFiles([{ path: first, maxBytes: 1024 }, { path: second, maxBytes: 1024 }]);
    expect(result.kind).toBe("observed");
    expect(blocked).toEqual([true, true, true]);
    expect(readFileSync(first, "utf8")).toBe("first-original");
    expect(readFileSync(second, "utf8")).toBe("second-original");
  });

  nativeTest("bounds text reads and streams a larger hash-only file without returning its contents", async () => {
    const path = join(fixture, "binary.fixture");
    const block = Buffer.alloc(65536, 0x6b);
    const expected = createHash("sha256");
    const fd = openSync(path, "w");
    try {
      for (let index = 0; index < 48; index++) { writeSync(fd, block); expected.update(block); }
    } finally { closeSync(fd); }
    expect(await inspectWindowsInstallationFiles([{ path, maxBytes: 1024 }]))
      .toEqual({ kind: "refused", reason: "size-limit" });
    const result = await inspectWindowsInstallationFiles([{ path, maxBytes: 4 * 1024 * 1024, hashOnly: true }]);
    expect(result.kind).toBe("observed");
    if (result.kind !== "observed") return;
    expect(result.files[0]!.bytes).toHaveLength(0);
    expect(result.files[0]!.identity.size).toBe(3 * 1024 * 1024);
    expect(result.files[0]!.digest).toBe(expected.digest("hex"));
  });

  nativeTest("metadataOnly observes an oversized file's identity without reading or hashing", async () => {
    const path = join(fixture, "oversized.fixture");
    writeFileSync(path, Buffer.alloc(2048, 0x6f));
    const result = await inspectWindowsInstallationFiles([{ path, maxBytes: 0, metadataOnly: true }]);
    expect(result.kind).toBe("observed");
    if (result.kind !== "observed") return;
    const file = result.files[0]!;
    expect(file.path).toBe(path);
    expect(file.identity.size).toBe(2048);
    expect(file.identity.fileId).toMatch(/^[a-f0-9]{32}$/);
    expect(file.bytes).toHaveLength(0);
    expect(file.digest).toBe("");
  });

  nativeTest("one byte over the native limit refuses before reads and releases its handles", async () => {
    const path = join(fixture, "oversized-native.fixture");
    writeFileSync(path, "");
    expect(process.env.SystemRoot).toBeDefined();
    const sparse = spawnSync(join(process.env.SystemRoot!, "System32", "fsutil.exe"), ["sparse", "setflag", path],
      { windowsHide: true, encoding: "utf8", timeout: 5_000 });
    expect(sparse.error).toBeUndefined(); expect(sparse.status).toBe(0);
    truncateSync(path, MAX_NATIVE_BACKING_BYTES + 1);
    let opened = 0;
    setWindowsInstallationFilesOpenedForTests(() => { opened++; });
    expect(await inspectWindowsInstallationFiles([{ path, maxBytes: MAX_NATIVE_BACKING_BYTES, hashOnly: true }]))
      .toEqual({ kind: "refused", reason: "size-limit" });
    expect(opened).toBe(0);
    renameSync(path, path + ".released");
  });

  nativeTest("prefixOnly returns a bounded prefix of an oversized file without a digest", async () => {
    const path = join(fixture, "wrapper.cmd");
    const prefix = Buffer.from("@echo off\r\nrem marker\r\n");
    const tail = Buffer.alloc(4096, 0x20);
    writeFileSync(path, Buffer.concat([prefix, tail]));
    const result = await inspectWindowsInstallationFiles([{ path, maxBytes: prefix.length, prefixOnly: true }]);
    expect(result.kind).toBe("observed");
    if (result.kind !== "observed") return;
    const file = result.files[0]!;
    expect(Buffer.from(file.bytes)).toEqual(prefix);
    expect(file.identity.size).toBe(prefix.length + tail.length);
    expect(file.digest).toBe("");
    const small = join(fixture, "small.cmd");
    writeFileSync(small, prefix);
    const full = await inspectWindowsInstallationFiles([{ path: small, maxBytes: 1024, prefixOnly: true }]);
    expect(full.kind).toBe("observed");
    if (full.kind !== "observed") return;
    expect(Buffer.from(full.files[0]!.bytes)).toEqual(prefix);
    expect(full.files[0]!.digest).toBe(createHash("sha256").update(prefix).digest("hex"));
  });
});
