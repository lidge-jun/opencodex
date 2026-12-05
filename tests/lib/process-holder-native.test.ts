import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerNativeIdentityReaders, startIdentityOf } from "../../src/lib/process-holder.mjs";
import { repoPath } from "../helpers/repo-root";

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

test("registered native readers take precedence over the source-path fallback", () => {
  const restore = registerNativeIdentityReaders({
    readDarwinStart: pid => `darwin:${1_700_000_000 + pid}:0`,
    windowsNative: () => ({ sameUserIdentity: () => ({ ticks: 42n }), creationTime: () => null }),
  });
  try {
    expect(startIdentityOf(7, { platform: "darwin" })).toBe("darwin:1700000007:0");
    expect(startIdentityOf(7, { platform: "win32" })).toBe("win32:42");
  } finally {
    restore();
  }
});

test("a bundled executable still reads this process's creation identity", async () => {
  // A bundle cannot resolve process-holder's relative source paths; the CLI root registers the readers.
  const root = mkdtempSync(join(tmpdir(), "ocx-holder-bundle-"));
  roots.push(root);
  const entry = join(root, "entry.ts");
  writeFileSync(entry, [
    `import ${JSON.stringify(repoPath("src/lib/process-holder-native.ts"))};`,
    `import { selfStartIdentity } from ${JSON.stringify(repoPath("src/lib/process-holder.mjs"))};`,
    "console.log(JSON.stringify({ identity: selfStartIdentity() ?? null }));",
  ].join("\n"));
  const built = await Bun.build({ entrypoints: [entry], outdir: join(root, "out"), target: "bun" });
  expect(built.success).toBe(true);
  const run = Bun.spawnSync([process.execPath, built.outputs[0]!.path], { stdout: "pipe", stderr: "pipe", cwd: root });
  expect(run.exitCode).toBe(0);
  const { identity } = JSON.parse(run.stdout.toString()) as { identity: string | null };
  expect(identity).toMatch(/^(linux|darwin|win32):/);
});
