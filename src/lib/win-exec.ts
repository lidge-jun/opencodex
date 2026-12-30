/**
 * Cross-platform command launching (devlog 260715_cross_platform_audit/020).
 *
 * Windows npm installs expose CLIs as `.cmd` shims, and Node/Bun refuse shell-less
 * `.cmd` spawns (CVE-2024-27980 hardening). Bare names like `spawn("claude")` also
 * skip PATHEXT resolution entirely, so they ENOENT even when `claude.cmd` is on PATH.
 * This module mirrors the battle-tested cross-spawn approach: resolve the real target
 * via PATH×PATHEXT, launch `.exe` targets directly (argument boundaries preserved by
 * the normal shell-less spawn), and route `.cmd`/`.bat` targets through
 * `cmd.exe /d /s /c "<escaped line>"` with `windowsVerbatimArguments: true`.
 */
import { existsSync } from "node:fs";
import { win32 } from "node:path";

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
/** cross-spawn parse.js: only npm local-bin shims get double escaping. */
const IS_CMD_SHIM = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i;

/**
 * Caret-escape for one parse by cmd.exe. It expands %NAME:a=b% before it reads carets, so a caret also goes behind
 * each percent. The name then starts with a caret and is never set.
 */
function caretEscape(text: string): string {
  return text.replace(CMD_META, "^$1").replace(/%(?=[^^])/g, "%^");
}

/** The argument in double quotes, for the program. `innerQuote` is what a quote inside it becomes. */
function quoteArg(arg: string, innerQuote: '\\"' | '""'): string {
  const body = String(arg).replace(/(\\*)"/g, (_, slashes: string) => slashes + slashes + innerQuote);
  return `"${body.replace(/(\\*)$/, "$1$1")}"`;
}

/** cross-spawn escape.js argument(): quote + escape one argument for cmd.exe /d /s /c. */
export function escapeCmdArg(arg: string, doubleEscape = false): string {
  const out = caretEscape(quoteArg(arg, '\\"'));
  return doubleEscape ? out.replace(CMD_META, "^$1") : out;
}

/**
 * The arguments for a batch file, which parses them once more when it passes `%*` on. cmd.exe does not know `\"`. Each
 * quote turns its quoting on or off, and that carries over from one argument to the next, so only the whole line shows
 * what is outside of the quotes then.
 *
 * - Nothing that matters is outside: the cross-spawn form.
 * - A parenthesis is: it could end a block of the shim, and gets a caret for that parse.
 * - A command character is: every inner quote becomes `""`, which leaves nothing outside however often it is parsed. The
 *   C runtime of Node, Bun, Python and Rust reads it as one quote. A program with another reader can split such an
 *   argument, but the cross-spawn form would have run a part of it as a command.
 */
function batchArguments(args: readonly string[]): string[] {
  const quoted = args.map(arg => quoteArg(arg, '\\"'));
  let inside = false;
  let command = false;
  const carets = quoted.map(arg => arg.replace(/["()&|<>^]/g, char => {
    if (char === '"') inside = !inside;
    else if (!inside) {
      if (char !== "(" && char !== ")") command = true;
      return "^" + char;
    }
    return char;
  }));
  return (command ? args.map(arg => quoteArg(arg, '""')) : carets).map(caretEscape);
}

/** cross-spawn escape.js command(): escape the command token itself (no quoting). */
export function escapeCmdCommand(command: string): string {
  return caretEscape(command);
}

export interface ResolveDeps {
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
}

/**
 * Windows environment variables are case-insensitive, and a spawned child can
 * arrive with `Path`, `PATH`, or both depending on who built its env. Reading
 * only two fixed spellings silently resolved against the wrong list once a
 * caller added a second casing, so match however the key is spelled.
 */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const direct = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
  if (direct !== undefined) return direct;
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/**
 * Resolve a bare command name to its first PATH×PATHEXT hit (win32 semantics).
 * Commands that already carry an extension, a separator, or an absolute prefix are
 * returned unchanged; unresolvable names fall back unchanged (spawn will surface it).
 */
export function resolveWindowsCommand(command: string, deps: ResolveDeps = {}): string {
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  if (win32.extname(command) || command.includes("\\") || command.includes("/") || win32.isAbsolute(command)) {
    return command;
  }
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const dir of (envValue(env, "PATH") ?? "").split(win32.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = win32.join(dir, command + ext.toLowerCase());
      if (exists(candidate)) return candidate;
    }
  }
  return command;
}

export interface SpawnInvocation {
  file: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}

/**
 * Platform-safe invocation preserving argument boundaries (cross-spawn parse.js).
 * POSIX: passthrough. win32 `.exe`: resolved direct spawn. win32 `.cmd`/`.bat`:
 * `ComSpec /d /s /c "<escaped command line>"` with verbatim args; npm local-bin
 * shims get cross-spawn's double escaping, all other batch targets batchArguments.
 */
export function commandInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  deps: ResolveDeps = {},
): SpawnInvocation {
  if (platform !== "win32") return { file: command, args: [...args], options: {} };
  const resolved = resolveWindowsCommand(command, deps);
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args: [...args], options: {} };
  const env = deps.env ?? process.env;
  const escaped = IS_CMD_SHIM.test(resolved) ? args.map(a => escapeCmdArg(a, true)) : batchArguments(args);
  const line = [escapeCmdCommand(resolved), ...escaped].join(" ");
  return {
    file: envValue(env, "ComSpec")?.trim() || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * `sh -c <command>` analog per platform. The configured command string is passed
 * VERBATIM in content; on win32 it gets the outer quotes `/s` requires, so
 * `"C:\Program Files\x.exe" --json` runs as `cmd.exe /d /s /c ""C:\Program Files\x.exe" --json"`.
 * Contract: the command is platform-native shell syntax (sh on POSIX, CMD on Windows).
 */
export function shellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): SpawnInvocation {
  if (platform !== "win32") return { file: "sh", args: ["-c", command], options: {} };
  return {
    file: envValue(env, "ComSpec")?.trim() || "cmd.exe",
    args: ["/d", "/s", "/c", `"${command}"`],
    options: { windowsVerbatimArguments: true },
  };
}
