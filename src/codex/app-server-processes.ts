/**
 * Detect / optionally terminate long-lived Codex app-server processes that keep an
 * in-memory model catalog after `ocx sync` rewrites on-disk files (#476).
 *
 * Matching is intentionally narrow: require `app-server` as the Codex subcommand
 * (not merely as a substring in some later argument) or `codex-code-mode-host`.
 * Never match broad `*codex*` patterns that hit unrelated tools such as
 * `hermes-codex-bridge-mcp`.
 */
import { execFile, execFileSync, type ExecFileException } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isBunExecutableBasename } from "../lib/bun-executable-name";
import { quotePowerShell } from "../lib/powershell-quote.mjs";
import { isProcessAlive, waitForExit } from "../lib/process-control";
import {
  resolveTrustedWindowsPowerShellExe,
  resolveTrustedWindowsTaskkillExe,
} from "../lib/windows-elevation";
import { readCodexCatalogPath } from "./paths";

export const STALE_CODEX_APP_SERVER_HINT =
  "If Codex still shows an older model list, run `ocx sync --restart-codex`: it restarts the long-lived app-server "
  + "processes and fully restarts the Codex desktop app, whose model picker is what actually holds the stale list.";

/** Attach the shared dashboard hint only after a catalog or models_cache write. */
export function attachStaleAppServerHint<T extends {
  catalogWritten: boolean;
  cacheSynced: boolean;
}>(result: T): T & { staleAppServerHint?: string } {
  if (result.catalogWritten || result.cacheSynced) {
    return { ...result, staleAppServerHint: STALE_CODEX_APP_SERVER_HINT };
  }
  return { ...result };
}
/**
 * Rust-style target-triple body on official platform-baked Codex binaries
 * (e.g. `x86_64-unknown-linux-musl`, `aarch64-apple-darwin`,
 * `x86_64-pc-windows-msvc`). Requires arch-vendor-os with an optional env
 * segment. The browser host and sandbox service also have three words, but neither runs the CLI.
 */
const CODEX_TARGET_TRIPLE_BODY = "(?!(?:chrome-native-host|windows-sandbox-service)\\.exe\\b)[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?";

/**
 * Narrow Win32_Process CommandLine pre-filter (JS + .NET compatible).
 * Allows an optional closing quote after the executable basename so paths like
 * `"C:\Program Files\...\codex.exe" app-server` still reach GetOwner.
 * Also admits official target-triple basenames such as
 * `codex-x86_64-pc-windows-msvc.exe`.
 *
 * The optional `.opencodex-real` sits where `backupPathFor` actually puts it — after
 * the stem and BEFORE the extension — and deliberately not before the triple. Written
 * the other way it admits `codex.opencodex-real-x86_64-pc-windows-msvc.exe`, a name
 * nothing produces, and pays GetOwner for it.
 */
export const WINDOWS_CODEX_BASENAME_CANDIDATE_RE = new RegExp(
  `(^|[/\\\\\\s'"=])codex(-${CODEX_TARGET_TRIPLE_BODY})?([.]opencodex-real)?([.]exe|[.]cmd|[.]ps1)?['"]?(\\s|$)`,
  "i",
);

export const WINDOWS_CODEX_CODE_MODE_HOST_CANDIDATE_RE = /codex-code-mode-host/i;

/** Basename of an official Codex release binary (plain or target-triple). */
const CODEX_TARGET_TRIPLE_BASENAME_RE = new RegExp(
  `^codex-${CODEX_TARGET_TRIPLE_BODY}(?:\\.exe|\\.cmd)?$`,
);

/**
 * Launcher basenames a Codex app-server can be started through, including the
 * `.opencodex-real` backups the autostart shim creates.
 *
 * When the shim installs, `backupPathFor` (`src/codex/shim.ts`) renames the original
 * launcher by inserting `.opencodex-real` before its extension, so a shimmed host runs
 * `~/.local/bin/codex.opencodex-real app-server`. Reported by a contributor (#2884) with
 * `ps` output from an affected host: `--restart-codex` matched nothing and left
 * app-servers alive holding stale in-memory catalogs.
 *
 * An EXACT set, kept separate from the target-triple pattern above rather than folded
 * into it by stripping the suffix first. That shortcut is unsafe: normalising
 * `codex-report-generator-worker.opencodex-real` yields a syntactically valid triple
 * and would make an unrelated process a kill target. A triple binary cannot be a shim
 * target anyway — Unix discovery accepts only a PATH entry named `codex`, and Windows
 * refuses a real `codex.exe` outright — so the combination is unreachable, not merely
 * unlisted.
 *
 * `.ps1` and `.cmd` are here because `findWindowsCodexTargets` shims both, and the
 * extensionless form because Unix discovery and the Git-Bash launcher use it. There is
 * deliberately no `.opencodex-real.exe`: Windows installation REFUSES to rename a native
 * `codex.exe`, so that backup cannot exist. Matching it looked like free breadth until a
 * review round put it plainly — this set decides what receives SIGTERM, and a name no
 * installation can produce only widens what a coincidence can hit.
 */
const CODEX_LAUNCHER_BASENAMES = new Set([
  "codex", "codex.exe", "codex.cmd",
  "codex.opencodex-real",
  "codex.opencodex-real.cmd",
  "codex.opencodex-real.ps1",
]);

/** True when a Windows CommandLine is worth paying GetOwner for (current-user scoped later). */
export function isWindowsCodexCandidateCommandLine(commandLine: string): boolean {
  return WINDOWS_CODEX_BASENAME_CANDIDATE_RE.test(commandLine)
    || WINDOWS_CODEX_CODE_MODE_HOST_CANDIDATE_RE.test(commandLine);
}

/** Embed a regex source in a PowerShell single-quoted -match operand. */
function powerShellSingleQuotedIgnoreCaseMatch(patternSource: string): string {
  return quotePowerShell("(?i)" + patternSource);
}

export interface CodexAppServerProcess {
  executable?: string;
  pid: number;
  commandLine: string;
}

export interface ProcessSnapshot {
  pid: number;
  commandLine: string;
  executable?: string;
  uid?: number;
  owner?: string;
  startedAtMs?: number;
}

export interface CodexAppServerProcessIo {
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
  listSnapshots?: () => ProcessSnapshot[];
  isAlive?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Windows termination seam: drives the taskkill branch without a real exec. */
  execFile?: (file: string, args: readonly string[]) => void;
  /**
   * Signal seam for the Unix branch and the taskkill fallback. Without it,
   * injecting `kill` bypasses defaultKillCodexAppServer entirely, so the
   * fallback could never be observed.
   */
  processKill?: (pid: number, signal: NodeJS.Signals) => void;
  waitExit?: (pid: number, timeoutMs: number) => boolean;
  now?: () => number;
  readStartMs?: (pid: number) => number | null;
  /** Async process-list seam used by the request-path Windows collector. */
  listSnapshotsAsync?: () => Promise<ProcessSnapshot[]>;
  /** Async batch start-time seam used by the request-path Windows collector. */
  readStartMsBatchAsync?: (pids: readonly number[]) => Promise<Map<number, number | null>>;
  catalogMtimeMs?: () => number | null;
}

function execFileTextAsync(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], {
      encoding: "utf-8",
      timeout: timeoutMs,
      windowsHide: true,
    }, (error: ExecFileException | null, stdout: string) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/** Split a process command line into argv-like tokens (handles simple quotes). */
export function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function tokenBasename(token: string): string {
  return token.toLowerCase().replace(/\\/g, "/").split("/").pop() ?? "";
}

function isCodexExecutableToken(token: string): boolean {
  const base = tokenBasename(token);
  return CODEX_LAUNCHER_BASENAMES.has(base)
    || CODEX_TARGET_TRIPLE_BASENAME_RE.test(base);
}

function isCodeModeHostToken(token: string): boolean {
  const base = tokenBasename(token);
  return base === "codex-code-mode-host" || base === "codex-code-mode-host.exe";
}

function isInterpreterToken(token: string): boolean {
  const base = tokenBasename(token);
  return base === "node" || base === "node.exe"
    || isBunExecutableBasename(base)
    || base === "deno" || base === "deno.exe";
}

/**
 * Codex global options that take a following value when written without `=`.
 * Keep this list explicit so unknown flags stay boolean (narrow matching).
 */
const CODEX_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "--enable",
  "--disable",
  "--config",
  "-c",
  "--profile",
  "-p",
  "--model",
  "-m",
  "--sandbox",
  "-s",
  "--ask-for-approval",
  "-a",
  "--local-provider",
  "--add-dir",
  "--cd",
  "-C",
  "--color",
  "--image",
  "-i",
  "--output-schema",
  "--output-last-message",
  "-o",
]);

