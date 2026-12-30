import { execFile, execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getConfigDir } from "../config";
import { SUBPROCESS_KILL_GRACE_MS, waitForSubprocessExit } from "../lib/bounded-subprocess";
import { redactSecretString, redactUserPath } from "../lib/redact";
import type { SpawnInvocation } from "../lib/win-exec";
import { CodexExecTrustError, validatedCodexExecTarget, validatedCodexExecTargetAsync } from "./exec-boundary";
import { isSpawnableCodexCandidate } from "./exec-invocation";
import { resolveCodexHomeDir } from "./home";
import { macCodexAppBundleFor, macCodexAppCommands } from "./mac-app-bundle";
import { nativeCodexInstallCandidates, windowsInstallRoot } from "./runtime-install-candidates";
import {
  CODEX_PROGRAM_NOT_FOUND_REASON, parseCodexVersionOutput, PATH_MISSING_REASON, readUtf8,
  type ResolveCodexRuntimeDeps, type RuntimeExecFile, type RuntimeExecFileAsync, type VersionProbeResult,
} from "./runtime-types";
import { decodeOverlayState } from "./shim-state-file";

interface PlistNode { name: string; text: string; children: PlistNode[]; }

const XML_LEAF_FORMATS: Record<string, RegExp> = {
  integer: /^\s*[+-]?(?:\d+|0x[0-9a-fA-F]+)\s*$/,
  real: /^\s*(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?(?:nan|inf(?:inity)?))\s*$/i,
  date: /^\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*$/,
  data: /^[A-Za-z0-9+/=\s]*$/,
};
const XML_NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function isXmlChar(code: number): boolean {
  return code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff)
    || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
}

const allXmlChars = (text: string): boolean => [...text].every(char => isXmlChar(char.codePointAt(0)!));

function readBoundedUtf8File(path: string, limit: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit) return null;
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function decodePlistXmlEntities(text: string): string {
  return text.replace(/&([^;]*);|&/g, (_match, entity: string | undefined) => {
    if (entity && Object.hasOwn(XML_NAMED_ENTITIES, entity)) return XML_NAMED_ENTITIES[entity]!;
    if (!entity || !/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(entity)) throw new Error("invalid XML entity");
    const value = entity.startsWith("#x") ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    if (!isXmlChar(value)) throw new Error("invalid XML character");
    return String.fromCodePoint(value);
  });
}

function parsePlistXmlDict(decoded: string): PlistNode | null {
  if (!allXmlChars(decoded)) return null;
  const declaration = /^<\?xml\s+version=(["'])1\.[0-9]\1(?:\s+encoding=(["'])utf-8\2)?(?:\s+standalone=(["'])(?:yes|no)\3)?\s*\?>/i;
  if (decoded.startsWith("<?") && !declaration.test(decoded)) return null;
  const xml = decoded
    .replace(declaration, "")
    .replace(/^\s*<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">/, "");
  const root: PlistNode = { name: "root", text: "", children: [] };
  const stack = [root];
  const tokens = xml.match(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/g) ?? [];
  if (tokens.join("") !== xml) return null;
  for (const token of tokens) {
    if (token.startsWith("<!--")) {
      if (/--|-$/.test(token.slice(4, -3))) return null;
      continue;
    }
    const parent = stack[stack.length - 1]!;
    if (!token.startsWith("<")) {
      if (token.includes("]]>")) return null;
      parent.text += token;
      continue;
    }
    const close = /^<\/(\w+)\s*>$/.exec(token);
    if (close) {
      if (stack.length === 1 || parent.name !== close[1]) return null;
      stack.pop();
      continue;
    }
    const open = /^<(plist|dict|array|key|string|integer|real|date|data|true|false)(?:\s+version="1\.0")?\s*(\/?)>$/.exec(token);
    if (!open || (token.includes("version=") && open[1] !== "plist")) return null;
    const node: PlistNode = { name: open[1]!, text: "", children: [] };
    parent.children.push(node);
    if (!open[2]) stack.push(node);
  }
  if (stack.length !== 1 || root.text.trim() || root.children.length !== 1) return null;
  const plist = root.children[0]!;
  if (plist.name !== "plist" || plist.text.trim() || plist.children.length !== 1) return null;
  const dict = plist.children[0]!;
  return dict.name === "dict" && !dict.text.trim() && dict.children.length % 2 === 0 ? dict : null;
}

