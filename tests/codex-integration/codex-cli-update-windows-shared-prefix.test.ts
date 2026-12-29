import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { win32 } from "node:path";
import * as acl from "../../src/lib/windows-owner-acl";
import { MAX_CODEX_MEMBER_BYTES } from "../../src/codex/cli-update-artifacts";
import { CODEX_CLI_JOB_REASONS, normalizeCodexCliJobResult } from "../../src/codex/cli-update-job-execution";
import { evaluateWindowsApplyRefusal } from "../../src/codex/cli-update-plan";
import {
  checkWindowsInstallNamespace,
  observeWindowsInstall,
  sameWindowsPreservedEntries,
  onlyWindowsImageChangeTime,
  windowsInstallNamespaceSupported,
} from "../../src/codex/cli-update-windows-observation";

function withVirtualPrefix(
  prefix: string,
  dirs: ReadonlyMap<string, readonly string[]>,
  options: {
    readonly symlinks?: ReadonlySet<string>;
    readonly hardlinks?: ReadonlySet<string>;
    readonly sizes?: ReadonlyMap<string, bigint>;
    readonly dirInodes?: ReadonlyMap<string, bigint>;
    readonly onStat?: (path: string) => void;
    readonly onReaddir?: (path: string) => void;
  } = {},
) {
  const realStat = fs.lstatSync;
  const realRead = fs.readdirSync;
  const files = new Set<string>();
  for (const [dir, entries] of dirs) {
    for (const name of entries) {
      const full = win32.join(dir, name);
      if (!dirs.has(full)) files.add(full);
    }
  }
  let nextIno = 1000n;
  const inodes = new Map<string, bigint>();
  const inodeFor = (p: string) => {
    const override = options.dirInodes?.get(p);
    if (override !== undefined) return override;
    let id = inodes.get(p);
    if (id === undefined) { id = nextIno++; inodes.set(p, id); }
    return id;
  };
  const stat = spyOn(fs, "lstatSync").mockImplementation(((name: fs.PathLike, statOpts?: { bigint?: boolean }) => {
    const key = String(name);
    if (key !== prefix && !key.startsWith(prefix + "\\")) return realStat(name, statOpts as { bigint: true });
    options.onStat?.(key);
    const isSymlink = options.symlinks?.has(key) ?? false;
    const isDir = !isSymlink && dirs.has(key);
    const isFile = !isSymlink && !isDir && files.has(key);
    if (!isSymlink && !isDir && !isFile) {
      throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
    }
    const scalar = (value: bigint) => statOpts?.bigint ? value : Number(value);
    const size = isFile ? (options.sizes?.get(key) ?? 32n) : 0n;
    const nlink = isFile && options.hardlinks?.has(key) ? 2n : 1n;
    return {
      dev: scalar(42n),
      ino: scalar(inodeFor(key)),
      size: scalar(size),
      nlink: scalar(nlink),
      isDirectory: () => isDir,
      isFile: () => isFile,
      isSymbolicLink: () => isSymlink,
    } as fs.BigIntStats;
  }) as typeof fs.lstatSync);
  const read = spyOn(fs, "readdirSync").mockImplementation(((name: fs.PathLike, ...args: unknown[]) => {
    const key = String(name);
    if (key === prefix || key.startsWith(prefix + "\\")) {
      options.onReaddir?.(key);
      const list = dirs.get(key);
      if (!list) throw Object.assign(new Error(`ENOENT: ${key}`), { code: "ENOENT" });
      return [...list];
    }
    return Reflect.apply(realRead, fs, [name, ...args]);
  }) as typeof fs.readdirSync);
  return () => { read.mockRestore(); stat.mockRestore(); };
}

function baseSharedPrefix(prefix: string, opencodexFileCount = 5500): Map<string, readonly string[]> {
  const opencodexFiles = Array.from({ length: opencodexFileCount }, (_, i) => `chunk-${String(i).padStart(4, "0")}.js`);
  return new Map<string, readonly string[]>([
    [prefix, ["codex", "codex.cmd", "codex.ps1", "ocx", "ocx.cmd", "ocx.ps1", "node_modules"]],
    [win32.join(prefix, "node_modules"), [".package-lock.json", "@bitkyc08", "@openai", "unrelated"]],
    [win32.join(prefix, "node_modules", "@openai"), ["codex", "codex-win32-x64", "other-tool"]],
    [win32.join(prefix, "node_modules", "@openai", "codex"), ["package.json", "bin"]],
    [win32.join(prefix, "node_modules", "@openai", "codex", "bin"), ["codex.js"]],
    [win32.join(prefix, "node_modules", "@openai", "codex-win32-x64"), ["package.json", "vendor"]],
    [win32.join(prefix, "node_modules", "@openai", "codex-win32-x64", "vendor"), ["codex.exe"]],
    [win32.join(prefix, "node_modules", "@openai", "other-tool"), ["package.json", "extra"]],
    [win32.join(prefix, "node_modules", "@openai", "other-tool", "extra"), Array.from({ length: 1000 }, (_, i) => `x${i}.js`)],
    [win32.join(prefix, "node_modules", "@bitkyc08"), ["opencodex"]],
    [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex"), ["package.json", "dist"]],
    [win32.join(prefix, "node_modules", "@bitkyc08", "opencodex", "dist"), opencodexFiles],
    [win32.join(prefix, "node_modules", "unrelated"), ["package.json", "lib"]],
    [win32.join(prefix, "node_modules", "unrelated", "lib"), ["index.js"]],
  ]);
}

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