/** Parse a CLI option token into its flag name and whether a value is inline (`--opt=value`). */
function splitCliOptionToken(token: string): { name: string; hasInlineValue: boolean } | null {
  if (!token.startsWith("-") || token === "-" || token === "--") return null;
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    if (eq >= 0) return { name: token.slice(0, eq).toLowerCase(), hasInlineValue: true };
    return { name: token.toLowerCase(), hasInlineValue: false };
  }
  // Preserve short-option case: `-c` (config) vs `-C` (cd).
  const eq = token.indexOf("=");
  if (eq >= 0) return { name: token.slice(0, eq), hasInlineValue: true };
  return { name: token, hasInlineValue: false };
}

/** Advance past one argv token, consuming a value for known Codex global options. */
function advancePastCodexGlobalOption(tokens: readonly string[], index: number): number {
  const option = splitCliOptionToken(tokens[index]!);
  if (!option) return index + 1;
  let next = index + 1;
  if (
    !option.hasInlineValue
    && CODEX_GLOBAL_OPTIONS_WITH_VALUE.has(option.name)
    && next < tokens.length
    && !tokens[next]!.startsWith("-")
  ) {
    next += 1; // skip the option value
  }
  return next;
}

/** True when code-mode-host is the process executable or interpreter entrypoint, not a later arg. */
function isCodeModeHostProcess(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  if (isCodeModeHostToken(tokens[0]!)) return true;
  return isInterpreterToken(tokens[0]!) && tokens.length > 1 && isCodeModeHostToken(tokens[1]!);
}

/** Stable identity for PID reuse checks: pid + normalized command line. */
export function codexAppServerProcessIdentity(proc: Pick<CodexAppServerProcess, "pid" | "commandLine">): string {
  return `${proc.pid}\0${proc.commandLine.trim().replace(/\s+/g, " ")}`;
}

/** True when the command line is a Codex app-server (or code-mode host) worth restarting. */
export function isCodexAppServerCommandLine(commandLine: string, executable?: string): boolean {
  const trimmed = commandLine.trim();
  let tokens = tokenizeCommandLine(trimmed);
  if (executable) {
    if (isCodeModeHostToken(executable)) return true;
    if (isCodexExecutableToken(executable)) {
      let remainder = trimmed;
      if (remainder.startsWith(executable)) remainder = remainder.slice(executable.length).trimStart();
      else if (remainder.startsWith(`"${executable}"`)) remainder = remainder.slice(executable.length + 2).trimStart();
      tokens = [executable, ...tokenizeCommandLine(remainder)];
    }
  }
  if (tokens.length === 0) return false;
  if (isCodeModeHostProcess(tokens)) return true;
  // An npm-installed Codex runs as a PAIR: `node /usr/local/bin/codex app-server` and the
  // vendored native binary that wrapper spawns. Only the child used to match, so
  // `--restart-codex` signalled the child while its supervisor kept holding the socket -
  // which is what "PID(s) still running after SIGTERM" was reporting on Linux.
  //
  // The codex-shaped token must be IMMEDIATELY next. Skipping interpreter flags to reach
  // it looks tempting and is wrong: interpreter options take values, so a generic skip
  // reads the value of `node --require codex app-server worker.js` as the entrypoint.
  // Supporting flags needs a real Node/Bun/Deno entrypoint parser, not a loop over
  // hyphens; the observed wrappers put the path first, so this stays narrow on purpose.
  //
  // Dropping only the interpreter and re-running the ordinary scan is what preserves the
  // subcommand discipline below: `node <codex> exec 'hi'` stays unmatched exactly like
  // `codex exec 'hi'` does.
  if (isInterpreterToken(tokens[0]!) && tokens.length > 1 && isCodexExecutableToken(tokens[1]!)) {
    tokens = tokens.slice(1);
  }
  if (!isCodexExecutableToken(tokens[0]!)) return false;

  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    // `--` ends option parsing, so what follows is a prompt for the interactive TUI, not
    // a subcommand. `codex -- app-server` starts a session whose first prompt word is
    // "app-server"; treating it as a match sends SIGTERM to somebody's live session.
    if (token === "--") return false;
    if (token.startsWith("-")) {
      i = advancePastCodexGlobalOption(tokens, i);
      continue;
    }
    return token.toLowerCase() === "app-server";
  }
  return false;
}

/**
 * True when the command line is ANY live Codex session, not just an app-server.
 *
 * The update-blocking contract needs the broader reading: an interactive TUI, a
 * one-shot `codex exec`, or an app-server all have the package's binaries in use,
 * so every subcommand counts. The executable identity stays exactly as strict as
 * {@link isCodexAppServerCommandLine} - only the argv discipline is dropped. A
 * coincidental codex-shaped argument can never open this matcher.
 */
export function isCodexSessionCommandLine(commandLine: string, executable?: string): boolean {
  const trimmed = commandLine.trim();
  let tokens = tokenizeCommandLine(trimmed);
  if (executable) {
    if (isCodeModeHostToken(executable) || isCodexExecutableToken(executable)) return true;
  }
  if (tokens.length === 0) return false;
  if (isCodeModeHostProcess(tokens)) return true;
  // Same interpreter unwrap the app-server matcher uses: a codex-shaped token must
  // immediately follow the interpreter so an interpreter flag value is never read
  // as the entrypoint.
  if (isInterpreterToken(tokens[0]!) && tokens.length > 1 && isCodexExecutableToken(tokens[1]!)) {
    tokens = tokens.slice(1);
  }
  return isCodexExecutableToken(tokens[0]!);
}

function parseUnixProcStatusUid(status: string): number | undefined {
  const match = /^Uid:\s+(\d+)/m.exec(status);
  if (!match) return undefined;
  const uid = Number(match[1]);
  return Number.isSafeInteger(uid) ? uid : undefined;
}

function listUnixProcSnapshots(uid: number | undefined, requireComplete = true): ProcessSnapshot[] {
  // procfs missing on a Linux-shaped platform is an enumeration failure, not
  // "no processes" — the staleness collector must not read it as not_running.
  if (!existsSync("/proc")) throw new Error("procfs_unavailable");
  const out: ProcessSnapshot[] = [];
  for (const ent of readdirSync("/proc")) {
    if (!/^\d+$/.test(ent)) continue;
    const pid = Number(ent);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const processUid = parseUnixProcStatusUid(status);
      if (uid !== undefined && processUid !== undefined && processUid !== uid) continue;
      const argv = readFileSync(`/proc/${pid}/cmdline`)
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
      const commandLine = argv.join(" ").trim();
      if (!commandLine) continue;
      out.push({ pid, commandLine, executable: argv[0], uid: processUid });
    } catch (error) {
      // Complete observations may ignore only disappearance. Restart target
      // enumeration can skip an unreadable PID while retaining verified ones.
      if (requireComplete && (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
  return out;
}

function listDarwinSnapshots(uid: number | undefined): ProcessSnapshot[] {
  const commandOutput = uid !== undefined
    ? execFileSync("/bin/ps", ["-u", String(uid), "-o", "pid=,command="], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    })
    : execFileSync("/bin/ps", ["-axo", "pid=,uid=,command="], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    });
  const executableOutput = uid !== undefined
    ? execFileSync("/bin/ps", ["-u", String(uid), "-o", "pid=,comm="], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    })
    : execFileSync("/bin/ps", ["-axo", "pid=,comm="], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    });
  return parseDarwinSnapshotOutputs(commandOutput, executableOutput, uid);
}

/**
 * Request-path twin of {@link listDarwinSnapshots}: the two `ps` children run off the
 * event loop, so a stalled process-table read cannot park the proxy. Failure still
 * propagates as a rejected read, matching the synchronous contract.
 */
async function listDarwinSnapshotsAsync(uid: number | undefined): Promise<ProcessSnapshot[]> {
  const [commandOutput, executableOutput] = await Promise.all([
    uid !== undefined
      ? execFileTextAsync("/bin/ps", ["-u", String(uid), "-o", "pid=,command="], 5_000)
      : execFileTextAsync("/bin/ps", ["-axo", "pid=,uid=,command="], 5_000),
    uid !== undefined
      ? execFileTextAsync("/bin/ps", ["-u", String(uid), "-o", "pid=,comm="], 5_000)
      : execFileTextAsync("/bin/ps", ["-axo", "pid=,comm="], 5_000),
  ]);
  return parseDarwinSnapshotOutputs(commandOutput, executableOutput, uid);
}

