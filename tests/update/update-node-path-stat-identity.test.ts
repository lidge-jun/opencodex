import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { pathStatMatchesDescriptor } from "../../src/update/sync-update-mutex.mjs";

// On Windows, Node builds that bundle libuv 1.49 or 1.50 report dev 0 from lstat/stat but the volume
// serial from fstat. The npm launcher (bin/ocx.mjs) runs these readers under Node, so this preload
// reproduces that mismatch on every platform and the readers run under real Node with it.
const PRELOAD = [
  "const fs = require('node:fs');",
  "for (const name of ['lstatSync', 'statSync']) {",
  "  const real = fs[name];",
  "  fs[name] = function (path, options) {",
  "    const stat = real.call(this, path, options);",
  "    if (stat && typeof stat === 'object') stat.dev = typeof stat.dev === 'bigint' ? 0n : 0;",
  "    return stat;",
  "  };",
  "}",
  "require('node:module').syncBuiltinESMExports();",
].join("\n");

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function home() { const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-path-stat-"))); roots.push(root); return root; }

function runUnderNode(root: string, body: string): { status: number | null; stdout: string; stderr: string } {
  const node = Bun.which("node"); if (!node) throw new Error("node unavailable");
  const preload = join(root, "zero-path-dev.cjs");
  writeFileSync(preload, PRELOAD);
  const mutex = pathToFileURL(repoPath("src/update/sync-update-mutex.mjs")).href;
  const session = pathToFileURL(repoPath("src/update/orchestrated-session.mjs")).href;
  const script = [
    "import { fstatSync, lstatSync, openSync, closeSync } from 'node:fs';",
    `import { inspectUpdateMarker } from ${JSON.stringify(mutex)};`,
    `import { createOrchestratedChildSession, createOrchestratedResultChannel } from ${JSON.stringify(session)};`,
    `const home = ${JSON.stringify(root)};`,
    // Guard against a vacuous pass: the preload must actually produce the mismatch.
    "{ const fd = openSync(home, 'r'); const mismatch = lstatSync(home).dev === 0 && fstatSync(fd).dev !== 0; closeSync(fd); if (!mismatch) throw new Error('preload did not reproduce the mismatch'); }",
    body,
  ].join("\n");
  const result = spawnSync(node, ["--require", preload, "--input-type=module", "-e", script], { encoding: "utf8", timeout: 15000, windowsHide: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("a finished update marker is free when the path stat reports device 0", () => {
  const root = home();
  writeFileSync(join(root, "update-orchestrated.json"), JSON.stringify({ pid: 2147483647, phase: "failed", startedAt: 1, ownerScope: { host: "fixture" } }));
  const result = runUnderNode(root, "console.log(inspectUpdateMarker(home));");
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  expect(result.stdout.trim()).toBe("free");
}, 20000);

test("the orchestrated result channel round-trips when the path stat reports device 0", () => {
  const root = home();
  const result = runUnderNode(root, [
    "const channel = createOrchestratedResultChannel();",
    // Report the channel first, so the test removes it even when the session below fails.
    "console.log(JSON.stringify({ directory: channel.directory }));",
    "const expect = { home, cliRoot: home + '/cli', servingRoot: null, runtimePid: null, planToken: 'a'.repeat(43) };",
    "const session = createOrchestratedChildSession({ home, resultPath: channel.resultPath, resultCapability: channel.capability, expect, verifyIdentity: () => true });",
    "const started = session.start();",
    "session.finishPreflight();",
    "console.log(JSON.stringify({ started, result: channel.read() }));",
  ].join("\n"));
  // The channel lives under the system temp directory; dispose() keeps it on Windows by design.
  const [first, second] = result.stdout.trim().split(/\r?\n/);
  const directory = first ? JSON.parse(first).directory : undefined;
  if (typeof directory === "string") roots.push(directory);
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  expect(JSON.parse(second ?? "null")).toEqual({ started: { ok: true }, result: { phase: "preflight" } });
}, 20000);

test("only a zero device on the path side is tolerated, and the file id must still match", () => {
  for (const zero of [0, 0n] as const) {
    const real = typeof zero === "bigint" ? 4030177466n : 4030177466;
    const ino = typeof zero === "bigint" ? 7n : 7;
    const other = typeof zero === "bigint" ? 8n : 8;
    expect(pathStatMatchesDescriptor({ dev: real, ino }, { dev: real, ino })).toBe(true);
    expect(pathStatMatchesDescriptor({ dev: zero, ino }, { dev: real, ino })).toBe(true);
    expect(pathStatMatchesDescriptor({ dev: zero, ino }, { dev: real, ino: other })).toBe(false);
    expect(pathStatMatchesDescriptor({ dev: real, ino }, { dev: zero, ino })).toBe(false);
    expect(pathStatMatchesDescriptor({ dev: real, ino }, { dev: typeof zero === "bigint" ? 9n : 9, ino })).toBe(false);
  }
});
