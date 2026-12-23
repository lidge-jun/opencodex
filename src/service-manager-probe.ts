/**
 * What the service manager says about this machine, read-only and fail-closed.
 *
 * The question this answers is NOT "is a job loaded". Installation writes the
 * definition BEFORE the state file (`service.ts` install paths) and embeds
 * `CODEX_HOME`/`OPENCODEX_HOME` inside it, so an interrupted reinstall leaves a
 * valid state file for one home beside an installed definition for another. A
 * probe that only asked about registration would call that owned. On macOS it is
 * worse: a logged-out user has the plist on disk with no GUI domain at all, so
 * registration reports nothing while a foreign definition sits right there.
 *
 * So the probe reads the DEFINITION, parses the homes out of it, and reports
 * what it saw. Comparing those homes is the caller's job — a probe that returned
 * a verdict would be deciding ownership from half the evidence.
 *
 * Every command here is read-only and bounded. The user's proxy runs under a
 * service manager while this executes; a probe that could start, stop or reload
 * anything is not a probe. An unbounded one is not much better, since a wedged
 * manager would hold the event loop.
 */
import { jscriptWrappedCommand } from "./service/windows-scheduler-launcher";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import {
  resolveTrustedWindowsSchtasksExe,
  resolveTrustedWindowsSystemDirectory,
} from "./lib/windows-elevation";
import { decodeWindowsTextBytes } from "./lib/windows-text";
import { WINSW_SERVICE_ID } from "./lib/winsw";
import { decodePlistString } from "./service/plist-xml";
import { BUN_RUNTIME_PATH_ENV, BUN_RUNTIME_SOURCE_ENV } from "./lib/bun-runtime";
import { REAL_BUN_MIN_BYTES } from "./lib/bun-binary-validator.mjs";
import { WINDOWS_WRAPPER_PROTOCOL_ENV, WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE } from "./service/windows-wrapper-exit";
import { buildWindowsServiceScript, windowsTaskActionMatches } from "./service/windows-taskxml";
import { inspectServiceStateEvidence, serviceStatePathsForOpenCodexHome } from "./service/state";
import { parseSystemdUnitHomes } from "./service/systemd-env";

/** Short: this runs inside admission, and a slow answer is the same as none. */
export const SERVICE_PROBE_TIMEOUT_MS = 2_000;

/**
 * The one query that is allowed to be slow: the full `schtasks` listing.
 *
 * 2s is the right budget for a targeted query and the wrong one for enumerating
 * every task on the machine — measured at 12.3s on a host with 401 of them, which
 * killed the listing and left ownership unprovable (#2914). This is not a general
 * relaxation: the targeted queries keep the 2s ceiling, and after the
 * locale-independent absence check above, a healthy host decides before the
 * listing runs at all. Only a host that has already exhausted the cheap evidence
 * pays this, and for it the alternative is not a fast answer but no answer.
 */
export const SERVICE_PROBE_LISTING_TIMEOUT_MS = 20_000;

export type ServiceManagerBackend = "launchd" | "systemd" | "scheduler" | "winsw";

export interface ServiceManagerClaim {
  readonly backend: ServiceManagerBackend;
  readonly definitionPath: string;
  /**
   * The homes the definition names. `null` means the definition deliberately
   * omits that key, which is different from naming a different one: an install
   * that ran without `CODEX_HOME` set writes no such key at all.
   */
  readonly homes: {
    readonly codexHome: string | null;
    readonly opencodexHome: string | null;
  };
  readonly registration: "present" | "absent";
}

export type ServiceManagerInstallation =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly claims: readonly ServiceManagerClaim[] }
  | { readonly kind: "conflict"; readonly claims: readonly ServiceManagerClaim[] }
  | { readonly kind: "unknown"; readonly reason: string };

/** Injected so a test can observe the EXACT argv production emits. */
export interface ProbeRunner {
  (file: string, args: readonly string[], options?: { readonly input?: string }): {
    status: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    spawnFailed: boolean;
  };
}

/**
 * Windows probe runner: preserves schtasks stdout/stderr as raw bytes so the
 * UTF-16LE task XML is not corrupted by a UTF-8 decode.
 */
export type RawProbeRunner = (
  file: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) => {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  spawnFailed: boolean;
};

type RawProbeResult = ReturnType<RawProbeRunner>;

/**
 * Startup-local memo for the expensive full Task Scheduler listing.
 *
 * The targeted `/tn ... /xml` query is deliberately NOT cached: it is the
 * race-sensitive evidence that a task appeared between two ownership checks.
 * A listing may be reused only when that fresh targeted query returned exactly
 * the same bytes and status as the query that caused the listing. If the
 * targeted evidence changes, the old absence proof is stale and another
 * listing is required rather than turning uncertainty into absence.
 *
 * Only a SUCCESSFUL listing is retained. A stall or spawn failure is not
 * evidence of anything, and caching it made one transient 20s timeout poison the
 * rest of the startup: the targeted query is byte-identical on the next
 * inspection, so the identity check passed, the listing was never retried, and
 * ownership stayed unprovable for the whole run — refusing the write that #2914
 * exists to allow.
 */
export interface WindowsTaskListingCache {
  getOrRun(targetedQuery: RawProbeResult, run: () => RawProbeResult): RawProbeResult;
}

function rawProbeIdentity(result: RawProbeResult): string {
  return [
    result.status === null ? "null" : String(result.status),
    result.timedOut ? "1" : "0",
    result.spawnFailed ? "1" : "0",
    result.stdout.toString("base64"),
    result.stderr.toString("base64"),
  ].join("\u0000");
}

/** Create one bounded cache for the synchronous ownership phase of one startup. */
export function createWindowsTaskListingCache(): WindowsTaskListingCache {
  let identity: string | null = null;
  let result: RawProbeResult | null = null;
  return {
    getOrRun(targetedQuery, run) {
      const nextIdentity = rawProbeIdentity(targetedQuery);
      if (result !== null && identity === nextIdentity) return result;
      const next = run();
      if (!next.timedOut && !next.spawnFailed && next.status === 0) {
        identity = nextIdentity;
        result = next;
      }
      return next;
    },
  };
}

