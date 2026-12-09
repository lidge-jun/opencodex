import { expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { orchestratedUpdateStderrLine } from "../../src/update/orchestrated-stderr.mjs";

// Other launcher diagnostics may share stderr; exactly one line carries the reason.
const reasonLines = (stderr: string) => stderr.split("\n").filter(line => line.startsWith("opencodex: update "));

test("every non-zero orchestrated apply exit has one stderr line naming its code", () => {
  expect(orchestratedUpdateStderrLine(0, { applied: true } as never)).toBeNull();
  expect(orchestratedUpdateStderrLine(64, { error: "usage" })).toBeNull();
  expect(orchestratedUpdateStderrLine(10, { error: "desktop-app-owned" }))
    .toBe("opencodex: update refused (desktop-app-owned): OpenCodex Desktop owns this installation; update it from the Desktop app, or headlessly with ocx update --desktop (ocx update --desktop --check --json reports whether this host can). Nothing was changed.");
  expect(orchestratedUpdateStderrLine(10, { error: "target-unresolved" })).toContain("not published");
  expect(orchestratedUpdateStderrLine(11, { error: "update-failed" }))
    .toBe("opencodex: update failed (update-failed): The previous version is verified active.");
  expect(orchestratedUpdateStderrLine(12, { error: "overrun" })).toBe("opencodex: update unverified (overrun): The outcome could not be verified; the update may still be running.");
  // An unknown or missing code still yields a line, without inventing a reason.
  expect(orchestratedUpdateStderrLine(10, {})).toBe("opencodex: update refused: Nothing was changed.");
  expect(orchestratedUpdateStderrLine(10, { error: "__proto__" })).toBe("opencodex: update refused (__proto__): Nothing was changed.");
});

// GOAT logged only stderr and showed an empty "failed:" for a Desktop or npm refusal.
test("a refused apply prints the JSON result on stdout and the reason on stderr", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-update-stderr-"));
  const home = join(root, "ocx"), codex = join(root, "codex");
  mkdirSync(home); mkdirSync(codex);
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
  try {
    const plan = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "update", "--plan", "--json"], {
      cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: codex,
        CODEX_SQLITE_HOME: codex, CLAUDE_CONFIG_DIR: join(root, "claude"), OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_TEST_HOME_GUARD: "1" },
    });
    const [planOut, planErr, planCode] = await Promise.all([new Response(plan.stdout).text(), new Response(plan.stderr).text(), plan.exited]);
    // A plan describes eligibility in its JSON and exits 0; it names no reason on stderr.
    expect(planCode).toBe(0);
    expect(JSON.parse(planOut)).toMatchObject({ canApply: false, reason: "source-checkout" });
    expect(reasonLines(planErr)).toEqual([]);
    const proc = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "update", "--yes", "--json", "--version", "99.0.0"], {
      cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: codex,
        CODEX_SQLITE_HOME: codex, CLAUDE_CONFIG_DIR: join(root, "claude"), OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_TEST_HOME_GUARD: "1" },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(10);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(stdout)).toMatchObject({ schema: "ocx.update.result/1", applied: false, installer: "source", error: "source-checkout" });
    expect(reasonLines(stderr)).toEqual(["opencodex: update refused (source-checkout): this is a source checkout; update it with git pull and bun install. Nothing was changed."]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30000);

// The npm and pnpm apply runs in the Node launcher, before Bun; its refusal names the reason too.
test.skipIf(process.platform === "win32")("the Node launcher's npm apply refusal also names its reason on stderr", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-update-stderr-npm-")));
  const home = join(root, "home"), pkg = join(root, "lib/node_modules/@bitkyc08/opencodex"), path = join(root, "path");
  mkdirSync(home); mkdirSync(path); mkdirSync(pkg, { recursive: true });
  try {
    cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
    cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
    const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.0.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const executable = Bun.which("node"); if (!executable) throw new Error("Node required");
    const node = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    // The registry does not know the requested version.
    writeFileSync(join(path, "npm"), "#!/bin/sh\nexit 1\n"); chmodSync(join(path, "npm"), 0o755);
    const run = spawnSync(node, [join(pkg, "bin/ocx.mjs"), "update", "--yes", "--json", "--version", "2.9.9"], {
      cwd: root, encoding: "utf8", timeout: 60000,
      env: { HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"), OCX_TEST_HOME_GUARD: "1",
        OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath, PATH: path },
    });
    expect(run.status).toBe(10);
    expect(JSON.parse(run.stdout)).toMatchObject({ schema: "ocx.update.result/1", applied: false, installer: "npm", error: "target-unresolved" });
    expect(reasonLines(run.stderr)).toEqual(["opencodex: update refused (target-unresolved): the requested version could not be resolved (it is not published, or the registry or package manager is unavailable). Nothing was changed."]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 90000);
