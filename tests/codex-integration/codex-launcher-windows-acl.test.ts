import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexCredentialDestinationIsTrusted } from "../../src/cli/codex-launch-auth";
import { CODEX_TOKEN_REFUSALS, codexTokenWithheldDiagnostic, type CodexTokenRefusal } from "../../src/cli/codex-launch-diagnostics";
import {
  evaluateWindowsOwnershipNative,
  setWindowsLaunchNativeAclSourceForTests,
  windowsOwnershipCheck,
  windowsOwnershipRefusal,
  type WindowsLaunchNativeAclSource,
} from "../../src/cli/codex-launch-ownership";
import { setTrustedWindowsElevationExecutablesForTests } from "../../src/lib/windows-elevation";
import type { WindowsPermissionEntry, WindowsPermissionRead, WindowsSecurityDescriptor } from "../../src/lib/windows-file-permissions";
import { createCodexLaunchFixtureRoot } from "../helpers/codex-launch-private-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const USER_SID = "S-1-5-21-100-200-300-1001";
const OTHER_SID = "S-1-5-21-100-200-300-1002";
const SYSTEM_SID = "S-1-5-18";
const ADMIN_SID = "S-1-5-32-544";
const USERS_SID = "S-1-5-32-545";
const AUTH_USERS_SID = "S-1-5-11";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

const FULL_CONTROL = 0x1f01ff;
const READ_EXECUTE = 0x1200a9;
const FILE_ADD_SUBDIRECTORY = 0x4;
const FILE_ADD_FILE = 0x2;
const FILE_DELETE_CHILD = 0x40;
const DELETE = 0x10000;
const INHERIT_ONLY = 0x8;

function sd(ownerSid: string | null, entries: readonly WindowsPermissionEntry[], list: "present" | "missing" = "present"): WindowsSecurityDescriptor {
  return { ownerSid, protected: true, list, entries };
}

function allow(sid: string, mask: number, flags = 0): WindowsPermissionEntry {
  return { type: 0, flags, mask, sid };
}

function deny(sid: string, mask: number, flags = 0): WindowsPermissionEntry {
  return { type: 1, flags, mask, sid };
}

function makeStat(kind: "dir" | "file" | "symlink") {
  return {
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "symlink",
  };
}

