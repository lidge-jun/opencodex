import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { withVirtualPrefix, baseSharedPrefix } from "../helpers/windows-cli-prefix-fixture";
import { win32 } from "node:path";
import { getDebugLogEntries, resetDebugLogBufferForTests } from "../../src/lib/debug-log-buffer";
import { resetDebugSettingsForTests, setDebugSettings } from "../../src/lib/debug-settings";
import * as acl from "../../src/lib/windows-owner-acl";
import { MAX_CODEX_MEMBER_BYTES } from "../../src/codex/cli-update-artifacts";
import { CODEX_CLI_JOB_REASONS, normalizeCodexCliJobResult } from "../../src/codex/cli-update-job-execution";
import { createCodexCliUpdatePlan, removeNpmConfigIsolation } from "../../src/codex/cli-update-plan";
import { applyWindowsCodexCliUpdate } from "../../src/codex/cli-update-windows-apply";
import {
  checkWindowsInstallNamespace,
  observeWindowsInstall,
  sameWindowsPreservedEntries,
  onlyWindowsImageChangeTime,
  windowsInstallNamespaceSupported,
} from "../../src/codex/cli-update-windows-observation";
import { evaluateWindowsApplyRefusal } from "../../src/codex/cli-update-windows-toolchain";
import {
  measureWindowsUpdateStep,
  measureWindowsUpdateStepAsync,
  recordWindowsUpdateCount,
  recordWindowsUpdateDuration,
  withWindowsCodexUpdateTiming,
} from "../../src/codex/cli-update-windows-timing";