export const defaultProbeRunner: ProbeRunner = (file, args, options) => {
  const result = spawnSync(file, [...args], {
    encoding: "utf8",
    input: options?.input,
    windowsHide: true,
    timeout: SERVICE_PROBE_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
    // `signal` is SIGTERM when the timeout fired; a spawn failure sets `error`.
    timedOut: result.signal !== null && result.error === undefined,
    spawnFailed: result.error !== undefined,
  };
};

export const defaultRawProbeRunner: RawProbeRunner = (file, args, options) => {
  const result = spawnSync(file, [...args], {
    encoding: "buffer",
    windowsHide: true,
    timeout: options?.timeoutMs ?? SERVICE_PROBE_TIMEOUT_MS,
  });
  return {
    status: result.status,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
    timedOut: result.signal !== null && result.error === undefined,
    spawnFailed: result.error !== undefined,
  };
};

export interface ProbeDeps {
  readonly run?: ProbeRunner;
  /** Raw-buffer runner for bounded Windows service-manager queries. */
  readonly runRaw?: RawProbeRunner;
  readonly platform?: NodeJS.Platform;
  readonly uid?: number;
  readonly home?: string;
  /** Effective OpenCodex config dir (OPENCODEX_HOME). Overrides `<home>/.opencodex`. */
  readonly configDir?: string;
  /** Test seam for WinSW SCM status. Production uses bounded trusted `sc.exe query`. */
  readonly winswStatus?: () => "started" | "stopped" | "nonexistent" | "unknown";
  /** Test seam for redirected Windows legacy-codepage output. */
  readonly windowsLocale?: string;
  /** Startup-local full-listing cache; targeted task queries always bypass it. */
  readonly windowsTaskListingCache?: WindowsTaskListingCache;
  /** Service-state evidence paths; production derives them from the effective config home. */
  readonly statePaths?: readonly string[];
}

const LABEL = "com.opencodex.proxy";
const TASK = "opencodex-proxy";

/**
 * `launchctl print` exits 113 for a service that is not there and 112 when the
 * domain itself cannot be reached — measured against nonexistent targets rather
 * than assumed. Only 113 is an answer; everything else is a failure to ask.
 */
const LAUNCHCTL_NO_SUCH_SERVICE = 113;
/**
 * 112 is an answer about the DOMAIN, not the label.
 *
 * Measured on macOS 27.0: querying a domain with no service name at all still
 * returns it, and a domain that does not exist cannot be running one of our
 * jobs. Treating it as "could not ask" would refuse every write on a fresh
 * headless Mac — no GUI domain, and no installation either.
 */
const LAUNCHCTL_NO_SUCH_DOMAIN = 112;
/**
 * Observed on a headless Mac (#7697), but unsupported action is not proof that
 * no GUI login exists. Only independent session evidence can qualify GUI 125;
 * a user-domain 125 remains unknown because its services are independent.
 */
const LAUNCHCTL_DOMAIN_UNSUPPORTED_ACTION = 125;

/**
 * Residue on disk, distinguished from a path that could not be read.
 *
 * `existsSync` answers "no" for a dangling symlink and for a path whose parent
 * denies traversal. Both are residue, not absence — only ENOENT is absence.
 */
function artifactPresence(path: string): "present" | "absent" | "unreadable" {
  try {
    lstatSync(path);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable";
  }
}

function unknown(reason: string): ServiceManagerInstallation {
  return { kind: "unknown", reason };
}

/** Decode the entities and character references buildPlist's encoder applies, in one pass,
 *  so a literal `&amp;lt;` written by a double-escaped value stays `&lt;`. */
const plistStringValue = decodePlistString;

/** Pull `<key>NAME</key><string>VALUE</string>` out of a plist body. */
function plistEnvValue(body: string, key: string): string | null {
  const match = body.match(
    new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>([^<]*)</string>`),
  );
  return match ? plistStringValue(match[1]) : null;
}

/**
 * Did `systemctl --user` fail because the session bus could not be reached at all?
 *
 * These are the shapes reported on #2114 and #1939. The distinction that matters is
 * "the question never left the machine" versus "systemd answered and said no" — only
 * the former licenses reading the disk instead.
 *
 * **Locale caveat, stated rather than hidden:** systemd localizes these strings, so a
 * non-English host will not match and keeps the old `unknown`. That is the safe
 * direction — it fences rather than admits — but it does mean the fix does not reach
 * every affected user. Forcing `LC_ALL=C` on the probe would remove the caveat and is
 * the obvious follow-up; it is not done here because it changes every systemctl call
 * this module makes, not just this branch.
 */
function busUnreachable(stderr: string): boolean {
  const err = stderr.trim();
  return err.includes("Failed to connect to bus")
    || err.includes("Failed to connect to user scope bus")
    || err.includes("Failed to get D-Bus connection")
    || err.includes("DBUS_SESSION_BUS_ADDRESS")
    || err.includes("System has not been booted with systemd");
}

/**
 * Ownership from the unit file alone, for when the bus cannot answer (#2114).
 *
 * A unit file is proof of installation that does not require a running bus, and the homes
 * it names are what ownership is actually decided on. What the disk cannot tell us is
 * whether systemd has the unit LOADED, so this reports `registration: "absent"` — the
 * honest reading of "no running manager has it" — rather than inventing a live state.
 *
 * A foreign home therefore still blocks, which is the whole reason this consults the disk
 * instead of widening the exit code.
 */
function systemdUserUnitSearchPaths(home: string): string[] {
  // systemd's user search path is not one directory. Checking only the canonical one and
  // calling the rest absent is a fail-open: with the bus down a foreign unit in any other
  // search dir is invisible, and "no answer" would be read as "no owner".
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  const dirs = [
    xdgConfig ? join(xdgConfig, "systemd", "user") : join(home, ".config", "systemd", "user"),
    join(home, ".config", "systemd", "user"),
    xdgData ? join(xdgData, "systemd", "user") : join(home, ".local", "share", "systemd", "user"),
    join(home, ".local", "share", "systemd", "user"),
  ];
  return [...new Set(dirs)].map(dir => join(dir, `${TASK}.service`));
}

function inspectSystemdOffline(home: string): ServiceManagerInstallation {
  const candidates = systemdUserUnitSearchPaths(home);
  const found = candidates.filter(path => artifactPresence(path) === "present");
  if (candidates.some(path => artifactPresence(path) === "unreadable")) {
    return unknown("the session bus is unreachable and a systemd unit could not be read");
  }
  if (found.length === 0) return { kind: "absent" };
  if (found.length > 1) {
    return unknown("the session bus is unreachable and more than one systemd unit file claims this proxy");
  }
  const definitionPath = found[0]!;
  let body: string;
  try {
    body = readFileSync(definitionPath, "utf-8");
  } catch (error) {
    return unknown(`the session bus is unreachable and the systemd unit could not be read: ${String(error)}`);
  }
  const parsed = parseSystemdUnitHomes(body);
  if (parsed.kind === "invalid") return unknown("the systemd unit has unsupported or ambiguous environment assignments");
  return {
    kind: "present",
    claims: [{
      backend: "systemd",
      definitionPath,
      homes: parsed.homes,
      registration: "absent",
    }],
  };
}

/**
 * TN2083: /dev/console identifies only the foreground user; switched-out GUI
 * sessions survive. XNU's IOService::updateConsoleUsers publishes the complete
 * supplied array on the registry root, with UID separate from OnConsole:
 * https://github.com/apple-oss-distributions/xnu/blob/main/iokit/Kernel/IOService.cpp
 * https://github.com/apple-oss-distributions/xnu/blob/main/iokit/IOKit/IOKitKeysPrivate.h
 * Both commands inherit the runner's 2s bound. Missing or malformed evidence
 * cannot prove absence; do not cache session evidence across admissions.
 */
function launchdGuiSessionAbsent(run: ProbeRunner, uid: number): boolean {
  try {
    const registry = run("/usr/sbin/ioreg", ["-a", "-r", "-d", "1", "-n", "Root"]);
    if (registry.spawnFailed || registry.timedOut || registry.status !== 0 || !registry.stdout.trim()) return false;
    const converted = run("/usr/bin/plutil", ["-extract", "0.IOConsoleUsers", "json", "-o", "-", "-"], {
      input: registry.stdout,
    });
    if (converted.spawnFailed || converted.timedOut || converted.status !== 0) return false;
    const sessions: unknown = JSON.parse(converted.stdout);
    if (!Array.isArray(sessions)) return false;
    return sessions.every(session => {
      if (!session || typeof session !== "object" || Array.isArray(session)) return false;
      const sessionUid: unknown = session.kCGSSessionUserIDKey;
      return typeof sessionUid === "number" && Number.isInteger(sessionUid)
        && sessionUid >= 0 && sessionUid < 0xffff_ffff && sessionUid !== uid;
    });
  } catch {
    return false;
  }
}

function inspectLaunchd(deps: Required<Pick<ProbeDeps, "run" | "uid" | "home">>): ServiceManagerInstallation {
  const definitionPath = join(deps.home, "Library", "LaunchAgents", `${LABEL}.plist`);

  /*
   * BOTH domains, because they are independent and hold separate service sets.
   * Measured on macOS 27.0: the shipped agent answers 0 under `gui/<uid>` and
   * 113 under `user/<uid>`. Asking only one leaves the other free to hold a job
   * this probe would then call absent.
   */
  let registration: "present" | "absent" = "absent";
  let unreachableDomains = 0;
  for (const domain of [`gui/${deps.uid}`, `user/${deps.uid}`]) {
    const printed = deps.run("/bin/launchctl", ["print", `${domain}/${LABEL}`]);
    if (printed.spawnFailed || printed.timedOut) {
      return unknown(`launchctl could not be asked: ${printed.timedOut ? "timed out" : printed.stderr.trim()}`);
    }
    if (printed.status === 0) { registration = "present"; break; }
    if (printed.status === LAUNCHCTL_NO_SUCH_SERVICE) continue;
    if (printed.status === LAUNCHCTL_NO_SUCH_DOMAIN) { unreachableDomains += 1; continue; }
    /*
     * Unsupported action alone says nothing about loaded jobs. Qualify GUI
     * 125 only with independent evidence excluding this UID's GUI sessions;
     * the separate user-domain query and plist checks remain mandatory.
     */
    if (printed.status === LAUNCHCTL_DOMAIN_UNSUPPORTED_ACTION && domain.startsWith("gui/")) {
      if (!launchdGuiSessionAbsent(deps.run, deps.uid)) return unknown("GUI login session absence could not be established");
      unreachableDomains += 1;
      continue;
    }
    return unknown(`launchctl print exited ${String(printed.status)}: ${printed.stderr.trim()}`);
  }

  const definition = artifactPresence(definitionPath);
  if (definition === "absent") {
    // No file. A registration without one means launchd holds a definition whose
    // file is gone — real, and not something to resolve unattended.
    if (registration === "present") {
      return unknown("launchd has a job loaded but its plist is missing");
    }
    /*
     * Nothing staged, and every domain either answered service-scoped 113,
     * did not exist (112), or returned GUI 125 corroborated by independent
     * evidence of no GUI session for this UID. A user-domain 113 alone cannot
     * exclude a job in the GUI domain's separate service set.
     */
    void unreachableDomains;
    return { kind: "absent" };
  }

  let body: string;
  try {
    body = readFileSync(definitionPath, "utf-8");
  } catch (error) {
    // Present-but-unreadable cannot supply homes, and `present` without homes
    // would compare equal to nothing and read as agreement.
    return unknown(`the launchd plist exists but could not be read: ${String(error)}`);
  }

  return {
    kind: "present",
    claims: [{
      backend: "launchd",
      definitionPath,
      homes: {
        codexHome: plistEnvValue(body, "CODEX_HOME"),
        opencodexHome: plistEnvValue(body, "OPENCODEX_HOME"),
      },
      registration,
    }],
  };
}

export function systemdProperty(out: string, key: string): string | null {
  for (const line of out.split("\n")) {
    const match = line.match(new RegExp(`^${key}=(.*)$`));
    if (match) return match[1].trim();
  }
  return null;
}

function inspectSystemd(deps: Required<Pick<ProbeDeps, "run" | "home">>): ServiceManagerInstallation {
  const definitionPath = join(deps.home, ".config", "systemd", "user", `${TASK}.service`);

  /*
   * All four properties in one call. LoadState alone is not enough — it is
   * orthogonal to ActiveState — and neither says whether the LOADED bytes match
   * the file. NeedDaemonReload is that signal, and this repository already
   * documents it as the systemd analogue of launchd's stale plist.
   */
  const shown = deps.run("systemctl", [
    "--user", "show", TASK,
    "-p", "LoadState", "-p", "ActiveState", "-p", "FragmentPath", "-p", "NeedDaemonReload",
  ]);
  if (shown.spawnFailed) return { kind: "absent" };
  if (shown.timedOut) return unknown("systemctl could not be asked: timed out");
  if (shown.status !== 0) {
    // A missing unit still exits ZERO and says not-found; a non-zero status means
    // the question never reached the bus.
    //
    // That is evidence about the BUS, not evidence that a foreign service owns this home
    // (#2114). Calling it `unknown` fences native-main for the whole process, so a laptop
    // with no session bus answers every native request with a 503 until `ocx restart`.
    //
    // Widening on the exit code alone would fail open, because with the bus down systemctl
    // cannot see a foreign unit either. So ask the disk, which needs no bus, and fall back
    // to `unknown` for every other non-zero exit.
    if (busUnreachable(shown.stderr)) return inspectSystemdOffline(deps.home);
    return unknown(`systemctl show exited ${String(shown.status)}: ${shown.stderr.trim()}`);
  }

  const loadState = systemdProperty(shown.stdout, "LoadState");
  const activeState = systemdProperty(shown.stdout, "ActiveState");
  const fragmentPath = systemdProperty(shown.stdout, "FragmentPath");
  const needReload = systemdProperty(shown.stdout, "NeedDaemonReload");
  if (loadState === null || activeState === null || needReload === null) {
    return unknown("systemctl show did not report the properties it was asked for");
  }
  if (needReload === "yes") {
    return unknown("systemd has a stale definition loaded; it needs daemon-reload");
  }

  const registration: "present" | "absent" =
    loadState === "not-found" && activeState === "inactive" && !fragmentPath ? "absent" : "present";

  if (artifactPresence(definitionPath) === "absent") {
    return registration === "absent"
      ? { kind: "absent" }
      : unknown("systemd knows this unit but its file is missing");
  }

  let body: string;
  try {
    body = readFileSync(definitionPath, "utf-8");
  } catch (error) {
    return unknown(`the systemd unit exists but could not be read: ${String(error)}`);
  }
  const parsed = parseSystemdUnitHomes(body);
  if (parsed.kind === "invalid") return unknown("the systemd unit has unsupported or ambiguous environment assignments");
  return {
    kind: "present",
    claims: [{
      backend: "systemd",
      definitionPath,
      homes: parsed.homes,
      registration,
    }],
  };
}

/**
 * Windows: walk the scheduled-task definition chain and report the homes it names.
 *
 * The chain is not one file: the task XML names only the launcher, the launcher
 * (VBS) names only the batch wrapper, and the homes live in the wrapper's
 * `set "CODEX_HOME=..."` / `set "OPENCODEX_HOME=..."` lines. Parsing the XML
 * and stopping would find no homes and read that as agreement, so the walk goes
 * all the way to the wrapper.
 *
 * A `set` line is OMITTED by `buildWindowsServiceScript` when the value was
 * unset at install time (windowsBatchSet returns null for empty values), so a
 * missing home stays `null` — the same contract the launchd/systemd probes use —
 * and a definition that names no homes cannot be mistaken for agreement.
 *
 * Registration is answered by bounded `schtasks` queries so a definition staged
 * on disk but never registered is still visible (the interrupted-install case).
 * Every failure to ask is `unknown`, never absence.
 */
function windowsTaskName(): string {
  return "opencodex-proxy";
}

function windowsConfigDirPath(deps: { home: string; configDir?: string }): string {
  if (deps.configDir) return deps.configDir;
  return join(deps.home, ".opencodex");
}

/** Decode the XML entities emitted by the service-definition writers. */
function decodeXmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Pull the launcher path out of the task XML `<Arguments>` element. */
function windowsTaskArguments(xml: string): string | null {
  const match = /<Arguments[^>]*>\s*([^<]*?)\s*<\/Arguments>/i.exec(xml);
  return match ? decodeXmlEntities(match[1]!.trim()) : null;
}

/**
 * Pull the wrapper path out of a VBS `shell.Run` line.
 *
 * `buildWindowsLauncherVbs` escapes a `"` inside a VBS string literal by
 * doubling it, so a wrapper `C:\...\opencodex-service.cmd` is emitted as
 * `shell.Run """C:\...\opencodex-service.cmd""", 0, True`.
 */
function vbsWrappedCommand(body: string): string | null {
  const match = /\.Run\s+"""([^"]*)"""/.exec(body);
  if (match) {
    const unwrapped = match[1]!.trim();
    if (unwrapped.length > 0) return unwrapped;
  }
  const plain = /\.Run\s+"([^"]+)"/.exec(body);
  return plain ? plain[1]!.trim() : null;
}

/** Pull one `set "NAME=value"` out of a batch wrapper. */
function batchSetValue(body: string, name: string): string | null {
  const match = new RegExp(`^\\s*set\\s+"${name}=([^"]*)"\\s*$`, "im").exec(body);
  return match ? match[1]!.trim() : null;
}

/** Resolve generated batch env indirection before comparing homes. */
function decodeBatchPathValue(
  value: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const escapedPercent = "\u0000";
  const tokens: Record<string, string | undefined> = {
    USERPROFILE: env.USERPROFILE,
    APPDATA: env.APPDATA,
    LOCALAPPDATA: env.LOCALAPPDATA,
    SYSTEMROOT: env.SystemRoot,
  };
  return value
    .replace(/%%/g, escapedPercent)
    .replace(/%([A-Za-z][A-Za-z0-9_]*)%/g, (whole, name: string) => {
      const resolved = tokens[name.toUpperCase()];
      return resolved === undefined ? whole : resolved;
    })
    .replaceAll(escapedPercent, "%");
}

/** One generated quoted assignment, rejecting unquoted and duplicate forms. */
function generatedBatchSetValue(body: string, name: string): string | null {
  const assignments = body.split(/\r?\n/).filter(line => new RegExp(`^\\s*@?set\\s+"?${name}=`, "i").test(line));
  return assignments.length === 1 ? batchSetValue(assignments[0]!, name) : null;
}

/** Compare executable lines with the actual standalone generator's ordered script. */
function matchesGeneratedStandaloneControlFlow(body: string, port: number): boolean {
  const scriptLines = (script: string): string[] => {
    const lines = script.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines;
  };
  const lines = scriptLines(body);
  const expected = scriptLines(buildWindowsServiceScript({
    bun: "C:\\OpenCodex\\ocx.exe", bunRuntimeSource: "standalone", cli: null,
  }, port, []));
  // A Desktop-runtime wrapper installed from the package also names that package's runtime (#8938).
  const expectedFallback = scriptLines(buildWindowsServiceScript({
    bun: "C:\\OpenCodex\\ocx.exe", bunRuntimeSource: "standalone", cli: null,
    fallback: { bun: "C:\\opencodex\\bun.exe", cli: "C:\\opencodex\\src\\cli\\index.ts" },
  }, port, []));
  const tokenBlock = 'if exist "%OCX_API_TOKEN_FILE%" (';
  const boundary = lines.indexOf(tokenBlock);
  const expectedBoundary = expected.indexOf(tokenBlock);
  const fallbackBoundary = expectedFallback.indexOf(tokenBlock);
  if (boundary < 0 || expectedBoundary < 0 || fallbackBoundary < 0) return false;
  const allowed = [
    "OCX_SERVICE", WINDOWS_WRAPPER_PROTOCOL_ENV, BUN_RUNTIME_SOURCE_ENV,
    BUN_RUNTIME_PATH_ENV, "PATH", "CODEX_HOME", "CODEX_SQLITE_HOME",
    "OPENCODEX_HOME", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "OCX_API_TOKEN_FILE", "OCX_SERVICE_LOG", "OCX_BUN", "OCX_FALLBACK_BUN", "OCX_FALLBACK_CLI",
  ];
  const required = [
    "OCX_SERVICE", WINDOWS_WRAPPER_PROTOCOL_ENV, BUN_RUNTIME_SOURCE_ENV,
    BUN_RUNTIME_PATH_ENV, "OCX_API_TOKEN_FILE",
    "OCX_SERVICE_LOG", "OCX_BUN",
  ];
  let previous = -1;
  const seen = new Set<string>();
  for (const line of lines.slice(0, boundary)) {
    if (line === 'set "ERRORLEVEL="') continue;
    if (!line.startsWith('set "')) continue;
    const name = /^set "([A-Z_]+)=[^"\r\n]*"$/.exec(line)?.[1];
    const index = name ? allowed.indexOf(name) : -1;
    if (index <= previous || !name) return false;
    previous = index;
    seen.add(name);
  }
  if (required.some(name => !seen.has(name))) return false;
  const withoutPrefixSets = (scriptLines: string[], end: number): string[] =>
    scriptLines.filter((line, index) => index >= end || line === 'set "ERRORLEVEL="' || !line.startsWith('set "'));
  const actualFlow = withoutPrefixSets(lines, boundary);
  const generatedFlow = withoutPrefixSets(expected, expectedBoundary);
  const fallbackFlow = withoutPrefixSets(expectedFallback, fallbackBoundary);
  const hasFallback = seen.has("OCX_FALLBACK_BUN") || seen.has("OCX_FALLBACK_CLI");
  if (hasFallback) {
    // Both halves of the pair, and only the exact generated fallback flow (no legacy variants).
    return seen.has("OCX_FALLBACK_BUN") && seen.has("OCX_FALLBACK_CLI")
      && actualFlow.length === fallbackFlow.length && actualFlow.every((line, index) => line === fallbackFlow[index]);
  }
  // Read-only recognition of the exact previous generator output keeps installed
  // standalone services identifiable across the backup-log hardening update.
  // Never emit or execute this legacy variant; every other control line still matches.
  const legacyFlow = generatedFlow.flatMap(line => {
    if (line === "      goto backup_restored") return ['      set "OCX_RESTORED_BACKUP=%%B"', line];
    if (line === '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from transactional-update backup') {
      return ['>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from %OCX_RESTORED_BACKUP%'];
    }
    return [line];
  });
  // Also recognize the exact pre-placeholder version, not a partial size-gate
  // hybrid. Only remove these complete known blocks from trusted generator output.
  const beforePlaceholderGate = (flow: string[]): string[] | null => {
    const blocks = [
      ['set "OCX_BUN_BYTES="', 'for %%F in ("%OCX_BUN%") do set "OCX_BUN_BYTES=%%~zF"',
        'if not defined OCX_BUN_BYTES goto bun_not_ready', `if %OCX_BUN_BYTES% LSS ${REAL_BUN_MIN_BYTES} goto bun_not_ready`],
      [":bun_not_ready",
        '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] bundled Bun is not ready (%OCX_BUN_BYTES% bytes, npm placeholder or mid-install); waiting for its postinstall, retrying in 5s - if this persists, reinstall opencodex with bun scripts allowed',
        "ping -n 6 127.0.0.1 >nul", "goto loop"],
    ];
    let earlier = flow;
    for (const block of blocks) {
      const at = earlier.indexOf(block[0]!);
      if (at < 0 || !block.every((line, offset) => earlier[at + offset] === line)) return null;
      earlier = [...earlier.slice(0, at), ...earlier.slice(at + block.length)];
    }
    return earlier;
  };
  const recognized = [generatedFlow, legacyFlow];
  for (const flow of [...recognized]) {
    const earlier = beforePlaceholderGate(flow);
    if (earlier) recognized.push(earlier);
  }
  return recognized.some(expectedFlow => actualFlow.length === expectedFlow.length
    && actualFlow.every((line, index) => line === expectedFlow[index]));
}

