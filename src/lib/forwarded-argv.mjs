/**
 * Which arguments of the wrapped Codex and Claude commands never need the proxy. The CLI, the generated
 * Codex shims and the Node launcher (bin/ocx.mjs) all decide by this file, so it must run on plain Node.
 */

// Shared with launchers that speak the same argv vocabulary (`ocx codex`): the
// generated shell templates inline this grammar, so the sets are the single
// source and the shell text is the consumer, not the definition.
export const CODEX_INTERNAL_COMMANDS = [
  "app-server",
  "archive",
  "apply",
  "cloud",
  "completion",
  "debug",
  "delete",
  "doctor",
  "exec-server",
  "features",
  "fork",
  "help",
  "login",
  "logout",
  "mcp",
  "plugin",
  "sandbox",
  "unarchive",
  "update",
];

// Codex accepts global options before a subcommand. The shim must skip the value belonging to
// these options before it decides which first positional token is the real subcommand. Keep this
// list aligned with `codex --help`; `--option=value` and attached short forms stay one token.
export const CODEX_GLOBAL_OPTIONS_WITH_VALUE = [
  "-c", "--config",
  "--enable", "--disable",
  "--remote", "--remote-auth-token-env",
  "-i", "--image",
  "-m", "--model",
  "--local-provider",
  "-p", "--profile",
  "-s", "--sandbox",
  "-C", "--cd",
  "--add-dir",
  "-a", "--ask-for-approval",
];

/**
 * Mirrors the generated shim wrapper's argv grammar (src/codex/shim-templates.ts):
 * an invocation whose first positional operand is a Codex-internal subcommand, or
 * which only asks for help/version, never needs the proxy. The option-value rules
 * (`--model x`, `-c k=v`, ...) stay in sync with the same templates.
 */
export function codexFastPathReason(args) {
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) { skipNext = false; continue; }
    if (arg === "--") return null; // the shim's `break`: rest is operands, ensure runs
    if (CODEX_GLOBAL_OPTIONS_WITH_VALUE.includes(arg)) { skipNext = true; continue; }
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--version" || arg === "-V") return "version";
    if (arg.startsWith("-")) continue;
    return CODEX_INTERNAL_COMMANDS.includes(arg) ? "internal" : null;
  }
  return null;
}

/** Arguments of the Claude shim that run Claude directly, without a proxy. */
export function isClaudeShimMaintenance(args) {
  if (["auth", "update", "doctor", "config", "desktop", "intercept"].includes(args[0] ?? "")) return true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help" || arg === "-v" || arg === "--version") return true;
    if (arg === "-p" || arg === "--print" || arg?.startsWith("--model=")) continue;
    if (arg === "--model" && args[i + 1] && !args[i + 1]?.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }
  return false;
}