function parseDarwinSnapshotOutputs(commandOutput: string, executableOutput: string, uid: number | undefined): ProcessSnapshot[] {
  const out: ProcessSnapshot[] = [];
  const executableByPid = new Map<number, string>();
  for (const raw of executableOutput.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(raw);
    if (!match) continue;
    const pid = Number(match[1]);
    const executable = match[2]?.trim() ?? "";
    if (Number.isSafeInteger(pid) && pid > 0 && executable) executableByPid.set(pid, executable);
  }
  for (const raw of commandOutput.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (uid !== undefined) {
      const match = /^(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      const commandLine = match[2]?.trim() ?? "";
      if (!Number.isSafeInteger(pid) || pid <= 0 || !commandLine) continue;
      out.push({ pid, commandLine, executable: executableByPid.get(pid), uid });
      continue;
    }
    const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const processUid = Number(match[2]);
    const commandLine = match[3]?.trim() ?? "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !commandLine) continue;
    out.push({
      pid, commandLine, executable: executableByPid.get(pid),
      uid: Number.isSafeInteger(processUid) ? processUid : undefined,
    });
  }
  return out;
}

/**
 * Windows snapshots scoped to the invoking user by each candidate's token SID.
 * PowerShell is the sole path: WMIC lacks reliable owner data and is disabled on
 * many Windows 11 installs; returning unscoped rows would contradict the
 * current-user restart contract.
 *
 * Owners come from OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION) and
 * OpenProcessToken(TOKEN_QUERY) in the same PowerShell process, not from
 * Win32_Process GetOwner: one Invoke-CimMethod call costs about as much as the
 * whole Win32_Process walk (0.4-1.3 s measured), so one call per candidate outran
 * the 8 s enumeration deadline at ~20 Codex processes and the state read `unknown`.
 * GetProcessTimes binds the opened handle to the CIM row's CreationDate so a reused
 * PID is skipped instead of misclassified. A candidate whose token cannot be read
 * falls back to the old per-process GetOwner (direct .GetOwner() calls fail; it must
 * be Invoke-CimMethod). Candidates are pre-filtered to Codex basename /
 * code-mode-host command lines.
 * Exported for the Windows integration regression that exercises the real
 * PowerShell enumeration.
 */
/**
 * Turn one PowerShell enumeration's stdout into snapshots.
 *
 * Split out from the spawn so the failure contract is testable off-Windows: the
 * sentinel path is the difference between "no Codex process is running" and "we could
 * not read the process list", and only one of those is safe to act on.
 */
export function parseWindowsSnapshotOutput(output: string): ProcessSnapshot[] {
  const out: ProcessSnapshot[] = [];
  for (const line of output.split(/\r?\n/)) {
    // A candidate whose owner could not be verified — or a top-level query that
    // failed outright — makes the whole enumeration incomplete. The staleness
    // collector must not read the partial result as "nothing running".
    if (line.trim() === "__OCX_ENUM_INCOMPLETE__") throw new Error("windows_enum_incomplete");
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const tab2 = line.indexOf("\t", tab + 1);
    if (tab2 <= tab) continue;
    const pid = Number(line.slice(0, tab));
    const commandLine = line.slice(tab + 1, tab2).trim();
    const owner = line.slice(tab2 + 1).trim();
    if (!Number.isSafeInteger(pid) || pid <= 1 || !commandLine || !owner) continue;
    out.push({ pid, commandLine, owner });
  }
  return out;
}

/**
 * PowerShell setting `$tok` to an in-memory P/Invoke type exposing OpenProcess,
 * OpenProcessToken, GetProcessTimes and CloseHandle, or to `$null` when the session
 * cannot build one (Constrained Language Mode). Emitted rather than Add-Type:
 * Add-Type spawns csc.exe, measured at +1.9 s per scan.
 */
export const WINDOWS_TOKEN_TYPE_POWERSHELL = [
  "$tok=$null",
  "try {",
  "  $tb=[AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'OcxTok'),'Run').DefineDynamicModule('OcxTok').DefineType('OcxTok','Public,Sealed,Abstract')",
  "  foreach($d in @(",
  "    @('OpenProcess','kernel32.dll',[IntPtr],@([uint32],[bool],[uint32])),",
  "    @('OpenProcessToken','advapi32.dll',[bool],@([IntPtr],[uint32],[IntPtr].MakeByRefType())),",
  "    @('GetProcessTimes','kernel32.dll',[bool],@([IntPtr],[IntPtr],[IntPtr],[IntPtr],[IntPtr])),",
  "    @('CloseHandle','kernel32.dll',[bool],@([IntPtr]))",
  "  )) {",
  "    $tb.DefinePInvokeMethod($d[0],$d[1],'Public,Static,PinvokeImpl','Standard',$d[2],[Type[]]$d[3],'Winapi','Auto').SetImplementationFlags('PreserveSig')",
  "  }",
  "  $tok=$tb.CreateType()",
  "} catch { $tok=$null }",
].join("\n");

/**
 * PowerShell, run per Win32_Process in `$_`, setting:
 * - `$sid` to its owner SID when the handle's creation time matches the CIM row and
 *   the token is readable;
 * - `$reused=$true` when the live PID has a different creation time (the CIM row's
 *   process exited and Windows recycled the PID), so callers skip it without GetOwner;
 * - `$sid=$null` when the type is unavailable or the handle/token/identity cannot be
 *   read, so callers fall back to GetOwner.
 * Needs PROCESS_QUERY_LIMITED_INFORMATION (0x1000) and TOKEN_QUERY (8). Every opened
 * process/token handle and native buffer is released in `finally`.
 */
export const WINDOWS_TOKEN_SID_POWERSHELL = [
  "$sid=$null",
  "$reused=$false",
  "if($tok){",
  "  $h=[IntPtr]::Zero; $k=[IntPtr]::Zero; $b=[IntPtr]::Zero",
  "  try {",
  "    $h=$tok::OpenProcess(0x1000,$false,[uint32]$_.ProcessId)",
  "    if($h -ne [IntPtr]::Zero){",
  "      $b=[Runtime.InteropServices.Marshal]::AllocHGlobal(32)",
  "      $b8=[IntPtr]($b.ToInt64()+8); $b16=[IntPtr]($b.ToInt64()+16); $b24=[IntPtr]($b.ToInt64()+24)",
  "      if($tok::GetProcessTimes($h,$b,$b8,$b16,$b24)){",
  "        $ft=[Runtime.InteropServices.Marshal]::ReadInt64($b,0)",
  "        $cd=$_.CreationDate",
  "        if($ft -gt 0 -and $cd){",
  "          $ct=([datetime]$cd).ToUniversalTime().Ticks-504911232000000000",
  "          if($ft-$ct -gt 10000 -or $ct-$ft -gt 10000){ $reused=$true }",
  "          elseif($tok::OpenProcessToken($h,8,[ref]$k)){",
  "            $w=$null",
  "            try { $w=New-Object System.Security.Principal.WindowsIdentity $k; $sid=$w.User.Value } finally { if($w){$w.Dispose()} }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  } catch { $sid=$null } finally {",
  "    if($b -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::FreeHGlobal($b)}",
  "    if($k -ne [IntPtr]::Zero){[void]$tok::CloseHandle($k)}",
  "    if($h -ne [IntPtr]::Zero){[void]$tok::CloseHandle($h)}",
  "  }",
  "}",
].join("\n");

function windowsSnapshotPowerShellCommand(): string {
  // Newlines keep -Command as a real script (space-joined statements need ';').
  // Double-quoted format string so `t expands to a real tab.
  // Codex candidates only: basename token codex / codex.exe / codex.cmd /
  // codex.ps1, their .opencodex-real shim backups, official target-triple
  // binaries (optional closing quote after the basename), or code-mode-host —
  // not incidental substrings like a repo path with "opencodex".
  const basenameMatch = powerShellSingleQuotedIgnoreCaseMatch(WINDOWS_CODEX_BASENAME_CANDIDATE_RE.source);
  const codeModeMatch = powerShellSingleQuotedIgnoreCaseMatch(WINDOWS_CODEX_CODE_MODE_HOST_CANDIDATE_RE.source);
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent()",
    "$me=$id.Name",
    "$mySid=$id.User.Value",
    WINDOWS_TOKEN_TYPE_POWERSHELL,
    // -ErrorAction Stop plus the outer try is what makes a TOP-LEVEL query failure
    // observable. Under SilentlyContinue alone, a failing Get-CimInstance emits nothing
    // and the enumeration is indistinguishable from "no Codex process is running" —
    // the parse loop finds no rows, no sentinel is produced, and the staleness collector
    // reports not_running for a machine whose process list it never actually read.
    // The per-process catch below cannot cover this: it only runs once the pipeline has
    // objects to iterate.
    "try {",
    "Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {",
    "  -not [string]::IsNullOrWhiteSpace($_.CommandLine) -and (",
    `    $_.CommandLine -match ${basenameMatch} -or`,
    `    $_.CommandLine -match ${codeModeMatch}`,
    "  )",
    "} | ForEach-Object {",
    "  try {",
    WINDOWS_TOKEN_SID_POWERSHELL,
    "    if($reused){return}",
    "    if($sid){",
    "      if($sid -ne $mySid){return}",
    "      $owner=$me",
    "    } else {",
    "      $o=Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction Stop",
    "      if($null -eq $o -or $o.ReturnValue -ne 0 -or [string]::IsNullOrWhiteSpace($o.User)){\"__OCX_ENUM_INCOMPLETE__\"; return}",
    "      $owner=if($o.Domain){\"$($o.Domain)\\$($o.User)\"}else{$o.User}",
    "      if($owner -ine $me){return}",
    "    }",
    "    $cmd=($_.CommandLine -replace \"`t\",\" \")",
    "    \"{0}`t{1}`t{2}\" -f $_.ProcessId, $cmd, $owner",
    "  } catch { \"__OCX_ENUM_INCOMPLETE__\" }",
    "}",
    "} catch { \"__OCX_ENUM_INCOMPLETE__\" }",
  ].join("\n");
}

