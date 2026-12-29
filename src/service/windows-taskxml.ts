import { WINDOWS_WRAPPER_PROTOCOL_ENV, WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE } from "./windows-wrapper-exit";
import { readFileSync, realpathSync } from "node:fs";
import { TASK, windowsServiceScriptPath, preferredWindowsLauncherPath, windowsLauncherPaths, windowsTaskXmlPath } from "./state";
import { windowsWscript } from "./windows-wscript";
import { join, win32 } from "node:path";
import { BUN_RUNTIME_PATH_ENV, BUN_RUNTIME_SOURCE_ENV } from "../lib/bun-runtime";
import { REAL_BUN_MIN_BYTES } from "../lib/bun-binary-validator.mjs";
import { serviceApiTokenFilePath } from "../lib/service-secrets";
import { windowsEnvIndirectBatchPathList, windowsEnvIndirectBatchValue } from "../lib/win-paths";
import { cachedCurrentWindowsIdentity, resolveCurrentWindowsPrincipal, WINDOWS_PRINCIPAL_LOOKUP_TIMEOUT_MS } from "../lib/windows-user-principal";
import { resolveServiceListenPort, resolvedProxyEnv } from "./definition";
import { windowsSelectorLines } from "../update/selector.mjs";
import { serviceSelector, type ServiceSelector } from "./startup-selector";
import { cliEntry, filterTransientServicePath, serviceLogPath, currentCodexSqliteHomeAbsolute, currentWindowsServiceCodexHome, currentOpenCodexHome } from "./state";

/**
 * Escape a value for the quoted `set "NAME=value"` form every wrapper assignment uses.
 * Inside the quotes cmd treats `^`, `&`, `|`, `<`, `>` and parentheses as literal, so a
 * caret must stay single: doubling it would point the variable at a different path. Percent
 * expansion still runs in a batch file, so `%` becomes `%%`. `!` is literal because the
 * wrapper runs under DisableDelayedExpansion. A quote or line break cannot be represented
 * and is dropped.
 */
function windowsBatchValue(value: string): string {
  return value
    .replace(/%/g, "%%")
    .replace(/"/g, "")
    .replace(/[\r\n]/g, "");
}

type WindowsBatchValueKind = "raw" | "path" | "pathList";

/**
 * Five-second waits for a missing OpenCodex Desktop executable before a Desktop-runtime wrapper
 * runs its package runtime (#8938): two minutes covers a Desktop update replacing the file.
 */
export const DESKTOP_RUNTIME_WAITS = 24;

/** Consecutive Desktop-runtime exits within the minute they started before the package runtime takes over. */
export const DESKTOP_RUNTIME_QUICK_EXITS = 5;

function windowsBatchSet(name: string, value: string | undefined, kind: WindowsBatchValueKind = "raw"): string | null {
  if (!value) return null;
  const rendered =
    kind === "path" ? windowsEnvIndirectBatchValue(value, windowsBatchValue)
    : kind === "pathList" ? windowsEnvIndirectBatchPathList(value, windowsBatchValue)
    : windowsBatchValue(value);
  return `set "${name}=${rendered}"`;
}

function taskXmlString(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * RunLevel check. Schema default is LeastPrivilege (omitted on export). Elevated
 * `schtasks /create` often rewrites the registered task to HighestAvailable even when
 * the source XML asked for LeastPrivilege — still InteractiveToken / same user.
 * Keep accepting HighestAvailable here: rejecting it would false-fail healthy elevated
 * installs, and windowsTaskRegistrationHealthy tests encode that contract.
 */
function taskXmlRunLevelAcceptable(principal: string): boolean {
  if (taskXmlHasPrefixedTag(principal, "RunLevel")) return false;
  const count = taskXmlElementCount(principal, "RunLevel");
  if (count === 0) return true;
  if (count > 1) return false;
  const value = new RegExp(`<RunLevel(?:\\s[^>]*?)?>\\s*([^<]*?)\\s*<\\/RunLevel>`, "i").exec(principal)?.[1]?.trim().toLowerCase();
  return value === "leastprivilege" || value === "highestavailable";
}

// #1942/#1849: a power loss between the two renames of an update leaves no package folder. This wrapper lives outside
// the package tree, so it can put the previous version back when the launcher itself is gone.
const packageRestoreLines = [
  ":restore_backup",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] install incomplete - looking for a transactional-update backup to restore',
  // Every updater swaps whole folders, so an interrupted swap leaves none. A folder that is there, even an
  // incomplete one, belongs to somebody else, such as an npm install that is still running.
  'if exist "%OCX_PKG_DIR%" goto no_backup',
  // While a state restore of any update is unfinished, or its record cannot be read, some files are from before the
  // update and some from after it, and no version may be put back over them. This is unfinishedRestore in
  // src/update/npm-state-snapshot.mjs: only an attempt without both files, or with one of these three states, is safe.
  // A fence is one line that starts with these fields, names one state and ends with a value. Any other text counts as
  // unfinished. This is no JSON parser: the updater replaces the file as a whole, and a program that could parse it would be
  // one more thing that has to work here. "find" writes the line end of Windows, without which findstr knows no end of a line.
  'set "OCX_RESTORE_OPEN="',
  // A folder that may not be listed looks like an empty one to "for" and "if exist".
  'if exist "%OPENCODEX_HOME%\\backups" (dir /a "%OPENCODEX_HOME%\\backups" >nul 2>&1 || set "OCX_RESTORE_OPEN=1")',
  'for /d %%S in ("%OPENCODEX_HOME%\\backups\\update-*") do for /f "tokens=1* delims=-" %%T in ("%%~nxS") do (',
  '  dir /a "%%S" >nul 2>&1 || set "OCX_RESTORE_OPEN=1"',
  '  if exist "%%S\\update-snapshot-fence.json" (',
  "    findstr /r " + ["creating", "incomplete", "complete"].map(state => '/c:"^{.schema.:1,.attemptId.:.%%U.,.state.:.' + state + '.[,}]"').join(" ")
    + ' "%%S\\update-snapshot-fence.json" >nul 2>&1 || set "OCX_RESTORE_OPEN=1"',
  '    findstr /r /c:".state.:.in-progress." /c:".state.:.failed." "%%S\\update-snapshot-fence.json" >nul 2>&1 && set "OCX_RESTORE_OPEN=1"',
  '    "%SystemRoot%\\System32\\find.exe" /v "" <"%%S\\update-snapshot-fence.json" | findstr /r /c:"[^:,{]}$" >nul 2>&1 || set "OCX_RESTORE_OPEN=1"',
  '  ) else if exist "%%S\\update-snapshot-manifest.json" set "OCX_RESTORE_OPEN=1"',
  ")",
  "if defined OCX_RESTORE_OPEN goto restore_open",
  'if exist "%OCX_PKG_DIR%\\..\\.ocx-restore" goto restore_kept',
  // Without that file a journal says that no swap was interrupted. Older backups are from before it.
  'if exist "%OPENCODEX_HOME%\\update\\journal.json" goto no_backup',
  'for /f "delims=" %%B in (\'dir /b /ad /o-n "%OCX_PKG_DIR%\\..\\.ocx-backup-*" 2^>nul\') do (',
  '  if exist "%OCX_PKG_DIR%\\..\\%%B\\opencodex\\package.json" (',
  '    move "%OCX_PKG_DIR%\\..\\%%B\\opencodex" "%OCX_PKG_DIR%" >nul 2>&1',
  '    if exist "%OCX_PKG_DIR%\\package.json" (',
  "      goto backup_restored",
  "    )",
  "  )",
  ")",
  "goto no_backup",
  // The updater names the one folder to put back before it moves anything (markRestorable in src/update/lkg.mjs).
  // The name is only compared, and nothing from the kept version runs, because this process holds the service token.
  ":restore_kept",
  // The updater may still be alive between its renames, which takes it an instant.
  "ping -n 6 127.0.0.1 >nul",
  'if exist "%OCX_PKG_DIR%" goto no_backup',
  'for /f "delims=" %%B in (\'dir /b /ad "%OCX_PKG_DIR%\\..\\.ocx-lkg-*" 2^>nul\') do (',
  '  findstr /l /x /c:"%%B" "%OCX_PKG_DIR%\\..\\.ocx-restore" >nul 2>&1 && ren "%OCX_PKG_DIR%\\..\\%%B" "opencodex" >nul 2>&1 && goto kept_restored',
  ")",
  ":no_backup",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] no restorable backup found',
  "goto :eof",
  ":restore_open",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] nothing was put back, because restoring the settings from before an update is not finished',
  "goto :eof",
  // Unlike "move", "ren" fails when a package folder came back in the meantime. Bun starts next, without the launcher
  // that would remove the file.
  ":kept_restored",
  'del /f /q "%OCX_PKG_DIR%\\..\\.ocx-restore" >nul 2>&1',
  ":backup_restored",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from transactional-update backup',
  "goto :eof",
];

// A Desktop runtime has no package folder, so OCX_PKG_DIR is unset and this restores nothing. The lines stay exactly
// as v2.100.38 wrote them: src/service-manager-probe.ts recognizes an installed wrapper of a release by this text, and
// an unrecognized one makes the ownership of the service unknown.
const standaloneRestoreLines = [
  ":restore_backup",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] install incomplete - looking for a transactional-update backup to restore',
  'for /f "delims=" %%B in (\'dir /b /ad /o-n "%OCX_PKG_DIR%\\..\\.ocx-backup-*" 2^>nul\') do (',
  '  if exist "%OCX_PKG_DIR%\\..\\%%B\\opencodex\\package.json" (',
  '    if exist "%OCX_PKG_DIR%" rmdir /s /q "%OCX_PKG_DIR%" 2>nul',
  '    move "%OCX_PKG_DIR%\\..\\%%B\\opencodex" "%OCX_PKG_DIR%" >nul 2>&1',
  '    if exist "%OCX_PKG_DIR%\\package.json" (',
  "      goto backup_restored",
  "    )",
  "  )",
  ")",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] no restorable backup found',
  "goto :eof",
  ":backup_restored",
  '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from transactional-update backup',
  "goto :eof",
];

