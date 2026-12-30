import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initFixtureRepo } from "../helpers/git-fixture";
import { repoPath } from "../helpers/repo-root";

test("root lint rejects debugger statements while isolating dashboard and generated sources", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-lint-"));
  try {
    initFixtureRepo(root);
    copyFileSync(repoPath(".oxlintrc.json"), join(root, ".oxlintrc.json"));
    const checked = ["scripts/run.ts", "src/main.ts", "tests/run.test.ts"];
    for (const path of [...checked, "gui/src/main.ts", "src/adapters/cursor/gen/agent_pb.ts"]) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "debugger;\n");
    }
    const run = Bun.spawnSync([
      process.execPath, repoPath("node_modules", "oxlint", "bin", "oxlint"),
      "src", "scripts", "tests", "gui", "--format=json",
    ], { cwd: root });
    expect(run.exitCode).toBe(1);
    const { diagnostics } = JSON.parse(run.stdout.toString());
    expect(diagnostics.map((d: { filename: string }) => d.filename.replaceAll("\\", "/")).sort()).toEqual(checked);
    expect(diagnostics.every((d: { code: string }) => d.code === "eslint(no-debugger)")).toBe(true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
