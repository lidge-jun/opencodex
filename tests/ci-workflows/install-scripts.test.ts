import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizePackageModes } from "../../scripts/prepare-package";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";

// Windows CI runners spawn Node/Bun child processes slowly ("Slow filesystem detected");
// the package-main import test measured 9.4s there vs bun's 5s default. Same remedy as
// codex-history-provider / cursor-mcp-stdio.
setDefaultTimeout(30_000);

const root = pathToFileURL(resolveRepoRoot() + "/");
const repoRoot = fileURLToPath(root);

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function removeModeFixture(path: string): void {
  try { chmodSync(path, 0o700); } catch { /* best-effort cleanup */ }
  try { removeTreeWithRetry(path); } catch { /* best-effort cleanup */ }
}

function systemCommandPath(command: string): string {
  const result = spawnSync("/bin/sh", ["-c", `command -v ${command}`], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`required test command is unavailable: ${command}`);
  }
  return result.stdout.trim();
}

function writeExecutable(path: string, source: string): void {
  writeFileSync(path, source, { encoding: "utf8", mode: 0o755 });
}

async function readText(path: string): Promise<string> {
  return await Bun.file(new URL(path, root)).text();
}

describe("install scripts", () => {
  test("npm package main is a Node-safe wrapper while Bun keeps the TypeScript API", async () => {
    const pkg = JSON.parse(await readText("package.json")) as {
      main?: string;
      exports?: { "."?: { bun?: string; default?: string } };
      dependencies?: Record<string, string>;
      testRunnerBun?: string;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
      files?: string[];
    };

    expect(pkg.main).toBe("./bin/package-main.mjs");
    expect(pkg.exports?.["."]?.bun).toBe("./src/index.ts");
    expect(pkg.exports?.["."]?.default).toBe("./bin/package-main.mjs");
    // Bun 1.4.2 fixes the Windows fetch streaming regression reported in #6684; 1.5.0 carries it forward
    // and ships NSS 3.131.1 roots, which drop the compromised eMudhra CAs (October 2026).
    // CI's testRunnerBun skipped 1.4.2: it segfaults while RE-LOADING the bunfig
    // preload that `--isolate` re-enters once per test file:
    // `load_preloads -> JSModuleLoader::loadModule -> JSPromise::status` dereferences a dead
    // promise and the process dies with "Segmentation fault at address 0x10". It is a crash in
    // the interpreter, not a test result, and no test content avoids it.
    //
    // The A/B is two Linux CI runs 40 minutes apart, either side of #4064 (02bc10e8af), which
    // is the commit that moved this line to 1.4.2:
    //   run 34274464811, 6bd3274ab2, Bun 1.4.0 -- 0 panics across all four shards
    //   run 34278407438, 02bc10e8af, Bun 1.4.2 -- 12 panics across all four shards
    // Every sampled 1.4.0 tree is clean and every sampled 1.4.2 tree crashes 12-14 times per
    // run. Linux hid it because `scripts/ci/run-bun-test-batches.sh` re-runs a crashed batch one
    // file per process, and one preload load cannot reach the second that faults, so the sweep
    // always "passes". Windows had no such sweep: shard 5/6 died on both attempts of runs
    // 35087572377, 35093667426 and 35098735960, always at the 67th file, and the file sitting at
    // that position changed between them.
    //
    // #4821 (2026-09-17) reverted #4064 (2026-09-09). #6713 run 37631558263 reproduced
    // the crash on Linux 1/4, macOS 2/2 and Windows 9/9; individual files pass.
    // Today's diagnostic sweep cannot turn a crashed primary batch green.
    //
    // testRunnerBun then moved from 1.4.0 to 1.4.3 for oven-sh/bun#44581 (#4956): 1.4.0's
    // Bun.spawnSync lost a child's exit once finalizers released polls on its private wait loop,
    // and spun past its own timeout. Scratch run 38213764818 stalled 8 of 252 Linux shard 1/4
    // batch-5 runs that way (CLI child a zombie, its pidfd armed but never polled).
    // tests/ci-workflows/test-runner-spawnsync-finalizer.test.ts keeps the runner above it.
    // The security transition now defaults both roles to 1.5.0. Keep their independent
    // validation; promotion still requires a green full cross-platform lane=all candidate run.
    expect(pkg.dependencies?.bun).toBe("1.5.0");
    expect(pkg.testRunnerBun).toBe("1.5.0");
    expect(pkg.dependencies?.zod).toBe("4.6.6");
    expect(pkg.devDependencies?.typescript).toBe("7.0.2");
    // Bun's type definitions track the runtime pin rather than a literal of their own.
    expect(pkg.devDependencies?.["@types/bun"]).toBe(pkg.dependencies?.bun);
    expect(pkg.scripts?.dev).toBe("bun run src/cli/index.ts start");
    expect(pkg.scripts?.["dev:proxy"]).toBe("bun run src/cli/index.ts start");
    expect(pkg.scripts?.["dev:gui"]).toBe("cd gui && bun run dev");
    expect(pkg.scripts?.["prepare:package"]).toBe("bun scripts/prepare-package.ts");
    expect(pkg.scripts?.prepack).toBe("bun run prepare:package");
    expect(pkg.files).toContain("assets/banner.png");
    expect(pkg.files).toContain("assets/architecture.png");
    expect(pkg.files).toContain("assets/claude-code-models.gif");
    expect(pkg.files).toContain("assets/codex-app-picker.png");
  });

  test("Node can import the package main without executing the CLI", () => {
    const result = spawnSync("node", [
      "-e",
      "import('./bin/package-main.mjs').then(m => { if (m.cliCommand !== 'ocx') process.exit(2); })",
    ], {
      cwd: repoRoot,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
  });

  test("npmignore keeps GUI development docs out of the package", async () => {
    const npmignore = await readText(".npmignore");
    const guiNpmignore = await readText("gui/.npmignore");
    const guiReadme = await readText("gui/README.md");

    expect(npmignore).toContain("gui/README.md");
    expect(guiNpmignore).toContain("README.md");
    expect(guiReadme).toContain("opencodex dashboard");
    expect(guiReadme).toContain("bun run dev:proxy");
    expect(guiReadme).toContain("bun run dev:gui");
    expect(guiReadme).not.toContain("This template provides a minimal setup");
  });

  test("POSIX installer matches the Node launcher prerequisite", async () => {
    const script = await readText("scripts/install.sh");

    expect(script).toContain("Node.js 18+ is required");
    // #8361: npm 12 blocks bun's postinstall by default, so a bare install produces a
    // package whose bundled runtime never unpacked. Both installers must permit that one script.
    expect(script).toContain("npm install -g --allow-scripts=bun @bitkyc08/opencodex");
    expect(script).toContain("command -v ocx");
    expect(script).toContain("ocx help");
    expect(script).not.toContain("bun install -g @bitkyc08/opencodex");
    expect(script).not.toContain("bun.sh/install");
  });

  test("PowerShell installer matches the Node launcher prerequisite", async () => {
    const script = await readText("scripts/install.ps1");

    expect(script).toContain("Node.js 18+ is required");
    expect(script).toContain("& $npm.Source install -g --allow-scripts=bun @bitkyc08/opencodex");
    expect(script).toContain("$LASTEXITCODE");
    expect(script).toContain("Get-Command ocx.cmd");
    expect(script).toContain("Get-Command ocx");
    expect(script).toContain("& $ocx.Source help");
    expect(script).not.toContain("bun install -g @bitkyc08/opencodex");
    expect(script).not.toContain("bun.sh/install.ps1");
  });

  test.skipIf(process.platform === "win32")(
    "restart helper launches without setsid in PATH",
    async () => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-restart-no-setsid-"));
      const home = join(fixtureRoot, "home");
      const binDir = join(fixtureRoot, "bin");
      const callsPath = join(fixtureRoot, "bun-calls.log");
      const restartLog = join(fixtureRoot, "restart.log");

      try {
        mkdirSync(join(home, ".opencodex"), { recursive: true });
        mkdirSync(binDir, { recursive: true });
        for (const command of ["cat", "dirname", "nohup", "rm", "seq", "tail"]) {
          symlinkSync(systemCommandPath(command), join(binDir, command));
        }
        writeExecutable(join(binDir, "sleep"), "#!/bin/sh\n/bin/sleep 0.02\n");
        writeExecutable(join(binDir, "node"), "#!/bin/sh\nprintf '10100'\n");
        writeExecutable(join(binDir, "curl"), "#!/bin/sh\nexit 0\n");
        writeExecutable(join(binDir, "bun"), `#!/bin/sh
printf '%s\\n' "$*" >> "$OCX_TEST_CALLS"
if [ "$3" = "start" ]; then
  /bin/mkdir -p "$HOME/.opencodex"
  printf '{"port":10100}\\n' > "$HOME/.opencodex/runtime-port.json"
  printf '%s\\n' "$$" > "$HOME/.opencodex/ocx.pid"
fi
exit 0
`);

        const result = spawnSync("/bin/bash", [join(repoRoot, "scripts/ocx-restart.sh")], {
          cwd: repoRoot,
          encoding: "utf8",
          env: {
            HOME: home,
            PATH: binDir,
            OCX_RESTART_LOG: restartLog,
            OCX_TEST_CALLS: callsPath,
          },
          timeout: 10_000,
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("[ocx-restart] healthy on port 10100");
        expect((await Bun.file(callsPath).text()).trim().split("\n")).toEqual([
          "run src/cli/index.ts stop",
          "run src/cli/index.ts start",
        ]);
      } finally {
        removeModeFixture(fixtureRoot);
      }
    },
  );

  test("Node launcher handles package-manager self-update before starting Bun", async () => {
    const launcher = await readText("bin/ocx.mjs");

    expect(launcher).toContain('process.argv[2] === "update"');
    expect(launcher).toContain('const selector = child?.version ?? tag;');
    // #8361: the launcher's own npm reinstall must allow bun's postinstall for the same
    // reason the shipped installers do; a bare install leaves the runtime un-unpacked.
    expect(launcher).toContain('["install", "-g", "--allow-scripts=bun", `${PKG}@${selector}`]');
    expect(launcher).toContain('["add", "-g", "--allow-build=bun", `${PKG}@${selector}`]');
    expect(launcher).toContain('const tag = updateTag(current);');
    expect(launcher).toContain('return String(currentVersion).includes("-preview.") ? "preview" : "latest"');
    expect(launcher).toContain("!isBunGlobalInstall()");
    expect(launcher).toContain("repairCodexShimIfNeeded(postUpdateLauncher, homePolicy.authorizeMutation)");
    expect(launcher).toContain("runNpmSelfUpdate()");
    expect(launcher).toContain("runPnpmSelfUpdate()");
    const bunStart = launcher.indexOf('const child = probeSpawn(bun,');
    for (const entry of ['if (installMethod === "npm") await runNpmSelfUpdate();',
      'if (installMethod === "pnpm") await runPnpmSelfUpdate();',
      'await runPackageManagerSelfUpdate(installMethod, childArgs);']) {
      expect(launcher.indexOf(entry)).toBeGreaterThan(-1);
      expect(launcher.indexOf(entry)).toBeLessThan(bunStart);
    }
  });

  test("release helper watches the workflow run it just dispatched", async () => {
    const script = await readText("scripts/release.ts");

    expect(script).toContain("waitForReleaseWorkflowRun");
    // Pin the workflow and dev branch without filtering by a mutable pre-dispatch SHA.
    expect(script).toContain('"gh", "run", "list", "--workflow", "release.yml", "--branch"');
    expect(script).not.toContain('"--commit"');
    expect(script).toContain("createdAt,databaseId,headSha,status,url,headBranch,event,workflowDatabaseId");
    expect(script).toContain("await watchRun(releaseRun.databaseId)");
  });

  test.skipIf(process.platform === "win32")(
    "package mode normalization skips direct and nested filesystem links",
    () => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-package-modes-"));
      const packageRoot = join(fixtureRoot, "package");
      const externalRoot = join(fixtureRoot, "external");
      const externalLauncher = join(externalRoot, "package-main.mjs");
      const externalDirectory = join(externalRoot, "dashboard");
      const externalAsset = join(externalDirectory, "asset.js");

      try {
        mkdirSync(join(packageRoot, "bin"), { recursive: true });
        mkdirSync(join(packageRoot, "gui", "dist", "nested"), { recursive: true });
        mkdirSync(externalDirectory, { recursive: true });

        writeFileSync(join(packageRoot, "bin", "ocx.mjs"), "launcher");
        writeFileSync(join(packageRoot, "gui", "dist", "asset.js"), "asset");
        writeFileSync(join(packageRoot, "gui", "dist", "nested", "chunk.js"), "chunk");
        writeFileSync(externalLauncher, "external launcher");
        writeFileSync(externalAsset, "external asset");

        chmodSync(join(packageRoot, "bin", "ocx.mjs"), 0o600);
        chmodSync(join(packageRoot, "gui", "dist"), 0o700);
        chmodSync(join(packageRoot, "gui", "dist", "asset.js"), 0o600);
        chmodSync(join(packageRoot, "gui", "dist", "nested"), 0o700);
        chmodSync(join(packageRoot, "gui", "dist", "nested", "chunk.js"), 0o600);
        chmodSync(externalLauncher, 0o600);
        chmodSync(externalDirectory, 0o700);
        chmodSync(externalAsset, 0o600);

        const launcherLink = join(packageRoot, "bin", "package-main.mjs");
        const nestedDirectoryLink = join(packageRoot, "gui", "dist", "nested", "external");
        symlinkSync(externalLauncher, launcherLink, "file");
        symlinkSync(externalDirectory, nestedDirectoryLink, "dir");

        normalizePackageModes(packageRoot);

        expect(lstatSync(launcherLink).isSymbolicLink()).toBeTrue();
        expect(lstatSync(nestedDirectoryLink).isSymbolicLink()).toBeTrue();
        expect(mode(externalLauncher)).toBe(0o600);
        expect(mode(externalDirectory)).toBe(0o700);
        expect(mode(externalAsset)).toBe(0o600);
        expect(mode(join(packageRoot, "bin", "ocx.mjs"))).toBe(0o755);
        expect(mode(join(packageRoot, "gui", "dist"))).toBe(0o755);
        expect(mode(join(packageRoot, "gui", "dist", "asset.js"))).toBe(0o644);
        expect(mode(join(packageRoot, "gui", "dist", "nested"))).toBe(0o755);
        expect(mode(join(packageRoot, "gui", "dist", "nested", "chunk.js"))).toBe(0o644);
      } finally {
        try { chmodSync(externalLauncher, 0o600); } catch { /* best-effort cleanup */ }
        try { chmodSync(externalDirectory, 0o700); } catch { /* best-effort cleanup */ }
        try { chmodSync(externalAsset, 0o600); } catch { /* best-effort cleanup */ }
        removeModeFixture(fixtureRoot);
      }
    },
  );

  test("package mode normalization does not traverse a linked output root", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "ocx-package-root-link-"));
    const packageRoot = join(fixtureRoot, "package");
    const externalOutput = join(fixtureRoot, "external-output");
    const externalAsset = join(externalOutput, "asset.js");

    try {
      mkdirSync(join(packageRoot, "gui"), { recursive: true });
      mkdirSync(externalOutput, { recursive: true });
      writeFileSync(externalAsset, "external asset");
      chmodSync(externalOutput, 0o555);
      chmodSync(externalAsset, 0o444);

      const outputLink = join(packageRoot, "gui", "dist");
      symlinkSync(externalOutput, outputLink, process.platform === "win32" ? "junction" : "dir");
      const directoryModeBefore = mode(externalOutput);
      const assetModeBefore = mode(externalAsset);

      normalizePackageModes(packageRoot);

      expect(lstatSync(outputLink).isSymbolicLink()).toBeTrue();
      expect(mode(externalOutput)).toBe(directoryModeBefore);
      expect(mode(externalAsset)).toBe(assetModeBefore);
    } finally {
      try { chmodSync(externalAsset, 0o600); } catch { /* best-effort cleanup */ }
      try { chmodSync(externalOutput, 0o700); } catch { /* best-effort cleanup */ }
      removeModeFixture(fixtureRoot);
    }
  });
});
