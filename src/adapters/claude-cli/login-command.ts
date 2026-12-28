/** The command a person runs to sign one Claude Code profile in, in the syntax of their shell. */

import { quotePowerShell } from "../../lib/powershell-quote.mjs";

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** PowerShell on Windows, POSIX shell elsewhere. The default sign-in needs no directory. */
export function claudeLoginCommand(configDir?: string, platform: NodeJS.Platform = process.platform): string {
  if (!configDir) return "claude";
  return platform === "win32"
    ? `$env:CLAUDE_CONFIG_DIR = ${quotePowerShell(configDir)}; claude`
    : `CLAUDE_CONFIG_DIR=${posixQuote(configDir)} claude`;
}
