import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoPath } from "../helpers/repo-root";

/**
 * catalog-async-contracts.yml starts only for the files its contracts inspect. The Rust fixture names the
 * source modules it loads, so the path filter can be compared with them and with what they import.
 */
const CONTRACTS = "scripts/diagnostics/windows-version-control/tests/async_contracts.test.rs";
const workflow = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "catalog-async-contracts.yml"), "utf8")) as {
  on: { pull_request: { paths: string[] } };
};
const patterns = workflow.on.pull_request.paths;
const covered = (path: string): boolean => patterns.some(pattern => new Bun.Glob(pattern).match(path));
const modules = [...new Set([...readFileSync(repoPath(CONTRACTS), "utf8").matchAll(/["'](src\/[^"']+\.ts)["']/g)].map(match => match[1]!))];

function directImports(module: string): string[] {
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(repoPath(module), "utf8"));
  return imports.filter(({ path }) => path.startsWith(".")).map(({ path }) => {
    const base = join(dirname(module), path).replaceAll("\\", "/");
    const file = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(candidate =>
      existsSync(repoPath(candidate)) && statSync(repoPath(candidate)).isFile());
    if (!file) throw new Error(`${module} imports ${path}, which this test cannot resolve`);
    return file;
  });
}

test("the catalog contracts start for every module they load and for its direct imports", () => {
  expect(modules).toContain("src/codex/catalog/bundled.ts");
  expect(modules.length).toBeGreaterThanOrEqual(9);
  const inspected = [...new Set([...modules, ...modules.flatMap(directImports)])].sort();
  expect(inspected.filter(path => !covered(path))).toEqual([]);
  for (const path of [CONTRACTS, "package.json", "bun.lock", ".github/workflows/catalog-async-contracts.yml", ".github/actions/setup-project-bun/action.yml"]) {
    expect(`${path}:${covered(path)}`).toBe(`${path}:true`);
  }
});

test("the catalog contracts do not start for unrelated source, and no entry is stale", () => {
  for (const path of ["src/router.ts", "src/server/index.ts", "src/adapters/anthropic.ts", "src/usage/ledger.ts", "gui/src/App.tsx", "tests/router.test.ts"]) {
    expect(`${path}:${covered(path)}`).toBe(`${path}:false`);
  }
  for (const pattern of patterns.filter(entry => entry.startsWith("src/"))) {
    expect(`${pattern}:${[...new Bun.Glob(pattern).scanSync({ cwd: repoPath() })].length > 0}`).toBe(`${pattern}:true`);
  }
});