/**
 * Batch wrapper the scheduled task runs: restarts the proxy on exit, restores a transactional-update
 * backup when the install is gone, and waits while bundled Bun is still npm's placeholder.
 *
 * A wrapper that runs an OpenCodex Desktop installation's ocx.exe (#8938) also carries the package
 * runtime it was installed from. When the Desktop executable is missing it waits for it (a Desktop
 * update replaces the file), then runs the package runtime so an uninstalled Desktop does not take
 * the service down; the next loop prefers the Desktop executable again once it exists.
 */
export function buildWindowsServiceScript(
  entry = cliEntry(),
  port = resolveServiceListenPort(),
  proxyEnv: { name: string; value: string }[] = resolvedProxyEnv(),
  options: { desktopRuntimeWaits?: number; desktopRuntimeQuickExits?: number; selector?: ServiceSelector | null } = {},
): string {
  // Provenance rides along with the entry: a second durableBunRuntime() call here could
  // resolve differently from the binary the caller actually baked.
  const { bun, bunRuntimeSource, cli } = entry;
  // Only the standalone (Desktop) form carries a fallback; the package form already is one.
  const fallback = !cli ? entry.fallback : undefined;
  const waits = options.desktopRuntimeWaits ?? DESKTOP_RUNTIME_WAITS;
  const quickExits = options.desktopRuntimeQuickExits ?? DESKTOP_RUNTIME_QUICK_EXITS;
  const path = filterTransientServicePath(process.env.PATH ?? "", ";", "win32");
  // The forms with a Desktop runtime have none. Their text stays that of v2.100.38 (src/service-manager-probe.ts).
  const selector = options.selector === undefined ? serviceSelector({ bun, cli }) : options.selector;
  const selectorLines = cli && selector ? windowsSelectorLines({
    ...selector, port, logVariable: "OCX_SERVICE_LOG",
    escape: value => windowsEnvIndirectBatchValue(value, windowsBatchValue),
  }) : null;
  const lines = [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'set "ERRORLEVEL="',
    // The wrapper console is hidden by the wscript launcher (window style 0), so switching
    // it to UTF-8 is safe (no leak into user shells) and lets cmd parse UTF-8 remnants.
    "chcp 65001 >nul",
    windowsBatchSet("OCX_SERVICE", "1"),
    windowsBatchSet(WINDOWS_WRAPPER_PROTOCOL_ENV, "1"),
    windowsBatchSet(BUN_RUNTIME_SOURCE_ENV, bunRuntimeSource),
    windowsBatchSet(BUN_RUNTIME_PATH_ENV, bun, "path"),
    windowsBatchSet("PATH", path, "pathList"),
    windowsBatchSet("CODEX_HOME", currentWindowsServiceCodexHome()),
    windowsBatchSet("CODEX_SQLITE_HOME", currentCodexSqliteHomeAbsolute("windows")),
    windowsBatchSet("OPENCODEX_HOME", currentOpenCodexHome()),
    ...proxyEnv.map(({ name, value }) => windowsBatchSet(name, value)),
    // Absolute like the homes above: a profile-variable form could read the token, or write
    // the log, under another profile than the home the proxy is pinned to.
    windowsBatchSet("OCX_API_TOKEN_FILE", serviceApiTokenFilePath()),
    windowsBatchSet("OCX_SERVICE_LOG", serviceLogPath()),
    windowsBatchSet("OCX_BUN", bun, "path"),
    windowsBatchSet("OCX_CLI", cli ?? undefined, "path"),
    fallback ? windowsBatchSet("OCX_FALLBACK_BUN", fallback.bun, "path") : null,
    fallback ? windowsBatchSet("OCX_FALLBACK_CLI", fallback.cli, "path") : null,
    // Standalone executables have no npm package tree; recovery is "replace the executable", so no OCX_PKG_DIR/restore_backup wiring.
    // Package root for the transactional-update restore path (#1942): cli is
    // <pkg>\src\cli\index.ts, so the package dir is three levels up.
    cli ? 'for %%I in ("%OCX_CLI%\\..\\..\\..") do set "OCX_PKG_DIR=%%~fI"' : null,
    'if exist "%OCX_API_TOKEN_FILE%" (',
    '  set /p OPENCODEX_API_AUTH_TOKEN=<"%OCX_API_TOKEN_FILE%"',
    ")",
    ":loop",
    '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] opencodex service wrapper start',
    '>>"%OCX_SERVICE_LOG%" echo bun="%OCX_BUN%"',
    `>>"%OCX_SERVICE_LOG%" echo bun_source="${bunRuntimeSource}"`,
    '>>"%OCX_SERVICE_LOG%" echo cli="%OCX_CLI%"',
    '>>"%OCX_SERVICE_LOG%" echo opencodex_home="%OPENCODEX_HOME%"',
    '>>"%OCX_SERVICE_LOG%" echo codex_home="%CODEX_HOME%"',
    '>>"%OCX_SERVICE_LOG%" echo token_file="%OCX_API_TOKEN_FILE%"',
    // Ahead of the checks below, because the package folder may be missing.
    ...(selectorLines?.before ?? []),
    // The package backup restore needs OCX_PKG_DIR, which a Desktop-runtime wrapper never has.
    fallback ? null : 'if not exist "%OCX_BUN%" (',
    fallback ? null : "  call :restore_backup",
    fallback ? null : ")",
    // Locale dates can contain parentheses. Keep timestamp expansion outside blocks.
    fallback ? 'if not exist "%OCX_BUN%" goto desktop_missing' : 'if not exist "%OCX_BUN%" goto bun_missing',
    // An in-place npm install extracts the bun package's tiny placeholder before its postinstall
    // swaps in the real binary. Executing it fails with exit 216 and, in an interactive session,
    // a modal "Unsupported 16-Bit Application" dialog that blocks this loop until dismissed.
    // The install can also remove the file between the exist check and this read; an empty size
    // would turn the comparison into a syntax error that ends the wrapper.
    'set "OCX_BUN_BYTES="',
    'for %%F in ("%OCX_BUN%") do set "OCX_BUN_BYTES=%%~zF"',
    // A Desktop image that cannot be read or is cut short (an installer mid-write) counts as missing.
    fallback ? 'if not defined OCX_BUN_BYTES goto desktop_missing' : 'if not defined OCX_BUN_BYTES goto bun_not_ready',
    fallback ? `if %OCX_BUN_BYTES% LSS ${REAL_BUN_MIN_BYTES} goto desktop_missing` : `if %OCX_BUN_BYTES% LSS ${REAL_BUN_MIN_BYTES} goto bun_not_ready`,
    fallback ? 'set "OCX_DESKTOP_WAITS=0"' : null,
    fallback ? 'set "OCX_FALLBACK_ACTIVE="' : null,
    fallback ? 'set "OCX_LAUNCH_MINUTE=%TIME:~0,5%"' : null,
    cli ? 'if not exist "%OCX_CLI%" (' : null,
    cli ? "  call :restore_backup" : null,
    cli ? ")" : null,
    cli ? 'if not exist "%OCX_CLI%" goto cli_missing' : null,
    cli ? `"%OCX_BUN%" "%OCX_CLI%" start --port ${port} >>"%OCX_SERVICE_LOG%" 2>&1` : `"%OCX_BUN%" start --port ${port} >>"%OCX_SERVICE_LOG%" 2>&1`,
    // Stop commands kill the wrapper; a zero child exit alone is not a stop request.
    `if "%ERRORLEVEL%"=="${WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE}" goto stopped`,
    '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s',
    // A Desktop runtime that keeps exiting within the minute it started is treated as broken.
    fallback ? 'if not defined OCX_DESKTOP_EXITS set "OCX_DESKTOP_EXITS=0"' : null,
    fallback ? 'if not "%OCX_LAUNCH_MINUTE%"=="%TIME:~0,5%" set "OCX_DESKTOP_EXITS=0"' : null,
    fallback ? 'if "%OCX_LAUNCH_MINUTE%"=="%TIME:~0,5%" set /a OCX_DESKTOP_EXITS+=1' : null,
    fallback ? `if %OCX_DESKTOP_EXITS% GEQ ${quickExits} goto desktop_failing` : null,
    // `timeout` needs console stdin and dies with "Input redirection is not supported"
    // under Task Scheduler, turning the 5s cooldown into a hot restart loop; ping doesn't.
    "ping -n 6 127.0.0.1 >nul",
    "goto loop",
    ":stopped",
    "endlocal",
    "exit /b 0",
    ":bun_not_ready",
    '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] bundled Bun is not ready (%OCX_BUN_BYTES% bytes, npm placeholder or mid-install); waiting for its postinstall, retrying in 5s - if this persists, reinstall opencodex with bun scripts allowed',
    "ping -n 6 127.0.0.1 >nul",
    "goto loop",
    // #8938: the Desktop executable is gone. A Desktop update replaces it within a few seconds, so
    // wait first; after the waits run the package runtime with its own provenance, in a setlocal so
    // the next loop starts the Desktop executable with the wrapper's original markers.
    fallback ? ":desktop_missing" : null,
    // Once the package runtime has taken over it keeps serving until the Desktop executable is back.
    fallback ? "if defined OCX_FALLBACK_ACTIVE goto fallback_run" : null,
    fallback ? "set /a OCX_DESKTOP_WAITS+=1" : null,
    fallback ? `if %OCX_DESKTOP_WAITS% GTR ${waits} goto fallback_run` : null,
    fallback ? '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] the OpenCodex Desktop runtime is missing (for example during a Desktop update); retrying in 5s' : null,
    fallback ? "ping -n 6 127.0.0.1 >nul" : null,
    fallback ? "goto loop" : null,
    fallback ? ":desktop_failing" : null,
    fallback ? '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] the OpenCodex Desktop runtime keeps exiting right after it starts' : null,
    fallback ? ":fallback_run" : null,
    fallback ? 'set "OCX_DESKTOP_WAITS=0"' : null,
    fallback ? 'set "OCX_DESKTOP_EXITS=0"' : null,
    fallback ? 'set "OCX_FALLBACK_ACTIVE=1"' : null,
    fallback ? '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] starting the opencodex package runtime instead of the OpenCodex Desktop runtime' : null,
    fallback ? 'if not exist "%OCX_FALLBACK_BUN%" goto bun_missing' : null,
    fallback ? 'if not exist "%OCX_FALLBACK_CLI%" goto bun_missing' : null,
    fallback ? 'set "OCX_BUN_BYTES="' : null,
    fallback ? 'for %%F in ("%OCX_FALLBACK_BUN%") do set "OCX_BUN_BYTES=%%~zF"' : null,
    fallback ? "if not defined OCX_BUN_BYTES goto bun_not_ready" : null,
    fallback ? `if %OCX_BUN_BYTES% LSS ${REAL_BUN_MIN_BYTES} goto bun_not_ready` : null,
    fallback ? "call :fallback_start" : null,
    fallback ? `if "%ERRORLEVEL%"=="${WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE}" goto stopped` : null,
    fallback ? '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s' : null,
    fallback ? "ping -n 6 127.0.0.1 >nul" : null,
    fallback ? "goto loop" : null,
    fallback ? ":fallback_start" : null,
    fallback ? "setlocal" : null,
    fallback ? `set "${BUN_RUNTIME_SOURCE_ENV}=bundled"` : null,
    fallback ? `set "${BUN_RUNTIME_PATH_ENV}=%OCX_FALLBACK_BUN%"` : null,
    fallback ? `"%OCX_FALLBACK_BUN%" "%OCX_FALLBACK_CLI%" start --port ${port} >>"%OCX_SERVICE_LOG%" 2>&1` : null,
    fallback ? "endlocal & exit /b %ERRORLEVEL%" : null,
    ":bun_missing",
    '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] installation is incomplete: bundled Bun is missing; reinstall opencodex, then run ocx service repair',
    "exit /b 3",
    cli ? ":cli_missing" : null,
    cli ? '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] installation is incomplete: CLI entry is missing; reinstall opencodex, then run ocx service repair' : null,
    cli ? "exit /b 3" : null,
    "",
    ...(cli ? packageRestoreLines : standaloneRestoreLines),
    ...(selectorLines?.routines ?? []),
  ].filter((line): line is string => Boolean(line));
  return `${lines.join("\r\n")}\r\n`;
}

