/** `ocx start` records the state manifest once it owns the home, and never depends on it. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { packageVersion } from "../../src/lib/package-version";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import { stateManifestPath } from "../../src/state/manifest";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const DEADLINE = watchdogMs(30_000);
let root = "";
let ocxHome = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-start-state-manifest-"));
  ocxHome = join(root, "ocx");
  for (const name of ["home", "ocx", "codex", "read-only"]) mkdirSync(join(root, name));
  writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
    port: 0, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai",
    codexAutoStart: false, syncResumeHistory: false,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
    claudeCode: { systemEnv: false },
  }));
});

afterEach(() => {
  chmodSync(join(root, "read-only"), 0o700);
  removeTreeWithRetry(root);
});

/** Start the CLI on a free port, wait until it serves or exits, stop it, and return what it printed. */
async function start(): Promise<{ served: boolean; output: string }> {
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reserved.port!;
  await reserved.stop(true);
  const home = join(root, "home");
  const child = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "start", "--port", String(port)], {
    cwd: root,
    env: { HOME: home, USERPROFILE: home, OPENCODEX_HOME: ocxHome, CODEX_HOME: join(root, "codex"),
      PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost" },
    stdout: "pipe", stderr: "pipe",
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let served = false;
  const until = Date.now() + DEADLINE;
  while (!served && child.exitCode === null && Date.now() < until) {
    // runtime-port.json is written before the manifest hook; the readiness answer comes after it.
    served = await directLocalHttpFetch(`http://127.0.0.1:${port}/readyz`).then(response => response.ok, () => false);
    if (!served) await Bun.sleep(50);
  }
  if (child.exitCode === null) child.kill();
  await child.exited;
  return { served, output: (await output).join("") };
}

test("a start records this build's formats", async () => {
  const { served, output } = await start();
  expect(served, output).toBe(true);
  expect(JSON.parse(readFileSync(stateManifestPath(ocxHome), "utf8")).writtenBy).toEqual({ version: packageVersion(), engine: "ts" });
}, DEADLINE + 15_000);

test("a second server that cannot own the home leaves the owner's manifest alone", async () => {
  const live = "{\"schema\":1,\"owner\":\"live\"";
  writeFileSync(stateManifestPath(ocxHome), live);
  const owner = acquireSpendLedgerOwner(ocxHome);
  try {
    const { served, output } = await start();
    expect(served).toBe(false);
    expect(output).toContain("already owns this spend ledger");
  } finally { owner.release(); }
  expect(readFileSync(stateManifestPath(ocxHome), "utf8")).toBe(live);
}, DEADLINE + 15_000);

// Startup restores owner access to the home itself, so the refusal comes from the directory the
// manifest resolves into. Windows ignores directory modes and root ignores all of them.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a manifest that cannot be written is logged and the server starts", async () => {
  const readOnly = join(root, "read-only");
  writeFileSync(join(readOnly, "manifest"), "{}");
  symlinkSync(join(readOnly, "manifest"), stateManifestPath(ocxHome));
  chmodSync(readOnly, 0o500);
  const { served, output } = await start();
  expect(served, output).toBe(true);
  expect(output).toContain("Could not update state-manifest.json (EACCES)");
  expect(readFileSync(join(readOnly, "manifest"), "utf8")).toBe("{}");
  expect(existsSync(join(ocxHome, "spend-ledger-owner.sqlite"))).toBe(true);
}, DEADLINE + 15_000);