/** Validate the generated launch shape before interpreting omitted optional homes. */
function wrapperLaunchShape(body: string): "source" | { standaloneBun: string } | null {
  if (!/^:loop\s*$/im.test(body)) return null;
  const launchLines = body.split(/\r?\n/).filter(line => /^\s*"%OCX_BUN%"/i.test(line));
  if (launchLines.length !== 1) return null;
  const launch = launchLines[0]!.trim();
  const sourceLaunch = /^"%OCX_BUN%" "%OCX_CLI%" start --port ([0-9]{1,5}) >>"%OCX_SERVICE_LOG%" 2>&1$/i;
  const standaloneLaunch = /^"%OCX_BUN%" start --port ([0-9]{1,5}) >>"%OCX_SERVICE_LOG%" 2>&1$/i;
  const bun = generatedBatchSetValue(body, "OCX_BUN");
  if (!bun) return null;
  const cliAssignments = body.split(/\r?\n/).filter(line => /^\s*@?set\s+"?OCX_CLI=/i.test(line));
  if (cliAssignments.length > 0) {
    const port = sourceLaunch.exec(launch)?.[1];
    return cliAssignments.length === 1 && Boolean(generatedBatchSetValue(body, "OCX_CLI"))
      && Boolean(port) && Number(port) >= 1 && Number(port) <= 65535
      ? "source" : null;
  }
  const port = standaloneLaunch.exec(launch)?.[1];
  if (!port || Number(port) < 1 || Number(port) > 65535 || !/^@echo off\s*$/im.test(body)
    || !/^setlocal EnableExtensions DisableDelayedExpansion\s*$/im.test(body)
    || !new RegExp(`^if "%ERRORLEVEL%"=="${WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE}" goto stopped\\s*$`, "im").test(body)
    || !/^:stopped\s*$/im.test(body)) return null;
  if (!matchesGeneratedStandaloneControlFlow(body, Number(port))) return null;
  // The markers are read from the prefix the generator emits them in. Everything after the token
  // block was just matched line for line against the generator, including the Desktop-runtime
  // fallback's own provenance pair inside its setlocal subroutine (#8938).
  const prefix = body.slice(0, body.indexOf('if exist "%OCX_API_TOKEN_FILE%" ('));
  for (const [name, value] of [
    ["OCX_SERVICE", "1"],
    [WINDOWS_WRAPPER_PROTOCOL_ENV, "1"],
    [BUN_RUNTIME_SOURCE_ENV, "standalone"],
  ]) {
    if (generatedBatchSetValue(prefix, name) !== value) return null;
  }
  const runtimePath = generatedBatchSetValue(prefix, BUN_RUNTIME_PATH_ENV);
  if (!bun || !runtimePath || normalizeWindowsPath(decodeBatchPathValue(bun)) !== normalizeWindowsPath(decodeBatchPathValue(runtimePath))) return null;
  for (const name of ["CODEX_HOME", "OPENCODEX_HOME"]) {
    const assignments = body.split(/\r?\n/).filter(line => new RegExp(`^\\s*@?set\\s+"?${name}=`, "i").test(line));
    if (assignments.length > 0 && generatedBatchSetValue(body, name) === null) return null;
  }
  return { standaloneBun: decodeBatchPathValue(bun) };
}

function normalizeWindowsPath(value: string): string {
  return win32Path.normalize(value.replace(/\//g, "\\")).replace(/[\\]+$/, "").toLowerCase();
}

/** True only when a definition-provided path remains inside the effective OPENCODEX_HOME. */
function windowsPathInsideConfigDir(candidate: string, configDir: string): boolean {
  const root = normalizeWindowsPath(configDir);
  const path = normalizeWindowsPath(candidate);
  const relative = win32Path.relative(root, path);
  return relative === "" || (relative !== ".." && !relative.startsWith("..\\") && !win32Path.isAbsolute(relative));
}

/** Parse the first CSV field emitted by schtasks `/fo CSV`. */
function csvFirstField(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('"')) return (trimmed.split(",", 1)[0] ?? "").trim();
  let value = "";
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch !== '"') {
      value += ch;
      continue;
    }
    if (trimmed[i + 1] === '"') {
      value += '"';
      i += 1;
      continue;
    }
    break;
  }
  return value;
}