export function buildWindowsSchtasksCreateArgs(script = windowsServiceScriptPath()): string[] {
  const xml = script === windowsServiceScriptPath() ? windowsTaskXmlPath() : `${script}.xml`;
  return ["/create", "/tn", TASK, "/xml", xml, "/f"];
}

/** Build the fixed scheduler-create command from an explicit staged XML document. */
export function buildWindowsSchtasksCreateArgsForXml(xml: string, replace = true): string[] {
  return ["/create", "/tn", TASK, "/xml", xml, ...(replace ? ["/f"] : [])];
}

/**
 * VBS launcher that starts the batch wrapper with a hidden window (style 0).
 * bWaitOnReturn=True keeps wscript.exe resident for the wrapper's lifetime so the
 * scheduled task stays "running": MultipleInstancesPolicy=IgnoreNew keeps preventing
 * duplicates and `schtasks /end` still has a live task instance to stop. Without the
 * launcher, the console batch action shows a closable cmd window in the interactive
 * session (issue #165). VBS string literals escape `"` as `""`.
 */
export function buildWindowsLauncherVbs(script = windowsServiceScriptPath()): string {
  const escaped = script.replace(/"/g, '""');
  const lines = [
    "' OpenCodex service launcher — runs the batch wrapper with a hidden window.",
    "' Generated by `ocx service install`; do not edit.",
    'Set shell = CreateObject("WScript.Shell")',
    // WshShell.Run(command, windowStyle 0 = hidden, bWaitOnReturn True = stay resident).
    `shell.Run """${escaped}""", 0, True`,
  ];
  return `${lines.join("\r\n")}\r\n`;
}

function windowsTaskDescription(attemptNonce?: string): string {
  return attemptNonce
    ? `OpenCodex proxy service wrapper; install-attempt=${attemptNonce}`
    : "OpenCodex proxy service wrapper";
}

/**
 * Session transitions that must be able to bring the proxy back.
 *
 * The task runs under `InteractiveToken`, so the proxy lives inside the interactive session
 * and Windows tears it down with that session — the wrapper records the kill as exit code
 * 1073807364 (`STATUS_CONTROL_C_EXIT`). With `LogonTrigger` as the only trigger there was no
 * recovery path short of a fresh logon, so signing out of a Remote Desktop session left the
 * proxy down until the next interactive logon. On one machine's logs 19 such kills produced
 * gaps of up to ~60 hours.
 *
 * These triggers do not stop the kill; they make it recoverable at the next connect. Console
 * transitions are included because a local session can be disconnected the same way, and
 * `MultipleInstancesPolicy=IgnoreNew` keeps a still-running proxy from being started twice.
 */
const WINDOWS_SESSION_RECOVERY_STATE_CHANGES = [
  "RemoteConnect",
  "SessionUnlock",
  "ConsoleConnect",
] as const;

/**
 * How the registered task gets a logon session.
 *
 * `interactive` is what `ocx service install` registers: `InteractiveToken` plus the logon and
 * session-recovery triggers above, so the proxy lives in a signed-in user's session.
 *
 * `headless` is the shape an operator registers on a host nobody signs into: the run-as
 * account's `S4U` logon (no stored password, `LeastPrivilege`) started by a `BootTrigger`, with
 * an optional boot delay. An `InteractiveToken` task cannot launch without an interactive session
 * (Task Scheduler reports 0x41303), so on such a host the headless shape is the only one that
 * serves. OpenCodex never creates it on its own; once a recognized headless registration exists,
 * install, repair and restart keep it instead of rewriting it to `InteractiveToken`.
 */
export type WindowsTaskLaunchMode =
  | { readonly kind: "interactive" }
  | WindowsTaskHeadlessLaunchMode;

export interface WindowsTaskHeadlessLaunchMode {
  readonly kind: "headless";
  /** The BootTrigger `<Delay>` (an XML duration such as `PT30S`), or null for none. */
  readonly bootDelay: string | null;
}

export const WINDOWS_TASK_INTERACTIVE_MODE: WindowsTaskLaunchMode = Object.freeze({ kind: "interactive" });

/**
 * The boot delays a headless registration may carry: whole days, hours, minutes and seconds.
 * Strict on purpose: the value is copied into a re-rendered registration, so anything this
 * pattern does not describe fails closed instead of reaching `schtasks /create`.
 */
const WINDOWS_TASK_BOOT_DELAY = /^P(?!$)(?:\d{1,6}D)?(?:T(?=\d)(?:\d{1,6}H)?(?:\d{1,6}M)?(?:\d{1,6}S)?)?$/;

function windowsTaskTriggersXml(mode: WindowsTaskLaunchMode, sessionUserIdElement: string): string {
  if (mode.kind === "headless") {
    // bootTriggerType orders the inherited Enabled before its own Delay.
    const delay = mode.bootDelay === null ? "" : `\n      <Delay>${taskXmlString(mode.bootDelay)}</Delay>`;
    return `<BootTrigger>
      <Enabled>true</Enabled>${delay}
    </BootTrigger>`;
  }
  return `<LogonTrigger>
      <Enabled>true</Enabled>${sessionUserIdElement}
    </LogonTrigger>
    ${WINDOWS_SESSION_RECOVERY_STATE_CHANGES.map(stateChange => `<SessionStateChangeTrigger>
      <Enabled>true</Enabled>${sessionUserIdElement}
      <StateChange>${stateChange}</StateChange>
    </SessionStateChangeTrigger>`).join("\n    ")}`;
}

export function buildWindowsTaskXml(
  script = windowsServiceScriptPath(),
  launcher = preferredWindowsLauncherPath(),
  attemptNonce?: string,
  sessionTriggerUserId = cachedCurrentWindowsIdentity()?.sid,
  mode: WindowsTaskLaunchMode = WINDOWS_TASK_INTERACTIVE_MODE,
): string {
  if (mode.kind === "headless") {
    // S4U logs the named account on without a password; there is no session to inherit an
    // account from, so an unnamed principal is not a headless task at all.
    if (!sessionTriggerUserId) throw new Error("A headless Task Scheduler registration requires the run-as account SID.");
    if (mode.bootDelay !== null && !WINDOWS_TASK_BOOT_DELAY.test(mode.bootDelay)) {
      throw new Error("A headless Task Scheduler registration carries an unsupported boot delay.");
    }
  }
  const escapedWscript = taskXmlString(windowsWscript());
  // Escape the launcher path independently for the <Arguments> element; quoting it
  // keeps spaces intact, and /b (batch mode) suppresses script error popups.
  const escapedLauncherArgs = taskXmlString(`/b /nologo "${launcher}"`);
  // `UserId` is optional in the schema, and omitting it makes a SessionStateChangeTrigger
  // fire for ANY account's session change. An unscoped LogonTrigger is read as "any user's
  // logon", which a non-elevated user may not register: schtasks /create answers "Access is
  // denied" for a task whose design (InteractiveToken + LeastPrivilege) needs no elevation
  // (#4425). Production registration resolves and passes the installing account SID
  // explicitly; the optional parameter remains only for deterministic builders/tests, and
  // the live validator rejects an unscoped recovery trigger.
  const sessionUserIdElement = sessionTriggerUserId
    ? `\n      <UserId>${taskXmlString(sessionTriggerUserId)}</UserId>`
    : "";
  // principalType orders UserId before LogonType. Only the headless principal names its account:
  // the interactive one runs as whoever's session the scoped triggers above start it in.
  const principalXml = mode.kind === "headless"
    ? `<UserId>${taskXmlString(sessionTriggerUserId!)}</UserId>
      <LogonType>S4U</LogonType>`
    : "<LogonType>InteractiveToken</LogonType>";
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${taskXmlString(windowsTaskDescription(attemptNonce))}</Description>
  </RegistrationInfo>
  <Triggers>
    ${windowsTaskTriggersXml(mode, sessionUserIdElement)}
  </Triggers>
  <Principals>
    <Principal id="Author">
      ${principalXml}
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapedWscript}</Command>
      <Arguments>${escapedLauncherArgs}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export type ExpectedWindowsTaskUserId = string | readonly string[];

export function cachedWindowsTaskUserIds(): readonly string[] | null {
  const identity = cachedCurrentWindowsIdentity();
  return identity ? [identity.sid, identity.name] : null;
}

export function resolvedWindowsTaskSid(): string {
  let identity = cachedCurrentWindowsIdentity();
  if (!identity) {
    const principal = resolveCurrentWindowsPrincipal(WINDOWS_PRINCIPAL_LOOKUP_TIMEOUT_MS);
    identity = cachedCurrentWindowsIdentity();
    if (!identity && /^\*S-1-(?:\d+-)+\d+$/i.test(principal)) return principal.slice(1).toUpperCase();
  }
  if (!identity) throw new Error("Windows Task Scheduler identity could not be resolved.");
  return identity.sid;
}

/** Render the exact UTF-16 task document published by production registration paths. */
export function buildWindowsTaskXmlDocument(
  script = windowsServiceScriptPath(),
  launcher = preferredWindowsLauncherPath(),
  attemptNonce?: string,
  sessionTriggerUserId = resolvedWindowsTaskSid(),
  mode: WindowsTaskLaunchMode = WINDOWS_TASK_INTERACTIVE_MODE,
): string {
  return `\uFEFF${buildWindowsTaskXml(script, launcher, attemptNonce, sessionTriggerUserId, mode)}`;
}

export function taskXmlSection(xml: string, tag: string): string {
  return new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i").exec(xml)?.[1] ?? "";
}

/** Drop comments and CDATA so a commented-out decoy cannot satisfy any check. */
export function taskXmlWithoutCommentsAndCdata(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
}

/**
 * Count occurrences of an unprefixed tag, including the self-closing form. The
 * element boundary matters: `<EnabledExtra>` must not count as `Enabled`.
 */
export function taskXmlElementCount(xml: string, tag: string): number {
  return xml.match(new RegExp(`<${tag}(?:\\s[^>]*?)?\\s*\\/?>`, "gi"))?.length ?? 0;
}

/**
 * True when a namespace-prefixed form of the tag appears. A prefixed element bound
 * to the task namespace carries a real value, but this module parses by regex and
 * cannot resolve prefixes — so it fails closed instead of reading the element as
 * absent (which would silently apply the schema default).
 */
function taskXmlHasPrefixedTag(xml: string, tag: string): boolean {
  return new RegExp(`<[A-Za-z_][\\w.-]*:${tag}(?:[\\s/>])`, "i").test(xml);
}

/**
 * Compare an element that Task Scheduler may omit when exporting a registered task.
 * Absence means the documented schema default (#432); a present element must still
 * match exactly, so a malformed or explicitly unsafe value never reads as healthy.
 */
/**
 * Decode XML's five predefined entities, exactly once.
 *
 * Task Scheduler re-encodes element text when it exports a task, so a needle we
 * escaped ourselves can never match its output (#608). Compare decoded values
 * instead of encoded ones.
 *
 * The single pass is the point: decoding twice would turn `&amp;quot;` into `"`,
 * letting a doubly-encoded value impersonate the expected launcher path.
 */
function taskXmlDecodeEntities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => (
    name === "amp" ? "&"
      : name === "lt" ? "<"
        : name === "gt" ? ">"
          : name === "quot" ? "\""
            : "'"
  ));
}

