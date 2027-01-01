/** The command a person runs to sign one Claude Code profile in, in the syntax of their shell. */

import { commandWithEnv } from "../../lib/env-command";

/** PowerShell on Windows, POSIX shell elsewhere. The default sign-in needs no directory. */
export function claudeLoginCommand(configDir?: string, platform: NodeJS.Platform = process.platform): string {
  return configDir ? commandWithEnv("CLAUDE_CONFIG_DIR", configDir, "claude", platform) : "claude";
}
