/**
 * Admission rules for `scripts/capture-fixture-home.ts`.
 *
 * The capture starts a real released OpenCodex, which writes to whatever home it is given. Every
 * rule here therefore runs before the first write, spawn or network call, and an unclear answer
 * is a refusal. The functions are pure apart from `realpath`, which resolves links so that a
 * path that only points at a real home is refused like the home itself.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { posix, win32 } from "node:path";
import { resolveWindowsLocalAppData } from "../../src/codex/windows-local-appdata";

/** The port every default OpenCodex install listens on. A capture never binds or probes it. */
export const LIVE_PROXY_PORT = 10100;

export class FixtureCaptureRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "FixtureCaptureRefusal";
  }
}

export interface CaptureArguments {
  version: string;
  /** Create a new home below the temporary root. */
  tempHome: boolean;
  /** An explicit home, which must be new and below the temporary root. */
  home?: string;
  tempRoot?: string;
  /** 0 asks for a random free port. */
  port: number;
  out?: string;
  tarball?: string;
  replace: boolean;
  keepWork: boolean;
}

export interface HostFacts {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** Every directory the operating system or environment names as this user's home. */
  homes: readonly string[];
  tempDirectory: string;
  hostname: string;
  realpath(path: string): string;
  /** Whether the path itself is a link, even one whose target does not exist. */
  isLink(path: string): boolean;
}

export interface CaptureTarget {
  tempRoot: string;
  /** Undefined means "create one below tempRoot". */
  home?: string;
  port: number;
}

const VALUE_FLAGS = new Set(["--version", "--home", "--temp-root", "--port", "--out", "--tarball"]);
const SWITCH_FLAGS = new Set(["--temp-home", "--replace", "--keep-work"]);

export function parseCaptureArguments(argv: readonly string[]): CaptureArguments {
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const [flag = "", inline] = splitInlineValue(argv[index] ?? "");
    if (SWITCH_FLAGS.has(flag) && inline === undefined) {
      switches.add(flag);
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new FixtureCaptureRefusal("usage", `unknown argument: ${flag}`);
    if (values.has(flag)) throw new FixtureCaptureRefusal("usage", `${flag} was given more than once`);
    const value = inline ?? argv[index += 1];
    if (value === undefined || value.trim() === "" || (inline === undefined && value.startsWith("--"))) {
      throw new FixtureCaptureRefusal("usage", `${flag} needs a value`);
    }
    values.set(flag, value);
  }
  const version = values.get("--version");
  if (version === undefined) throw new FixtureCaptureRefusal("usage", "--version is required");
  return {
    version: version.replace(/^v/, ""),
    tempHome: switches.has("--temp-home"),
    ...(values.has("--home") ? { home: values.get("--home")! } : {}),
    ...(values.has("--temp-root") ? { tempRoot: values.get("--temp-root")! } : {}),
    port: parsePort(values.get("--port") ?? "0"),
    ...(values.has("--out") ? { out: values.get("--out")! } : {}),
    ...(values.has("--tarball") ? { tarball: values.get("--tarball")! } : {}),
    replace: switches.has("--replace"),
    keepWork: switches.has("--keep-work"),
  };
}

function splitInlineValue(argument: string): [string, string | undefined] {
  const separator = argument.startsWith("--") ? argument.indexOf("=") : -1;
  return separator === -1 ? [argument, undefined] : [argument.slice(0, separator), argument.slice(separator + 1)];
}

function parsePort(raw: string): number {
  if (!/^\d{1,5}$/.test(raw)) throw new FixtureCaptureRefusal("port", "--port must be a decimal port number or 0");
  const port = Number(raw);
  assertCapturePort(port);
  return port;
}

