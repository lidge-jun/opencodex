import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namespaceCommand } from "../../native/ocx-e2e/drive/network";
import { namespaceGate } from "../helpers/netns";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const reason = namespaceGate();
if (reason !== null) console.warn("D12 needs a Linux loopback namespace: " + reason);

const run = (id: string) => async () => {
  const runner = repoPath("native/ocx-e2e/cases/pool/run.ts");
  const proc = Bun.spawn(namespaceCommand([process.execPath, runner, id]), { stdout: "pipe", stderr: "pipe" });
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
  test("reads complete rows while a simulator is still writing one", run("unfinished-row"), 120_000);
  test("rejects a row still unfinished after the simulator has ended", run("truncated-ledger"), 120_000);
});

test("a D12 simulator answers its prompt while another one is still writing a row", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ocx-d12-ledger-"));
  try {
    copyFileSync(repoPath("native/ocx-e2e/sim/acp-child.ts"), join(folder, "agy.ts"));
    writeFileSync(join(folder, "script.json"), JSON.stringify({ actions: ["answer"] }));
    writeFileSync(join(folder, "ready-0"), "");
    // The simulator counts the prompts right after it has recorded its own, so the other row has to begin in between.
    writeFileSync(join(folder, "writer.ts"), [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const append = fs.appendFileSync;",
      "fs.appendFileSync = (path, row, options) => {",
      "  append(path, row, options);",
      '  if (row.includes("session/prompt")) append(path, \'{"kind":"stdin","li\');',
      "};",
      "syncBuiltinESMExports();",
    ].join("\n"));
    const prompt = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: {} }) + "\n";
    const simulator = Bun.spawn([process.execPath, "--preload", join(folder, "writer.ts"), join(folder, "agy.ts"), "acp"], { stdin: Buffer.from(prompt), stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([simulator.exited, new Response(simulator.stdout).text(), new Response(simulator.stderr).text()]);
    expect([code, stderr]).toEqual([0, ""]);
    expect(stdout.trim().split("\n").map(line => JSON.parse(line)).at(-1)).toEqual({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
  } finally {
    removeTreeWithRetry(folder);
  }
}, 20_000);