describe("Windows shared npm prefix observation (#10093)", () => {
  const prefix = "C:\\Users\\alice\\AppData\\Roaming\\npm";

  test("only a single forward ChangeTime step of the exact installed native image permits rechecking its version", () => {
    const relativePath = "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe";
    const identity = { volumeSerial: "1", fileId: "24", size: 128, lastWriteTime: "40", changeTime: "55" };
    const image = { relativePath, identity: JSON.stringify(identity), size: 128, digest: "image" };
    const entry = { ...image, relativePath: "codex.cmd", digest: "shim" };
    const before = { files: [image, entry], directories: ["dir:1:3"], absent: [] };
    const next = { ...identity, changeTime: "56" };
    const after = { ...before, files: [{ ...image, identity: JSON.stringify(next) }, entry] };
    const transition = { before: image.identity, after: JSON.stringify(next) };
    expect(onlyWindowsImageChangeTime(before, after, transition)).toBe(true);
    expect(onlyWindowsImageChangeTime(before, before, transition)).toBe(false);
    expect(onlyWindowsImageChangeTime(after, before, { before: transition.after, after: transition.before })).toBe(false);
    for (const change of [{ fileId: "25" }, { volumeSerial: "2" }, { lastWriteTime: "41" }, { size: 129 },
      { changeTime: "invalid" }, { extra: true }]) {
      const altered = JSON.stringify({ ...next, ...change });
      expect(onlyWindowsImageChangeTime(before, { ...after, files: [{ ...image, identity: altered }, entry] },
        { ...transition, after: altered })).toBe(false);
    }
    for (const delta of [
      { files: [{ ...after.files[0]!, digest: "replaced" }, entry] },
      { files: [{ ...after.files[0]!, relativePath: "codex.exe" }, entry] },
      { files: [after.files[0]!, { ...entry, identity: transition.after }] },
      { files: [after.files[0]!] }, { directories: ["dir:1:4"] }, { absent: ["codex"] },
    ]) expect(onlyWindowsImageChangeTime(before, { ...after, ...delta }, transition)).toBe(false);
    expect(onlyWindowsImageChangeTime(before, after, { ...transition, before: "another image" })).toBe(false);
  });

  test("Windows readback grants the larger native budget only to the two npm backing locations", () => {
    const exe = "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe";
    const check = (relative: string, size: number, extra = 0) => {
      const parts = relative.split("/");
      const dirs = new Map<string, readonly string[]>();
      for (let i = 0; i < parts.length; i++) {
        dirs.set(win32.join(prefix, ...parts.slice(0, i)), i === 0 ? [parts[i]!, "extra.bin"] : [parts[i]!]);
      }
      const sizes = new Map([[win32.join(prefix, relative), BigInt(size)], [win32.join(prefix, "extra.bin"), BigInt(extra)]]);
      const restore = withVirtualPrefix(prefix, dirs, { sizes });
      try { return checkWindowsInstallNamespace(prefix); } finally { restore(); }
    };
    const mib = 1024 * 1024;
    for (const path of [exe, "node_modules/@openai/codex/" + exe]) {
      expect(check(path, 412_357_936)).toBe("supported");
      expect(check(path, 416 * mib, 96 * mib)).toBe("supported");
      expect(check(path, 416 * mib + 1)).toBe("installation_readback_limit");
      expect(check(path, 416 * mib, 96 * mib + 1)).toBe("installation_readback_limit");
    }
    expect(check("codex.exe", 384 * mib + 1)).toBe("installation_readback_limit");
    expect(check(exe.replace("/bin/", "/other/"), 384 * mib + 1)).toBe("installation_readback_limit");
    expect(check("extra/" + exe, 384 * mib + 1)).toBe("installation_readback_limit");
  });

  test("admits a shared npm prefix when @bitkyc08/opencodex has >5,000 files alongside @openai/codex", () => {
    const dirs = baseSharedPrefix(prefix, 5500);
    const statted: string[] = [];
    const listed: string[] = [];
    const restore = withVirtualPrefix(prefix, dirs, {
      onStat: p => statted.push(p),
      onReaddir: p => listed.push(p),
    });
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("supported");
      expect(windowsInstallNamespaceSupported(prefix)).toBe(true);
      // Sibling package boundary and direct package.json are observed; internal subtrees are not walked.
      expect(statted).toContain(win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"));
      expect(statted).toContain(win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "package.json"));
      expect(statted).toContain(win32.join(prefix, "node_modules", "unrelated", "package.json"));
      expect(statted).toContain(win32.join(prefix, "node_modules", "@openai", "other-tool", "package.json"));
      expect(statted).toContain(win32.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js"));
      expect(statted).toContain(win32.join(prefix, "node_modules", "@openai", "codex-win32-x64", "vendor", "codex.exe"));
      expect(statted.some(p => p.includes("\\opencodex\\dist"))).toBe(false);
      expect(statted.some(p => p.includes("\\other-tool\\extra"))).toBe(false);
      expect(listed).not.toContain(win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"));
    } finally {
      restore();
    }
  });

  test("admits an unrelated sibling directory with no package.json without recursing", () => {
    const dirs = new Map<string, readonly string[]>([
      [prefix, ["codex.cmd", "node_modules"]],
      [win32.join(prefix, "node_modules"), [".cache", "@openai"]],
      [win32.join(prefix, "node_modules", ".cache"), Array.from({ length: 5000 }, (_, i) => `blob-${i}`)],
      [win32.join(prefix, "node_modules", "@openai"), ["codex"]],
      [win32.join(prefix, "node_modules", "@openai", "codex"), ["package.json"]],
    ]);
    const listed: string[] = [];
    const restore = withVirtualPrefix(prefix, dirs, { onReaddir: p => listed.push(p) });
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("supported");
      expect(listed).not.toContain(win32.join(prefix, "node_modules", ".cache"));
    } finally {
      restore();
    }
  });

  test("still refuses symlinks and hardlinks on scope dirs, sibling package roots, sibling manifests, and Codex entries", () => {
    const dirs = baseSharedPrefix(prefix, 20);
    const linkTargets = [
      win32.join(prefix, "node_modules", "@bitkyc08"),
      win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"),
      win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "package.json"),
      win32.join(prefix, "node_modules", "unrelated"),
      win32.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js"),
    ];
    for (const link of linkTargets) {
      const restore = withVirtualPrefix(prefix, dirs, { symlinks: new Set([link]) });
      try {
        expect(checkWindowsInstallNamespace(prefix), link).toBe("unsupported");
        expect(windowsInstallNamespaceSupported(prefix), link).toBe(false);
      } finally {
        restore();
      }
    }
    const manifest = win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "package.json");
    const restoreHardlink = withVirtualPrefix(prefix, dirs, { hardlinks: new Set([manifest]) });
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("unsupported");
      expect(windowsInstallNamespaceSupported(prefix)).toBe(false);
    } finally {
      restoreHardlink();
    }
  });

  test("still enforces the 4,096-entry and member-size limits on Codex-owned trees and bounded prefix top-level", async () => {
    // 1. Oversized @openai/codex tree (>4,096 entries) refuses with installation_readback_limit.
    const codexDirs = new Map<string, readonly string[]>([
      [prefix, ["codex.cmd", "node_modules"]],
      [win32.join(prefix, "node_modules"), ["@openai"]],
      [win32.join(prefix, "node_modules", "@openai"), ["codex"]],
      [win32.join(prefix, "node_modules", "@openai", "codex"), Array.from({ length: 4100 }, (_, i) => `f${i}.js`)],
    ]);
    const restoreCodex = withVirtualPrefix(prefix, codexDirs);
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("installation_readback_limit");
      expect(windowsInstallNamespaceSupported(prefix)).toBe(false);
      await expect(observeWindowsInstall(prefix)).rejects.toThrow("installation_readback_limit");
    } finally {
      restoreCodex();
    }

    // 2. Oversized file inside @openai/codex refuses with installation_readback_limit.
    const bigFile = win32.join(prefix, "node_modules", "@openai", "codex", "huge.bin");
    const bigDirs = new Map<string, readonly string[]>([
      [prefix, ["node_modules"]],
      [win32.join(prefix, "node_modules"), ["@openai"]],
      [win32.join(prefix, "node_modules", "@openai"), ["codex"]],
      [win32.join(prefix, "node_modules", "@openai", "codex"), ["huge.bin"]],
    ]);
    const restoreBig = withVirtualPrefix(prefix, bigDirs, { sizes: new Map([[bigFile, BigInt(MAX_CODEX_MEMBER_BYTES) + 1n]]) });
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("installation_readback_limit");
    } finally {
      restoreBig();
    }

    // 3. Unbounded top-level node_modules (>4,096 sibling packages) still trips the bounded walk cap.
    const manyPkgs = Array.from({ length: 4100 }, (_, i) => `pkg-${String(i).padStart(4, "0")}`);
    const manyDirs = new Map<string, readonly string[]>([
      [prefix, ["node_modules"]],
      [win32.join(prefix, "node_modules"), manyPkgs],
      ...manyPkgs.map(name => [win32.join(prefix, "node_modules", name), []] as const),
    ]);
    const restoreMany = withVirtualPrefix(prefix, manyDirs);
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("installation_readback_limit");
    } finally {
      restoreMany();
    }
  });

  test("detects sibling package boundary identity changes in preserved-entries comparison", async () => {
    const dirs = new Map<string, readonly string[]>([
      [prefix, ["node_modules"]],
      [win32.join(prefix, "node_modules"), ["@bitkyc08"]],
      [win32.join(prefix, "node_modules", "@bitkyc08"), ["opencodex"]],
      [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"), ["dist"]],
      [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "dist"), Array.from({ length: 5000 }, (_, i) => `f${i}.js`)],
    ]);
    const pkgDir = win32.join(prefix, "node_modules", "@bitkyc08", "opencodex");
    const inodes = new Map<string, bigint>([[pkgDir, 9007199254740992n]]);
    const restore = withVirtualPrefix(prefix, dirs, { dirInodes: inodes });
    acl.setWindowsOwnerAclAsyncRunnerForTests(async entries => {
      const user = "S-1-5-21-9-9-9-1001";
      const body = entries.map((_, idx) => `E|${idx}|${user}|4|1\nA|${idx}|0|0|2032127|${user}|False`).join("\n");
      return { success: true, timedOut: false, stdout: `U|${user}|${user}|False\n${body}\nEND` };
    });
    try {
      const first = await observeWindowsInstall(prefix);
      inodes.set(pkgDir, 9007199254740993n);
      const second = await observeWindowsInstall(prefix);
      expect(sameWindowsPreservedEntries(first, second)).toBe(false);
    } finally {
      acl.setWindowsOwnerAclAsyncRunnerForTests(null);
      restore();
    }
  });

  test("plan refusal and job normalization surface installation_readback_limit distinctly", async () => {
    let prefixChecks = 0;
    const refusal = await evaluateWindowsApplyRefusal(prefix, {
      checkNamespace: () => "installation_readback_limit",
      prefixSupported: async () => { prefixChecks++; return true; },
      timedOut: () => false,
    });
    expect(refusal).toBe("installation_readback_limit");
    expect(prefixChecks).toBe(0);

    expect(await evaluateWindowsApplyRefusal(prefix, {
      checkNamespace: () => "unsupported",
      prefixSupported: async () => true,
      timedOut: () => false,
    })).toBe("windows_apply_disabled");

    expect(await evaluateWindowsApplyRefusal(prefix, {
      checkNamespace: () => "supported",
      prefixSupported: async () => false,
      timedOut: () => true,
    })).toBe("permission_check_timeout");

    expect(await evaluateWindowsApplyRefusal(prefix, {
      checkNamespace: () => "supported",
      prefixSupported: async () => true,
      timedOut: () => false,
    })).toBeNull();

    expect(CODEX_CLI_JOB_REASONS.has("installation_readback_limit")).toBe(true);
    const normalized = normalizeCodexCliJobResult({
      outcome: "refused",
      reason: "installation_readback_limit",
      planId: "0".repeat(32),
      installedVersion: "1.0.0",
      targetVersion: "1.1.0",
      installerExitCode: null,
      leaseRetained: false,
      verificationPid: null,
      cleanupErrors: [],
    });
    expect(normalized.outcome).toBe("refused");
    expect(normalized.reason).toBe("installation_readback_limit");
  });
});

