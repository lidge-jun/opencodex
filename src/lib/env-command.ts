/** A command with one environment variable set, in the syntax of the person's shell. */
import { quotePowerShell } from "./powershell-quote.mjs";

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** PowerShell on Windows, POSIX shell elsewhere. Only `value` is quoted, so the other parts are fixed names. */
export function commandWithEnv(
  variable: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "GROK_HOME",
  value: string,
  command: "claude" | "codex login" | "grok login",
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32"
    ? `$env:${variable} = ${quotePowerShell(value)}; ${command}`
    : `${variable}=${posixQuote(value)} ${command}`;
}