export function listWindowsSnapshots(runPowerShell?: (psCommand: string) => string): ProcessSnapshot[] {
  // Top-level exec failure propagates (see listDarwinSnapshots note). The
  // executable resolves from the trusted System32 directory (never PATH), and
  // windowsHide keeps the enumeration console-less on desktop sessions (#1278).
  const psCommand = windowsSnapshotPowerShellCommand();
  const output = runPowerShell
    ? runPowerShell(psCommand)
    : execFileSync(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NoLogo", "-NonInteractive",
      "-Command",
      psCommand,
    ], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 8_000, windowsHide: true });
  return parseWindowsSnapshotOutput(output);
}

async function listWindowsSnapshotsAsync(): Promise<ProcessSnapshot[]> {
  const output = await execFileTextAsync(resolveTrustedWindowsPowerShellExe(), [
    "-NoProfile", "-NoLogo", "-NonInteractive",
    "-Command",
    windowsSnapshotPowerShellCommand(),
  ], 8_000);
  return parseWindowsSnapshotOutput(output);
}

function defaultListSnapshots(platform: NodeJS.Platform, getuid: () => number | undefined, requireComplete = true): ProcessSnapshot[] {
  if (platform === "win32") return listWindowsSnapshots();
  if (platform === "darwin") return listDarwinSnapshots(getuid());
  return listUnixProcSnapshots(getuid(), requireComplete);
}

/**
 * Request-path twin of {@link defaultListSnapshots}: the child-process enumerations
 * (Windows PowerShell, darwin ps) wait off the event loop. Linux /proc reads are
 * bounded filesystem I/O rather than a subprocess deadline, so they stay synchronous
 * underneath without reintroducing a multi-second park.
 */
async function defaultListSnapshotsAsync(
  platform: NodeJS.Platform,
  getuid: () => number | undefined,
  requireComplete = true,
): Promise<ProcessSnapshot[]> {
  if (platform === "win32") return listWindowsSnapshotsAsync();
  if (platform === "darwin") return listDarwinSnapshotsAsync(getuid());
  return listUnixProcSnapshots(getuid(), requireComplete);
}

export interface ListProcessSnapshotsOptions {
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
}

/**
 * Raw process snapshots for callers that need to match their own predicate.
 *
 * Throws on enumeration failure. That is the contract routing-adoption needs:
 * a thrown read is "could not enumerate" and must never collapse to an empty
 * list. listCodexAppServerProcesses maps the same failure to [] for the #476
 * kill path, which would otherwise print a false adopted for #4550.
 */
export function listProcessSnapshots(options: ListProcessSnapshotsOptions = {}): ProcessSnapshot[] {
  const platform = options.platform ?? process.platform;
  const getuid = options.getuid ?? (() => {
    try {
      return typeof process.getuid === "function" ? process.getuid() : undefined;
    } catch {
      return undefined;
    }
  });
  return defaultListSnapshots(platform, getuid);
}

export function listCodexAppServerProcesses(io: CodexAppServerProcessIo = {}): CodexAppServerProcess[] {
  const platform = io.platform ?? process.platform;
  const getuid = io.getuid ?? (() => {
    try {
      return typeof process.getuid === "function" ? process.getuid() : undefined;
    } catch {
      return undefined;
    }
  });
  let snapshots: ProcessSnapshot[];
  if (io.listSnapshots) {
    snapshots = io.listSnapshots();
  } else {
    // Restart/kill contract (#476): enumeration failure means no targets —
    // never signal a process we could not verify.
    try {
      snapshots = defaultListSnapshots(platform, getuid, false);
    } catch {
      snapshots = [];
    }
  }
  const seen = new Set<number>();
  const matched: CodexAppServerProcess[] = [];
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.pid)) continue;
    if (!isCodexAppServerCommandLine(snapshot.commandLine, snapshot.executable)) continue;
    seen.add(snapshot.pid);
    matched.push({
      pid: snapshot.pid,
      commandLine: snapshot.commandLine,
      ...(snapshot.executable ? { executable: snapshot.executable } : {}),
    });
  }
  return matched;
}

/**
 * Enumeration outcome for callers that must DEFER on an unreadable process table.
 *
 * {@link listCodexAppServerProcesses} maps enumeration failure to an empty list because its
 * kill contract must never signal a process it could not verify. The Codex CLI update
 * workflow needs the opposite reading: "no matches" and "could not look" lead to different
 * decisions, and only the first one may allow an install to proceed.
 */
export type CodexAppServerProcessScan =
  | Readonly<{ kind: "observed"; processes: readonly CodexAppServerProcess[] }>
  | Readonly<{ kind: "unavailable" }>;

function scanProcessSnapshots(
  io: CodexAppServerProcessIo,
  matches: (commandLine: string, executable?: string) => boolean,
): CodexAppServerProcessScan {
  const platform = io.platform ?? process.platform;
  const getuid = io.getuid ?? (() => {
    try {
      return typeof process.getuid === "function" ? process.getuid() : undefined;
    } catch {
      return undefined;
    }
  });
  let snapshots: ProcessSnapshot[];
  try {
    snapshots = io.listSnapshots ? io.listSnapshots() : defaultListSnapshots(platform, getuid);
  } catch {
    return Object.freeze({ kind: "unavailable" as const });
  }
  return matchProcessSnapshots(snapshots, matches);
}

/**
 * Request-path twin of {@link scanProcessSnapshots}: an injected async source, or the
 * real enumeration's child processes, resolve off the event loop. The fail-closed
 * contract is unchanged — an unreadable process table is still `unavailable`.
 */
async function scanProcessSnapshotsAsync(
  io: CodexAppServerProcessIo,
  matches: (commandLine: string, executable?: string) => boolean,
): Promise<CodexAppServerProcessScan> {
  const platform = io.platform ?? process.platform;
  const getuid = io.getuid ?? (() => {
    try {
      return typeof process.getuid === "function" ? process.getuid() : undefined;
    } catch {
      return undefined;
    }
  });
  let snapshots: ProcessSnapshot[];
  try {
    snapshots = io.listSnapshotsAsync
      ? await io.listSnapshotsAsync()
      : io.listSnapshots
        ? io.listSnapshots()
        : await defaultListSnapshotsAsync(platform, getuid);
  } catch {
    return Object.freeze({ kind: "unavailable" as const });
  }
  return matchProcessSnapshots(snapshots, matches);
}

function matchProcessSnapshots(
  snapshots: readonly ProcessSnapshot[],
  matches: (commandLine: string, executable?: string) => boolean,
): CodexAppServerProcessScan {
  const seen = new Set<number>();
  const matched: CodexAppServerProcess[] = [];
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.pid)) continue;
    if (!matches(snapshot.commandLine, snapshot.executable)) continue;
    seen.add(snapshot.pid);
    matched.push({ pid: snapshot.pid, commandLine: snapshot.commandLine });
  }
  return Object.freeze({ kind: "observed" as const, processes: Object.freeze(matched) });
}

/** Same matcher and snapshot sources as {@link listCodexAppServerProcesses}, failing closed. */
export function scanCodexAppServerProcesses(io: CodexAppServerProcessIo = {}): CodexAppServerProcessScan {
  return scanProcessSnapshots(io, isCodexAppServerCommandLine);
}

