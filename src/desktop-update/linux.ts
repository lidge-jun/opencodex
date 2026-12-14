/**
 * Headless update of the Linux OpenCodex Desktop Debian package (`ocx update --desktop`, #8246).
 *
 * The package `open-codex` installs `/usr/bin/ocx` beside `/usr/bin/opencodex-desktop`. Installing
 * the next package needs root, so this runs as root or through `sudo -n` (never a prompt); without
 * either it refuses before downloading. The verified bytes are copied into a directory only root
 * can write and hashed again there as root, so the file dpkg opens is the one verified. dpkg's own
 * locks keep a second install, ours or apt's, from running beside one still in progress, and an
 * installation that is not cleanly installed at the expected version is never stacked on. A dpkg
 * failure is reported with the package state observed afterwards, never as a rollback, and a dpkg
 * past its deadline is left running with its package.
 *
 * The old runtime is handed to its owner afterwards (`./headless.ts`, `./runtime.ts`): bound before
 * dpkg replaces `/usr/bin/ocx` (its `/proc` image, start time and runtime record), then asked for its
 * own owner-aware restart. A managed systemd user service child exits for systemd, which starts the new
 * `/usr/bin/ocx`; a client kept by its service is restarted with `ocx service restart`. A runtime that
 * cannot be bound, or runs another executable, is still only reported.
 */
import { gunzipSync } from "node:zlib";
import type { ApplyInput, ApplyOutcome, Capability, PayloadApplier } from "./apply";
import { debTarget } from "./targets";
import type { RunResult } from "./macos";

export const DEB_PACKAGE = "open-codex";
export const DEB_OCX = "/usr/bin/ocx";
export const DEB_DESKTOP = "/usr/bin/opencodex-desktop";
const SUDO = "/usr/bin/sudo";
const DPKG_QUERY = "/usr/bin/dpkg-query";
export const DPKG_TIMEOUT_MS = 15 * 60_000;
const TOOL_TIMEOUT_MS = 60_000;
const PRIVILEGED_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
const ROOT_STAGE = /^\/tmp\/ocx-desktop-update\.[A-Za-z0-9]{10}$/;

export interface DebDesktopInstall {
  platform: "linux";
  kind: "deb";
  ocx: typeof DEB_OCX;
  desktopExe: typeof DEB_DESKTOP;
  installedVersion: string;
}

export interface DebControl { package: string | null; version: string | null; architecture: string | null }

/** `Package`, `Version` and `Architecture` from a .deb's `control.tar.gz`, read without running anything. */
export function readDebControl(deb: Uint8Array): DebControl {
  const ascii = (from: number, to: number) => String.fromCharCode(...deb.subarray(from, to));
  if (ascii(0, 8) !== "!<arch>\n") throw new Error("not an ar archive");
  let offset = 8;
  for (let members = 0; offset + 60 <= deb.byteLength && members < 8; members++) {
    const name = ascii(offset, offset + 16).trim().replace(/\/$/, "");
    const size = Number(ascii(offset + 48, offset + 58).trim());
    if (!Number.isSafeInteger(size) || size < 0 || offset + 60 + size > deb.byteLength) throw new Error("truncated ar member");
    const body = deb.subarray(offset + 60, offset + 60 + size);
    if (name === "control.tar.gz") return parseControl(findControl(gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 })));
    if (name.startsWith("control.tar")) throw new Error(`unsupported ${name}`);
    offset += 60 + size + (size % 2);
  }
  throw new Error("no control member");
}

