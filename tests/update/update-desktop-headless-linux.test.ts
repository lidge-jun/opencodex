import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { debApplier, readDebControl, type DebApplierDeps, type DebDesktopInstall } from "../../src/desktop-update/linux";
import { detectDesktopInstall } from "../../src/desktop-update/install";
import type { ApplyInput } from "../../src/desktop-update/apply";
import { boundedTail, linuxImageFromExeLink, linuxStartTimeFromStat, runTool } from "../../src/desktop-update/posix-system";

const INSTALL: DebDesktopInstall = { platform: "linux", kind: "deb", ocx: "/usr/bin/ocx", desktopExe: "/usr/bin/opencodex-desktop", installedVersion: "2.100.17" };
const SHA = "a".repeat(64);

function tarFile(name: string, body: string): Uint8Array {
  const data = new TextEncoder().encode(body);
  const header = new Uint8Array(512);
  header.set(new TextEncoder().encode(name), 0);
  header.set(new TextEncoder().encode(`${data.byteLength.toString(8).padStart(11, "0")}\0`), 124);
  header[156] = "0".charCodeAt(0);
  return Buffer.concat([header, data, new Uint8Array((512 - (data.byteLength % 512)) % 512), new Uint8Array(1024)]);
}

function arMember(name: string, body: Uint8Array): Uint8Array {
  const head = `${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"100644".padEnd(8)}${String(body.byteLength).padEnd(10)}\`\n`;
  return Buffer.concat([Buffer.from(head), body, body.byteLength % 2 ? Buffer.from("\n") : Buffer.alloc(0)]);
}

function deb(control: string): Uint8Array {
  return Buffer.concat([Buffer.from("!<arch>\n"), arMember("debian-binary", Buffer.from("2.0\n")),
    arMember("control.tar.gz", gzipSync(tarFile("./control", control))), arMember("data.tar.gz", gzipSync(new Uint8Array(1024)))]);
}

const GOOD = deb("Package: open-codex\nVersion: 2.100.18\nArchitecture: amd64\nMaintainer: x\n");