/**
 * {@link isCodexSessionCommandLine} over the same snapshot sources, failing closed.
 *
 * Any live Codex session counts - TUI, exec or app-server all hold the installed
 * package open while npm would be replacing it, and a missed TUI was the reported
 * source of a half-written install on Linux. The kill path keeps the narrower
 * {@link isCodexAppServerCommandLine} because a signal must never leave its
 * verified contract; this scan decides whether it is SAFE to install, so it may
 * only err toward deferring.
 */
export function scanCodexSessionProcesses(io: CodexAppServerProcessIo = {}): CodexAppServerProcessScan {
  // Shared installs may be held open by another readable user's session. This
  // read-only scan is broader than the unchanged same-user restart/kill path.
  return scanProcessSnapshots({ ...io, getuid: io.getuid ?? (() => undefined) }, isCodexSessionCommandLine);
}

/**
 * Async twin of {@link scanCodexSessionProcesses} for request paths: planning and the
 * apply re-scan must not park the proxy event loop on a process-table child wait.
 * Same broader read-only scope, same fail-closed contract.
 */
export function scanCodexSessionProcessesAsync(io: CodexAppServerProcessIo = {}): Promise<CodexAppServerProcessScan> {
  return scanProcessSnapshotsAsync({ ...io, getuid: io.getuid ?? (() => undefined) }, isCodexSessionCommandLine);
}

export function formatStaleCodexAppServerWarning(
  processes: readonly { pid: number }[],
): string {
  const pids = processes.map(process => process.pid).join(", ");
  return (
    `WARNING: ${processes.length} Codex app-server process(es) still running (PID${processes.length === 1 ? "" : "s"}: ${pids}). `
    + "Disk catalog/cache were updated, but Codex may keep showing the old model list until those processes restart. "
    + "Re-run with `ocx sync --restart-codex` (or `ocx sync-cache --restart-codex`) to restart those processes and the Codex desktop app. "
    + "Use `--restart-app-server-only` to leave the desktop app running. "
    + "Active turns may be interrupted."
  );
}

/** /proc/<pid>/stat starttime (clock ticks since boot) → epoch ms, or null. */
function readLinuxProcStartMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 (starttime) follows the comm field, which may contain spaces
    // inside parentheses — split after the final ")".
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(/\s+/);
    const startTicks = Number(fields[19]); // field 22 = index 19 after comm
    const boot = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    if (!Number.isFinite(startTicks) || !boot) return null;
    const hertz = 100; // USER_HZ on every supported Linux target
    return (Number(boot[1]) + startTicks / hertz) * 1000;
  } catch {
    return null;
  }
}

/** `ps` lstart → epoch ms, or null (macOS). */
function readDarwinProcStartMs(pid: number): number | null {
  try {
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4_000,
    }).trim();
    if (!out) return null;
    const parsed = Date.parse(out);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Win32_Process.CreationDate → epoch ms, or null (Windows). */
function readWindowsProcStartMs(pid: number): number | null {
  try {
    const out = execFileSync(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NoLogo", "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString("o")`,
    ], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 8_000, windowsHide: true }).trim();
    if (!out) return null;
    const parsed = Date.parse(out);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Best-effort process start time; null when the platform source is unreadable. */
export function readProcessStartMs(pid: number, platform: NodeJS.Platform = process.platform): number | null {
  if (platform === "win32") return readWindowsProcStartMs(pid);
  if (platform === "darwin") return readDarwinProcStartMs(pid);
  return readLinuxProcStartMs(pid);
}

function windowsProcessStartPowerShellCommand(pids: readonly number[]): string {
  const filter = pids.map(pid => `ProcessId=${pid}`).join(" OR ");
  return `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId)\t$($_.CreationDate.ToUniversalTime().ToString("o"))" }`;
}

function parseWindowsProcessStartTimes(
  stdout: string,
  pids: readonly number[],
): Map<number, number | null> {
  const byPid = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const pid = Number(line.slice(0, tab));
    const parsed = Date.parse(line.slice(tab + 1).trim());
    if (Number.isSafeInteger(pid) && Number.isFinite(parsed)) byPid.set(pid, parsed);
  }
  return new Map(pids.map(pid => [pid, byPid.get(pid) ?? null]));
}

async function readWindowsProcessStartMsBatchAsync(
  pids: readonly number[],
): Promise<Map<number, number | null>> {
  try {
    const stdout = await execFileTextAsync(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NoLogo", "-NonInteractive",
      "-Command",
      windowsProcessStartPowerShellCommand(pids),
    ], 5_000);
    return parseWindowsProcessStartTimes(stdout, pids);
  } catch {
    return new Map(pids.map(pid => [pid, null]));
  }
}

/**
 * Start times for many pids in ONE platform call where possible, so the
 * staleness check does not serialize per-process ps/PowerShell invocations
 * on the request path (#857). Missing entries come back as null.
 */
export function readProcessStartMsBatch(
  pids: readonly number[],
  platform: NodeJS.Platform = process.platform,
): Map<number, number | null> {
  const out = new Map<number, number | null>();
  if (pids.length === 0) return out;
  if (platform === "darwin") {
    try {
      const stdout = execFileSync("/bin/ps", ["-o", "pid=,lstart=", "-p", pids.join(",")], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3_000,
      });
      const byPid = new Map<number, number>();
      for (const raw of stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(raw);
        if (!match) continue;
        const pid = Number(match[1]);
        const parsed = Date.parse(match[2]!.trim());
        if (Number.isSafeInteger(pid) && Number.isFinite(parsed)) byPid.set(pid, parsed);
      }
      for (const pid of pids) out.set(pid, byPid.get(pid) ?? null);
      return out;
    } catch {
      for (const pid of pids) out.set(pid, null);
      return out;
    }
  }
  if (platform === "win32") {
    try {
      const stdout = execFileSync(resolveTrustedWindowsPowerShellExe(), [
        "-NoProfile", "-NoLogo", "-NonInteractive",
        "-Command",
        windowsProcessStartPowerShellCommand(pids),
      ], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000, windowsHide: true });
      return parseWindowsProcessStartTimes(stdout, pids);
    } catch {
      for (const pid of pids) out.set(pid, null);
      return out;
    }
  }
  for (const pid of pids) out.set(pid, readLinuxProcStartMs(pid));
  return out;
}

export type CodexAppServerCatalogState = "fresh" | "stale" | "not_running" | "unknown";

export interface CodexAppServerCatalogStatus {
  state: CodexAppServerCatalogState;
  processes: Array<{ pid: number; startedAtMs: number | null }>;
  catalogMtimeMs: number | null;
}

/** Resolve the catalog file Codex app-servers loaded at startup, for staleness checks. */
function defaultCatalogMtimeMs(): number | null {
  try {
    return statSync(readCodexCatalogPath()).mtimeMs;
  } catch {
    return null;
  }
}

function codexAppServerProcessesFromSnapshots(
  snapshots: readonly ProcessSnapshot[],
): CodexAppServerProcess[] {
  const processes: CodexAppServerProcess[] = [];
  const seen = new Set<number>();
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.pid)) continue;
    if (!isCodexAppServerCommandLine(snapshot.commandLine, snapshot.executable)) continue;
    seen.add(snapshot.pid);
    processes.push({ pid: snapshot.pid, commandLine: snapshot.commandLine });
  }
  return processes;
}

function catalogStatusFromProcesses(
  processes: readonly CodexAppServerProcess[],
  catalogMtimeMs: number | null,
  starts: ReadonlyMap<number, number | null>,
): CodexAppServerCatalogStatus {
  const withStarts = processes.map(proc => ({
    pid: proc.pid,
    startedAtMs: starts.get(proc.pid) ?? null,
  }));
  if (catalogMtimeMs === null || withStarts.some(proc => proc.startedAtMs === null)) {
    return { state: "unknown", processes: withStarts, catalogMtimeMs };
  }
  // `<=` is deliberate: coarse clocks (ps lstart is second-granularity) can
  // report equal values when the catalog actually changed after startup.
  const stale = withStarts.some(proc => proc.startedAtMs! <= catalogMtimeMs);
  return { state: stale ? "stale" : "fresh", processes: withStarts, catalogMtimeMs };
}

interface ComputedCodexAppServerCatalogStatus {
  status: CodexAppServerCatalogStatus;
  processes: CodexAppServerProcess[];
}

