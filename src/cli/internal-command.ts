/**
 * Hidden `ocx internal ...` commands.
 *
 * Deliberately NOT in `src/cli/registry.ts` and NOT in `src/cli/capabilities.ts`, so it
 * is absent from help, from the generated skill surface, and from the registry-parity
 * gate. These are implementation entrypoints for the detached restart helper and
 * experimental ChatGPT stdout filter; compiled builds re-enter the same CLI binary.
 *
 * It is routed before the dispatch table for the same reason `help` is - adding it as a
 * runner key would make it a command the registry-parity test expects to find
 * documented.
 *
 * The restart handoff is intentionally unauthenticated, and that is not an oversight. Any process running
 * as this user can invoke it with a hand-written plan file, and it gains nothing by
 * doing so: the helper only does what the public `--restart-codex` flag already does for
 * that same user, and a same-uid process could call `kill` directly. A token here would
 * protect nothing and would imply a boundary that does not exist.
 */
import type { CodexExecBoundaryAsyncDeps } from "../codex/exec-boundary";

const USAGE = "Usage: ocx internal desktop-restart-handoff --plan <path> | chatgpt-app-server-filter [--self-test] [--spend-credits] | codex-exec-target [--bundle-root <path>] -- <path>";

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Dispatch internal helpers with command-specific argument checks and exit codes.
 * The executable-target helper writes one trusted path to stdout only after validation.
 */
export async function handleInternalCommand(args: readonly string[], execBoundary: CodexExecBoundaryAsyncDeps = {}): Promise<number> {
  const sub = args[0];
  if (sub === "claude-shim-exec" && args.length === 1) {
    const { execClaudeShimPlan } = await import("./claude-shim-exec");
    return execClaudeShimPlan();
  }
  if (sub === "claude-shim-launch" || sub === "claude-shim-prepare") {
    if (args[1] !== "--") return 2;
    const { hasManagedClaudeShim } = await import("../claude/command-shim");
    if (!hasManagedClaudeShim()) { console.error("Claude shim is unavailable or changed. Check ocx claude-shim status."); return 1; }
    const { cmdClaude } = await import("./claude");
    return cmdClaude(args.slice(2), sub === "claude-shim-prepare" ? "prepare" : true);
  }
  if (sub === "codex-exec-target") {
    const bundled = args[1] === "--bundle-root";
    const root = bundled ? args[2] : undefined;
    const separator = bundled ? 3 : 1;
    const command = args[separator + 1];
    if (args.length !== separator + 2 || args[separator] !== "--" || !command || /[\r\n\0]/.test(command)
      || (bundled && (!root || !root.startsWith("/") || /[\r\n\0]/.test(root)))) {
      console.error(USAGE);
      return 2;
    }
    try {
      const { assertCodexExecTargetTrustedAsync } = await import("../codex/exec-boundary");
      const target = await assertCodexExecTargetTrustedAsync(command, bundled ? { ...execBoundary, expectedBundleRoot: root } : execBoundary);
      if (!target || /[\r\n]/.test(target)) throw new Error("invalid executable path");
      console.log(target);
      return 0;
    } catch (error) {
      console.error(`OpenCodex refused the app-server executable: ${error instanceof Error ? error.message : "verification failed"}`);
      return 1;
    }
  }
  if (sub === "chatgpt-app-server-filter") {
    const flags = args.slice(1);
    const known = new Set(["--self-test", "--spend-credits"]);
    if (flags.length > known.size || new Set(flags).size !== flags.length || flags.some(arg => !known.has(arg))) {
      console.error(USAGE);
      return 2;
    }
    const { runChatgptAppServerFilter } = await import("../chatgpt/app-server-shim/filter");
    return await runChatgptAppServerFilter({ selfTest: args.includes("--self-test"), spendCredits: args.includes("--spend-credits") });
  }
  if (sub !== "desktop-restart-handoff") {
    console.error(`Unknown internal command: ${sub ?? "(none)"}. ${USAGE}`);
    return 2;
  }
  const plan = optionValue(args, "--plan");
  if (!plan) {
    console.error(USAGE);
    return 2;
  }
  const { runDesktopRestartHandoff } = await import("../codex/desktop-app/handoff");
  const outcome = await runDesktopRestartHandoff(plan);
  // The operator is not watching this process - its terminal died with the app. The
  // exit code exists for a supervisor, and the readable record is the handoff log.
  return outcome === "restarted" ? 0 : 1;
}