function isValidPlistNode(node: PlistNode, inDict: "key" | "value" | null): boolean {
  if (!allXmlChars(node.text)) return false;
  if (inDict === "key" && node.name !== "key") return false;
  if (inDict !== "key" && node.name === "key") return false;
  switch (node.name) {
    case "dict":
      return !node.text.trim() && node.children.length % 2 === 0
        && node.children.every((child, index) => isValidPlistNode(child, index % 2 === 0 ? "key" : "value"));
    case "array":
      return !node.text.trim() && node.children.every(child => isValidPlistNode(child, null));
    case "key": case "string":
      decodePlistXmlEntities(node.text);
      return node.children.length === 0;
    case "true": case "false":
      return node.children.length === 0 && !node.text.trim();
    case "integer": case "real": case "date": case "data":
      return node.children.length === 0 && XML_LEAF_FORMATS[node.name]!.test(decodePlistXmlEntities(node.text));
    default:
      return false;
  }
}

/** XML plist subset only: no external entity expansion, subprocess, or unbounded read. */
function readBoundedBundleIdentifier(path: string): string | null {
  try {
    const decoded = readBoundedUtf8File(path, 64 * 1024);
    if (decoded === null) return null;
    const dict = parsePlistXmlDict(decoded);
    if (!dict || !isValidPlistNode(dict, null)) return null;
    let identifier: string | null = null;
    let keys = 0;
    for (let i = 0; i < dict.children.length; i += 2) {
      const key = dict.children[i]!;
      const value = dict.children[i + 1]!;
      if (key.name !== "key" || key.children.length) return null;
      if (decodePlistXmlEntities(key.text) !== "CFBundleIdentifier") continue;
      keys++;
      if (value.name !== "string" || value.children.length) return null;
      identifier = decodePlistXmlEntities(value.text);
    }
    return keys === 1 ? identifier : null;
  } catch {
    return null;
  }
}

/** Exec-free bundle-identity eligibility; signature trust is enforced at the exec boundary. */
export function macCodexAppIdentityMatches(command: string, deps: ResolveCodexRuntimeDeps): boolean {
  const bundle = macCodexAppBundleFor(command, deps);
  if (!bundle) return true;
  try {
    return (deps.readBundleIdentifier ?? readBoundedBundleIdentifier)(`${bundle}/Contents/Info.plist`) === "com.openai.codex";
  } catch {
    return false;
  }
}

function versionProbePrecheck(command: string, deps: ResolveCodexRuntimeDeps): VersionProbeResult | null {
  const platform = deps.platform ?? process.platform;
  if (command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command)) {
    const exists = deps.existsSync ?? existsSync;
    if (!exists(command)) return { ok: false, reason: PATH_MISSING_REASON };
    if (!isSpawnableCodexCandidate(command, platform)) {
      return { ok: false, reason: "not a spawnable Codex launcher on this platform" };
    }
  }
  if (!macCodexAppIdentityMatches(command, deps)) {
    return { ok: false, reason: "Codex app bundle identity mismatch or unavailable" };
  }
  if (deps.probeVersion === false) return { ok: true, version: null };
  return null;
}

function codexExecBoundaryDeps(deps: ResolveCodexRuntimeDeps) {
  return {
    env: deps.env, platform: deps.platform, exists: deps.existsSync,
    executable: deps.executable, realpath: deps.realpath, macBundleTrustReason: deps.macBundleTrustReason,
  };
}

function versionProbeInvocation(deps: ResolveCodexRuntimeDeps, probeHome: string, invocation: SpawnInvocation) {
  return {
    file: invocation.file,
    args: invocation.args,
    options: {
      encoding: "utf8" as const,
      stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
      timeout: 8_000,
      windowsHide: true,
      env: { ...(deps.env ?? process.env), CODEX_HOME: probeHome },
      ...invocation.options,
    },
  };
}

