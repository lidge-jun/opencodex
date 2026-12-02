import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const PROBE_TIMEOUT_MS = 3_000;

/**
 * Project dotenv can write environment variables before OpenCodex evaluates,
 * but it cannot add the random proof argument emitted by the plain-Node npm
 * launcher. Exercise that split through a real Bun child on every CI platform.
 */
describe("Node launcher context transport", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-launch-context-"));
  const probe = join(dir, "probe.ts");
  const moduleUrl = pathToFileURL(repoPath("src", "cli", "launcher-context.ts")).href;
  writeFileSync(
    probe,
    `import { initializeNodeLauncherContext } from ${JSON.stringify(moduleUrl)};\n`
      + "const context = initializeNodeLauncherContext();\n"
      + "process.stdout.write(JSON.stringify({ context, args: process.argv.slice(2), contextEnv: process.env.OCX_NODE_LAUNCH_CONTEXT ?? null }));\n",
  );

  afterAll(() => removeTreeWithRetry(dir));

  const proof = "A".repeat(43);
  const context = JSON.stringify({
    version: 1,
    proof,
    anthropicEnvSlots: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
  });

  function run(args: string[], contextEnv: string | undefined) {
    const env = { ...process.env };
    delete env.OCX_PRE_BUN_ANTHROPIC_ENV;
    if (contextEnv === undefined) delete env.OCX_NODE_LAUNCH_CONTEXT;
    else env.OCX_NODE_LAUNCH_CONTEXT = contextEnv;
    const result = spawnSync(process.execPath, [probe, ...args], {
      encoding: "utf8",
      env,
      timeout: PROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as {
      context: {
        anthropicEnvSlots: string[];
        codexCliInspectionEnv: {
          codexCliPath: string | null;
          path: string | null;
          pathExt: string | null;
          managerRoots: Record<string, string> | null;
          configDir: string;
        } | null;
      } | null;
      args: string[];
      contextEnv: string | null;
    };
  }

  test("matching argv proof authenticates and consumes the parent snapshot", () => {
    const seen = run([`--ocx-internal-launch-proof=${proof}`, "claude"], context);
    expect(seen.context?.anthropicEnvSlots).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
    expect(seen.args).toEqual(["claude"]);
    expect(seen.contextEnv).toBeNull();
  });

  test("a dotenv-forged context without the argv proof is rejected", () => {
    const seen = run(["claude"], context);
    expect(seen.context).toBeNull();
    expect(seen.args).toEqual(["claude"]);
    expect(seen.contextEnv).toBeNull();
  });

  test("a proof-bound long parent PATH remains trusted for updater inspection", () => {
    const longPath = Array.from({ length: 300 }, (_, index) => `C:\\Tools\\${index}`).join(";");
    const payload = JSON.stringify({
      version: 1,
      proof,
      anthropicEnvSlots: [],
      codexCliInspectionEnv: {
        codexCliPath: "C:\\npm\\codex.cmd",
        path: longPath,
        pathExt: ".EXE;.CMD",
        managerRoots: { FNM_DIR: "C:\\Tools\\fnm-data" },
        configDir: "C:\\Users\\person\\.opencodex",
      },
    });
    expect(payload.length).toBeGreaterThan(2048);
    const seen = run([`--ocx-internal-launch-proof=${proof}`, "system"], payload);
    expect(seen.context?.codexCliInspectionEnv?.path).toBe(longPath);
    expect(seen.context?.codexCliInspectionEnv?.managerRoots).toEqual({ FNM_DIR: "C:\\Tools\\fnm-data" });
    expect(seen.context?.codexCliInspectionEnv?.configDir).toBe("C:\\Users\\person\\.opencodex");
  });

  test("an unknown manager-root key invalidates the trusted context", () => {
    const payload = JSON.stringify({
      version: 1,
      proof,
      anthropicEnvSlots: [],
      codexCliInspectionEnv: {
        codexCliPath: "C:\\npm\\codex.cmd",
        path: "C:\\npm",
        pathExt: ".CMD",
        managerRoots: { UNBOUNDED_ROOT: "C:\\" },
        configDir: "C:\\Users\\person\\.opencodex",
      },
    });
    const seen = run([`--ocx-internal-launch-proof=${proof}`, "system"], payload);
    expect(seen.context).toBeNull();
  });

  test("names Bun added from a project .env are reported as project dotenv", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ocx-project-dotenv-"));
    try {
      writeFileSync(join(cwd, ".env"), "OCX_TEST_INTERNAL=from-dotenv\nPROJECT_SHELL_TOO=from-dotenv\nPROJECT_DATABASE_URL=postgres://dev\n");
      const env: NodeJS.ProcessEnv = { ...process.env, PROJECT_SHELL_TOO: "from-shell" };
      delete env.OCX_PRE_BUN_ANTHROPIC_ENV;
      delete env.PROJECT_DATABASE_URL;
      env.OCX_NODE_LAUNCH_CONTEXT = JSON.stringify({
        version: 1, proof, anthropicEnvSlots: [], envNames: Object.keys(env),
      });
      const result = spawnSync(process.execPath, [probe, `--ocx-internal-launch-proof=${proof}`, "claude"], {
        cwd, encoding: "utf8", env, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL",
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(0);
      const seen = JSON.parse(result.stdout) as { context: { projectDotenvEnv: Record<string, string> | null } | null };
      // A shell export wins over the file and OCX_* names are launcher-internal; only the dotenv-only key is project.
      expect(seen.context?.projectDotenvEnv).toEqual({ PROJECT_DATABASE_URL: "postgres://dev" });
    } finally {
      removeTreeWithRetry(cwd);
    }
  });

  test("an unusable name list disables only the dotenv classification", () => {
    const payload = JSON.stringify({
      version: 1, proof, anthropicEnvSlots: ["ANTHROPIC_API_KEY"], envNames: ["PATH", 42],
    });
    const seen = run([`--ocx-internal-launch-proof=${proof}`, "claude"], payload) as {
      context: { anthropicEnvSlots: string[]; projectDotenvEnv?: unknown } | null;
    };
    expect(seen.context?.anthropicEnvSlots).toEqual(["ANTHROPIC_API_KEY"]);
    expect(seen.context?.projectDotenvEnv).toBeNull();
  });

  test("a context from an older launcher has no project dotenv list", () => {
    const seen = run([`--ocx-internal-launch-proof=${proof}`, "claude"], context) as { context: { projectDotenvEnv?: unknown } | null };
    expect(seen.context?.projectDotenvEnv).toBeNull();
  });

  test("duplicate internal proofs fail closed and are removed from user argv", () => {
    const seen = run([
      `--ocx-internal-launch-proof=${proof}`,
      `--ocx-internal-launch-proof=${proof}`,
      "claude",
    ], context);
    expect(seen.context).toBeNull();
    expect(seen.args).toEqual(["claude"]);
  });
});
