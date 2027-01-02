import { isOrchestratedUpdateArgv } from "../update/orchestrated-arguments.mjs";

const ALWAYS_EXEMPT_COMMANDS = new Set([
  "uninstall",
  "remove",
  "capabilities",
  "batch",
  "skills",
  "connections",
  "sync",
  "status",
  "doctor",
  "safety",
  "codex",
  "claude-shim",
  "lab",
  "db",
  "message",
  "agy-task",
  "resolve",
  "__update-badge",
]);

/** Identify command namespaces whose execution must not trigger automatic shim repair. */
export function skipsCodexShimAutoRestore(command: string | undefined, args: string[]): boolean {
  if (command !== undefined && ALWAYS_EXEMPT_COMMANDS.has(command)) return true;
  if (command === "integration" && args[1] === "connections") return true;
  if (command === "link" && args[1] === "diagnostics") return true;
  if (command === "update" && isOrchestratedUpdateArgv(args)) return true;
  if (command === "update" && args.includes("--desktop")) return true;
  if (command === "disconnect" && args.includes("--orphaned-token")) return true;
  if (command === "disconnect" && args.some(arg => arg === "--expect-link" || arg.startsWith("--expect-link="))) return true;
  if (command === "internal" && ["claude-shim-launch", "claude-shim-prepare", "claude-shim-exec", "codex-exec-target"].includes(args[1] ?? "")) return true;
  if (command === "models" || command === "model") {
    const subcommand = args[1];
    if (!subcommand || subcommand.startsWith("-") || subcommand === "list" || subcommand === "list-custom") return true;
  }
  if (command === "service" && args.includes("--json")
    && args.slice(1).find(arg => !arg.startsWith("--")) === "status") return true;
  if (command === "stop" && args.some(arg => arg.startsWith("--expect-"))) return true;
  if (command === "system" && args[1] === "codex-cli-update") return true;
  return command === "codex-shim" && ["install", "status", "uninstall", "remove"].includes(args[1] ?? "");
}