function findControl(tar: Uint8Array): string {
  for (let offset = 0; offset + 512 <= tar.byteLength;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const end = header.indexOf(0);
    const name = new TextDecoder().decode(header.subarray(0, end === -1 || end > 100 ? 100 : end));
    const size = Number.parseInt(new TextDecoder().decode(header.subarray(124, 136)).replace(/\0.*$/s, "").trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid control archive");
    const type = String.fromCharCode(header[156]!);
    if ((name === "./control" || name === "control") && (type === "0" || type === "\0")) {
      return new TextDecoder("utf-8", { fatal: true }).decode(tar.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("no control file");
}

function parseControl(text: string): DebControl {
  const field = (key: string) => new RegExp(`^${key}:[ \\t]*(\\S+)[ \\t]*$`, "m").exec(text)?.[1] ?? null;
  return { package: field("Package"), version: field("Version"), architecture: field("Architecture") };
}

export interface DebApplierDeps {
  uid: number;
  run(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult & { timedOut?: boolean }>;
  /** A private (0700) directory for the unprivileged copy, and its removal. */
  createPrivateDirectory(): string;
  writeFile(path: string, bytes: Uint8Array): void;
  readFile(path: string): Uint8Array;
  remove(path: string): void;
  join(dir: string, name: string): string;
  readVersion(ocx: string): Promise<string | null>;
}

/** `<status-abbrev>|<version>` for the package, e.g. "ii |2.100.17"; null when unreadable. */
async function packageState(deps: DebApplierDeps): Promise<{ status: string; version: string } | null> {
  const result = await deps.run(DPKG_QUERY, ["-W", "-f", "${db:Status-Abbrev}|${Version}", DEB_PACKAGE], TOOL_TIMEOUT_MS);
  if (result.code !== 0) return null;
  const [status, version] = result.stdout.split("|");
  return status !== undefined && version !== undefined ? { status: status.trimEnd(), version: version.trim() } : null;
}

function stopped(outcome: Extract<ApplyOutcome, { kind: "stopped" }>["outcome"], exitCode: number, reason: string | null, message: string,
  installer: Extract<ApplyOutcome, { kind: "stopped" }>["installer"] = null): ApplyOutcome {
  return { kind: "stopped", outcome, exitCode, reason, message, installer, backup: null };
}

function tail(text: string): string {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.slice(-3).join(" / ").slice(0, 400);
}

export function debApplier(install: DebDesktopInstall, deps: DebApplierDeps): PayloadApplier {
  /** Root runs the tool itself; anyone else through non-interactive sudo. A clean PATH either way. */
  const privileged = (args: readonly string[], timeoutMs = TOOL_TIMEOUT_MS) => {
    const command = ["/usr/bin/env", "-i", `PATH=${PRIVILEGED_PATH}`, "LC_ALL=C", "DEBIAN_FRONTEND=noninteractive", ...args];
    return deps.uid === 0 ? deps.run(command[0]!, command.slice(1), timeoutMs) : deps.run(SUDO, ["-n", ...command], timeoutMs);
  };

  async function elevation(): Promise<Capability> {
    if (deps.uid === 0) return { supported: true, elevation: "elevated", reason: null };
    const probe = await deps.run(SUDO, ["-n", "/usr/bin/true"], TOOL_TIMEOUT_MS).catch(() => ({ code: null, stdout: "", stderr: "" }));
    return probe.code === 0
      ? { supported: true, elevation: "available", reason: null }
      : { supported: true, elevation: "unavailable", reason: "installing the Debian package needs root: run as root, or allow this account non-interactive sudo" };
  }

  return {
    target: debTarget(),
    runtimeHandoff: "restart",
    capability: elevation,
    pendingRecovery: () => null,
    recover: async () => null,
    // dpkg's own frontend and database locks are the installation-scoped exclusion here.
    lease: () => ({ release() {} }),

    async apply(input: ApplyInput): Promise<ApplyOutcome> {
      const target = input.candidate.version;
      let control: DebControl;
      try { control = readDebControl(input.bytes); }
      catch (error) {
        return stopped("refused", 1, "package_identity", `The verified Debian package could not be read (${error instanceof Error ? error.message : String(error)}). Nothing was installed.`);
      }
      if (control.package !== DEB_PACKAGE || control.architecture !== "amd64" || control.version !== target) {
        return stopped("refused", 1, "package_identity",
          `The verified Debian package is ${control.package ?? "?"} ${control.version ?? "?"} (${control.architecture ?? "?"}), not ${DEB_PACKAGE} ${target} (amd64). Nothing was installed.`);
      }
      const before = await packageState(deps);
      if (!before || before.status !== "ii" || before.version !== install.installedVersion) {
        return stopped("installer-uncertain", 3, "package_state",
          `${DEB_PACKAGE} is not cleanly installed at ${install.installedVersion} (dpkg reports ${before ? `${before.status} ${before.version}` : "nothing readable"}); an earlier install may be unfinished. Run 'sudo dpkg --audit' and 'sudo dpkg --configure -a', then retry.`);
      }

      let local: string | null = null;
      let rootDir: string | null = null;
      const cleanLocal = () => { if (local) try { deps.remove(local); } catch { /* temporary directory */ } };
      const cleanRoot = async () => { if (rootDir) await privileged(["/bin/rm", "-rf", "--", rootDir]).catch(() => undefined); };
      try {
        local = deps.createPrivateDirectory();
        const localDeb = deps.join(local, "package.deb");
        deps.writeFile(localDeb, input.bytes);
        input.verify(deps.readFile(localDeb));

        const made = await privileged(["/usr/bin/mktemp", "-d", "/tmp/ocx-desktop-update.XXXXXXXXXX"]);
        const madePath = made.stdout.trim();
        if (made.code !== 0 || !ROOT_STAGE.test(madePath)) {
          cleanLocal();
          return stopped("elevation-required", 77, "elevation", "Root could not create a private directory for the package (sudo -n refused or failed). Nothing was installed.");
        }
        rootDir = madePath;
        const rootDeb = `${rootDir}/package.deb`;
        const copied = await privileged(["/usr/bin/install", "-m", "0644", "-o", "root", "-g", "root", localDeb, rootDeb]);
        cleanLocal();
        if (copied.code !== 0) {
          await cleanRoot();
          return stopped("elevation-required", 77, "elevation", "Root could not take a copy of the package (sudo -n refused or failed). Nothing was installed.");
        }
        const hashed = await privileged(["/usr/bin/sha256sum", "--", rootDeb]);
        const digest = /^([0-9a-f]{64})\s/.exec(hashed.stdout)?.[1];
        if (hashed.code !== 0 || digest !== input.sha256) {
          await cleanRoot();
          return stopped("refused", 1, "sha256_mismatch", "The package root would install does not match the verified download. Nothing was installed.");
        }
        input.log(`Installing ${DEB_PACKAGE} ${target} (dpkg, non-interactive)…`);
        const dpkg = await privileged(["/usr/bin/dpkg", "--force-confdef", "--force-confold", "-i", rootDeb], DPKG_TIMEOUT_MS);
        const installer = { exitCode: dpkg.code, log: null, rebootRequired: false };
        if (dpkg.timedOut) {
          // dpkg may still be unpacking or configuring: leave it, its package and its locks alone.
          return stopped("installer-uncertain", 3, "installer_timeout",
            `dpkg did not finish within ${DPKG_TIMEOUT_MS / 60_000} minutes and was left running with its package in ${rootDir}. Check 'sudo dpkg --audit' once it ends; do not retry before then.`, installer);
        }
        await cleanRoot();
        if (dpkg.code !== 0) {
          const after = await packageState(deps);
          return stopped("installer-failed", 3, "dpkg",
            `dpkg exited ${dpkg.code ?? "without a code"} (${tail(dpkg.stderr || dpkg.stdout) || "no output"}). dpkg now reports ${DEB_PACKAGE} as ${after ? `${after.status} ${after.version}` : "unreadable"}; run 'sudo dpkg --audit' before retrying.`, installer);
        }
        const after = await packageState(deps);
        const readBack = await deps.readVersion(DEB_OCX);
        if (after?.status !== "ii" || after.version !== target || readBack !== target) {
          return stopped("installed-version-mismatch", 3, "installed_version",
            `dpkg reported success but ${DEB_PACKAGE} is ${after ? `${after.status} ${after.version}` : "unreadable"} and ${DEB_OCX} reports ${readBack ?? "no version"}, not ${target}.`, installer);
        }
        return { kind: "installed", installer, backup: null, rebootRequired: false, finalize: () => {} };
      } catch (error) {
        cleanLocal();
        await cleanRoot();
        if (error instanceof Error && error.name === "DesktopUpdateRefusal") throw error;
        return stopped("failed", 1, "internal", `The package could not be prepared (${error instanceof Error ? error.message : String(error)}). Nothing was installed.`);
      }
    },

    restartAdvice: () => "run 'ocx service restart' if a background service runs the proxy, otherwise quit and reopen OpenCodex Desktop",
  };
}