function harness(o: { uid?: number; sudo?: Record<string, number>; before?: string; after?: string; dpkg?: number | "timeout"; readBack?: string | null; hash?: string } = {}) {
  const calls: string[] = [];
  let dpkgRan = false;
  const deps: DebApplierDeps = {
    uid: o.uid ?? 1000,
    run: async (file, args) => {
      const line = [file, ...args].join(" ");
      calls.push(line);
      if (file === "/usr/bin/dpkg-query") return { code: 0, stdout: dpkgRan ? (o.after ?? "ii |2.100.18") : (o.before ?? "ii |2.100.17"), stderr: "" };
      const tool = args.find(arg => arg.startsWith("/usr/bin/") && arg !== "/usr/bin/env" || arg.startsWith("/bin/")) ?? file;
      const denied = o.sudo?.[tool.split("/").pop()!];
      if (denied !== undefined) return { code: denied, stdout: "", stderr: "sudo: a password is required" };
      if (tool.endsWith("/true")) return { code: 0, stdout: "", stderr: "" };
      if (tool.endsWith("/mktemp")) return { code: 0, stdout: "/tmp/ocx-desktop-update.AbCdEfGh12\n", stderr: "" };
      if (tool.endsWith("/sha256sum")) return { code: 0, stdout: `${o.hash ?? SHA}  /tmp/ocx-desktop-update.AbCdEfGh12/package.deb\n`, stderr: "" };
      if (tool.endsWith("/dpkg")) {
        dpkgRan = true;
        if (o.dpkg === "timeout") return { code: null, stdout: "", stderr: "", timedOut: true };
        return { code: o.dpkg ?? 0, stdout: "", stderr: o.dpkg ? "dpkg: error processing package open-codex\n" : "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    createPrivateDirectory: () => "/home/u/tmp/ocx-desktop-update-x",
    writeFile: () => {},
    readFile: () => GOOD,
    remove: path => { calls.push(`remove ${path}`); },
    join: (dir, name) => `${dir}/${name}`,
    readVersion: async () => (o.readBack === undefined ? "2.100.18" : o.readBack),
  };
  return { calls, applier: debApplier(INSTALL, deps) };
}

const input = (bytes = GOOD): ApplyInput => ({ candidate: { version: "2.100.18", url: "u", signature: "s" }, bytes, sha256: SHA, verify: () => {}, log: () => {} });

describe("Debian package install", () => {
  test("copies into a root-only directory, re-hashes as root, then runs dpkg non-interactively", async () => {
    const h = harness();
    expect(await h.applier.apply(input())).toMatchObject({ kind: "installed", installer: { exitCode: 0 } });
    const privileged = h.calls.filter(line => line.startsWith("/usr/bin/sudo"));
    expect(privileged.map(line => line.split(" ").slice(0, 2).join(" ")).every(prefix => prefix === "/usr/bin/sudo -n")).toBe(true);
    const tools = privileged.map(line => line.split(" ").find(word => /^\/(usr\/)?bin\/(mktemp|install|sha256sum|dpkg|rm)$/.test(word)));
    expect(tools).toEqual(["/usr/bin/mktemp", "/usr/bin/install", "/usr/bin/sha256sum", "/usr/bin/dpkg", "/bin/rm"]);
    expect(privileged.every(line => line.includes("/usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C DEBIAN_FRONTEND=noninteractive"))).toBe(true);
    expect(privileged.find(line => line.includes("/usr/bin/dpkg"))).toContain("--force-confdef --force-confold -i /tmp/ocx-desktop-update.AbCdEfGh12/package.deb");
  });

  test("root runs the same tools without sudo", async () => {
    const h = harness({ uid: 0 });
    expect(await h.applier.apply(input())).toMatchObject({ kind: "installed" });
    expect(h.calls.some(line => line.startsWith("/usr/bin/sudo"))).toBe(false);
    expect(await h.applier.capability()).toEqual({ supported: true, elevation: "elevated", reason: null });
  });

  test("without non-interactive sudo it reports elevation unavailable; a denied step installs nothing", async () => {
    expect(await harness({ sudo: { true: 1 } }).applier.capability()).toMatchObject({ elevation: "unavailable" });
    expect(await harness().applier.capability()).toMatchObject({ elevation: "available" });
    for (const tool of ["mktemp", "install"]) {
      const h = harness({ sudo: { [tool]: 1 } });
      expect(await h.applier.apply(input())).toMatchObject({ outcome: "elevation-required", exitCode: 77 });
      expect(h.calls.some(line => line.includes("/usr/bin/dpkg "))).toBe(false);
    }
  });

  test("a root copy that does not hash to the verified bytes never reaches dpkg", async () => {
    const h = harness({ hash: "b".repeat(64) });
    expect(await h.applier.apply(input())).toMatchObject({ outcome: "refused", reason: "sha256_mismatch" });
    expect(h.calls.some(line => line.includes("/usr/bin/dpkg "))).toBe(false);
  });

  test("another package, version or architecture is refused before any privileged step", async () => {
    for (const control of ["Package: other\nVersion: 2.100.18\nArchitecture: amd64\n", "Package: open-codex\nVersion: 2.100.17\nArchitecture: amd64\n",
      "Package: open-codex\nVersion: 2.100.18\nArchitecture: arm64\n"]) {
      const h = harness();
      expect(await h.applier.apply(input(deb(control)))).toMatchObject({ outcome: "refused", reason: "package_identity" });
      expect(h.calls.some(line => line.startsWith("/usr/bin/sudo"))).toBe(false);
    }
  });

  test("an unfinished earlier install is never stacked on", async () => {
    for (const before of ["iU |2.100.18", "ii |2.100.16", "iF |2.100.17"]) {
      const h = harness({ before });
      expect(await h.applier.apply(input())).toMatchObject({ outcome: "installer-uncertain", exitCode: 3, reason: "package_state" });
      expect(h.calls.some(line => line.startsWith("/usr/bin/sudo"))).toBe(false);
    }
  });

  test("a dpkg failure reports the observed package state, never a rollback", async () => {
    const h = harness({ dpkg: 1, after: "iF |2.100.18" });
    const result = await h.applier.apply(input());
    expect(result).toMatchObject({ outcome: "installer-failed", exitCode: 3, installer: { exitCode: 1 } });
    if (result.kind === "stopped") {
      expect(result.message).toContain("iF 2.100.18");
      expect(result.message).not.toMatch(/roll(ed)? ?back|unchanged/i);
    }
  });

  test("a dpkg past its deadline is left alone: no query, no cleanup, no retry", async () => {
    const h = harness({ dpkg: "timeout" });
    expect(await h.applier.apply(input())).toMatchObject({ outcome: "installer-uncertain", exitCode: 3, reason: "installer_timeout" });
    const afterDpkg = h.calls.slice(h.calls.findIndex(line => line.includes("/usr/bin/dpkg ")) + 1);
    expect(afterDpkg).toEqual([]);
  });

  test("success requires dpkg's record and the installed ocx to read back the target", async () => {
    expect(await harness({ readBack: "2.100.17" }).applier.apply(input())).toMatchObject({ outcome: "installed-version-mismatch", exitCode: 3 });
    expect(await harness({ after: "ii |2.100.17" }).applier.apply(input())).toMatchObject({ outcome: "installed-version-mismatch" });
  });

  // lidge, 2026-12-10: dpkg installed the package, then the run exited 2 telling the user to run
  // 'ocx service restart' although a managed user service owned the port. The bound owner-aware
  // restart (a service child exits for systemd, which relaunches the new /usr/bin/ocx) is the handoff.
  test("the old runtime is handed to its owner for a restart on Linux", () => {
    expect(harness().applier.runtimeHandoff).toBe("restart");
  });
});

describe("Debian control and installation detection", () => {
  test("reads Package, Version and Architecture without running anything", () => {
    expect(readDebControl(GOOD)).toEqual({ package: "open-codex", version: "2.100.18", architecture: "amd64" });
    expect(() => readDebControl(new TextEncoder().encode("not ar"))).toThrow();
  });

  test("only /usr/bin/ocx of the open-codex package on x64 is a Debian Desktop installation", () => {
    const base = { platform: "linux" as const, standalone: true, execPath: "/usr/bin/ocx", arch: "x64", env: {}, realpath: (path: string) => path,
      exists: () => true, debOwner: () => "open-codex", debVersion: () => "2.100.17" };
    expect(detectDesktopInstall(base)).toEqual(INSTALL);
    expect(detectDesktopInstall({ ...base, debOwner: () => "other" })).toBeNull();
    expect(detectDesktopInstall({ ...base, arch: "arm64" })).toBeNull();
    expect(detectDesktopInstall({ ...base, debVersion: () => null })).toBeNull();
    expect(detectDesktopInstall({ ...base, execPath: "/usr/local/bin/ocx" })).toBeNull();
    expect(detectDesktopInstall({ ...base, execPath: "/tmp/.mount_Open/usr/bin/ocx", env: { APPIMAGE: "/home/u/OpenCodex.AppImage", APPDIR: "/tmp/.mount_Open" } }))
      .toEqual({ platform: "linux", kind: "appimage", appImage: "/home/u/OpenCodex.AppImage" });
  });
});

describe("bounded tool runs", () => {
  test("a stream larger than the cap keeps only its tail", async () => {
    const big = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < 100; i++) controller.enqueue(new TextEncoder().encode(`line ${String(i).padStart(3, "0")}\n`));
      controller.close();
    } });
    const tail = await boundedTail(big, 30);
    expect(tail.length).toBeLessThanOrEqual(30);
    expect(tail.endsWith("line 099\n")).toBe(true);
  });

  test.skipIf(process.platform === "win32")("a tool past its deadline is reported as timed out and left running", async () => {
    expect(await runTool("/bin/echo", ["ok"], 10_000)).toEqual({ code: 0, stdout: "ok\n", stderr: "", timedOut: false });
    const started = Date.now();
    const slow = await runTool("/bin/sleep", ["2"], 200);
    expect(slow).toMatchObject({ code: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe("Linux runtime identity from /proc", () => {
  test("an executable dpkg replaced under a running process still names its installed path", () => {
    expect(linuxImageFromExeLink("/usr/bin/ocx")).toBe("/usr/bin/ocx");
    expect(linuxImageFromExeLink("/usr/bin/ocx (deleted)")).toBe("/usr/bin/ocx");
    for (const link of ["", "ocx", "ocx (deleted)", " (deleted)", "/usr/bin/ocx\n"]) expect(linuxImageFromExeLink(link)).toBeNull();
  });

  test("the start time is field 22, read after the last parenthesis of the command name", () => {
    const fields = (comm: string) => `4242 (${comm}) S 1 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 987654 1234 56`;
    expect(linuxStartTimeFromStat(fields("ocx"))).toBe("987654");
    expect(linuxStartTimeFromStat(fields("o) S 1 2 (x"))).toBe("987654");
    for (const bad of ["", "4242 ocx S 1", "4242 (ocx) S 1 2", "4242 (ocx) S 1 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 -5 1"]) {
      expect(linuxStartTimeFromStat(bad)).toBeNull();
    }
  });
});
