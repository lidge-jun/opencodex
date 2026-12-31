import { expect } from "bun:test";
import { repoPath } from "./repo-root";

/** Runs a script of the parity harness, which starts its own network namespace, and returns what it printed. */
export async function runParityScript(script: string, args: string[], limitMs: number): Promise<string> {
  const proc = Bun.spawn([process.execPath, repoPath("native/ocx-e2e/cases", script), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGTERM"), limitMs);
  try {
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, stdout + stderr).toBe(0);
    return stdout.trim();
  } finally {
    clearTimeout(timer);
  }
}