/**
 * Exactly one unprefixed `<tag>` whose DECODED text equals `expected`.
 *
 * Unlike taskXmlOptionalValueEquals(), an absent element is NOT a pass: these
 * elements name what actually gets executed, so a missing <Command>/<Arguments>
 * must fail the health check rather than inherit a schema default.
 */
function taskXmlDecodedValueEquals(xml: string, tag: string, expected: string): boolean {
  // Same reasoning as the optional helper: `<t:Arguments>` must not read as absent.
  if (taskXmlHasPrefixedTag(xml, tag)) return false;
  if (taskXmlElementCount(xml, tag) !== 1) return false;
  // `[^<]*` refuses nested markup, so a decoy inside a child element cannot match.
  const value = new RegExp(`<${tag}(?:\\s[^>]*?)?>([^<]*)<\\/${tag}>`, "i").exec(xml)?.[1];
  if (value === undefined) return false;
  return taskXmlDecodeEntities(value).trim().toLowerCase() === expected.trim().toLowerCase();
}

/**
 * Characters a console code page substitutes when it cannot carry the original.
 * Windows writes `?` per unrepresentable character, some layers write U+FFFD, and a
 * few drop them entirely.
 */
const CODE_PAGE_SUBSTITUTIONS = /^[?\uFFFD]*$/;

/**
 * Compare a value that OpenCodex itself wrote against what `schtasks /query /xml` read
 * back, tolerating ONLY the characters the console code page could not carry.
 *
 * `runFile` already reads the query as bytes, so this is not a spawn-decoding bug: the
 * conversion happens inside `schtasks` before the bytes exist. A profile named outside
 * the active code page — `C:\\Users\\김병준\\...` — comes back as `C:\\Users\\???\\...`, so an
 * exact comparison rejected a registration this process had just created correctly and
 * `ocx service install` rolled it back (#3064).
 *
 * The tolerance is deliberately narrow. Each unrepresentable RUN in the expected value
 * may match only a run of substitution characters — never arbitrary text, and never a
 * path separator. A wildcard as wide as `[^\\\\/]*` would leave a fully non-ASCII segment with
 * no anchors at all, so `C:\\Users\\김병준\\x.vbs` would match `C:\\Users\\Admin\\x.vbs` and this
 * process would adopt, repair, or delete another account's task. Accepting a foreign
 * live task is a worse failure than the rollback this fixes.
 */
function taskXmlLossyValueEquals(reported: string, expected: string): boolean {
  const a = reported.trim().toLowerCase();
  const b = expected.trim().toLowerCase();
  if (a === b) return true;
  // Nothing unrepresentable in the expectation means there was nothing to mangle,
  // so any difference is a real one.
  if (!/[^\x00-\x7F]/.test(b)) return false;
  const parts = b.split(/([^\x00-\x7F]+)/);
  let rest = a;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (i % 2 === 0) {
      // Literal ASCII run: it must be present verbatim, which is what keeps every
      // directory boundary and file name in the path verified.
      if (!rest.startsWith(part)) return false;
      rest = rest.slice(part.length);
      continue;
    }
    // Unrepresentable run: consume only substitution characters, and stop at the
    // next literal so a trailing run cannot swallow the remainder of the string.
    const next = parts[i + 1] ?? "";
    const end = next === "" ? rest.length : rest.indexOf(next);
    if (end < 0) return false;
    if (!CODE_PAGE_SUBSTITUTIONS.test(rest.slice(0, end))) return false;
    rest = rest.slice(end);
  }
  return rest === "";
}

function taskXmlDecodedLossyValueEquals(xml: string, tag: string, expected: string): boolean {
  if (taskXmlHasPrefixedTag(xml, tag)) return false;
  if (taskXmlElementCount(xml, tag) !== 1) return false;
  const value = new RegExp(`<${tag}(?:\\s[^>]*?)?>([^<]*)<\\/${tag}>`, "i").exec(xml)?.[1];
  if (value === undefined) return false;
  return taskXmlLossyValueEquals(taskXmlDecodeEntities(value), expected);
}

/** Accept only the single Exec action emitted for this launcher's task. */
export function windowsTaskActionMatches(
  xml: string,
  launcher: string,
  wscript = windowsWscript(),
  allowLossyPaths = false,
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data")
    || taskXmlHasPrefixedTag(scrubbed, "Actions") || taskXmlHasPrefixedTag(scrubbed, "Exec")
    || taskXmlElementCount(scrubbed, "Actions") !== 1 || taskXmlElementCount(scrubbed, "Exec") !== 1) return false;
  const actions = taskXmlSection(scrubbed, "Actions");
  const exec = /<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/i.exec(actions);
  if (!exec || actions.replace(exec[0], "").trim() !== "") return false;
  const equals = allowLossyPaths ? taskXmlDecodedLossyValueEquals : taskXmlDecodedValueEquals;
  return equals(exec[1]!, "Command", wscript)
    && equals(exec[1]!, "Arguments", `/b /nologo "${launcher}"`);
}

export function taskXmlOptionalValueEquals(xml: string, tag: string, expected: string): boolean {
  // Check the prefixed form first: treating `<t:Enabled>false</t:Enabled>` as an
  // omission would turn an explicitly disabled task into a healthy one.
  if (taskXmlHasPrefixedTag(xml, tag)) return false;
  const count = taskXmlElementCount(xml, tag);
  if (count === 0) return true;
  if (count > 1) return false;
  const value = new RegExp(`<${tag}(?:\\s[^>]*?)?>\\s*([^<]*?)\\s*<\\/${tag}>`, "i").exec(xml)?.[1];
  return value?.trim().toLowerCase() === expected.toLowerCase();
}

/** True only when the exported live task carries this install attempt's nonce. */
export function windowsTaskRegistrationOwnedByAttempt(xml: string, attemptNonce: string): boolean {
  if (!attemptNonce) return false;
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data")) return false;
  if (taskXmlHasPrefixedTag(scrubbed, "RegistrationInfo")) return false;
  if (taskXmlElementCount(scrubbed, "RegistrationInfo") !== 1) return false;
  const registrationInfo = taskXmlSection(scrubbed, "RegistrationInfo");
  return taskXmlDecodedValueEquals(
    registrationInfo,
    "Description",
    windowsTaskDescription(attemptNonce),
  );
}