function makeNativeSource(options: {
  readonly userSid?: () => string;
  readonly descriptors: Readonly<Record<string, WindowsPermissionRead>>;
  readonly stats?: Readonly<Record<string, "dir" | "file" | "symlink" | "EACCES">>;
  readonly programData?: string | null;
}): WindowsLaunchNativeAclSource {
  const byLower = new Map(Object.entries(options.descriptors).map(([k, v]) => [k.toLowerCase(), v]));
  const statsByLower = new Map(Object.entries(options.stats ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    userSid: options.userSid ?? (() => USER_SID),
    read: path => byLower.get(path.toLowerCase()) ?? "unknown",
    programData: () => options.programData ?? null,
    lstat: path => {
      const kind = statsByLower.get(path.toLowerCase());
      if (!kind) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      if (kind === "EACCES") throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
      return makeStat(kind);
    },
  };
}

afterEach(() => {
  setWindowsLaunchNativeAclSourceForTests(null);
  setTrustedWindowsElevationExecutablesForTests(null);
});

describe("Windows launch timeout diagnostics (#10134, carries #10227)", () => {
  test("a permission check that ran out of time has its own reason and safe diagnostic", () => {
    const timedOut = { success: false, exitedDueToTimeout: true, exitCode: null };
    for (const namespace of [true, false]) {
      expect(windowsOwnershipRefusal(timedOut, namespace)).toBe("checkTimeout");
    }
    const note = codexTokenWithheldDiagnostic("checkTimeout");
    expect(note).toContain(CODEX_TOKEN_REFUSALS.checkTimeout);
    expect(note).toContain("did not finish within 5 seconds");
    expect(note).toContain("Starting Codex again may help");
    expect(note).toEndWith("Launching without a fresh token.");
  });

  test("a finished permission check keeps its existing refusal reasons", () => {
    const finished = (exitCode: number) => ({ success: exitCode === 0, exitCode });
    expect([0, 1, 2, 3].map(code => windowsOwnershipRefusal(finished(code), true)))
      .toEqual([null, "systemNamespace", "systemNamespaceWritable", "systemConfig"]);
    expect([0, 1].map(code => windowsOwnershipRefusal(finished(code), false)))
      .toEqual([null, "ownership"]);
  });
});

describe("Windows launch native ACL fast path (#10134)", () => {
  const home = "C:\\Users\\alice\\.codex";
  const config = "C:\\Users\\alice\\.codex\\config.toml";

  const safeHomeDescriptors: Record<string, WindowsPermissionRead> = {
    [home]: sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL)]),
    [config]: sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL)]),
    "C:\\Users\\alice": sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL)]),
    "C:\\Users": sd(SYSTEM_SID, [allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE)]),
    "C:\\": sd(TRUSTED_INSTALLER_SID, [
      allow(SYSTEM_SID, FULL_CONTROL),
      allow(ADMIN_SID, FULL_CONTROL),
      allow(TRUSTED_INSTALLER_SID, FULL_CONTROL),
      allow(AUTH_USERS_SID, READ_EXECUTE | FILE_ADD_SUBDIRECTORY),
    ]),
  };

  test("home mode allows a protected home + config + ancestor chain without spawning PowerShell", () => {
    const source = makeNativeSource({ descriptors: safeHomeDescriptors });
    expect(evaluateWindowsOwnershipNative(source, home, false)).toEqual({ kind: "allow" });

    setWindowsLaunchNativeAclSourceForTests(source);
    const spawn = spyOn(Bun, "spawnSync").mockImplementation((() => {
      throw new Error("PowerShell must not be spawned on native fast-path allow");
    }) as unknown as typeof Bun.spawnSync);
    try {
      const reasons: CodexTokenRefusal[] = [];
      expect(windowsOwnershipCheck(home, false, undefined, r => reasons.push(r))).toBe(true);
      expect(reasons).toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(0);
    } finally {
      spawn.mockRestore();
    }
  });

  test("home mode refuses wrong owner, TrustedInstaller on owned entries, missing DACL, or untrusted writes without PowerShell", () => {
    const cases: readonly [string, Record<string, WindowsPermissionRead>][] = [
      ["Administrators owns home", { ...safeHomeDescriptors, [home]: sd(ADMIN_SID, [allow(USER_SID, FULL_CONTROL)]) }],
      ["TrustedInstaller owns config.toml", { ...safeHomeDescriptors, [config]: sd(TRUSTED_INSTALLER_SID, [allow(USER_SID, FULL_CONTROL)]) }],
      ["TrustedInstaller has write ACE on home", { ...safeHomeDescriptors, [home]: sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(TRUSTED_INSTALLER_SID, FULL_CONTROL)]) }],
      ["missing/NULL DACL on config.toml", { ...safeHomeDescriptors, [config]: sd(USER_SID, [], "missing") }],
      ["other user has write ACE on config.toml", { ...safeHomeDescriptors, [config]: sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(OTHER_SID, FILE_ADD_FILE)]) }],
      ["ancestor grants DELETE_CHILD to Users", { ...safeHomeDescriptors, "C:\\Users": sd(SYSTEM_SID, [allow(USERS_SID, FILE_DELETE_CHILD)]) }],
      ["ancestor grants DELETE to other user", { ...safeHomeDescriptors, "C:\\Users\\alice": sd(USER_SID, [allow(OTHER_SID, DELETE)]) }],
    ];
    for (const [label, descriptors] of cases) {
      const source = makeNativeSource({ descriptors });
      expect(evaluateWindowsOwnershipNative(source, home, false), label).toEqual({ kind: "refuse", refusal: "ownership" });
    }
    // Inherit-only write ACEs and DENY ACEs are ignored just as in SCRIPT.
    const withIgnoredAces = makeNativeSource({
      descriptors: {
        ...safeHomeDescriptors,
        [home]: sd(USER_SID, [
          allow(USER_SID, FULL_CONTROL),
          allow(OTHER_SID, FULL_CONTROL, INHERIT_ONLY),
          deny(OTHER_SID, FULL_CONTROL),
        ]),
      },
    });
    expect(evaluateWindowsOwnershipNative(withIgnoredAces, home, false)).toEqual({ kind: "allow" });
  });

  test("system namespace mode distinguishes safe protected Codex dir, writable ProgramData, and existing system config without PowerShell", () => {
    const programData = "C:\\ProgramData";
    const codexDir = "C:\\ProgramData\\OpenAI\\Codex";

    // 1. Default ProgramData (Codex missing, ProgramData grants Users CreateDirectories) -> systemNamespaceWritable.
    const defaultProgramData = makeNativeSource({
      programData,
      stats: { [programData]: "dir" },
      descriptors: {
        [programData]: sd(SYSTEM_SID, [allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE | FILE_ADD_SUBDIRECTORY)]),
        "C:\\": safeHomeDescriptors["C:\\"]!,
      },
    });
    expect(evaluateWindowsOwnershipNative(defaultProgramData, "", true)).toEqual({ kind: "refuse", refusal: "systemNamespaceWritable" });

    // 2. Existing system config file -> systemConfig before any ACL read.
    const withSystemConfig = makeNativeSource({
      programData,
      stats: { [codexDir]: "dir", [codexDir + "\\requirements.toml"]: "file" },
      descriptors: {},
    });
    expect(evaluateWindowsOwnershipNative(withSystemConfig, "", true)).toEqual({ kind: "refuse", refusal: "systemConfig" });

    // 3. Protected existing ProgramData\OpenAI\Codex (even when ProgramData itself has CreateDirectories) -> allow.
    const protectedCodexDir = makeNativeSource({
      programData,
      stats: { [codexDir]: "dir" },
      descriptors: {
        [codexDir]: sd(ADMIN_SID, [allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE)]),
        "C:\\ProgramData\\OpenAI": sd(ADMIN_SID, [allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE)]),
        [programData]: sd(SYSTEM_SID, [allow(SYSTEM_SID, FULL_CONTROL), allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE | FILE_ADD_SUBDIRECTORY)]),
        "C:\\": safeHomeDescriptors["C:\\"]!,
      },
    });
    expect(evaluateWindowsOwnershipNative(protectedCodexDir, "", true)).toEqual({ kind: "allow" });

    // Verify zero PowerShell spawns on definitive native refusal.
    setWindowsLaunchNativeAclSourceForTests(defaultProgramData);
    const spawn = spyOn(Bun, "spawnSync").mockImplementation((() => {
      throw new Error("PowerShell must not run when native definitively refuses");
    }) as unknown as typeof Bun.spawnSync);
    try {
      const reasons: CodexTokenRefusal[] = [];
      expect(windowsOwnershipCheck("", true, undefined, r => reasons.push(r))).toBe(false);
      expect(reasons).toEqual(["systemNamespaceWritable"]);
      expect(spawn).toHaveBeenCalledTimes(0);
    } finally {
      spawn.mockRestore();
    }
  });

  test("path-chain mode allows protected chains, refuses writable entry, and falls back on symlinks", () => {
    const projectConfig = "C:\\work\\repo\\.codex\\config.toml";
    const chain = [projectConfig, "C:\\work\\repo\\.codex", "C:\\work\\repo", "C:\\work", "C:\\"];
    const baseStats: Record<string, "dir" | "file" | "symlink"> = {
      [projectConfig]: "file",
      "C:\\work\\repo\\.codex": "dir",
      "C:\\work\\repo": "dir",
      "C:\\work": "dir",
      "C:\\": "dir",
    };
    const baseDescriptors: Record<string, WindowsPermissionRead> = {
      [projectConfig]: sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(SYSTEM_SID, FULL_CONTROL)]),
      "C:\\work\\repo\\.codex": sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE)]),
      "C:\\work\\repo": sd(USER_SID, [allow(USER_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE | FILE_ADD_SUBDIRECTORY)]),
      "C:\\work": sd(ADMIN_SID, [allow(ADMIN_SID, FULL_CONTROL), allow(USERS_SID, READ_EXECUTE)]),
      "C:\\": safeHomeDescriptors["C:\\"]!,
    };
    expect(evaluateWindowsOwnershipNative(makeNativeSource({ stats: baseStats, descriptors: baseDescriptors }), "", false, undefined, chain))
      .toEqual({ kind: "allow" });

    // Writable target entry (i === 0) refuses.
    expect(evaluateWindowsOwnershipNative(makeNativeSource({
      stats: baseStats,
      descriptors: { ...baseDescriptors, [projectConfig]: sd(USER_SID, [allow(OTHER_SID, FILE_ADD_FILE)]) },
    }), "", false, undefined, chain)).toEqual({ kind: "refuse", refusal: "ownership" });

    // Symlink in chain returns inconclusive so PowerShell handles reparse-point chain semantics.
    expect(evaluateWindowsOwnershipNative(makeNativeSource({
      stats: { ...baseStats, [projectConfig]: "symlink" },
      descriptors: baseDescriptors,
    }), "", false, undefined, chain)).toEqual({ kind: "inconclusive" });
  });

  test("inconclusive or unavailable native read falls back to PowerShell and reports checkTimeout on timeout", () => {
    const inconclusiveCases: readonly [string, WindowsLaunchNativeAclSource | (() => null)][] = [
      ["native unavailable", () => null],
      ["unknown descriptor", makeNativeSource({ descriptors: { [home]: "unknown" } })],
      ["invalid user SID", makeNativeSource({ userSid: () => "not-a-sid", descriptors: safeHomeDescriptors })],
      ["null programData in namespace mode", makeNativeSource({ programData: null, descriptors: {} })],
      ["EACCES during systemConfig probe", makeNativeSource({
        programData: "C:\\ProgramData",
        stats: { "C:\\ProgramData\\OpenAI\\Codex\\config.toml": "EACCES" },
        descriptors: {},
      })],
    ];
    setTrustedWindowsElevationExecutablesForTests({
      powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    });
    for (const [label, setup] of inconclusiveCases) {
      setWindowsLaunchNativeAclSourceForTests(setup);
      const isNamespace = label.includes("programData") || label.includes("systemConfig");
      const spawn = spyOn(Bun, "spawnSync").mockImplementation((() =>
        ({ success: false, exitedDueToTimeout: true, exitCode: null })) as unknown as typeof Bun.spawnSync);
      try {
        const reasons: CodexTokenRefusal[] = [];
        expect(windowsOwnershipCheck(isNamespace ? "" : home, isNamespace, undefined, r => reasons.push(r)), label).toBe(false);
        expect(reasons, label).toEqual(["checkTimeout"]);
        expect(spawn, label).toHaveBeenCalledTimes(1);
      } finally {
        spawn.mockRestore();
      }
    }
  });

  test.skipIf(process.platform !== "win32")("a slow PowerShell fallback during home verification reports checkTimeout and withholds token", () => {
    const root = createCodexLaunchFixtureRoot("ocx-slow-check-");
    writeFileSync(join(root, "config.toml"), "");
    setWindowsLaunchNativeAclSourceForTests(() => null);
    const spawn = spyOn(Bun, "spawnSync").mockImplementation((() =>
      ({ success: false, exitedDueToTimeout: true, exitCode: null })) as unknown as typeof Bun.spawnSync);
    try {
      const reasons: string[] = [];
      expect(codexCredentialDestinationIsTrusted(root, undefined, reason => { reasons.push(reason); })).toBe(false);
      expect(reasons).toEqual(["checkTimeout"]);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      spawn.mockRestore();
      removeTreeWithRetry(root);
    }
  });
});