/**
 * Compute one catalog-state observation while retaining the command lines from the
 * same process enumeration. The public collector deliberately exposes only the
 * identity and timestamp projection; post-write warning code also needs the matched
 * process records, and re-enumerating there creates a race between classification and
 * reporting (as well as a second expensive Windows CIM walk).
 */
function computeCodexAppServerCatalogStatus(
  io: CodexAppServerProcessIo,
): ComputedCodexAppServerCatalogStatus {
  const platform = io.platform ?? process.platform;
  const getuid = io.getuid ?? (() => {
    try {
      return typeof process.getuid === "function" ? process.getuid() : undefined;
    } catch {
      return undefined;
    }
  });
  let snapshots: ProcessSnapshot[];
  let enumerationFailed = false;
  const enumerate = io.listSnapshots ?? (() => defaultListSnapshots(platform, getuid));
  try {
    snapshots = enumerate();
  } catch {
    // A failed process read is unknown, never proof that nothing is running.
    snapshots = [];
    enumerationFailed = true;
  }
  const processes = codexAppServerProcessesFromSnapshots(snapshots);
  if (processes.length === 0) {
    return {
      processes,
      status: enumerationFailed
        ? { state: "unknown", processes: [], catalogMtimeMs: null }
        : { state: "not_running", processes: [], catalogMtimeMs: null },
    };
  }
  const catalogMtimeMs = (io.catalogMtimeMs ?? defaultCatalogMtimeMs)();
  const starts = io.readStartMs
    ? new Map(processes.map(proc => [proc.pid, io.readStartMs!(proc.pid)] as const))
    : readProcessStartMsBatch(processes.map(proc => proc.pid), platform);
  return {
    processes,
    status: catalogStatusFromProcesses(processes, catalogMtimeMs, starts),
  };
}

// Short TTL: process listing + stat run once per window even under per-turn
// guidance calls (#857).
let catalogStateCache: { atMs: number; status: CodexAppServerCatalogStatus } | null = null;
interface RequestCatalogStateIdentity {
  platform: NodeJS.Platform;
  listSnapshots?: CodexAppServerProcessIo["listSnapshots"];
  listSnapshotsAsync?: CodexAppServerProcessIo["listSnapshotsAsync"];
  readStartMs?: CodexAppServerProcessIo["readStartMs"];
  readStartMsBatchAsync?: CodexAppServerProcessIo["readStartMsBatchAsync"];
  catalogMtimeMs?: CodexAppServerProcessIo["catalogMtimeMs"];
  now?: CodexAppServerProcessIo["now"];
}

interface RequestCatalogStateFlight {
  generation: number;
  identity: RequestCatalogStateIdentity;
  promise: Promise<CodexAppServerCatalogStatus>;
}

let requestCatalogStateGeneration = 0;
let requestCatalogStateCache: {
  generation: number;
  identity: RequestCatalogStateIdentity;
  atMs: number;
  status: CodexAppServerCatalogStatus;
} | null = null;
let requestCatalogStateFlight: RequestCatalogStateFlight | null = null;
const CATALOG_STATE_TTL_MS = 5_000;
/**
 * `unknown` is a failure to observe, not an observation, so it gets a much shorter
 * window than a real reading. At the full 5s a single transient enumeration failure
 * suppresses guidance for every call in that window, and the retry that would have
 * succeeded never runs. Keeping a brief window still collapses a burst of per-turn
 * calls into one probe, which is what the cache is for.
 */
const CATALOG_STATE_UNKNOWN_TTL_MS = 250;

/**
 * How long a real observation may still be SERVED after it expires, while a refresh
 * runs behind it (#2499).
 *
 * The probe is advisory and, on Windows, slow: `Invoke-CimMethod GetOwner` costs
 * ~0.4s per candidate process, so a cold probe routinely outlives the 5s TTL and
 * every turn that misses the cache pays for it on the request path. Serving the
 * previous reading immediately keeps that cost off the turn without pretending it is
 * fresh -- the refresh it triggers is what makes the next reading current.
 *
 * Measured from expiry rather than from when the reading was taken, so a `fresh`
 * entry stays servable for its own TTL plus this bound. Anchoring it to expiry keeps
 * the stale window independent of the TTL -- a cap on total age would quietly turn
 * this path off if the TTL were ever raised past it.
 *
 * Bounded rather than unlimited: if the refresh keeps failing, an observation this
 * old stops being evidence about the machine and it is better to wait for a real one.
 * `unknown` is never served this way -- it is a failure to observe, not an
 * observation, and it already has its own short window for exactly that reason.
 */
export const CATALOG_STATE_MAX_STALE_MS = 60_000;

export function catalogStateTtlMs(state: CodexAppServerCatalogState): number {
  return state === "unknown" ? CATALOG_STATE_UNKNOWN_TTL_MS : CATALOG_STATE_TTL_MS;
}

function sameRequestCatalogStateIdentity(
  left: RequestCatalogStateIdentity,
  right: RequestCatalogStateIdentity,
): boolean {
  return left.platform === right.platform
    && left.listSnapshots === right.listSnapshots
    && left.listSnapshotsAsync === right.listSnapshotsAsync
    && left.readStartMs === right.readStartMs
    && left.readStartMsBatchAsync === right.readStartMsBatchAsync
    && left.catalogMtimeMs === right.catalogMtimeMs
    && left.now === right.now;
}

/**
 * Compare the on-disk catalog mtime against the start time of running Codex
 * app-servers (#857): a server that started before the catalog changed keeps
 * an in-memory copy that disagrees with what ocx advertises.
 *
 * Cost note: a cold call synchronously runs the platform listing plus ONE
 * batched start-time query (hard bounds: ~5s+3s macOS, ~8s+5s Windows,
 * microseconds on Linux); the 5s TTL then serves repeats. Typical cold cost
 * is tens of milliseconds; fully-async background refresh is deliberately
 * out of scope for this slice.
 *
 * - not_running: no app-server process → nothing can disagree.
 * - unknown: catalog unreadable, or any server's start time is unreadable —
 *   callers must treat this conservatively (suppress positive model claims).
 * - stale: at least one server predates the catalog mtime.
 */
export function collectCodexAppServerCatalogState(
  io: CodexAppServerProcessIo = {},
): CodexAppServerCatalogStatus {
  const now = (io.now ?? Date.now)();
  const fullyDefault = !io.listSnapshots && !io.readStartMs && !io.catalogMtimeMs
    && !io.platform && !io.getuid && !io.now;
  if (fullyDefault
    && catalogStateCache
    && now - catalogStateCache.atMs < catalogStateTtlMs(catalogStateCache.status.state)) {
    return catalogStateCache.status;
  }
  const status = computeCodexAppServerCatalogStatus(io).status;
  if (fullyDefault) {
    catalogStateCache = { atMs: now, status };
  }
  return status;
}

/**
 * Request-path catalog state collector.
 *
 * [Decision Log]
 * - 목적과 의도: keep Windows CIM discovery from blocking Bun's event loop while v2 guidance is built.
 * - 기존 구현 및 제약 조건: CLI/service operations still need the synchronous, fail-closed collector; the request path needs only advisory state.
 * - 검토한 주요 대안: remove stale-catalog guidance, move all process work to workers, or add a Windows-only async boundary.
 * - 선택한 방식: retain the synchronous API and use async PowerShell plus an identity-scoped in-flight refresh, short cache, and invalidation generation only for Windows requests.
 * - 다른 대안 대신 이 방식을 선택한 이유: it fixes unrelated `/healthz` starvation without widening the process-matching or restart contract.
 * - 장점, 단점 및 영향: concurrent turns share one CIM walk, invalidated pre-write results cannot repopulate the cache, and the event loop stays responsive; a cold v2 turn can still await the bounded advisory probe.
 *
 * [Decision Log · #2499]
 * - 목적과 의도: a cold probe outlives its own 5s TTL on Windows (~435ms per candidate process for `Invoke-CimMethod GetOwner`), so the cache expires before it can serve and the miss lands on a turn.
 * - 기존 구현 및 제약 조건: the reading is advisory, and only `fresh` authorizes positive guidance (`src/server/responses/collaboration.ts`); `unknown` is a failure to observe rather than an observation.
 * - 검토한 주요 대안: drop the per-process GetOwner fan-out (issue suggestion 1), or widen the TTL past the probe duration (suggestion 3).
 * - 선택한 방식: serve an expired reading immediately when its generation still matches, bounded by `CATALOG_STATE_MAX_STALE_MS`, never for `unknown`, and refresh behind it; a failed refresh no longer evicts the reading it was refreshing.
 * - 다른 대안 대신 이 방식을 선택한 이유: the fan-out change alters what "could not verify the owner" means for the current-user scoping contract and needs its own ground-truth comparison; a wider TTL still pays the probe on every human-paced turn.
 * - 장점, 단점 및 영향: after the first probe the request path never waits; a server that stopped between readings can be described as `fresh` for up to the stale bound; a catalog write still invalidates immediately through the generation, and the cold path is unchanged.
 */