/**
 * Every session-recovery trigger present and enabled, scoped to <Triggers>.
 *
 * Each StateChange is matched inside its OWN <SessionStateChangeTrigger> element: a document
 * carrying one disabled trigger plus a different enabled one must not pass because the two
 * halves were found in unrelated elements.
 */
export function windowsTaskHasSessionRecoveryTriggers(
  triggers: string,
  expectedUserId: ExpectedWindowsTaskUserId | undefined,
): boolean {
  const scoped = triggers.match(/<SessionStateChangeTrigger(?:\s[^>]*)?>[\s\S]*?<\/SessionStateChangeTrigger>/gi) ?? [];
  return !taskXmlHasPrefixedTag(triggers, "SessionStateChangeTrigger")
    && scoped.length === taskXmlElementCount(triggers, "SessionStateChangeTrigger")
    && scoped.every(element => windowsTaskUserIdMatches(element, expectedUserId))
    && WINDOWS_SESSION_RECOVERY_STATE_CHANGES.every(stateChange =>
    scoped.some(element =>
      taskXmlDecodedValueEquals(element, "StateChange", stateChange)
      && taskXmlOptionalValueEquals(element, "Enabled", "true")
      && windowsTaskUserIdMatches(element, expectedUserId)));
}

/** Verify the exported run-as user. Trigger scopes do not identify the task principal. */
export function windowsTaskPrincipalMatches(xml: string, expectedUserIds: readonly string[]): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (taskXmlHasPrefixedTag(scrubbed, "Principals") || taskXmlElementCount(scrubbed, "Principals") !== 1
    || taskXmlHasPrefixedTag(scrubbed, "Principal") || taskXmlElementCount(scrubbed, "Principal") !== 1) return false;
  const principal = taskXmlSection(taskXmlSection(scrubbed, "Principals"), "Principal");
  return taskXmlElementCount(principal, "GroupId") === 0 && !taskXmlHasPrefixedTag(principal, "GroupId")
    && windowsTaskUserIdMatches(principal, expectedUserIds);
}

/**
 * A principal or trigger names the expected account only when its UserId matches exactly.
 *
 * An unscoped recovery trigger is not identity proof. Production registration resolves a SID
 * before writing XML; a missing scope therefore means the fixed-name task is legacy or foreign
 * and must be refreshed from an exact legacy snapshot or preserved for manual review.
 * Treating an unknown expected identity as a wildcard would let a fresh status process accept a
 * task bound to another user's session and suppress the repair that should replace it.
 */
function windowsTaskUserIdMatches(
  element: string,
  expectedUserId: ExpectedWindowsTaskUserId | undefined,
): boolean {
  // A prefixed `<t:UserId>` is a real scope this validator cannot read: taskXmlElementCount()
  // counts only unprefixed tags, so without this the element below would look ABSENT and the
  // trigger would be accepted as unscoped even though it is bound to some other account.
  // Reject it outright rather than guess, and do so before the optional-field check.
  if (taskXmlHasPrefixedTag(element, "UserId")) return false;
  const userIdCount = taskXmlElementCount(element, "UserId");
  if (userIdCount === 0) return false;
  if (userIdCount !== 1) return false;
  if (expectedUserId === undefined) return false;
  // Scope is an identity boundary, unlike the launcher path. Newly generated tasks
  // use the locale-independent SID from cachedCurrentWindowsIdentity(), so there is
  // no reason to forgive code-page substitutions here. A lossy account-name compare
  // lets two non-ASCII users collapse to the same `???` value and can make repair
  // start another account's fixed-name task.
  const expectedValues = typeof expectedUserId === "string" ? [expectedUserId] : expectedUserId;
  return expectedValues.some(value => taskXmlDecodedValueEquals(element, "UserId", value));
}

function windowsTaskLogonScopeMatches(triggers: string, expectedUserId: ExpectedWindowsTaskUserId | undefined, legacy = false): boolean {
  if (taskXmlHasPrefixedTag(triggers, "LogonTrigger") || taskXmlElementCount(triggers, "LogonTrigger") !== 1) return false;
  const logon = taskXmlSection(triggers, "LogonTrigger");
  if (legacy && !taskXmlHasPrefixedTag(logon, "UserId") && taskXmlElementCount(logon, "UserId") === 0) return true;
  return windowsTaskUserIdMatches(logon, expectedUserId);
}

/**
 * Validate what every OpenCodex task shape shares: no Data block, an enabled task that never
 * starts twice and is never time-limited, and the single canonical launcher action.
 */