function versionProbeOutput(output: string, macAppBundle: boolean): VersionProbeResult {
  const version = parseCodexVersionOutput(output);
  return version ? { ok: true, version, macAppBundle } : { ok: false, reason: "unrecognized --version output" };
}

function versionProbeError(error: unknown, probeHome: string | undefined): VersionProbeResult {
  if (error instanceof CodexExecTrustError) {
    return { ok: false, reason: redactUserPath(redactSecretString(error.message)).slice(0, 160) };
  }
  if (!probeHome) return { ok: false, reason: "probe sandbox unavailable" };
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, reason: CODEX_PROGRAM_NOT_FOUND_REASON };
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, reason: `failed --version (${redactUserPath(redactSecretString(message)).slice(0, 160)})` };
}

function removeProbeHome(probeHome: string | undefined): void {
  if (!probeHome) return;
  try { rmSync(probeHome, { recursive: true, force: true }); } catch { /* best effort */ }
}

export function probeVersion(command: string, deps: ResolveCodexRuntimeDeps): VersionProbeResult {
  const settled = versionProbePrecheck(command, deps);
  if (settled) return settled;
  const exec = deps.execFileSync ?? (execFileSync as unknown as RuntimeExecFile);
  let probeHome: string | undefined;
  try {
    probeHome = mkdtempSync(join(tmpdir(), "ocx-codex-probe-"));
    const target = validatedCodexExecTarget(command, ["--version"], codexExecBoundaryDeps(deps));
    const { file, args, options } = versionProbeInvocation(deps, probeHome, target.invocation);
    return versionProbeOutput(exec(file, args, options), target.macAppBundle);
  } catch (error) {
    return versionProbeError(error, probeHome);
  } finally {
    removeProbeHome(probeHome);
  }
}

export const execCodexFileAsync: RuntimeExecFileAsync = (file, args, options) =>
  new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("Codex subprocess aborted")); return; }
    const { stdio: _stdio, signal: _signal, timeout: _timeout, ...execOptions } = options;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    const finish = (error: Error | null, stdout = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(stdout);
    };
    const child = execFile(file, args, execOptions, (error, stdout) => {
      if (error && child.exitCode === null && child.signalCode === null) stop(error);
      else finish(error, String(stdout));
    });
    const exited = new Promise<number>(resolveExit => {
      child.once("exit", code => resolveExit(code ?? 1));
      child.once("error", () => { if (!child.pid) resolveExit(1); });
    });
    let stopping = false;
    const stop = (error: Error) => {
      if (stopping) return;
      stopping = true;
      try { child.kill(); } catch { /* exit/error observation still owns reaping */ }
      child.stdout?.destroy();
      child.stderr?.destroy();
      void waitForSubprocessExit({ exited, kill: () => child.kill("SIGKILL") }, SUBPROCESS_KILL_GRACE_MS);
      finish(error);
    };
    abort = () => stop(new Error("Codex subprocess aborted"));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.timeout > 0) {
      timer = setTimeout(() => stop(new Error("Codex subprocess deadline exceeded")), options.timeout);
      timer.unref?.();
    }
    if (options.signal?.aborted) abort();
  });

/** probeVersion with the same sandbox and outcomes, without holding the event loop. */
export async function probeVersionAsync(
  command: string,
  deps: ResolveCodexRuntimeDeps,
  execOverride?: RuntimeExecFileAsync,
): Promise<VersionProbeResult> {
  const settled = versionProbePrecheck(command, deps);
  if (settled) return settled;
  const exec = deps.execFile ?? execOverride ?? execCodexFileAsync;
  let probeHome: string | undefined;
  try {
    probeHome = mkdtempSync(join(tmpdir(), "ocx-codex-probe-"));
    const target = await validatedCodexExecTargetAsync(command, ["--version"], {
      ...codexExecBoundaryDeps(deps),
      macBundleTrustReasonAsync: deps.macBundleTrustReasonAsync,
      signal: deps.signal,
    });
    const { file, args, options } = versionProbeInvocation(deps, probeHome, target.invocation);
    return versionProbeOutput(await exec(file, args, { ...options, signal: deps.signal }), target.macAppBundle);
  } catch (error) {
    return versionProbeError(error, probeHome);
  } finally {
    removeProbeHome(probeHome);
  }
}