export async function collectCodexAppServerCatalogStateForRequest(
  io: CodexAppServerProcessIo = {},
): Promise<CodexAppServerCatalogStatus> {
  const platform = io.platform ?? process.platform;
  if (platform !== "win32") return collectCodexAppServerCatalogState(io);

  const now = (io.now ?? Date.now)();
  const generation = requestCatalogStateGeneration;
  const identity: RequestCatalogStateIdentity = {
    platform,
    listSnapshots: io.listSnapshots,
    listSnapshotsAsync: io.listSnapshotsAsync,
    readStartMs: io.readStartMs,
    readStartMsBatchAsync: io.readStartMsBatchAsync,
    catalogMtimeMs: io.catalogMtimeMs,
    now: io.now,
  };
  const cached = requestCatalogStateCache
    && requestCatalogStateCache.generation === generation
    && sameRequestCatalogStateIdentity(requestCatalogStateCache.identity, identity)
    ? requestCatalogStateCache
    : null;
  if (cached && now - cached.atMs < catalogStateTtlMs(cached.status.state)) {
    return cached.status;
  }
  // An expired real reading is still worth handing back while the refresh runs. It
  // cannot have been invalidated by an ocx catalog write: every such write calls
  // `resetCodexAppServerCatalogStateCache`, which advances the generation and drops
  // this entry, so a generation match means no write has landed since it was taken.
  // What it can miss is an app-server that started or stopped meanwhile -- and a
  // server started after the reading is newer than the catalog, which is the `fresh`
  // this entry already says.
  const servableStale = cached
    && cached.status.state !== "unknown"
    && now - cached.atMs < catalogStateTtlMs(cached.status.state) + CATALOG_STATE_MAX_STALE_MS
    ? cached.status
    : null;
  if (requestCatalogStateFlight
    && requestCatalogStateFlight.generation === generation
    && sameRequestCatalogStateIdentity(requestCatalogStateFlight.identity, identity)) {
    return servableStale ?? requestCatalogStateFlight.promise;
  }

  const refresh = async (): Promise<CodexAppServerCatalogStatus> => {
    let snapshots: ProcessSnapshot[];
    try {
      snapshots = io.listSnapshotsAsync
        ? await io.listSnapshotsAsync()
        : io.listSnapshots
          ? io.listSnapshots()
          : await listWindowsSnapshotsAsync();
    } catch {
      return { state: "unknown", processes: [], catalogMtimeMs: null };
    }
    const processes = codexAppServerProcessesFromSnapshots(snapshots);
    if (processes.length === 0) {
      return { state: "not_running", processes: [], catalogMtimeMs: null };
    }
    let catalogMtimeMs: number | null;
    try {
      catalogMtimeMs = (io.catalogMtimeMs ?? defaultCatalogMtimeMs)();
    } catch {
      catalogMtimeMs = null;
    }
    const pids = processes.map(proc => proc.pid);
    const starts = io.readStartMsBatchAsync
      ? await io.readStartMsBatchAsync(pids)
      : io.readStartMs
        ? new Map(pids.map(pid => [pid, io.readStartMs!(pid)] as const))
        : await readWindowsProcessStartMsBatchAsync(pids);
    return catalogStatusFromProcesses(processes, catalogMtimeMs, starts);
  };

  const pending = refresh().catch(() => ({
    state: "unknown" as const,
    processes: [],
    catalogMtimeMs: null,
  }));
  let flight: RequestCatalogStateFlight;
  const promise = pending.then(status => {
    // A catalog write can invalidate while slow CIM is still running. The result
    // describes the PRE-write world, so it must neither repopulate the post-write
    // cache nor reach the caller.
    //
    // Suppressing only the cache write is not enough. The awaiting request still
    // received `fresh`, and `fresh` is the one state that authorizes positive
    // guidance (`src/server/responses/collaboration.ts:279-280` returns null for
    // `stale`/`unknown` but describes the catalog for `fresh`). So the request
    // would advertise the newly written disk catalog to an app-server whose
    // in-memory copy the write just made stale — a wrong answer, which is worse
    // than the slow answer this whole change exists to fix.
    //
    // Degrade to `unknown` instead: it is the honest description of what an
    // invalidated observation knows, and the guidance path already treats it as
    // "say nothing positive".
    if (requestCatalogStateGeneration !== generation) {
      return { state: "unknown" as const, processes: [], catalogMtimeMs: null };
    }
    // A refresh that failed must not evict a real reading. Before this function
    // served stale entries, caching `unknown` cost at most the 250ms that state
    // is allowed to live. Now that an expired observation is what callers are
    // handed, overwriting one with `unknown` would take the answer AWAY from
    // them on a transient failure -- `unknown` is not servable, so the next
    // caller waits for a probe instead of getting the reading it would have had.
    // Keep the observation and let its own age retire it.
    const wouldEvictAnObservation = status.state === "unknown"
      && requestCatalogStateCache?.generation === generation
      && requestCatalogStateCache.status.state !== "unknown"
      && sameRequestCatalogStateIdentity(requestCatalogStateCache.identity, identity);
    if (requestCatalogStateFlight === flight && !wouldEvictAnObservation) {
      requestCatalogStateCache = {
        generation,
        identity,
        atMs: (io.now ?? Date.now)(),
        status,
      };
    }
    return status;
  }).finally(() => {
    if (requestCatalogStateFlight === flight) requestCatalogStateFlight = null;
  });
  flight = { generation, identity, promise };
  requestCatalogStateFlight = flight;
  // `promise` already absorbs its own failures, so leaving it unawaited here cannot
  // surface as an unhandled rejection; the next caller picks up whatever it stored.
  return servableStale ?? flight.promise;
}

/**
 * Dashboard read of the request-path catalog state, bounded by `deadlineMs`.
 *
 * The request collector keeps the event loop free, but a cold Windows probe still
 * takes 4-7s (CIM walk plus GetOwner per candidate), and the Models and Subagents
 * pages cannot render their rosters until these routes answer. The reading only
 * drives an advisory banner, so a slow probe answers `unknown` (which renders no
 * banner) and keeps running; its result is cached for the next poll.
 *
 * The deadline bounds the Windows path, where the request collector is asynchronous. On
 * other platforms the request collector keeps its existing synchronous read (a /proc walk on
 * Linux, `ps` on macOS, typically tens of milliseconds), which completes before the deadline
 * timer can fire; making those reads asynchronous is outside this change.
 */
