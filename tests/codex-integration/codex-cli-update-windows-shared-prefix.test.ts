import { describe, expect, test } from "bun:test";
import { prefix, path, modules, scope, main, backing, sibling, unrelated, other, exe, files, virtual,
  shared, type Options, type Tree } from "../helpers/codex-cli-windows-prefix";
import * as acl from "../../src/lib/windows-owner-acl";
import { MAX_CODEX_MEMBER_BYTES } from "../../src/codex/cli-update-artifacts";
import { CODEX_CLI_JOB_REASONS, normalizeCodexCliJobResult } from "../../src/codex/cli-update-job-execution";
import { evaluateWindowsApplyRefusal } from "../../src/codex/cli-update-plan";
import { checkWindowsInstallNamespace, observeWindowsInstall, sameWindowsPreservedEntries,
  onlyWindowsImageChangeTime, windowsInstallNamespaceSupported } from "../../src/codex/cli-update-windows-observation";

function inspect(tree: Tree, options?: Options) {
  const { statted, listed, restore } = virtual(tree, options);
  try { return { result: checkWindowsInstallNamespace(prefix), supported: windowsInstallNamespaceSupported(prefix), statted, listed }; }
  finally { restore(); }
}

describe("Windows shared npm prefix observation (#10093)", () => {
  test("only a single forward ChangeTime step of the exact installed native image permits rechecking its version", () => {
    const identity = { volumeSerial: "1", fileId: "24", size: 128, lastWriteTime: "40", changeTime: "55" };
    const image = { relativePath: exe, identity: JSON.stringify(identity), size: 128, digest: "image" };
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
    const check = (relative: string, size: number, extra = 0) => {
      const tree: Tree = {}, parts = relative.split("/");
      parts.forEach((name, i) => tree[parts.slice(0, i).join("/")] = i ? [name] : [name, "extra.bin"]);
      const sizes = new Map([[path(relative), BigInt(size)], [path("extra.bin"), BigInt(extra)]]);
      return inspect(tree, { sizes }).result;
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
    const { result, supported, statted, listed } = inspect(shared(5500));
    expect([result, supported]).toEqual(["supported", true]);
    for (const name of [sibling, sibling + "/package.json", unrelated + "/package.json", other + "/package.json",
      main + "/bin/codex.js", backing + "/vendor/codex.exe"]) expect(statted).toContain(path(name));
    for (const part of ["\\opencodex\\dist", "\\other-tool\\extra"]) expect(statted.some(p => p.includes(part))).toBe(false);
    expect(listed).not.toContain(path(sibling));
  });
  test("admits an unrelated sibling directory with no package.json without recursing", () => {
    const cache = modules + "/.cache";
    const { result, listed } = inspect({ "": ["codex.cmd", modules], [modules]: [".cache", "@openai"],
      [cache]: files(5000, i => "blob-" + i), [scope]: ["codex"], [main]: ["package.json"] });
    expect(result).toBe("supported");
    expect(listed).not.toContain(path(cache));
  });
  test("still refuses symlinks and hardlinks on scope dirs, sibling package roots, sibling manifests, and Codex entries", () => {
    const tree = shared(20), manifest = sibling + "/package.json";
    const links = [modules + "/@bitkyc08", sibling, manifest, unrelated, main + "/bin/codex.js"];
    for (const options of [...links.map(name => ({ symlink: path(name) })), { hardlink: path(manifest) }]) {
      expect(inspect(tree, options), JSON.stringify(options)).toMatchObject({ result: "unsupported", supported: false });
    }
  });
  test("still enforces the 4,096-entry and member-size limits on Codex-owned trees and bounded prefix top-level", async () => {
    const tree = { [modules]: ["@openai"], [scope]: ["codex"] };
    const { restore } = virtual({ ...tree, "": ["codex.cmd", modules], [main]: files(4100, i => "f" + i + ".js") });
    try {
      expect(checkWindowsInstallNamespace(prefix)).toBe("installation_readback_limit");
      expect(windowsInstallNamespaceSupported(prefix)).toBe(false);
      await expect(observeWindowsInstall(prefix)).rejects.toThrow("installation_readback_limit");
    } finally { restore(); }
    const sizes = new Map([[path(main + "/huge.bin"), BigInt(MAX_CODEX_MEMBER_BYTES) + 1n]]);
    expect(inspect({ ...tree, "": [modules], [main]: ["huge.bin"] }, { sizes }).result).toBe("installation_readback_limit");
    const many = files(4100, i => "pkg-" + String(i).padStart(4, "0"));
    const packages = Object.fromEntries(many.map(name => [modules + "/" + name, []]));
    expect(inspect({ "": [modules], [modules]: many, ...packages }).result).toBe("installation_readback_limit");
  });
  test("detects sibling package boundary identity changes in preserved-entries comparison", async () => {
    const pkgDir = path(sibling), inodes = new Map([[pkgDir, 9007199254740992n]]);
    const { restore } = virtual({ "": [modules], [modules]: ["@bitkyc08"], [modules + "/@bitkyc08"]: ["opencodex"],
      [sibling]: ["dist"], [sibling + "/dist"]: files(5000, i => "f" + i + ".js") }, { dirInodes: inodes });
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
    const refusal = (state: ReturnType<typeof checkWindowsInstallNamespace>, supported: boolean, timeout: boolean) =>
      evaluateWindowsApplyRefusal(prefix, { checkNamespace: () => state, timedOut: () => timeout,
        prefixSupported: async () => { prefixChecks++; return supported; } });
    expect(await refusal("installation_readback_limit", true, false)).toBe("installation_readback_limit");
    expect(prefixChecks).toBe(0);
    expect(await refusal("unsupported", true, false)).toBe("windows_apply_disabled");
    expect(await refusal("supported", false, true)).toBe("permission_check_timeout");
    expect(await refusal("supported", true, false)).toBeNull();
    expect(CODEX_CLI_JOB_REASONS.has("installation_readback_limit")).toBe(true);
    const normalized = normalizeCodexCliJobResult({ outcome: "refused", reason: "installation_readback_limit",
      planId: "0".repeat(32), installedVersion: "1.0.0", targetVersion: "1.1.0", installerExitCode: null,
      leaseRetained: false, verificationPid: null, cleanupErrors: [] });
    expect(normalized).toMatchObject({ outcome: "refused", reason: "installation_readback_limit" });
  });
});
