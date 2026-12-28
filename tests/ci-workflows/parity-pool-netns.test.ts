import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";

function requirementFailsClosed(suite: string, label: string): void {
  const dir = mkdtempSync(join(tmpdir(), "ocx-denied-netns-"));
  try {
    writeFileSync(join(dir, "unshare"), "#!/bin/sh\necho 'namespace denied' >&2\nexit 1\n", { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dir + ":" + process.env.PATH, CI: "true" };
    delete env.OCX_REQUIRE_NETNS;
    const probe = (settings: NodeJS.ProcessEnv) => Bun.spawnSync([
      process.execPath, "test", repoPath("tests", "e2e-style", suite + ".test.ts"),
    ], { env: settings, timeout: 10_000 });
    const optional = probe(env);
    expect(optional.stderr.toString()).toContain(label + " needs a Linux loopback namespace: namespace denied");
    expect(optional.exitCode).toBe(0);
    const required = probe({ ...env, OCX_REQUIRE_NETNS: "1" });
    expect(required.exitCode).toBe(1);
    expect(required.stderr.toString()).toContain("OCX_REQUIRE_NETNS=1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test.skipIf(process.platform !== "linux")("D12 namespace requirement fails closed only when explicitly requested", () => {
  requirementFailsClosed("parity-pool-d12", "D12");
}, 25_000);

test.skipIf(process.platform !== "linux").each([["parity-acp-cli", "PH-13 ACP"], ["parity-link-child", "PH-13 link"]])("%s fails closed without a namespace only when explicitly requested", (suite, label) => {
  requirementFailsClosed(suite, label);
}, 25_000);
