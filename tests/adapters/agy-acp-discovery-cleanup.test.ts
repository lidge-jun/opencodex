/** Model discovery asks the CLI for its version first. That process has to be gone before its workspace is. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { discoverAgyModels } from "../../src/adapters/agy-acp/live-models";
import { AgyAcpTreeCleanupError, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
const workspaces: string[] = [];
beforeEach(() => {
  clearAgyVersionCacheForTests();
  home = mkdtempSync(join(tmpdir(), "ocx-agy-discovery-"));
});
afterEach(() => {
  clearAgyVersionCacheForTests();
  for (const path of [home, ...workspaces.splice(0)]) removeTreeWithRetry(path);
});

test.each([
  ["keeps the workspace of a version process that may still run", true],
  ["removes the workspace after a confirmed cleanup", false],
] as const)("live-model discovery %s", async (_, unconfirmed) => {
  const commands: string[][] = [];
  const result = await discoverAgyModels(home, { name: "default", authority: "test" }, undefined, {
    resolveBinary: () => process.execPath,
    spawn: (_binary, args, { cwd }) => {
      commands.push(args);
      workspaces.push(cwd);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 500_000_000, exitCode: null, signalCode: null, kill: () => true,
      });
      // The answer never comes to an end, so the process has to be reaped.
      setTimeout(() => child.emit("error", new Error("no answer")), 10);
      return child as unknown as AgyAcpChild;
    },
    reap: async () => { if (unconfirmed) throw new AgyAcpTreeCleanupError(); },
  });
  expect(result.ok).toBe(false);
  expect(commands).toEqual([["--version"]]);
  expect(existsSync(workspaces[0]!)).toBe(unconfirmed);
});
