/** A fake CLI in the form that an install gives it, so a test crosses the process boundary of the product. */
import { chmodSync, writeFileSync } from "node:fs";

/**
 * Writes `script` with `source`, and returns what a PATH lookup would find: the script itself with its shebang, or on
 * Windows the `.cmd` shim of npm beside it. Bun does not start that without cmd.exe.
 */
export function writeFakeCli(script: string, source: string): string {
  if (process.platform === "win32") {
    writeFileSync(script, source);
    return writeCmdShim(script.replace(/\.[^.\\/]+$/, "") + ".cmd", script);
  }
  writeFileSync(script, "#!/usr/bin/env bun\n" + source, { mode: 0o755 });
  chmodSync(script, 0o755);
  return script;
}

export interface CmdShimOptions {
  /** Set for the program only. An adapter gives its child a scoped environment without the variables of the test. */
  env?: Record<string, string>;
  /** What runs the script. A bare name is looked up on the PATH of the child. */
  program?: string;
}

/** The lines that npm's cmd-shim writes for a global install, with Bun in place of Node. */
export function writeCmdShim(shim: string, script: string, { env = {}, program = process.execPath }: CmdShimOptions = {}): string {
  const literal = (value: string): string => value.replaceAll("%", "%%");
  writeFileSync(shim, [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    `SET "_prog=${literal(program)}"`, "",
    ...Object.entries(env).map(([name, value]) => `SET "${name}=${literal(value)}"`),
    // npm ends its SETLOCAL here. With variables of its own a shim has to keep it.
    (Object.keys(env).length ? "" : "endLocal & goto #_undefined_# 2>NUL || ") + `title %COMSPEC% & "%_prog%"  "${literal(script)}" %*`, "",
  ].join("\r\n"));
  return shim;
}

const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** A launcher at `path` (`path.cmd` on Windows) that runs `script` with variables the scoped child environment would lose. */
export function writeLauncher(path: string, script: string, env: Record<string, string>): string {
  if (process.platform === "win32") return writeCmdShim(path + ".cmd", script, { env });
  const variables = Object.entries(env).map(([name, value]) => name + "=" + shellLiteral(value)).join(" ");
  writeFileSync(path, `#!/bin/sh\n${variables} exec ${shellLiteral(process.execPath)} ${shellLiteral(script)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}
