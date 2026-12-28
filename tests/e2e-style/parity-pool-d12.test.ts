import { describe, expect, test } from "bun:test";
import { namespaceUnavailableReason, namespaceCommand } from "../../native/ocx-e2e/drive/network";
import { fixturePath, repoPath } from "../helpers/repo-root";

const reason = namespaceUnavailableReason();
if (reason !== null) {
  const message = "D12 needs a Linux loopback namespace: " + reason;
  if (process.env.OCX_REQUIRE_NETNS === "1") throw new Error("OCX_REQUIRE_NETNS=1: " + message);
  console.warn(message);
}

const run = (id: string) => async () => {
  const runner = repoPath("native/ocx-e2e/cases/pool/run.ts");
  const seed = fixturePath("agy-acp", "d12-default-storage.ts");
  const proc = Bun.spawn(namespaceCommand([process.execPath, "--preload", seed, runner, id]), { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGTERM"), 110_000);
  try {
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(code, stderr).toBe(0);
    expect(stdout.trim()).toBe("PASS D12-" + id);
  } finally { clearTimeout(timer); }
};

describe.skipIf(reason !== null)("D12 real pool processes", () => {
  test("D12-1 switches once before output and respects the physical send ceiling", run("1"), 120_000);
  test("D12-2 never switches after visible text, reasoning or a tool call", run("2"), 120_000);
  test("D12-3 keeps a waiting turn on its login despite a concurrent cooldown", run("3"), 120_000);
  test("D12-4 replays a completed tool result on the next account", run("4"), 120_000);
  test("D12-5 discards late frames during account switch", run("5"), 120_000);
  test("D12-6 waits for a complete parallel batch and deduplicates results", run("6"), 120_000);
  test("D12-7 releases the timed-out child and cold-resumes its session", run("7"), 120_000);
  test("D12-8 restart reaps a detached grandchild and recovers from history", run("8"), 120_000);
  test("D12-9 bounds same-login retries and never rotates SIWC on 429", run("9"), 120_000);
  test("rejects a real extra dispatch after output", run("extra-dispatch"), 120_000);
  test("rejects a surviving grandchild after reparenting", run("surviving-grandchild"), 120_000);
  test("observes exit before a prompt reply", run("early-exit"), 120_000);
});