function windowsTaskListContains(body: string, taskName: string): boolean {
  const target = taskName.toLowerCase();
  return body.split(/\r?\n/).some(line => {
    const field = csvFirstField(line).replace(/\//g, "\\").replace(/^\\+/, "");
    return field.toLowerCase() === target;
  });
}

/**
 * The English message: a fast path on an English host, and nothing more.
 *
 * It cannot match a localized host — on zh-CN schtasks answers with the CP936
 * bytes of `错误: 系统找不到指定的文件。` — which is why absence there has to be
 * settled by the locale-neutral listing below (#2914). Adding more translated
 * substrings would only cover the languages someone thought of, and each one is
 * a chance to read a DIFFERENT refusal as absence.
 *
 * Deriving the host's own not-found wording from a control query looks like the
 * general fix and is not: schtasks exits 1 for both "not found" and "access
 * denied", so a locked-down host answers the control and the real query
 * identically, and comparing them yields a false `absent` — the one direction
 * that lets an unattended write proceed into a home another process owns.
 * `tests/codex-integration/codex-service-manager-probe.test.ts` covers exactly that host.
 */
const SCHTASKS_TASK_NOT_FOUND_EN = /cannot find the file specified/i;

/**
 * Registration state of the scheduled task.
 *
 * The `/xml` query gives the authoritative registered definition. A nonzero
 * result is locale-dependent. English's task-not-found message is decisive; all
 * other nonzero responses use a bounded full listing as the locale-neutral
 * fallback, and only a successful list without our task proves absence.
 */
function probeWindowsTaskRegistration(
  deps: Required<Pick<ProbeDeps, "runRaw">>
    & Pick<ProbeDeps, "windowsLocale" | "windowsTaskListingCache">,
): {
  registered: "present" | "absent" | "unknown";
  registeredXml: string;
} {
  let schtasks: string;
  try {
    schtasks = resolveTrustedWindowsSchtasksExe();
  } catch {
    return { registered: "unknown", registeredXml: "" };
  }

  const queried = deps.runRaw(schtasks, ["/query", "/tn", windowsTaskName(), "/xml"]);
  if (queried.spawnFailed || queried.timedOut) return { registered: "unknown", registeredXml: "" };
  if (queried.status === 0) {
    const registeredXml = decodeWindowsTextBytes(queried.stdout, { locale: deps.windowsLocale })
      || decodeWindowsTextBytes(queried.stderr, { locale: deps.windowsLocale });
    return registeredXml
      ? { registered: "present", registeredXml }
      : { registered: "unknown", registeredXml: "" };
  }

  const queryText = `${decodeWindowsTextBytes(queried.stdout, { locale: deps.windowsLocale })}\n${decodeWindowsTextBytes(queried.stderr, { locale: deps.windowsLocale })}`;
  if (queried.status !== null && SCHTASKS_TASK_NOT_FOUND_EN.test(queryText)) {
    return { registered: "absent", registeredXml: "" };
  }

  const runListing = () => deps.runRaw(
    schtasks,
    ["/query", "/fo", "CSV", "/nh"],
    { timeoutMs: SERVICE_PROBE_LISTING_TIMEOUT_MS },
  );
  const listed = deps.windowsTaskListingCache
    ? deps.windowsTaskListingCache.getOrRun(queried, runListing)
    : runListing();
  if (listed.spawnFailed || listed.timedOut || listed.status !== 0) {
    return { registered: "unknown", registeredXml: "" };
  }
  const listing = decodeWindowsTextBytes(listed.stdout, { locale: deps.windowsLocale })
    || decodeWindowsTextBytes(listed.stderr, { locale: deps.windowsLocale });
  return windowsTaskListContains(listing, windowsTaskName())
    ? { registered: "unknown", registeredXml: "" }
    : { registered: "absent", registeredXml: "" };
}

type WinswRegistration = "present" | "absent" | "unknown";

/** Query WinSW registration through trusted System32 sc.exe; never execute the user-writable WinSW binary. */
function probeWinswRegistration(
  deps: Required<Pick<ProbeDeps, "runRaw">> & Pick<ProbeDeps, "winswStatus">,
): WinswRegistration {
  if (deps.winswStatus) {
    const injected = deps.winswStatus();
    if (injected === "started" || injected === "stopped") return "present";
    if (injected === "nonexistent") return "absent";
    return "unknown";
  }

  let sc: string;
  try {
    sc = join(resolveTrustedWindowsSystemDirectory(), "sc.exe");
    if (artifactPresence(sc) !== "present") return "unknown";
  } catch {
    return "unknown";
  }

  const queried = deps.runRaw(sc, ["query", WINSW_SERVICE_ID]);
  if (queried.spawnFailed || queried.timedOut) return "unknown";
  if (queried.status === 0) return "present";

  // ERROR_SERVICE_DOES_NOT_EXIST (1060) is locale-invariant. Search raw byte
  // text so localized OEM output cannot affect the numeric classification.
  const text = `${queried.stdout.toString("latin1")}\n${queried.stderr.toString("latin1")}`;
  return /\b1060\b/.test(text) ? "absent" : "unknown";
}

/**
 * The `BINARY_PATH_NAME` value from `sc.exe qc` output, or null when the line is missing.
 * `sc qc` field names are not localized; the value may be quoted and carry arguments.
 */
export function parseScQcBinaryPathName(output: string): string | null {
  const match = /^[ \t]*BINARY_PATH_NAME[ \t]*:[ \t]*([^\r\n]*)$/m.exec(output);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

function normalizeWindowsExecutablePath(path: string): string {
  const stripped = path.startsWith("\\\\?\\") ? path.slice(4) : path;
  return win32Path.normalize(stripped).toLowerCase();
}

/**
 * Whether an SCM `BINARY_PATH_NAME` launches exactly `exePath`. A quoted value names the
 * text between its quotes; an unquoted value names the text through the first `.exe`
 * followed by whitespace or the end. Comparison is Windows path-normalized and case-insensitive.
 */
export function scBinaryPathNamesExecutable(binaryPathName: string, exePath: string): boolean {
  const value = binaryPathName.trim();
  let executable: string | null;
  if (value.startsWith("\"")) {
    const end = value.indexOf("\"", 1);
    executable = end > 1 ? value.slice(1, end) : null;
  } else {
    executable = /^(.*?\.exe)(?=\s|$)/i.exec(value)?.[1] ?? null;
  }
  if (!executable || !exePath.trim()) return false;
  return normalizeWindowsExecutablePath(executable) === normalizeWindowsExecutablePath(exePath.trim());
}

/**
 * The registered WinSW service's `BINARY_PATH_NAME` through trusted System32 `sc.exe qc`,
 * bounded like every other probe query. Null on any failure; the WinSW executable is never run.
 */
export function queryWinswBinaryPathName(
  deps: Pick<ProbeDeps, "runRaw" | "windowsLocale"> = {},
): string | null {
  let sc: string;
  try {
    sc = join(resolveTrustedWindowsSystemDirectory(), "sc.exe");
    if (artifactPresence(sc) !== "present") return null;
  } catch {
    return null;
  }
  const runRaw = deps.runRaw ?? defaultRawProbeRunner;
  const queried = runRaw(sc, ["qc", WINSW_SERVICE_ID]);
  if (queried.spawnFailed || queried.timedOut || queried.status !== 0) return null;
  return parseScQcBinaryPathName(decodeWindowsTextBytes(queried.stdout, { locale: deps.windowsLocale }));
}

function inspectWindows(
  deps: Required<Pick<ProbeDeps, "runRaw" | "home">>
    & Pick<ProbeDeps, "configDir" | "winswStatus" | "windowsLocale" | "windowsTaskListingCache" | "statePaths">,
): ServiceManagerInstallation {
  const configDir = windowsConfigDirPath(deps);
  const taskXmlPath = join(configDir, "opencodex-service-task.xml");
  const task = artifactPresence(taskXmlPath);
  const winsw = walkWinswChain(deps);
  const winswInstalled = winsw.kind === "present" && winsw.claims[0].registration === "present";
  const winswStaged = winsw.kind === "present" && winsw.claims[0].registration === "absent";

  let xml = "";
  if (task !== "absent") {
    try {
      xml = decodeWindowsTextBytes(readFileSync(taskXmlPath), { locale: deps.windowsLocale });
    } catch (error) {
      return unknown(`the scheduled-task XML exists but could not be read: ${String(error)}`);
    }
  }

  const registration = probeWindowsTaskRegistration(deps);
  if (registration.registered === "unknown") {
    return unknown("Task Scheduler could not be asked whether opencodex-proxy is registered");
  }
  const schedulerRegistered = registration.registered === "present";

  // Two live registrations are a conflict even if the staging copy of the task
  // XML disappeared. The authoritative `/query /xml` definition is sufficient
  // to walk the scheduler chain without inventing homes.
  if (winswInstalled && schedulerRegistered) {
    if (!registration.registeredXml.trim()) {
      return unknown("Task Scheduler is registered but its definition XML could not be read");
    }
    const registeredWalk = walkWindowsChain(deps, registration.registeredXml, taskXmlPath);
    if (registeredWalk.kind !== "present") return registeredWalk;
    return {
      kind: "conflict",
      claims: [
        winsw.claims[0],
        { ...registeredWalk.claims[0], registration: "present" },
      ],
    };
  }

  if (winswInstalled) {
    // A staged scheduler definition beside a registered WinSW service is an
    // interrupted backend switch, not proof that WinSW alone owns the machine.
    if (task !== "absent") {
      return unknown("a scheduled-task definition is staged while the native WinSW service is registered");
    }
    return winsw;
  }

  if (winsw.kind === "unknown") return winsw;

  // Staged-but-unregistered WinSW remains evidence. If Scheduler is also live
  // or staged, neither half-finished backend switch can be chosen unattended.
  if (winswStaged && (schedulerRegistered || task !== "absent")) {
    return unknown("native WinSW and Task Scheduler definitions overlap during an incomplete backend switch");
  }
  if (winswStaged && task === "absent" && registration.registered === "absent") {
    return winsw;
  }

  if (task === "absent") {
    if (!schedulerRegistered) return { kind: "absent" };
    if (!registration.registeredXml.trim()) {
      return unknown("Task Scheduler is registered but its definition XML could not be read");
    }
    const launcherArg = windowsTaskArguments(registration.registeredXml);
    if (!launcherArg) {
      return unknown("Task Scheduler holds opencodex-proxy but its task XML is missing");
    }
    const launcherPath = /"([^"]+)"/.exec(launcherArg)?.[1];
    if (!launcherPath) {
      return unknown("Task Scheduler holds opencodex-proxy but its task XML is missing");
    }
    return windowsPathInsideConfigDir(launcherPath, configDir)
      ? unknown("Task Scheduler holds opencodex-proxy but its task XML is missing")
      : { kind: "absent" };
  }

  const staged = walkWindowsChain(deps, xml, taskXmlPath);
  if (staged.kind !== "present") return staged;
  const stagedClaim = staged.claims[0];

  if (schedulerRegistered) {
    if (!registration.registeredXml.trim()) {
      return unknown("Task Scheduler is registered but its definition XML could not be read");
    }
    const registeredWalk = walkWindowsChain(deps, registration.registeredXml, taskXmlPath);
    if (registeredWalk.kind !== "present") return registeredWalk;
    const registeredClaim = registeredWalk.claims[0];
    const registeredLauncher = /"([^"]+)"/.exec(windowsTaskArguments(registration.registeredXml) ?? "")?.[1];
    if (!registeredLauncher || !windowsTaskActionMatches(registration.registeredXml, registeredLauncher)) {
      return unknown("the registered scheduled-task action does not match the generated launcher action");
    }
    if (!homesEqual(registeredClaim.homes, stagedClaim.homes)) {
      return unknown("the registered scheduled task names different homes than the staged task definition");
    }
  }

  return {
    kind: "present",
    claims: [{
      ...stagedClaim,
      registration: schedulerRegistered ? "present" : "absent",
    }],
  };
}