export function shimCandidates(deps: ResolveCodexRuntimeDeps): string[] {
  const configDir = deps.configDir ?? getConfigDir();
  const platform = deps.platform ?? process.platform;
  try {
    const state = JSON.parse(readUtf8(deps, join(configDir, "codex-shim.json"))) as {
      schema?: unknown; mode?: unknown; wrapperPath?: unknown; originalPath?: unknown; backupPath?: unknown;
      wrappers?: Array<{ wrapperPath?: unknown; originalPath?: unknown; backupPath?: unknown }>;
    };
    const overlay = decodeOverlayState(state, configDir);
    if ((state.schema !== undefined || state.mode !== undefined) && !overlay) return [];
    const files = Array.isArray(state.wrappers) && state.wrappers.length > 0 ? state.wrappers : [state];
    const out: string[] = overlay && isSpawnableCodexCandidate(overlay.launcherPath, platform) ? [overlay.launcherPath] : [];
    for (const file of files) {
      for (const value of [file.backupPath, file.originalPath, file.wrapperPath]) {
        if (typeof value === "string" && value.length > 0 && isSpawnableCodexCandidate(value, platform)) out.push(value);
      }
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

export function pathCandidates(deps: ResolveCodexRuntimeDeps): string[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const out: string[] = [];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (platform === "win32") out.push(join(dir, "codex.exe"), join(dir, "codex.cmd"));
    else out.push(join(dir, "codex"));
  }
  return [...new Set(out)];
}

function listVersionDirectoriesNewestFirst(
  root: string,
  readDir: (path: string) => string[],
  stat: (path: string) => { mtimeMs: number; isDirectory(): boolean },
): string[] {
  try {
    const dirs: Array<{ name: string; directory: string; mtimeMs: number }> = [];
    for (const name of readDir(root)) {
      const directory = join(root, name);
      try {
        const st = stat(directory);
        if (st.isDirectory()) dirs.push({ name, directory, mtimeMs: st.mtimeMs });
      } catch { continue; }
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    return dirs.map(entry => entry.directory);
  } catch {
    return [];
  }
}

export function installedCodexCandidates(deps: ResolveCodexRuntimeDeps, includePath = true): string[] {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const readDir = deps.readdirSync ?? ((path: string) => readdirSync(path));
  const stat = deps.statSync ?? ((path: string) => statSync(path));
  if (platform === "win32") {
    const localAppData = windowsInstallRoot(env, "LOCALAPPDATA")?.trim();
    return [...new Set([
      ...(localAppData ? listVersionDirectoriesNewestFirst(join(localAppData, "OpenAI", "Codex", "bin"), readDir, stat).map(dir => join(dir, "codex.exe")) : []),
      ...nativeCodexInstallCandidates(deps, includePath),
    ])];
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const posix = [
    join(home, ".codex", "packages", "standalone", "current", "bin", "codex"),
    join(home, ".local", "bin", "codex"),
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
  ];
  posix.push(...nativeCodexInstallCandidates(deps, includePath).filter(path => !posix.includes(path)));
  if (platform === "darwin") {
    const exists = deps.existsSync ?? existsSync;
    return [...posix, ...macCodexAppCommands(deps).filter(command => exists(command) && macCodexAppIdentityMatches(command, deps))];
  }
  if (platform !== "linux") return posix;
  try {
    const codexHome = resolveCodexHomeDir({ env });
    return [...posix, ...listVersionDirectoriesNewestFirst(join(codexHome, "bin", "wsl"), readDir, stat).map(dir => join(dir, "codex"))];
  } catch {
    return posix;
  }
}