/** 0 (random) or an unprivileged port other than the live one. */
export function assertCapturePort(port: number): void {
  if (port === LIVE_PROXY_PORT) {
    throw new FixtureCaptureRefusal("live-port", `port ${LIVE_PROXY_PORT} belongs to live OpenCodex installs; use --port 0 for a random port`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535 || (port > 0 && port < 1024)) {
    throw new FixtureCaptureRefusal("port", "the port must be 0 or between 1024 and 65535");
  }
}

/** The home of `uid` in passwd-format text. The first entry counts, as for getpwuid. */
export function homeFromPasswd(text: string, uid: number): string | undefined {
  const entry = text.split("\n").map(line => line.split(":")).find(fields => fields.length === 7 && fields[2] === String(uid));
  return entry?.[5]?.startsWith("/") ? entry[5] : undefined;
}

/** The profile that a default `...\AppData\Local` path belongs to. */
export function profileFromLocalAppData(path: string): string {
  const profile = /^([a-z]:[\\/].+?)[\\/]AppData[\\/]Local[\\/]?$/i.exec(path)?.[1];
  if (profile === undefined) throw new Error("the account's LocalAppData directory has an unexpected form");
  return profile;
}

/**
 * The account's home as the operating system records it, without reading an environment variable.
 * Bun's `userInfo().homedir` alone is not enough: it follows USERPROFILE on Windows, and in Bun
 * 1.3.14 it followed HOME. Undefined only for a POSIX account that /etc/passwd does not list.
 */
export function recordedAccountHome(): string | undefined {
  if (process.platform === "win32") {
    return profileFromLocalAppData(resolveWindowsLocalAppData(() => {
      throw new Error("this architecture has no native profile lookup");
    }));
  }
  return homeFromPasswd(readFileSync("/etc/passwd", "utf8"), userInfo().uid);
}

export function currentHostFacts(env: NodeJS.ProcessEnv = process.env): HostFacts {
  const homes: Array<string | undefined> = [];
  try {
    // First, so that a rewritten environment can add a home but never hide the real one.
    homes.push(recordedAccountHome(), userInfo().homedir);
  } catch (error) {
    throw new FixtureCaptureRefusal("home-unknown", `the account's home directory could not be read: ${errorText(error)}`);
  }
  homes.push(homedir(), env.HOME, env.USERPROFILE, env.OCX_REAL_HOME);
  if (env.HOMEDRIVE && env.HOMEPATH) homes.push(`${env.HOMEDRIVE}${env.HOMEPATH}`);
  return {
    platform: process.platform,
    env,
    homes: [...new Set(homes.map(home => home?.trim()).filter((home): home is string => !!home))],
    tempDirectory: tmpdir(),
    hostname: hostname(),
    realpath: path => realpathSync.native(path),
    isLink: path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
  };
}

/**
 * Decide where a capture may run, or throw. Nothing is created here.
 *
 * `--home` is the fake user home; the release's own state goes to `<home>/.opencodex`.
 */
export function resolveCaptureTarget(args: CaptureArguments, host: HostFacts): CaptureTarget {
  if (host.platform === "darwin") {
    throw new FixtureCaptureRefusal("platform", "macOS captures are refused: a temporary HOME does not isolate the login Keychain or launchd");
  }
  assertCapturePort(args.port);
  if (args.tempHome === (args.home !== undefined)) {
    throw new FixtureCaptureRefusal("home-required", "choose exactly one of --temp-home or --home <new directory>; the default home is never used");
  }
  const paths = host.platform === "win32" ? win32 : posix;
  if (host.homes.length === 0) throw new FixtureCaptureRefusal("home-unknown", "no real home directory is known, so none can be protected");
  if (args.home !== undefined) assertPlainAbsolute("--home", args.home, host);
  if (args.tempRoot !== undefined) assertPlainAbsolute("--temp-root", args.tempRoot, host);

  // Compare the written paths first, then again with every link resolved.
  const tempRoot = paths.resolve(args.tempRoot ?? host.tempDirectory);
  const home = args.home === undefined ? undefined : paths.resolve(args.home);
  const protectedState = protectedStateDirectories(host);
  assertAllowed(tempRoot, home, host.homes.map(path => paths.resolve(path)), protectedState, host);
  const resolvedRoot = resolveLinks(tempRoot, host);
  const resolvedHome = home === undefined ? undefined : resolveLinks(home, host);
  assertAllowed(
    resolvedRoot,
    resolvedHome,
    host.homes.map(path => resolveLinks(path, host)),
    protectedState.map(path => resolveLinks(path, host)),
    host,
  );
  return { tempRoot: resolvedRoot, ...(resolvedHome === undefined ? {} : { home: resolvedHome }), port: args.port };
}

/**
 * Resolve where the fixture is stored, or throw when that touches real client state. The caller
 * must write to the returned path: it has no links left that could lead elsewhere.
 */
export function resolveOutputDirectory(path: string, target: CaptureTarget, host: HostFacts): string {
  assertPlainAbsolute("--out", path, host);
  const paths = host.platform === "win32" ? win32 : posix;
  const written = paths.resolve(path);
  const resolved = resolveLinks(written, host);
  const state = protectedStateDirectories(host);
  for (const [output, protectedPaths] of [[written, state], [resolved, state.map(entry => resolveLinks(entry, host))]] as const) {
    if (protectedPaths.some(entry => isSameOrInside(output, entry, host.platform) || isSameOrInside(entry, output, host.platform))) {
      throw new FixtureCaptureRefusal("real-home", "--out overlaps this user's real OpenCodex, Codex or Claude state");
    }
  }
  // The capture home is deleted at the end, and the fixture must outlive it.
  if (target.home !== undefined
    && (isSameOrInside(resolved, target.home, host.platform) || isSameOrInside(target.home, resolved, host.platform))) {
    throw new FixtureCaptureRefusal("output-in-home", "--out overlaps the capture home, which is deleted after the capture");
  }
  if (isSameOrInside(target.tempRoot, resolved, host.platform)) {
    throw new FixtureCaptureRefusal("output-over-temp", "--out is the temporary root or contains it; name a directory of its own");
  }
  return resolved;
}

function assertPlainAbsolute(name: string, value: string, host: HostFacts): void {
  const paths = host.platform === "win32" ? win32 : posix;
  if (!paths.isAbsolute(value)) throw new FixtureCaptureRefusal("relative-path", `${name} must be an absolute path`);
  assertDrivePath(value, host);
}

/** \\?\C:\x and \\localhost\C$\x are other spellings of C:\x, which a comparison cannot see. */
function assertDrivePath(path: string, host: HostFacts): void {
  if (host.platform === "win32" && /^[\\/]{2}/.test(path)) {
    throw new FixtureCaptureRefusal("device-path", "a capture path or this user's home is a network or device path; captures need local drives");
  }
}

/** Real client state: the defaults below each home plus any directory the environment points at. */
function protectedStateDirectories(host: HostFacts): string[] {
  const paths = host.platform === "win32" ? win32 : posix;
  const defaults = host.homes.flatMap(home => [".opencodex", ".codex", ".claude"].map(name => paths.resolve(home, name)));
  const configured = ["OPENCODEX_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]
    .map(name => host.env[name]?.trim())
    .filter((value): value is string => !!value)
    .flatMap(value => /^~(?=$|[\\/])/.test(value) ? host.homes.map(home => paths.join(home, value.slice(1))) : [value])
    .map(value => paths.resolve(value));
  return [...defaults, ...configured];
}

function assertAllowed(
  tempRoot: string,
  home: string | undefined,
  realHomes: readonly string[],
  protectedState: readonly string[],
  host: HostFacts,
): void {
  for (const candidate of home === undefined ? [tempRoot] : [home, tempRoot]) {
    if (protectedState.some(path => isSameOrInside(candidate, path, host.platform))) {
      throw new FixtureCaptureRefusal("real-home", "the capture path is inside this user's real OpenCodex, Codex or Claude state");
    }
  }
  if (home !== undefined && [...realHomes, ...protectedState].some(path => isSameOrInside(path, home, host.platform))) {
    throw new FixtureCaptureRefusal("real-home", "the capture home is this user's real home directory, or contains it");
  }
  if (home !== undefined && (isSameOrInside(tempRoot, home, host.platform) || !isSameOrInside(home, tempRoot, host.platform))) {
    throw new FixtureCaptureRefusal("not-temporary", "the capture home must be a new directory below the temporary root (see --temp-root)");
  }
  // The release stores absolute paths, so a home below the user's own would put the account name in the
  // fixture. The Windows temporary directory is such a place.
  if (realHomes.some(path => isSameOrInside(tempRoot, path, host.platform))) {
    throw new FixtureCaptureRefusal("temp-in-home", "the temporary root is inside the real home; pass --temp-root with a directory outside it");
  }
}

/** Resolve links through the nearest existing ancestor, so a directory that is still to be created compares correctly. */
function resolveLinks(path: string, host: HostFacts): string {
  const paths = host.platform === "win32" ? win32 : posix;
  const missing: string[] = [];
  let current = paths.resolve(path);
  for (;;) {
    let real: string;
    try {
      real = host.realpath(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const parent = paths.dirname(current);
      // A link without a target is not a directory still to be created: it decides where that would be.
      if (code !== "ENOENT" || parent === current || host.isLink(current)) {
        throw new FixtureCaptureRefusal("path-unresolved", `a capture path could not be resolved: ${code ?? "unknown error"}`);
      }
      missing.unshift(paths.basename(current));
      current = parent;
      continue;
    }
    // A mapped drive resolves to its network path.
    assertDrivePath(real, host);
    return paths.join(real, ...missing);
  }
}

export function isSameOrInside(path: string, parent: string, platform: NodeJS.Platform): boolean {
  const paths = platform === "win32" ? win32 : posix;
  // Default Windows filesystems ignore case. Comparing broadly can only refuse more.
  const fold = (value: string) => platform === "win32" ? value.toLowerCase() : value;
  const relative = paths.relative(fold(parent), fold(path));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
