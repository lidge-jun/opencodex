// Holds INV-TESTS-01 from structure/overview.md; keep the id here if this file is split or renamed.
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { helperPath, repoPath, repoRoot } from "./helpers/repo-root";

/**
 * Where a test file may live: `tests/<domain>/`, or `tests/<domain>/<vendor>/` for the vendors named
 * here. The list holds directories only. It never names a test file or counts them, so tests can be
 * added, merged, moved and deleted without touching it. Add a line for a new domain.
 */
const DOMAINS: Record<string, readonly string[]> = {
  adapters: ["anthropic", "google", "openai"],
  advisor: [],
  "ci-workflows": [],
  "claude-integration": [],
  cli: [],
  clients: [],
  "codex-integration": [],
  config: [],
  "e2e-style": [],
  features: [],
  gui: [],
  hub: [],
  images: [],
  integrations: [],
  lab: [],
  lib: [],
  oauth: [],
  providers: ["cursor", "github-copilot", "kiro", "ollama", "xai"],
  responses: [],
  routing: [],
  server: [],
  service: [],
  state: [],
  storage: [],
  update: [],
  usage: [],
  videos: [],
  vision: [],
  "web-search": [],
  windows: [],
  workers: [],
};
const ROOT_FILES = new Set(["test-layout.test.ts", "preload.ts", "fake-codex-server.ts", "tsconfig.doctor-service-memory-contract.json"]);
const SUPPORT = new Set(["helpers", "fixtures"]);
/** Every name `bun test` would run. Only `*.test.ts` is used here. */
const RUNNABLE = /(?:\.test|\.spec|_test|_spec)\.[cm]?[jt]sx?$/;

/** Problems with the given paths, which are relative to tests/ and use forward slashes. */
function layoutProblems(files: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const folders = file.split("/");
    const name = folders.pop()!;
    const [domain, vendor] = folders;
    const where = folders.join("/");
    if (domain === undefined) {
      if (!ROOT_FILES.has(name)) problems.push(`${file}: move it into a domain directory, helpers/ or fixtures/`);
      continue;
    }
    if (SUPPORT.has(domain)) {
      if (RUNNABLE.test(name)) problems.push(`${file}: ${domain}/ holds support files, not tests`);
      continue;
    }
    if (!Object.hasOwn(DOMAINS, domain)) { problems.push(`${file}: ${domain}/ is not a test domain`); continue; }
    if (vendor === "__snapshots__" && folders.length === 2 && name.endsWith(".snap")) continue;
    if (folders.length > 2 || (vendor !== undefined && !DOMAINS[domain]!.includes(vendor))) {
      problems.push(`${file}: ${where}/ is not a test directory`);
      continue;
    }
    if (!name.endsWith(".test.ts")) {
      problems.push(RUNNABLE.test(name) ? `${file}: name it *.test.ts` : `${file}: support files belong in helpers/ or fixtures/`);
      continue;
    }
    const first = seen.get(name);
    if (first === undefined) seen.set(name, file);
    else problems.push(`${file}: ${first} already uses this file name`);
  }
  return problems;
}

function testTree(): string[] {
  const files: string[] = [];
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      // Some tests keep a scratch directory beside themselves while they run.
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) walk(join(directory, entry.name), `${prefix}${entry.name}/`);
      else files.push(prefix + entry.name);
    }
  };
  walk(repoPath("tests"), "");
  return files.sort();
}

describe("tests/ layout", () => {
  test("repo-root helper resolves the package", () => {
    expect(repoRoot()).toBe(repoPath());
    expect(helperPath("remove-tree.ts")).toBe(join(repoRoot(), "tests", "helpers", "remove-tree.ts"));
  });

  test("every file sits in a test domain or a support directory, and test file names are unique", () => {
    expect(layoutProblems(testTree())).toEqual([]);
  });

  test.each([
    ["a test at the root", ["stray.test.ts"], "move it into a domain directory"],
    ["an unknown domain", ["misc/a.test.ts"], "misc/ is not a test domain"],
    ["a directory inside a domain without vendors", ["cli/deep/a.test.ts"], "cli/deep/ is not a test directory"],
    ["a directory below a vendor", ["providers/kiro/deep/a.test.ts"], "providers/kiro/deep/ is not a test directory"],
    ["a file name used in two domains", ["cli/a.test.ts", "server/a.test.ts"], "cli/a.test.ts already uses this file name"],
    ["a test among the helpers", ["helpers/a.test.ts"], "helpers/ holds support files, not tests"],
    ["a test among the fixtures", ["fixtures/deep/a.test.ts"], "fixtures/ holds support files, not tests"],
    ["a helper inside a domain", ["cli/harness.ts"], "support files belong in helpers/ or fixtures/"],
    ["another runnable name", ["cli/a.spec.ts"], "name it *.test.ts"],
  ])("the layout rejects %s", (_name, files, problem) => {
    const problems = layoutProblems(files);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(problem);
  });

  test("accepts domains, vendors, support files and snapshots, however few there are", () => {
    expect(layoutProblems([])).toEqual([]);
    expect(layoutProblems([
      "cli/a.test.ts", "providers/kiro/b.test.ts", "e2e-style/c.test.ts", "helpers/deep/x.ts", "fixtures/deep/y.json",
      "cli/__snapshots__/a.test.ts.snap", "preload.ts",
    ])).toEqual([]);
  });
});
