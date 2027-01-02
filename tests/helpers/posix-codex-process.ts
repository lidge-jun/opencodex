import { expect } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runCodexProcess } from "../../src/task-delegation-combo/codex-process";
import { repoPath } from "../helpers/repo-root";
import { makeTempDir, isRunningProcess, restoreFixture } from "./local-codex-fixture";

async function assertReturnsUncertainWhenADetachedDescendantKeepsCodexPipesOpen() {
  try {
    const root = makeTempDir("ocx-codex-open-pipe-");
    const marker = join(root, "descendant.pid");
    const script = join(root, "codex.js");
    writeFileSync(script, `
      import { writeFileSync } from "node:fs";
      const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 10000)"], {
        stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true,
      });
      child.unref();
      writeFileSync(${JSON.stringify(marker)}, String(child.pid));
    `);
    try {
      const result = await runCodexProcess([process.execPath, script], root, new AbortController().signal);
      expect(result).toMatchObject({ cleanupConfirmed: false, failed: true });
    } finally {
      if (existsSync(marker)) {
        const pid = Number(readFileSync(marker, "utf8"));
        if (pid > 0) process.kill(pid, "SIGKILL");
      }
    }
  } finally {
    restoreFixture();
  }
}

async function assertRejectsAFailedSpawnWithoutAChildPIDAsPre() {
  try {
    const root = makeTempDir("ocx-codex-no-launch-");
    await expect(runCodexProcess([join(root, "missing")], root, new AbortController().signal)).rejects.toThrow();
  } finally {
    restoreFixture();
  }
}

async function assertReturnsUncertainWhenPostLaunchCleanupThrows() {
  try {
    const root = makeTempDir("ocx-codex-post-launch-cleanup-");
    const marker = join(root, "launched");
    const signal = new AbortController().signal;
    Object.defineProperty(signal, "removeEventListener", { value: () => { throw new Error("cleanup failed"); } });

    const result = await runCodexProcess(
      [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
      root,
      signal,
    );

    expect(existsSync(marker)).toBe(true);
    expect(result).toMatchObject({ cleanupConfirmed: false, failed: true });
  } finally {
    restoreFixture();
  }
}

async function assertKillsADetachedWriterGroupOnHostTermination() {
  for (const termination of ["exit", "SIGHUP"] as const) {
    try {
      const root = makeTempDir("ocx-local-gpt-host-exit-");
      const marker = join(root, "processes.json");
      const codexStub = join(root, "codex.js");
      writeFileSync(codexStub, `
        import { renameSync, writeFileSync } from "node:fs";
        const descendant = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 20000)"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        const marker = ${JSON.stringify(marker)};
        writeFileSync(marker + ".tmp", JSON.stringify([process.pid, descendant.pid]));
        renameSync(marker + ".tmp", marker);
        setTimeout(() => {}, 20000);
      `);
      const hostScript = join(root, "host.js");
      const moduleUrl = (...path: string[]) => JSON.stringify(pathToFileURL(repoPath("src", ...path)).href);
      writeFileSync(hostScript, `
        import { runCodexProcess } from ${moduleUrl("task-delegation-combo", "codex-process.ts")};
        import { runAgyTaskCommand } from ${moduleUrl("cli", "agy-task-command.ts")};
        const root = ${JSON.stringify(root)};
        const code = await runAgyTaskCommand(["run", "--json", "--workspace", root, "--task", "Check"], {
          configDir: root,
          readConfig: () => ({ config: { agyDelegation: { enabled: true, allowedWorkspaces: [root] } }, source: "file" }),
          runTask: async (_, { signal }) => {
            const pending = runCodexProcess([process.execPath, ${JSON.stringify(codexStub)}], root, signal);
            while (!await Bun.file(${JSON.stringify(marker)}).exists()) await new Promise(resolve => setImmediate(resolve));
            if (${termination === "exit"}) process.exit(0);
            process.kill(process.pid, "SIGHUP");
            const result = await pending;
            return { status: signal.aborted && result.cleanupConfirmed ? "cancelled" : "failed" };
          },
        });
        process.exit(code);
      `);

      const host = spawn(process.execPath, [hostScript], { stdio: ["ignore", "ignore", "inherit"] });
      const deadline = AbortSignal.timeout(10_000);
      const terminate = () => host.kill("SIGKILL");
      deadline.addEventListener("abort", terminate, { once: true });
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          host.once("error", reject);
          host.once("exit", resolve);
        });
        expect(code).toBe(termination === "exit" ? 0 : 129);
        const pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
        for (const pid of pids) {
          const until = performance.now() + 1500;
          while (performance.now() < until) {
            if (!isRunningProcess(pid)) break;
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          expect(isRunningProcess(pid)).toBe(false);
        }
      } finally {
        deadline.removeEventListener("abort", terminate);
      }
    } finally {
      restoreFixture();
    }
  }
}

export async function assertPosixCodexProcess() {
  await assertReturnsUncertainWhenADetachedDescendantKeepsCodexPipesOpen();
  await assertRejectsAFailedSpawnWithoutAChildPIDAsPre();
  await assertReturnsUncertainWhenPostLaunchCleanupThrows();
  await assertKillsADetachedWriterGroupOnHostTermination();
}