/** Compare two home pairs with Windows path normalization (case, slashes, trailing separators). */
function homesEqual(
  a: { codexHome: string | null; opencodexHome: string | null },
  b: { codexHome: string | null; opencodexHome: string | null },
): boolean {
  const norm = (v: string | null): string | null => {
    if (v === null) return null;
    return v.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  };
  return norm(a.codexHome) === norm(b.codexHome) && norm(a.opencodexHome) === norm(b.opencodexHome);
}

/**
 * Walk one scheduled-task definition (staged or registered XML) down to the
 * generated batch wrapper and extract the homes it names. Definition-provided
 * paths are followed only inside the effective OPENCODEX_HOME, preventing a
 * foreign task from turning this ownership probe into an arbitrary local/UNC
 * file read while preserving interrupted-reinstall diagnostics within the
 * generated service-asset directory.
 */
function walkWindowsChain(
  deps: Required<Pick<ProbeDeps, "home">> & Pick<ProbeDeps, "configDir" | "windowsLocale" | "statePaths">,
  xml: string,
  definitionPath: string,
): ServiceManagerInstallation {
  const configDir = windowsConfigDirPath(deps);

  const launcherArg = windowsTaskArguments(xml);
  if (!launcherArg) {
    return unknown("the scheduled-task XML names no launcher to run");
  }
  const launcherPath = /"([^"]+)"/.exec(launcherArg)?.[1];
  if (!launcherPath) {
    return unknown("the scheduled-task XML launcher argument is not a quoted path");
  }
  if (!windowsPathInsideConfigDir(launcherPath, configDir)) {
    return unknown(`the scheduled-task XML names ${launcherPath}, outside the expected launcher directory ${configDir}`);
  }

  const launcher = artifactPresence(launcherPath);
  if (launcher === "absent") {
    return unknown(`the scheduled-task launcher is missing: ${launcherPath}`);
  }
  let launcherBody: string;
  try {
    launcherBody = decodeWindowsTextBytes(readFileSync(launcherPath), { locale: deps.windowsLocale });
  } catch (error) {
    return unknown(`the scheduled-task launcher could not be read: ${String(error)}`);
  }

  const wrapperPath = /\.js$/i.test(launcherPath) ? jscriptWrappedCommand(launcherBody) : vbsWrappedCommand(launcherBody);
  if (!wrapperPath) {
    return unknown(`the launcher ${launcherPath} names no wrapper to run`);
  }
  if (!windowsPathInsideConfigDir(wrapperPath, configDir)) {
    return unknown(`the scheduled-task launcher names ${wrapperPath}, outside the expected wrapper directory ${configDir}`);
  }

  const wrapper = artifactPresence(wrapperPath);
  if (wrapper === "absent") {
    return unknown(`the launcher wrapper is missing: ${wrapperPath}`);
  }
  let wrapperBody: string;
  try {
    wrapperBody = decodeWindowsTextBytes(readFileSync(wrapperPath), { locale: deps.windowsLocale });
  } catch (error) {
    return unknown(`the launcher wrapper could not be read: ${String(error)}`);
  }

  const launchShape = wrapperLaunchShape(wrapperBody);
  if (launchShape === null) {
    return unknown(`the launcher wrapper does not look like a generated opencodex service wrapper: ${wrapperPath}`);
  }
  if (typeof launchShape !== "string") {
    const executable = launchShape.standaloneBun;
    const evidence = inspectServiceStateEvidence(deps.statePaths ?? serviceStatePathsForOpenCodexHome(configDir));
    const valid = evidence.filter(e => e.kind === "valid");
    if (!win32Path.isAbsolute(executable) || win32Path.extname(executable).toLowerCase() !== ".exe"
      || valid.length === 0 || evidence.some(e => e.kind === "invalid" || e.kind === "unreadable")
      || valid.some(e => e.state.version !== 2 || e.state.backend !== "scheduler" || e.state.cliPath !== null
        || !e.state.bunPath || normalizeWindowsPath(e.state.bunPath) !== normalizeWindowsPath(executable))) {
      return unknown("the standalone service wrapper executable is not bound to recorded scheduler install state");
    }
  }

  const rawCodexHome = batchSetValue(wrapperBody, "CODEX_HOME");
  const rawOpencodexHome = batchSetValue(wrapperBody, "OPENCODEX_HOME");

  return {
    kind: "present",
    claims: [{
      backend: "scheduler",
      definitionPath,
      homes: {
        codexHome: rawCodexHome === null ? null : decodeBatchPathValue(rawCodexHome),
        opencodexHome: rawOpencodexHome === null ? null : decodeBatchPathValue(rawOpencodexHome),
      },
      registration: "absent",
    }],
  };
}

