import { closeSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { selfLaunchArgv } from "../lib/self-launch-argv";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export function prepareClaudeShimExec(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): number {
  if (typeof process.execve !== "function") {
    console.error("The Claude shim requires a Bun runtime with POSIX exec support.");
    return 1;
  }
  try {
    writeFileSync(3, JSON.stringify({ executable, args, env }));
    const argv = selfLaunchArgv(["internal", "claude-shim-exec"], { sourceEntrypoint: import.meta.path });
    if (argv[0] === import.meta.path) argv.unshift("--no-env-file");
    writeFileSync(5, "exec " + [process.execPath, ...argv].map(quote).join(" "));
    return 0;
  } catch {
    console.error("Could not prepare the Claude shim launch.");
    return 1;
  }
}

export function execClaudeShimPlan(): number {
  let plan: { executable: string; args: string[]; env: NodeJS.ProcessEnv };
  try {
    try {
      plan = JSON.parse(readFileSync(4, "utf8"));
    } finally {
      closeSync(4);
    }
    if (!isAbsolute(plan.executable) || !Array.isArray(plan.args) || !plan.env) throw new Error();
  } catch {
    console.error("Could not read the Claude shim launch plan.");
    return 1;
  }
  try {
    process.execve?.(plan.executable, [plan.executable, ...plan.args], plan.env);
  } catch {
    // Do not print the exec error, which may contain arguments or environment values.
  }
  console.error("Could not execute native Claude.");
  return 1;
}

if (import.meta.main) process.exit(execClaudeShimPlan());