describe("Windows Codex CLI update step timing", () => {
  afterEach(() => {
    withWindowsCodexUpdateTiming.setSinkForTests(null);
    acl.setWindowsOwnerAclAsyncRunnerForTests(null);
    acl.setWindowsNativeAclSourceForTests(null);
  });

  test("aggregates sync, async, explicit durations, call counts, counters, and unwinds on throw", async () => {
    const events: { phase: string; totalMs: number; steps: Record<string, { ms: number; count: number }>; counters: Record<string, number>; line: string }[] = [];
    withWindowsCodexUpdateTiming.setSinkForTests((record, line) => {
      events.push({
        phase: record.phase,
        totalMs: record.totalMs,
        steps: record.steps as Record<string, { ms: number; count: number }>,
        counters: record.counters as Record<string, number>,
        line,
      });
    });

    await withWindowsCodexUpdateTiming("plan", async () => {
      measureWindowsUpdateStep("prefix_namespace", () => "first");
      measureWindowsUpdateStep("prefix_namespace", () => "second");
      await measureWindowsUpdateStepAsync("prefix_acl", async () => { await Promise.resolve(); });
      recordWindowsUpdateDuration("child_pack", 42);
      recordWindowsUpdateCount("toolchain_entries", 120);
      recordWindowsUpdateCount("toolchain_entries", 5);
      recordWindowsUpdateCount("acl_ps_calls");
      recordWindowsUpdateCount("version_retries", 0);
    });

    expect(events).toHaveLength(1);
    const first = events[0]!;
    expect(first.phase).toBe("plan");
    expect(first.steps.prefix_namespace?.count).toBe(2);
    expect(first.steps.prefix_acl?.count).toBe(1);
    expect(first.steps.child_pack).toEqual({ ms: 42, count: 1 });
    expect(first.counters).toEqual({ toolchain_entries: 125, acl_ps_calls: 1 });
    expect(first.line).toContain("[opencodex] Codex CLI update timing (plan, total=");
    expect(first.line).toContain("prefix_namespace=");
    expect(first.line).toContain("(x2)");
    expect(first.line).toContain("child_pack=42ms");
    expect(first.line).toContain("toolchain_entries=125");
    expect(first.line).toContain("acl_ps_calls=1");
    expect(first.line).not.toContain("version_retries");
    expect(first.line).not.toContain("staging_rm");

    await expect(withWindowsCodexUpdateTiming("apply", async () => {
      await measureWindowsUpdateStepAsync("cleanup", async () => {
        throw new Error("C:\\Users\\alice\\secret\\failure");
      });
    })).rejects.toThrow("C:\\Users\\alice\\secret\\failure");

    expect(events).toHaveLength(2);
    expect(events[1]!.phase).toBe("apply");
    expect(events[1]!.steps.cleanup?.count).toBe(1);
    expect(events[1]!.line).not.toContain("Users");
    expect(events[1]!.line).not.toContain("alice");
    expect(events[1]!.line).not.toContain("\\");
  });

  test("nesting plan inside apply emits one apply summary and records nested plan step", async () => {
    const emitted: { phase: string; steps: Record<string, { ms: number; count: number }>; counters: Record<string, number>; line: string }[] = [];
    withWindowsCodexUpdateTiming.setSinkForTests((record, line) => {
      emitted.push({
        phase: record.phase,
        steps: record.steps as Record<string, { ms: number; count: number }>,
        counters: record.counters as Record<string, number>,
        line,
      });
    });

    await withWindowsCodexUpdateTiming("apply", async () => {
      await withWindowsCodexUpdateTiming("plan", async () => {
        measureWindowsUpdateStep("prefix_namespace", () => true);
        recordWindowsUpdateCount("acl_native_entries", 7);
      });
      await withWindowsCodexUpdateTiming("plan", async () => {
        recordWindowsUpdateCount("acl_native_entries", 3);
      });
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.phase).toBe("apply");
    expect(emitted[0]!.steps.plan?.count).toBe(2);
    expect(emitted[0]!.steps.prefix_namespace?.count).toBe(1);
    expect(emitted[0]!.counters.acl_native_entries).toBe(10);
    expect(emitted[0]!.line).toContain("plan=");
    expect(emitted[0]!.line).toContain("(x2)");
  });

  test("formatSummary sanitizes adversarial path or newline tokens to single-line path-free output", () => {
    const line = withWindowsCodexUpdateTiming.formatSummary({
      phase: "C:\\Users\\alice\nforged" as "plan",
      totalMs: -5,
      steps: {
        ["/opt/fixture/node_modules"]: { ms: 12.6, count: 2 },
      } as Record<string, { ms: number; count: number }>,
      counters: {
        ["D:\\private\\token\r\nline"]: 9,
      } as Record<string, number>,
    });

    expect(line).toBe("[opencodex] Codex CLI update timing (unknown, total=0ms): unknown=13ms (x2), unknown=9");
    expect(line).not.toMatch(/[\r\n\\/]/);
    expect(line).not.toContain("D:");
    expect(line).not.toContain("C:");
  });

  test("plan, apply, prefix check, isolation removal, and observation integrate with timing scope", async () => {
    const prefix = "C:\\Users\\alice\\AppData\\Roaming\\npm";
    const emitted: { phase: string; steps: Record<string, { ms: number; count: number }>; counters: Record<string, number>; line: string }[] = [];
    withWindowsCodexUpdateTiming.setSinkForTests((record, line) => {
      emitted.push({
        phase: record.phase,
        steps: record.steps as Record<string, { ms: number; count: number }>,
        counters: record.counters as Record<string, number>,
        line,
      });
    });

    const plan = await createCodexCliUpdatePlan({
      platform: "win32",
      inspect: async () => ({
        schemaVersion: 1,
        managed: false,
        selectionAttested: false,
        provenance: "unknown",
        reason: "windows_inspection_deferred",
        packageVersion: null,
        versionEvidence: { kind: "none" },
        location: null,
        installDigest: null,
        installContentDigest: null,
        shim: { status: "not-tracked", backingKind: null },
        evidence: [],
      }),
    });
    expect(plan.refusal).toBe("windows_inspection_deferred");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.phase).toBe("plan");
    expect(emitted[0]!.line).toContain("[opencodex] Codex CLI update timing (plan, total=");

    const applyResult = await applyWindowsCodexCliUpdate("invalid-plan-id", {});
    expect(applyResult.outcome).toBe("refused");
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.phase).toBe("apply");

    const dirs = new Map<string, readonly string[]>([
      [prefix, ["node_modules"]],
      [win32.join(prefix, "node_modules"), ["@bitkyc08"]],
      [win32.join(prefix, "node_modules", "@bitkyc08"), ["opencodex"]],
      [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"), []],
    ]);
    const restore = withVirtualPrefix(prefix, dirs);
    acl.setWindowsOwnerAclAsyncRunnerForTests(async entries => {
      const user = "S-1-5-21-9-9-9-1001";
      const body = entries.map((_, idx) => `E|${idx}|${user}|4|1\nA|${idx}|0|0|2032127|${user}|False`).join("\n");
      return { success: true, timedOut: false, stdout: `U|${user}|${user}|False\n${body}\nEND` };
    });
    try {
      await withWindowsCodexUpdateTiming("apply", async () => {
        await evaluateWindowsApplyRefusal(prefix, {
          checkNamespace: () => "supported",
          prefixSupported: async () => true,
          timedOut: () => false,
        });
        await observeWindowsInstall(prefix);
        await removeNpmConfigIsolation("C:\\Users\\alice\\temp\\iso", { remove: () => {} });
      });
    } finally {
      restore();
    }

    expect(emitted).toHaveLength(3);
    const integrated = emitted[2]!;
    expect(integrated.steps.prefix_namespace?.count).toBe(1);
    expect(integrated.steps.prefix_acl?.count).toBe(1);
    expect(integrated.steps.observe_prefix?.count).toBe(1);
    expect(integrated.steps.isolation_rm?.count).toBe(1);
    expect(integrated.counters.acl_ps_calls).toBe(1);
    expect(integrated.line).not.toContain("alice");
    expect(integrated.line).not.toContain("Users");
    expect(integrated.line).not.toContain("\\");
  });

  test("stays silent on stderr by default on win32 and emits path-free timing only when opted in", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const prevTimingEnv = process.env.OPENCODEX_CODEX_UPDATE_TIMING;
    const prevDebugEnv = process.env.OCX_DEBUG;
    const prevLegacyDebugEnv = process.env.OCX_DEBUG_FRAMES;
    const warnLines: string[] = [];
    const errorLines: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((...args) => { warnLines.push(args.join(" ")); });
    const errorSpy = spyOn(console, "error").mockImplementation((...args) => { errorLines.push(args.join(" ")); });
    const setPlatform = (value: NodeJS.Platform) => {
      Object.defineProperty(process, "platform", { ...platformDescriptor, value });
    };

    try {
      delete process.env.OPENCODEX_CODEX_UPDATE_TIMING;
      delete process.env.OCX_DEBUG;
      delete process.env.OCX_DEBUG_FRAMES;
      resetDebugSettingsForTests();
      resetDebugLogBufferForTests();

      setPlatform("win32");
      await withWindowsCodexUpdateTiming("plan", async () => {
        measureWindowsUpdateStep("prefix_namespace", () => true);
      });
      expect(warnLines).toEqual([]);
      expect(errorLines).toEqual([]);
      expect(getDebugLogEntries()).toEqual([]);

      process.env.OPENCODEX_CODEX_UPDATE_TIMING = "1";
      setPlatform("linux");
      await withWindowsCodexUpdateTiming("plan", async () => {
        recordWindowsUpdateDuration("child_pack", 7);
      });
      expect(warnLines).toEqual([]);
      expect(errorLines).toHaveLength(1);
      expect(errorLines[0]).toContain("[opencodex] Codex CLI update timing (plan, total=");
      expect(errorLines[0]).toContain("child_pack=7ms");
      expect(errorLines[0]).not.toMatch(/[\r\n\\/]/);
      expect(getDebugLogEntries()).toEqual([]);

      delete process.env.OPENCODEX_CODEX_UPDATE_TIMING;
      setDebugSettings({ debug: true });
      await withWindowsCodexUpdateTiming("plan", async () => {
        recordWindowsUpdateDuration("prefix_acl", 5);
      });
      expect(errorLines).toHaveLength(1);
      expect(getDebugLogEntries()).toEqual([]);

      setPlatform("win32");
      await withWindowsCodexUpdateTiming("apply", async () => {
        recordWindowsUpdateDuration("cleanup", 9);
      });
      expect(warnLines).toEqual([]);
      expect(errorLines).toHaveLength(2);
      expect(errorLines[1]).toContain("[opencodex] Codex CLI update timing (apply, total=");
      expect(errorLines[1]).toContain("cleanup=9ms");
      expect(getDebugLogEntries().map(entry => entry.line)).toEqual([errorLines[1]!]);

      process.env.OPENCODEX_CODEX_UPDATE_TIMING = "1";
      await withWindowsCodexUpdateTiming("apply", async () => {
        recordWindowsUpdateDuration("staging_rm", 4);
      });
      expect(warnLines).toEqual([]);
      expect(errorLines).toHaveLength(3);
      expect(errorLines[2]).toContain("staging_rm=4ms");
      expect(getDebugLogEntries().map(entry => entry.line)).toEqual([errorLines[1]!, errorLines[2]!]);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      Object.defineProperty(process, "platform", platformDescriptor);
      if (prevTimingEnv === undefined) delete process.env.OPENCODEX_CODEX_UPDATE_TIMING;
      else process.env.OPENCODEX_CODEX_UPDATE_TIMING = prevTimingEnv;
      if (prevDebugEnv === undefined) delete process.env.OCX_DEBUG;
      else process.env.OCX_DEBUG = prevDebugEnv;
      if (prevLegacyDebugEnv === undefined) delete process.env.OCX_DEBUG_FRAMES;
      else process.env.OCX_DEBUG_FRAMES = prevLegacyDebugEnv;
      resetDebugSettingsForTests();
      resetDebugLogBufferForTests();
    }
  });
});