export async function collectCodexAppServerCatalogStateWithin(
  deadlineMs: number,
  io: CodexAppServerProcessIo = {},
): Promise<CodexAppServerCatalogStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<CodexAppServerCatalogStatus>(resolve => {
    timer = setTimeout(() => resolve({ state: "unknown", processes: [], catalogMtimeMs: null }), deadlineMs);
  });
  try {
    return await Promise.race([collectCodexAppServerCatalogStateForRequest(io), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Deadline for dashboard catalog-state reads; a cached reading answers well within it. */
export const DASHBOARD_CATALOG_STATE_DEADLINE_MS = 250;

/**
 * Drop memoized catalog state after a relevant catalog/cache write and before
 * the post-write state read. Advancing the generation prevents an older
 * in-flight Windows CIM refresh from publishing its pre-write result after the
 * write has completed.
 */
export function resetCodexAppServerCatalogStateCache(): void {
  catalogStateCache = null;
  requestCatalogStateGeneration += 1;
  requestCatalogStateCache = null;
  requestCatalogStateFlight = null;
}

export interface RestartCodexAppServersResult {
  requested: number[];
  stopped: number[];
  surviving: number[];
  failed: Array<{ pid: number; error: string }>;
}

/**
 * Platform-appropriate termination for a matched app-server.
 *
 * On Windows `process.kill(pid, "SIGTERM")` is not a graceful signal — it is an
 * unconditional terminate of that one process, and it leaves the process tree
 * behind. `taskkill /T /F` is therefore not an escalation there: the kill was
 * hard either way, and `/T` adds the child cleanup that keeps an app-server's
 * children from being orphaned when the window is closed without a quit
 * affordance. That matters most on Windows precisely because there is no Ctrl+Q.
 *
 * The asymmetry with Unix is deliberate and must not be "fixed" into symmetry:
 * on Unix, SIGTERM really is graceful, and following it with SIGKILL would ask a
 * harsher consent than a restart click gives. Survivors are reported instead.
 *
 * The executable is resolved from a trusted system directory rather than PATH,
 * matching how this file already resolves PowerShell — an unqualified
 * `taskkill` is a hijack surface.
 */
function defaultKillCodexAppServer(
  pid: number,
  signal: NodeJS.Signals,
  io: CodexAppServerProcessIo = {},
): void {
  const platform = io.platform ?? process.platform;
  const signalProcess = io.processKill ?? ((target: number, sig: NodeJS.Signals) => {
    process.kill(target, sig);
  });
  if (platform !== "win32") {
    signalProcess(pid, signal);
    return;
  }
  const exec = io.execFile ?? ((file: string, args: readonly string[]) => {
    execFileSync(file, [...args], { stdio: "ignore", timeout: 5_000, windowsHide: true });
  });
  try {
    exec(resolveTrustedWindowsTaskkillExe(), ["/PID", String(pid), "/T", "/F"]);
  } catch {
    // Fall back to the previous behavior rather than reporting a failure the old
    // code would not have reported.
    signalProcess(pid, signal);
  }
}


/** Send SIGTERM to matched processes and wait briefly; never escalates to SIGKILL. */
export function restartCodexAppServers(
  processes: readonly CodexAppServerProcess[] = listCodexAppServerProcesses(),
  io: CodexAppServerProcessIo = {},
): RestartCodexAppServersResult {
  const isAlive = io.isAlive ?? isProcessAlive;
  const kill = io.kill ?? ((pid, signal) => { defaultKillCodexAppServer(pid, signal, io); });
  const wait = io.waitExit ?? waitForExit;
  const now = io.now ?? Date.now;
  const requested = processes.map(process => process.pid);
  const stopped: number[] = [];
  const surviving: number[] = [];
  const failed: Array<{ pid: number; error: string }> = [];

  // Re-resolve immediately before signaling so a recycled PID is never killed.
  // Require the same pid+command-line identity as the original match — a new
  // Codex-shaped process that reused the PID must not receive SIGTERM.
  const liveByPid = new Map(
    listCodexAppServerProcesses(io).map(process => [process.pid, process] as const),
  );
  const signaled: CodexAppServerProcess[] = [];

  for (const proc of processes) {
    const live = liveByPid.get(proc.pid);
    if (!live || codexAppServerProcessIdentity(live) !== codexAppServerProcessIdentity(proc)) {
      // Original target exited (or identity changed); do not signal a replacement.
      if (!isAlive(proc.pid)) stopped.push(proc.pid);
      continue;
    }
    try {
      kill(proc.pid, "SIGTERM");
      signaled.push(proc);
    } catch (error) {
      if (isAlive(proc.pid)) {
        failed.push({
          pid: proc.pid,
          error: error instanceof Error ? error.message : String(error),
        });
        surviving.push(proc.pid);
      } else {
        stopped.push(proc.pid);
      }
    }
  }

  // Shared deadline so N survivors wait ~2s total, not N×2s.
  const deadline = now() + 2_000;
  for (const proc of signaled) {
    const remaining = Math.max(0, deadline - now());
    if (wait(proc.pid, remaining) || !isAlive(proc.pid)) stopped.push(proc.pid);
    else surviving.push(proc.pid);
  }

  return { requested, stopped, surviving, failed };
}

export interface AfterCatalogWriteAppServerOptions {
  restart: boolean;
  log?: Pick<Console, "log" | "error"> | null;
  io?: CodexAppServerProcessIo;
  /**
   * Pids already covered by a desktop-app restart in this same command.
   *
   * The app-server is a CHILD of the Codex desktop app on every platform, so signalling
   * it and then quitting the app interrupts the operator's in-flight turn twice in one
   * command. Excluding the desktop tree leaves the quit to do that work once.
   *
   * Standalone app-servers - the npm wrapper pair, SSH bootstraps - are not members of
   * that tree and are still signalled. An empty list means no exclusion, which is what a
   * failed discovery or probe yields: a missed exclusion costs an extra interruption, a
   * wrong one leaves a stale app-server serving a roster that no longer exists.
   */
  excludePids?: readonly number[];
  /** Restrict a stop to another lifecycle owner after handling the SSH server. */
  includeProcess?: (process: CodexAppServerProcess) => boolean;
}

export interface AfterCatalogWriteAppServerResult {
  processes: CodexAppServerProcess[];
  warned: boolean;
  restart?: RestartCodexAppServersResult;
  hint: string;
}

/** Warn about stale app-servers after catalog/cache writes, or restart them when requested. */
export function afterCatalogWriteHandleAppServers(
  options: AfterCatalogWriteAppServerOptions,
): AfterCatalogWriteAppServerResult {
  const excluded = new Set(options.excludePids ?? []);
  const hint = STALE_CODEX_APP_SERVER_HINT;
  if (!options.restart) {
    // A running process is not necessarily stale. Classify the exact process
    // enumeration that supplies the warning, and stay quiet when freshness cannot be
    // established rather than presenting an unknown observation as a known mismatch.
    const observed = computeCodexAppServerCatalogStatus(options.io ?? {});
    const starts = new Map(observed.status.processes.map(process => [process.pid, process.startedAtMs]));
    const catalogMtimeMs = observed.status.catalogMtimeMs;
    const processes = observed.processes.filter(process => !excluded.has(process.pid));
    const staleProcesses = catalogMtimeMs === null
      ? []
      : processes.filter(process => {
        const startedAtMs = starts.get(process.pid);
        return startedAtMs !== null && startedAtMs !== undefined && startedAtMs <= catalogMtimeMs;
      });
    if (staleProcesses.length === 0) return { processes, warned: false, hint };
    options.log?.error(formatStaleCodexAppServerWarning(staleProcesses));
    return { processes: staleProcesses, warned: true, hint };
  }
  const processes = listCodexAppServerProcesses(options.io)
    .filter(process => !excluded.has(process.pid) && (options.includeProcess?.(process) ?? true));
  if (processes.length === 0) {
    return { processes, warned: false, hint };
  }
  options.log?.log(
    `Stopping Codex app-server process(es): ${processes.map(process => process.pid).join(", ")} `
    + "(active turns may be interrupted).",
  );
  const restart = restartCodexAppServers(processes, options.io);
  if (restart.stopped.length > 0) {
    options.log?.log(`Stopped Codex app-server PID(s): ${restart.stopped.join(", ")}`);
  }
  for (const failure of restart.failed) {
    options.log?.error(`Failed to stop Codex app-server PID ${failure.pid}: ${failure.error}`);
  }
  if (restart.surviving.length > 0) {
    options.log?.error(
      `Codex app-server PID(s) still running after SIGTERM: ${restart.surviving.join(", ")}. `
      + "Stop them manually if the model list stays stale.",
    );
  }
  return { processes, warned: false, restart, hint };
}

/**
 * Startup-safe counterpart to {@link afterCatalogWriteHandleAppServers} (#1046).
 *
 * Service startup rewrites the catalog and the models cache, but an app-server
 * that booted earlier keeps an in-memory model list — Codex builds a static
 * manager from the catalog once and never rereads the file — so the picker shows
 * a roster that no longer exists on disk. Every check a user runs reads the file;
 * the picker renders memory.
 *
 * Two things this deliberately does NOT do, both of which the `--restart-codex`
 * path does:
 *
 * - It never signals anything. Killing an app-server on an unattended boot would
 *   interrupt whatever turn the user has in flight. A human typing
 *   `ocx sync --restart-codex` is consenting to that; a login is not.
 * - It never warns about a merely-running app-server. It asks the mtime
 *   classifier whether one is actually stale, so a boot with Codex open and a
 *   current catalog stays quiet.
 *
 * Failure is swallowed: startup synchronization is best-effort and must not stop
 * the proxy from coming up.
 *
 * Drop cached readings first so a pre-write `fresh` result cannot mask a stale
 * app-server. The proxy is already listening, so use the request collector to
 * keep serving /healthz during Windows PowerShell discovery.
 */
export async function warnIfStaleCodexAppServersAfterStartupWriteAsync(
  options: { log?: Pick<Console, "error">; io?: CodexAppServerProcessIo } = {},
): Promise<{ warned: boolean }> {
  try {
    resetCodexAppServerCatalogStateCache();
    const status = await collectCodexAppServerCatalogStateForRequest(options.io ?? {});
    if (status.state !== "stale") return { warned: false };
    options.log?.error(formatStaleCodexAppServerWarning(status.processes));
    return { warned: true };
  } catch {
    return { warned: false };
  }
}