function windowsTaskCommonHealthy(
  xml: string,
  wscript = windowsWscript(),
  launcher = preferredWindowsLauncherPath(),
  { allowLossyPaths = true, allowDisabled = false }: { allowLossyPaths?: boolean; allowDisabled?: boolean } = {},
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  // taskXmlSection() takes the FIRST match and the schema allows arbitrary XML under
  // Task/Data, so a Data block placed before the real sections could shadow them.
  // We never emit Data, so its presence alone disqualifies the registration. Both
  // forms are rejected because taskXmlElementCount() ignores prefixed tags.
  if (taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data")) return false;
  // The same first-match shadowing applies to the settings themselves: a second <Settings>, or a
  // second policy or time limit inside it, could carry Parallel, a time limit or a disabled task
  // past the checks below. Exactly one of each, unprefixed (#9253).
  if (taskXmlHasPrefixedTag(scrubbed, "Settings") || taskXmlElementCount(scrubbed, "Settings") !== 1) return false;
  const settings = taskXmlSection(scrubbed, "Settings");
  for (const tag of ["MultipleInstancesPolicy", "ExecutionTimeLimit"]) {
    if (taskXmlHasPrefixedTag(settings, tag) || taskXmlElementCount(settings, tag) !== 1) return false;
  }
  return (taskXmlOptionalValueEquals(settings, "Enabled", "true")
      || (allowDisabled && taskXmlDecodedValueEquals(settings, "Enabled", "false")))
    && /<MultipleInstancesPolicy>\s*IgnoreNew\s*<\/MultipleInstancesPolicy>/i.test(settings)
    && /<ExecutionTimeLimit>\s*PT0S\s*<\/ExecutionTimeLimit>/i.test(settings)
    // Compare decoded VALUES, not encodings: Task Scheduler canonicalizes the
    // quotes we wrote as `&quot;` back to literal `"` on export, so an escaped
    // needle never matched and a healthy task read as permanently stale (#608).
    // Case-insensitive: elevated `schtasks /create` may rewrite System32 casing.
    // Lossy on purpose: both name paths under the user profile, which the query
    // cannot carry when the profile is named outside the code page (#3064). Only
    // unrepresentable characters are forgiven; every ASCII segment and every
    // separator is still matched literally.
    && windowsTaskActionMatches(xml, launcher, wscript, allowLossyPaths);
}

/** Validate the stable OpenCodex action, principal, settings, and logon trigger. */
function windowsTaskRegistrationBaseHealthy(
  xml: string,
  wscript = windowsWscript(),
  launcher = preferredWindowsLauncherPath(),
  options: { allowLossyPaths?: boolean; allowDisabled?: boolean } = {},
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  const triggers = taskXmlSection(scrubbed, "Triggers");
  const trigger = taskXmlSection(triggers, "LogonTrigger");
  const principal = taskXmlSection(scrubbed, "Principal");
  // A self-closing <LogonTrigger /> leaves an empty section, so look for the element
  // itself — scoped to <Triggers> so a decoy elsewhere cannot satisfy it.
  return taskXmlElementCount(triggers, "LogonTrigger") > 0
    && taskXmlOptionalValueEquals(trigger, "Enabled", "true")
    && /<LogonType>\s*InteractiveToken\s*<\/LogonType>/i.test(principal)
    && taskXmlRunLevelAcceptable(principal)
    && windowsTaskCommonHealthy(xml, wscript, launcher, options);
}

/** Children a headless principal may carry. RequiredPrivileges or ProcessTokenSidType would reshape its token. */
const WINDOWS_TASK_HEADLESS_PRINCIPAL_CHILDREN = ["UserId", "LogonType", "RunLevel", "DisplayName"] as const;

/**
 * Accounts a headless OpenCodex task never runs as. They are not S4U principals in a task
 * Windows itself registers (those use ServiceAccount), and a proxy started at boot with their
 * token would run every wrapper and launcher under the user's writable profile as the machine.
 */
const WINDOWS_TASK_SERVICE_ACCOUNTS: readonly string[] = [
  "s-1-5-18", "s-1-5-19", "s-1-5-20",
  "system", "localsystem", "local service", "network service",
  "nt authority\\system", "nt authority\\localsystem", "nt authority\\local service", "nt authority\\network service",
];

/** True when `xml` holds exactly the given unprefixed, single-valued children and nothing else. */
function taskXmlOnlyChildren(xml: string, tags: readonly string[]): boolean {
  let rest = xml;
  for (const tag of tags) {
    if (taskXmlHasPrefixedTag(rest, tag) || taskXmlElementCount(rest, tag) > 1) return false;
    rest = rest.replace(new RegExp(`<${tag}(?:\\s[^>]*?)?>[^<]*<\\/${tag}>`, "i"), "");
  }
  return rest.trim() === "";
}

/**
 * The headless launch mode a registration declares, or null when it is not that shape.
 *
 * Shape only — the run-as account, the action and the settings are checked by
 * windowsTaskHeadlessRegistrationHealthy(). The principal and boot trigger are strict, so a
 * re-rendered headless registration keeps both exactly:
 * - exactly one principal, `S4U`, no group, `LeastPrivilege` (or the omitted default). An
 *   elevated (`HighestAvailable`) S4U task would hand the full administrator token, with no
 *   consent prompt, to a launcher that lives in the user's writable profile, so it is not ours;
 * - exactly one enabled `BootTrigger` holding nothing but `Enabled` and an optional `Delay`.
 * Other trigger elements are tolerated exactly as the interactive shape tolerates them: they only
 * add start times for the same launcher, and `IgnoreNew` keeps a running proxy from starting
 * twice. Like an interactive re-registration, a headless one renders only the canonical trigger
 * set, so an operator-added extra trigger does not survive a rewrite.
 */
function windowsTaskHeadlessLaunchMode(xml: string): WindowsTaskHeadlessLaunchMode | null {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data")) return null;
  if (taskXmlHasPrefixedTag(scrubbed, "Principals") || taskXmlElementCount(scrubbed, "Principals") !== 1
    || taskXmlHasPrefixedTag(scrubbed, "Principal") || taskXmlElementCount(scrubbed, "Principal") !== 1) return null;
  const principal = taskXmlSection(taskXmlSection(scrubbed, "Principals"), "Principal");
  if (!taskXmlDecodedValueEquals(principal, "LogonType", "S4U")
    || !taskXmlOptionalValueEquals(principal, "RunLevel", "LeastPrivilege")
    || !taskXmlOnlyChildren(principal, WINDOWS_TASK_HEADLESS_PRINCIPAL_CHILDREN)) return null;
  if (taskXmlHasPrefixedTag(scrubbed, "Triggers") || taskXmlElementCount(scrubbed, "Triggers") !== 1) return null;
  const triggers = taskXmlSection(scrubbed, "Triggers");
  if (taskXmlHasPrefixedTag(triggers, "BootTrigger") || taskXmlElementCount(triggers, "BootTrigger") !== 1) return null;
  // Windows exports an undelayed, default-enabled AtStartup trigger as a self-closing
  // <BootTrigger />: an empty body, so enabled with no delay. No attributes: a self-closing
  // trigger carrying one (`<BootTrigger Delay="PT30S" />`) would read as undelayed and lose it
  // on a rewrite, and Windows itself writes none.
  const bootMatch = /<BootTrigger\s*(?:\/>|>([\s\S]*?)<\/BootTrigger>)/i.exec(triggers);
  if (!bootMatch) return null;
  const boot = bootMatch[1] ?? "";
  if (!taskXmlOptionalValueEquals(boot, "Enabled", "true")
    || !taskXmlOnlyChildren(boot, ["Enabled", "Delay"])) return null;
  if (taskXmlElementCount(boot, "Delay") === 0) return { kind: "headless", bootDelay: null };
  const delay = /<Delay(?:\s[^>]*?)?>([^<]*)<\/Delay>/i.exec(boot)?.[1];
  if (delay === undefined) return null;
  const bootDelay = taskXmlDecodeEntities(delay).trim();
  return WINDOWS_TASK_BOOT_DELAY.test(bootDelay) ? { kind: "headless", bootDelay } : null;
}

/**
 * A headless task is identified by its run-as account, not by a trigger scope: a BootTrigger has
 * no `UserId`, and S4U logs on exactly the principal's account. Match it exactly (never
 * code-page-folded) and refuse the machine's service accounts outright.
 */
function windowsTaskHeadlessPrincipalMatches(xml: string, expectedUserId: ExpectedWindowsTaskUserId | undefined): boolean {
  if (expectedUserId === undefined) return false;
  const expectedValues = typeof expectedUserId === "string" ? [expectedUserId] : expectedUserId;
  if (expectedValues.length === 0 || !windowsTaskPrincipalMatches(xml, expectedValues)) return false;
  const principal = taskXmlSection(taskXmlSection(taskXmlWithoutCommentsAndCdata(xml), "Principals"), "Principal");
  const userId = /<UserId(?:\s[^>]*?)?>([^<]*)<\/UserId>/i.exec(principal)?.[1];
  return userId !== undefined && !WINDOWS_TASK_SERVICE_ACCOUNTS.includes(taskXmlDecodeEntities(userId).trim().toLowerCase());
}

/**
 * Health (the default) requires a task `/run` can start: enabled, and not refusing an on-demand
 * start, since repair and restart stop the task and then start it on demand. `allowDisabled` is
 * for callers that only prove ownership of the registration — the checked stop and the launch
 * mode a rewrite keeps — and accepts a disabled or boot-only task as well.
 */
function windowsTaskHeadlessRegistrationHealthy(
  xml: string,
  wscript: string,
  launcher: string,
  expectedUserId: ExpectedWindowsTaskUserId | undefined,
  options: { allowLossyPaths?: boolean; allowDisabled?: boolean } = {},
): boolean {
  const settings = taskXmlSection(taskXmlWithoutCommentsAndCdata(xml), "Settings");
  return windowsTaskHeadlessLaunchMode(xml) !== null
    && windowsTaskHeadlessPrincipalMatches(xml, expectedUserId)
    && (options.allowDisabled === true || taskXmlOptionalValueEquals(settings, "AllowStartOnDemand", "true"))
    && windowsTaskCommonHealthy(xml, wscript, launcher, options);
}

/** The launch mode a registration declares. Nothing else is checked; pair it with a health check. */
export function windowsTaskLaunchMode(xml: string): WindowsTaskLaunchMode {
  return windowsTaskHeadlessLaunchMode(xml) ?? WINDOWS_TASK_INTERACTIVE_MODE;
}

/**
 * Whether a rewrite of this headless registration loses no start trigger: its `<Triggers>` holds
 * the single boot trigger and nothing else. Recognition tolerates extra triggers (they only add
 * start times for the same launcher), but a re-registration renders only the canonical boot
 * trigger, so repair and install refuse to rewrite a registration this is false for, rather than
 * silently drop the operator's other starts. Any remainder fails, prefixed tags included.
 */
export function windowsTaskHeadlessRewriteKeepsTriggers(xml: string): boolean {
  const triggers = taskXmlSection(taskXmlWithoutCommentsAndCdata(xml), "Triggers");
  const boot = /<BootTrigger\s*(?:\/>|>[\s\S]*?<\/BootTrigger>)/i.exec(triggers);
  return boot !== null && triggers.replace(boot[0], "").trim() === "";
}

export function windowsTaskLaunchModesEqual(a: WindowsTaskLaunchMode, b: WindowsTaskLaunchMode): boolean {
  return a.kind === "headless" ? b.kind === "headless" && a.bootDelay === b.bootDelay : b.kind === "interactive";
}

/**
 * The launch mode a rewrite of this registration must keep: headless when the registration is a
 * headless OpenCodex task of the expected account — enabled or not, since a rewrite re-enables
 * it — and interactive otherwise. Rewriting a headless task to InteractiveToken leaves a
 * sessionless host with a task that never launches.
 *
 * The action is matched against every canonical launcher (`.vbs` and `.js`), not only the one
 * this host now prefers: a headless task still running the older launcher is exactly what a
 * launcher refresh re-registers, and judging it against the preferred launcher alone would
 * re-register it as InteractiveToken.
 */
export function windowsTaskPreservedLaunchMode(
  xml: string,
  expectedUserId: ExpectedWindowsTaskUserId | null,
  wscript = windowsWscript(),
  launchers: string | readonly string[] = windowsLauncherPaths(),
): WindowsTaskLaunchMode {
  const headless = windowsTaskHeadlessLaunchMode(xml);
  if (!headless) return WINDOWS_TASK_INTERACTIVE_MODE;
  const candidates = typeof launchers === "string" ? [launchers] : launchers;
  return candidates.some(launcher => windowsTaskHeadlessRegistrationHealthy(xml, wscript, launcher, expectedUserId ?? undefined, { allowDisabled: true }))
    ? headless
    : WINDOWS_TASK_INTERACTIVE_MODE;
}

/** Validate the security/lifecycle-critical fields of the registered scheduler task. */
export function windowsTaskRegistrationHealthy(
  xml: string,
  wscript = windowsWscript(),
  launcher = preferredWindowsLauncherPath(),
  expectedUserId: ExpectedWindowsTaskUserId | null = cachedWindowsTaskUserIds(),
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  const triggers = taskXmlSection(scrubbed, "Triggers");
  return (windowsTaskRegistrationBaseHealthy(xml, wscript, launcher)
    && windowsTaskLogonScopeMatches(triggers, expectedUserId ?? undefined)
    // Without these the task can only recover at the next logon, so a disconnected session
    // leaves the proxy down indefinitely. Treating their absence as unhealthy is what lets
    // an already-registered task from an older install get repaired instead of staying broken.
    && windowsTaskHasSessionRecoveryTriggers(triggers, expectedUserId ?? undefined))
    // A headless task has no session to recover: it starts at boot under the account's S4U logon.
    || windowsTaskHeadlessRegistrationHealthy(xml, wscript, launcher, expectedUserId ?? undefined);
}

/**
 * The only stale definition repair may replace automatically: the previous OpenCodex task
 * shape whose action/principal/settings are byte-exact and which has no session triggers yet.
 * Arbitrary unhealthy or partially modified fixed-name tasks are preserved for manual review.
 */
export function windowsTaskRegistrationRefreshableLegacy(
  xml: string,
  wscript = windowsWscript(),
  launcher = preferredWindowsLauncherPath(),
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  const triggers = taskXmlSection(scrubbed, "Triggers");
  return windowsTaskRegistrationBaseHealthy(xml, wscript, launcher, { allowLossyPaths: false })
    && windowsTaskHasNoSessionRecoveryTriggers(triggers);
}

function windowsTaskHasNoSessionRecoveryTriggers(triggers: string): boolean {
  return taskXmlElementCount(triggers, "SessionStateChangeTrigger") === 0
    && !taskXmlHasPrefixedTag(triggers, "SessionStateChangeTrigger");
}

/** Stop accepts every recognized shape, including a disabled task, with exact ownership. */
export function windowsTaskRegistrationMatchesForStop(xml: string, launcher: string, userIds: readonly string[]): boolean {
  if (windowsTaskHeadlessLaunchMode(xml) !== null) {
    return windowsTaskHeadlessRegistrationHealthy(xml, windowsWscript(), launcher, userIds, { allowLossyPaths: false, allowDisabled: true });
  }
  if (!windowsTaskRegistrationBaseHealthy(xml, windowsWscript(), launcher, { allowLossyPaths: false, allowDisabled: true })
    || !windowsTaskPrincipalMatches(xml, userIds)) return false;
  const triggers = taskXmlSection(taskXmlWithoutCommentsAndCdata(xml), "Triggers");
  const legacy = windowsTaskHasNoSessionRecoveryTriggers(triggers);
  return windowsTaskLogonScopeMatches(triggers, userIds, legacy)
    && (legacy || windowsTaskHasSessionRecoveryTriggers(triggers, userIds));
}

export type WindowsTaskXmlOwnership = "ours" | "foreign" | "lossy-other" | "unknown";

const WINDOWS_LAUNCHER_BASENAMES = new Set(["opencodex-service-launcher.vbs", "opencodex-service-launcher.js"]);
const WINDOWS_SHORT_NAME_SEGMENT = /^[^\\]{1,6}~\d+(?:\.[^\\]{1,3})?$/i;
const UNSUPPORTED_XML_ENTITY = /&(?!amp;|lt;|gt;|quot;|apos;)/;
const WINDOWS_USER_SID = /^S-1-(?:5-21|12-1)(?:-\d{1,10}){4}$/i;
const WINDOWS_SID_PREFIX = /^S-\d+-/i;
const WINDOWS_NON_USER_ACCOUNT_PATTERNS: readonly RegExp[] = [
  /^nt service\\/i,
  /^builtin\\/i,
  /^window manager\\/i,
  /^font driver host\\/i,
  /^iis apppool\\/i,
  /(?:^|\\)(?:nt[- ]?autorit[^\\]*|autorit[eéàa][^\\]*nt|autoridad nt|autoridade nt|zarz[aą]dzanie nt|nt instans)\\/i,
  /(?:^|\\)(?:system|syst[eè]me|sistema|система|localsystem|local ?service|network ?service|lokaler dienst|netzwerkdienst|service local|service r[eé]seau|servicio local|servicio de red|servi[cç]o local|servi[cç]o de rede|servizio locale|servizio di rete|trustedinstaller|administrators|everyone|anonymous logon|authenticated users)$/i,
];

function normalizeWindowsTaskPath(value: string): string {
  const trimmed = value.trim();
  const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
  return win32.normalize(stripped.replace(/\//g, "\\")).replace(/[\\]+$/, "").toLowerCase();
}

function windowsTaskPathHasUnsafeSegments(value: string): boolean {
  const trimmed = value.trim();
  const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
  const parts = stripped.replace(/\//g, "\\").split("\\");
  const start = /^[a-z]:$/i.test(parts[0] ?? "") || parts[0] === "" ? 1 : 0;
  for (let i = start; i < parts.length; i += 1) {
    const segment = parts[i]!;
    if (!segment || segment === "." || segment === ".." || /[.\s]$/.test(segment) || segment.includes(":")) {
      return true;
    }
  }
  return false;
}

function windowsTaskPathIsAbsoluteLocal(value: string, allowPosixRoot: boolean): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const stripped = trimmed.startsWith("\\\\?\\") ? trimmed.slice(4) : trimmed;
  // Reject UNC paths (\\server\share or \\?\UNC\...) and drive-relative paths (C:foo).
  if (/^\\\\/.test(stripped) || /^unc\\/i.test(stripped)) return false;
  if (/^[a-z]:[\\/]/i.test(stripped)) return true;
  return allowPosixRoot && trimmed.startsWith("/") && !trimmed.startsWith("//");
}

function windowsTaskPathInsideDir(candidate: string, dir: string): boolean {
  const root = normalizeWindowsTaskPath(dir);
  const path = normalizeWindowsTaskPath(candidate);
  const rel = win32.relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("..\\") && !win32.isAbsolute(rel));
}

/**
 * True when an unverified foreign directory could be a Windows 8.3 short-name alias of this home's
 * directory (for example `C:\Users\ADMINI~1\.opencodex` vs `C:\Users\Administrator\.opencodex`).
 * Only matches equal-depth paths on the same drive where every differing segment carries an 8.3
 * `~N` suffix, so distinct sibling homes under `%TEMP%` (e.g. `RUNNER~1\...\home-a` vs `home-b`)
 * remain distinguishable without probing untrusted paths on disk.
 */
function windowsDirMayBeShortNameAlias(candidateDir: string, homeDir: string): boolean {
  const a = normalizeWindowsTaskPath(candidateDir).split("\\");
  const b = normalizeWindowsTaskPath(homeDir).split("\\");
  if (a.length !== b.length || a[0] !== b[0]) return false;
  let sawShortName = false;
  for (let i = 1; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    if (!WINDOWS_SHORT_NAME_SEGMENT.test(a[i]!) && !WINDOWS_SHORT_NAME_SEGMENT.test(b[i]!)) return false;
    sawShortName = true;
  }
  return sawShortName;
}

function taskXmlSingleDecodedValue(xml: string, tag: string): string | null {
  if (taskXmlHasPrefixedTag(xml, tag) || taskXmlElementCount(xml, tag) !== 1) return null;
  const value = new RegExp(`<${tag}(?:\\s[^>]*?)?>([^<]*)<\\/${tag}>`, "i").exec(xml)?.[1];
  if (value === undefined || UNSUPPORTED_XML_ENTITY.test(value)) return null;
  return taskXmlDecodeEntities(value).trim();
}

function taskXmlExecChildrenAcceptable(execBody: string): boolean {
  if (taskXmlHasPrefixedTag(execBody, "WorkingDirectory") || taskXmlElementCount(execBody, "WorkingDirectory") > 1) {
    return false;
  }
  const withoutEmptyWorkDir = execBody.replace(/<WorkingDirectory(?:\s[^>]*?)?(?:\/>|>\s*<\/WorkingDirectory>)/i, "");
  if (taskXmlElementCount(withoutEmptyWorkDir, "WorkingDirectory") > 0) return false;
  return taskXmlOnlyChildren(withoutEmptyWorkDir, ["Command", "Arguments"]);
}

function windowsTaskUserIdAcceptableForOwnership(userId: string): boolean {
  const trimmed = userId.trim();
  if (!trimmed) return false;
  if (WINDOWS_SID_PREFIX.test(trimmed)) {
    return WINDOWS_USER_SID.test(trimmed)
      && trimmed.split("-").slice(-4).every(part => Number(part) <= 0xffff_ffff);
  }
  if (WINDOWS_TASK_SERVICE_ACCOUNTS.includes(trimmed.toLowerCase())) return false;
  return !WINDOWS_NON_USER_ACCOUNT_PATTERNS.some(pattern => pattern.test(trimmed));
}

function windowsTaskXmlInteractiveOrHeadlessShape(
  xml: string,
  extractedLauncher: string,
  wscript: string,
  allowLossyPaths: boolean,
): boolean {
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (windowsTaskHeadlessLaunchMode(xml) !== null) {
    const principal = taskXmlSection(taskXmlSection(scrubbed, "Principals"), "Principal");
    const userId = taskXmlSingleDecodedValue(principal, "UserId");
    return userId !== null
      && taskXmlElementCount(principal, "GroupId") === 0
      && !taskXmlHasPrefixedTag(principal, "GroupId")
      && windowsTaskUserIdAcceptableForOwnership(userId)
      && windowsTaskCommonHealthy(xml, wscript, extractedLauncher, { allowLossyPaths, allowDisabled: true });
  }
  if (taskXmlHasPrefixedTag(scrubbed, "Principals") || taskXmlElementCount(scrubbed, "Principals") !== 1
    || taskXmlHasPrefixedTag(scrubbed, "Principal") || taskXmlElementCount(scrubbed, "Principal") !== 1) return false;
  const principals = taskXmlSection(scrubbed, "Principals");
  const principal = taskXmlSection(principals, "Principal");
  if (!taskXmlOnlyChildren(principal, WINDOWS_TASK_HEADLESS_PRINCIPAL_CHILDREN)) return false;
  if (taskXmlElementCount(principal, "GroupId") > 0 || taskXmlHasPrefixedTag(principal, "GroupId")) return false;
  if (taskXmlHasPrefixedTag(principal, "UserId")) return false;
  const principalUserIdCount = taskXmlElementCount(principal, "UserId");
  if (principalUserIdCount > 1) return false;
  if (principalUserIdCount === 1) {
    const userId = taskXmlSingleDecodedValue(principal, "UserId");
    if (userId === null || !windowsTaskUserIdAcceptableForOwnership(userId)) return false;
  }
  if (!taskXmlDecodedValueEquals(principal, "LogonType", "InteractiveToken") || !taskXmlRunLevelAcceptable(principal)) return false;
  if (taskXmlHasPrefixedTag(scrubbed, "Triggers") || taskXmlElementCount(scrubbed, "Triggers") !== 1) return false;
  const triggers = taskXmlSection(scrubbed, "Triggers");
  if (taskXmlHasPrefixedTag(triggers, "LogonTrigger") || taskXmlElementCount(triggers, "LogonTrigger") !== 1) return false;
  if (taskXmlHasPrefixedTag(triggers, "SessionStateChangeTrigger")
    || taskXmlHasPrefixedTag(triggers, "UserId")
    || taskXmlHasPrefixedTag(triggers, "GroupId")
    || taskXmlElementCount(triggers, "GroupId") > 0) return false;
  const logon = taskXmlSection(triggers, "LogonTrigger");
  if (!taskXmlOptionalValueEquals(logon, "Enabled", "true")) return false;
  const logonUserIds = taskXmlElementCount(logon, "UserId");
  if (logonUserIds > 1) return false;
  let logonUser: string | null = null;
  if (logonUserIds === 1) {
    logonUser = taskXmlSingleDecodedValue(logon, "UserId");
    if (logonUser === null || !windowsTaskUserIdAcceptableForOwnership(logonUser)) return false;
  }
  const legacy = windowsTaskHasNoSessionRecoveryTriggers(triggers);
  if (!legacy) {
    if (logonUser === null) return false;
    const sessionTriggers = triggers.match(/<SessionStateChangeTrigger(?:\s[^>]*)?>[\s\S]*?<\/SessionStateChangeTrigger>/gi) ?? [];
    if (sessionTriggers.length !== taskXmlElementCount(triggers, "SessionStateChangeTrigger")) return false;
    const expectedScope = logonUser.toLowerCase();
    for (const element of sessionTriggers) {
      const scope = taskXmlSingleDecodedValue(element, "UserId");
      const stateChange = taskXmlSingleDecodedValue(element, "StateChange");
      if (scope === null || scope.toLowerCase() !== expectedScope
        || !taskXmlOptionalValueEquals(element, "Enabled", "true")
        || stateChange === null
        || !WINDOWS_SESSION_RECOVERY_STATE_CHANGES.some(valid => valid.toLowerCase() === stateChange.toLowerCase())) {
        return false;
      }
    }
    const hasAllRecovery = WINDOWS_SESSION_RECOVERY_STATE_CHANGES.every(stateChange =>
      sessionTriggers.some(element =>
        taskXmlSingleDecodedValue(element, "StateChange")?.toLowerCase() === stateChange.toLowerCase()));
    if (!hasAllRecovery) return false;
  }
  return windowsTaskCommonHealthy(xml, wscript, extractedLauncher, { allowLossyPaths, allowDisabled: true });
}

/**
 * Classify a registered root `\opencodex-proxy` task XML for Part A's registration probe.
 *
 * Fail-closed by construction:
 * - `"ours"`: valid OpenCodex task XML whose launcher matches this home's canonical launcher
 *   paths (lexical, realpath/junction/subst, or `#3064` lossy match when `allowLossyPaths` is true).
 * - `"foreign"`: positively verified valid OpenCodex task XML whose launcher is an unambiguous,
 *   canonical absolute local launcher path (`opencodex-service-launcher.vbs` or `.js`) belonging
 *   to another home (no traversal, no trailing-dot/space/ADS segments, no numeric XML entities,
 *   no console code-page ambiguity, no local realpath/junction/subst or 8.3 short-name alias
 *   ambiguity with this home). Part A maps this to `absent` so it never stops another home's task.
 * - `"lossy-other"`: valid OpenCodex task XML from console `schtasks /query /xml` that did not
 *   match this home while either the reported path or this home carries non-ASCII or substitution
 *   characters (`#3064`, OEMCP/1252 mojibake, `WideCharToMultiByte` best-fit mapping), so the
 *   caller must consult lossless COM UTF-8 XML within its remaining budget before deciding.
 * - `"unknown"`: empty, truncated, malformed, tampered, non-OpenCodex, or ambiguous registration.
 */
export function classifyWindowsTaskXmlOwnership(
  xml: string,
  launchers: readonly string[] = windowsLauncherPaths(),
  wscript = windowsWscript(),
  options: { allowLossyPaths?: boolean } = {},
): WindowsTaskXmlOwnership {
  if (!xml.trim()) return "unknown";
  const allowLossyPaths = options.allowLossyPaths ?? false;
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  if (taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data")) return "unknown";
  if (taskXmlHasPrefixedTag(scrubbed, "Task") || taskXmlElementCount(scrubbed, "Task") !== 1
    || !/<\/Task>\s*$/i.test(scrubbed.trim())) return "unknown";
  if (taskXmlHasPrefixedTag(scrubbed, "Actions") || taskXmlHasPrefixedTag(scrubbed, "Exec")
    || taskXmlElementCount(scrubbed, "Actions") !== 1 || taskXmlElementCount(scrubbed, "Exec") !== 1) return "unknown";
  const actions = taskXmlSection(scrubbed, "Actions");
  const exec = /<Exec(?:\s[^>]*)?>([\s\S]*?)<\/Exec>/i.exec(actions);
  if (!exec || actions.replace(exec[0], "").trim() !== "") return "unknown";
  const execBody = exec[1]!;
  if (!taskXmlExecChildrenAcceptable(execBody)) return "unknown";
  const command = taskXmlSingleDecodedValue(execBody, "Command");
  const args = taskXmlSingleDecodedValue(execBody, "Arguments");
  if (command === null || args === null) return "unknown";
  const commandMatches = allowLossyPaths
    ? taskXmlLossyValueEquals(command, wscript)
    : command.toLowerCase() === wscript.trim().toLowerCase();
  if (!commandMatches) return "unknown";
  const launcherMatch = /^\/b \/nologo "([^"\r\n]+)"$/i.exec(args);
  if (!launcherMatch) return "unknown";
  const extractedLauncher = launcherMatch[1]!;
  if (extractedLauncher !== extractedLauncher.trim()
    || /[\\/]$/.test(extractedLauncher)
    || /[*<>|"\x00-\x1f]/.test(extractedLauncher)
    || windowsTaskPathHasUnsafeSegments(extractedLauncher)) return "unknown";
  if (!windowsTaskXmlInteractiveOrHeadlessShape(xml, extractedLauncher, wscript, allowLossyPaths)) return "unknown";

  const candidateLaunchers = new Set<string>();
  const homeDirs = new Set<string>();
  for (const launcher of launchers) {
    if (!launcher.trim()) continue;
    candidateLaunchers.add(launcher);
    const dir = win32.dirname(launcher);
    homeDirs.add(dir);
    try {
      const realDir = realpathSync.native(dir);
      if (realDir && realDir !== dir) {
        homeDirs.add(realDir);
        candidateLaunchers.add(join(realDir, win32.basename(launcher)));
      }
    } catch { /* temp/uncreated or cross-platform synthetic test path */ }
  }
  if (candidateLaunchers.size === 0) return "unknown";

  const normalizedExtracted = normalizeWindowsTaskPath(extractedLauncher);
  for (const candidate of candidateLaunchers) {
    const normalizedCandidate = normalizeWindowsTaskPath(candidate);
    if (normalizedExtracted === normalizedCandidate) return "ours";
    if (allowLossyPaths && taskXmlLossyValueEquals(normalizedExtracted, normalizedCandidate)) return "ours";
  }
  for (const dir of homeDirs) {
    if (windowsTaskPathInsideDir(extractedLauncher, dir)) return "unknown";
  }

  // Never prove foreign ownership from console schtasks output when either path involves non-ASCII
  // or substitution characters: OEMCP/1252 mojibake (e.g. `José` -> `Jos‚`), CP949-as-1252, and
  // WideCharToMultiByte best-fit mapping (e.g. `Jānis` -> `Janis`) can differ without `?`/U+FFFD.
  if (allowLossyPaths) {
    const hasConsoleLossRisk = /[?\uFFFD]/.test(extractedLauncher)
      || /[^\x00-\x7F]/.test(extractedLauncher)
      || [...candidateLaunchers].some(path => /[^\x00-\x7F]/.test(path));
    if (hasConsoleLossRisk) return "lossy-other";
  } else if (/[?\uFFFD]/.test(extractedLauncher)) {
    return "unknown";
  }

  const allowPosixRoot = process.platform !== "win32" && [...candidateLaunchers].some(path => path.startsWith("/"));
  if (!windowsTaskPathIsAbsoluteLocal(extractedLauncher, allowPosixRoot)) return "unknown";
  if (!WINDOWS_LAUNCHER_BASENAMES.has(win32.basename(normalizedExtracted))) return "unknown";

  // Check reverse junction / symlink / subst aliasing on local paths (never UNC, already rejected above).
  const extractedDir = win32.dirname(extractedLauncher);
  const dirsToCheck = new Set<string>([extractedDir]);
  for (const target of [extractedLauncher, extractedDir]) {
    try {
      const real = realpathSync.native(target);
      if (!real) continue;
      if (!windowsTaskPathIsAbsoluteLocal(real, allowPosixRoot)) return "unknown";
      const normalizedReal = normalizeWindowsTaskPath(real);
      for (const candidate of candidateLaunchers) {
        if (normalizedReal === normalizeWindowsTaskPath(candidate)) return "ours";
      }
      for (const dir of homeDirs) {
        if (target === extractedDir && normalizedReal === normalizeWindowsTaskPath(dir)) return "ours";
        if (windowsTaskPathInsideDir(real, dir)) return "unknown";
      }
      dirsToCheck.add(target === extractedDir ? real : win32.dirname(real));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (!code || (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM")) {
        return "unknown";
      }
    }
  }

  for (const candidateDir of dirsToCheck) {
    for (const dir of homeDirs) {
      if (windowsDirMayBeShortNameAlias(candidateDir, dir)) return "unknown";
    }
  }
  return "foreign";
}

export interface WindowsSchedulerXmlState {
  installed: boolean;
  enabled: boolean;
  registrationHealthy: boolean;
}

/**
 * Single source of truth for reading a registered task's XML. Both the status
 * diagnostic and its tests go through here, so a partial fix cannot leave one
 * caller on an older, stricter reading of the same document (#432).
 */
export function readWindowsSchedulerXmlState(
  xml: string,
  wscript?: string,
  launcher?: string | null,
  expectedUserId: ExpectedWindowsTaskUserId | null = cachedWindowsTaskUserIds(),
): WindowsSchedulerXmlState {
  const installed = xml.length > 0;
  if (!installed) return { installed: false, enabled: false, registrationHealthy: false };
  const scrubbed = taskXmlWithoutCommentsAndCdata(xml);
  const hasData = taskXmlElementCount(scrubbed, "Data") > 0 || taskXmlHasPrefixedTag(scrubbed, "Data");
  const settings = hasData ? "" : taskXmlSection(scrubbed, "Settings");
  return {
    installed: true,
    enabled: !hasData && taskXmlOptionalValueEquals(settings, "Enabled", "true"),
    registrationHealthy: launcher !== null && windowsTaskRegistrationHealthy(xml, wscript, launcher, expectedUserId),
  };
}

// ── macOS (launchd) ──
/** Read a file as UTF-8, or null when it is absent/unreadable. */
export function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