/**
 * Walk the WinSW native-backend definition. SCM registration is queried via a
 * trusted, bounded `sc.exe query`; the WinSW executable itself is never run by
 * this read-only ownership probe.
 */
function walkWinswChain(
  deps: Required<Pick<ProbeDeps, "runRaw" | "home">>
    & Pick<ProbeDeps, "configDir" | "winswStatus" | "windowsLocale">,
): ServiceManagerInstallation {
  const configDir = windowsConfigDirPath(deps);
  const exePath = join(configDir, "winsw", `${WINSW_SERVICE_ID}.exe`);
  const xmlPath = join(configDir, "winsw", `${WINSW_SERVICE_ID}.xml`);
  const xml = artifactPresence(xmlPath);
  const exe = artifactPresence(exePath);
  const registration = probeWinswRegistration(deps);

  if (xml === "absent" && exe === "absent" && registration === "absent") return { kind: "absent" };
  // A query we could not ask is a question about a service that cannot exist: WinSW is an
  // optional backend, and with neither its XML nor its exe on disk there is nothing for a
  // registration to belong to. Fencing here on an `sc.exe` timeout is one of the two
  // triggers behind #2108, where a scheduler-only install answers 503 until `ocx restart`.
  //
  // The disk outranks the unaskable query only when BOTH assets are gone. Either one
  // present means a real install may be there and the old `unknown` still holds.
  if (registration === "unknown" && xml === "absent" && exe === "absent") {
    return { kind: "absent" };
  }
  if (registration === "unknown") {
    return unknown("the native WinSW service registration could not be verified");
  }
  if (xml === "absent" || exe === "absent") {
    return unknown("the native WinSW service registration could not be verified");
  }

  let body: string;
  try {
    body = decodeWindowsTextBytes(readFileSync(xmlPath), { locale: deps.windowsLocale });
  } catch (error) {
    return unknown(`the WinSW XML could not be read: ${String(error)}`);
  }
  if (!winswXmlLooksGenerated(body)) {
    return unknown(`the WinSW XML does not look like a generated opencodex service definition: ${xmlPath}`);
  }

  const envValue = (name: string): string | null => {
    const tag = new RegExp(`<env\\b[^>]*\\bname=["']${name}["'][^>]*>`, "i").exec(body);
    if (!tag) return null;
    const value = /value=(["'])(.*?)\1/i.exec(tag[0]);
    return value ? decodeXmlEntities(value[2]!) : null;
  };

  return {
    kind: "present",
    claims: [{
      backend: "winsw",
      definitionPath: exePath,
      homes: {
        codexHome: envValue("CODEX_HOME"),
        opencodexHome: envValue("OPENCODEX_HOME"),
      },
      registration,
    }],
  };
}

/** The generated WinSW XML embeds the SCM id and a `start --port` invocation. */
function winswXmlLooksGenerated(body: string): boolean {
  return /<id>\s*opencodex-proxy-native\s*<\/id>/i.test(body)
    && /<arguments>.*?start\s+--port\b/i.test(body);
}

export function inspectServiceManagerInstallation(deps: ProbeDeps = {}): ServiceManagerInstallation {
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultProbeRunner;
  const runRaw = deps.runRaw ?? defaultRawProbeRunner;
  const home = deps.home ?? homedir();
  if (platform === "darwin") return inspectLaunchd({ run, uid: deps.uid ?? process.getuid?.() ?? 0, home });
  if (platform === "linux") return inspectSystemd({ run, home });
  if (platform === "win32") {
    return inspectWindows({
      runRaw,
      home,
      configDir: deps.configDir,
      winswStatus: deps.winswStatus,
      windowsLocale: deps.windowsLocale,
      windowsTaskListingCache: deps.windowsTaskListingCache,
      statePaths: deps.statePaths,
    });
  }
  return unknown(`no service manager probe for platform ${platform}`);
}
