import { describe, expect, test } from "bun:test";
import { runParityScript } from "../helpers/parity-cases";
import { namespaceGate } from "../helpers/netns";

const reason = namespaceGate();
if (reason !== null) console.warn("PH-13 ACP needs a Linux loopback namespace: " + reason);
const run = (...args: string[]) => runParityScript("acp/run.ts", args, 80_000);

/** What each CLI is put through. An exit case includes a CLI that is killed. In a pipe case its helper holds its stdout. */
const cases: Record<string, string[]> = {
  grok: ["success", "cancel", "quota", "exit", "pipe", "stop", "kept", "idle"],
  vibe: ["success", "cancel", "quota", "exit", "pipe", "stop"],
  codex: ["success", "cancel", "quota", "exit", "pipe", "stop"],
  claude: ["success", "cancel", "quota", "exit", "pipe", "stop"],
  "claude-session": ["cancel", "quota", "exit", "pipe", "stop", "kept", "idle"],
  "muse-probe": ["success", "cancel", "quota", "exit", "stop"],
  "muse-http": ["success", "cancel", "quota"],
  control: ["escaped-helper", "extra-dispatch"],
};
const ids = Object.entries(cases).flatMap(([cli, situations]) => situations.map(situation => cli + "-" + situation));

test("PH-13 ACP names every case of the runner", async () => {
  expect((await run("--list")).split("\n").sort()).toEqual([...ids].sort());
});

describe.skipIf(reason !== null)("PH-13 real CLI processes", () => {
  test.each(ids)("%s", async id => {
    expect(await run(id)).toBe("PASS " + id);
  }, 90_000);
});
