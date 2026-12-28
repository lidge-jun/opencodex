import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { repoPath, repoRoot } from "../helpers/repo-root";

/**
 * The harness judges the engines from outside, so its schemas, loader and runner must not import the engine.
 * The shared walker in tests/helpers/import-graph.ts skips type imports, which would still tie the
 * harness to engine types. This scan includes them and reads each file twice, as written and without
 * comments, so a comment inside an import cannot hide it. A commented-out import fails too.
 */
const HARNESS = "native/ocx-e2e/";
const ENTRYPOINT = "native/ocx-e2e/compare/load.ts";
const GENERATOR = "native/ocx-e2e/vectors/js-semantics/generate.ts";
const SCHEMA = "native/ocx-e2e/schema";
const DRIVE = "native/ocx-e2e/drive";
const RUNNER = "native/ocx-e2e/verifier/engine-runner.ts";

function violationsFrom(root: string, entrypoints: readonly string[]): { violations: string[]; visited: string[] } {
  const violations: string[] = [];
  const visited = new Set<string>();
  const queue = [...entrypoints];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (visited.has(file)) continue;
    visited.add(file);
    const written = readFileSync(join(root, file), "utf8");
    const bare = written.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, " ");
    // A computed specifier cannot be checked, and these modules have no use for require or a reference directive.
    if ([written, bare].some((source) => /\bimport\s*\(\s*(?!["'\s])/.test(source))) violations.push(file + " -> computed import");
    if (/\b(?:require|createRequire)\b/.test(bare)) violations.push(file + " -> require");
    if (/^\s*\/\/\/\s*<reference\b/m.test(written)) violations.push(file + " -> reference directive");
    const specs = new Set<string>();
    for (const source of [written, bare]) {
      for (const match of source.matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"'\n]+)\1/g)) specs.add(match[2]!);
      // Any other relative path, such as the one given to a worker.
      for (const match of source.matchAll(/(["'`])(\.\.?\/[^"'`\n]*)\1/g)) specs.add(match[2]!);
      // A path that is put together from parts cannot be resolved, so it is reported as it is written.
      for (const match of source.matchAll(/(["'`])([^"'`\n.][^"'`\n]*\.\.\/[^"'`\n]*)\1/g)) specs.add(match[2]!);
    }
    for (const spec of specs) {
      if (spec === "zod" || spec === "bun:ffi" || spec === "bun:sqlite" || spec.startsWith("node:")) continue;
      const target = spec.startsWith(".") ? resolve(root, dirname(file), spec) : null;
      const found = target && [target, target + ".ts", join(target, "index.ts")].find((path) => /\.[a-z]+$/.test(path) && existsSync(path));
      const path = found ? relative(root, found).replaceAll("\\", "/") : null;
      if (path?.startsWith(HARNESS)) queue.push(path);
      else violations.push(file + " -> " + (path ?? spec));
    }
  }
  return { violations, visited: [...visited].sort() };
}

const temporary: string[] = [];
afterAll(() => { for (const path of temporary) rmSync(path, { recursive: true, force: true }); });

/** Runs the guard over a small tree whose loader has this source. */
function violationsOf(loader: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "ocx-parity-imports-"));
  temporary.push(root);
  const files = { [ENTRYPOINT]: loader, [SCHEMA + "/index.ts"]: 'import type { A } from "../../../src/types";', "src/types.ts": "", "src/index.ts": "" };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return violationsFrom(root, [ENTRYPOINT]).violations;
}

function generatorViolationsOf(source: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "ocx-parity-generator-imports-"));
  temporary.push(root);
  const path = join(root, GENERATOR);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  return violationsFrom(root, [GENERATOR]).violations;
}

describe("parity harness imports", () => {
  const modulesIn = (folder: string) => readdirSync(join(repoRoot(), folder), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts")).map((name) => folder + "/" + name.replaceAll("\\", "/"));

  test("the schemas and the loader reach nothing outside the harness", () => {
    const { violations, visited } = violationsFrom(repoRoot(), [...[SCHEMA, dirname(ENTRYPOINT)].flatMap(modulesIn), "native/ocx-e2e/verifier/comparator.ts"]);
    expect(violations).toEqual([]);
    expect(visited).toContain("native/ocx-e2e/verifier/types.ts");
    for (const name of ["case", "common", "home", "index", "ledger", "record", "strict-json", "vector"]) {
      expect(visited).toContain(SCHEMA + "/" + name + ".ts");
    }
  });

  test("the real-Bun semantics generator has no engine import", () => {
    const source = readFileSync(repoPath("native", "ocx-e2e", "vectors", "js-semantics", "generate.ts"), "utf8");
    expect(generatorViolationsOf(source)).toEqual([]);
  });

  test("the generator guard rejects a dynamic engine import", () => {
    const source = 'const engine = await import("../../../../src/lib/ocx-core-brain");';
    expect(generatorViolationsOf(source)).toEqual([GENERATOR + " -> ../../../../src/lib/ocx-core-brain"]);
  });

  test("the D12 runner and its executable child reach nothing outside the harness", () => {
    const { violations } = violationsFrom(repoRoot(), [...modulesIn(HARNESS + "cases/pool"), HARNESS + "sim/acp-child.ts"]);
    expect(violations).toEqual([]);
  });

  test("the ACP and link cases and their executable child reach nothing outside the harness", () => {
    const { violations, visited } = violationsFrom(repoRoot(), ["cases/acp", "cases/link"].flatMap(folder => modulesIn(HARNESS + folder)));
    expect(violations).toEqual([]);
    for (const name of ["acp/child", "acp/run", "link/run", "link/tunnel"]) expect(visited).toContain(HARNESS + "cases/" + name + ".ts");
  });

  test("the runner reaches nothing outside the harness", () => {
    const { violations, visited } = violationsFrom(repoRoot(), [RUNNER, HARNESS + "verifier/run-m1.ts", ...modulesIn(DRIVE), ...modulesIn(HARNESS + "sim"), ...modulesIn(HARNESS + "mutate")]);
    expect(violations).toEqual([]);
    expect(visited).toContain(DRIVE + "/supervisor.ts");
    expect(visited).toContain(HARNESS + "sim/server.ts");
    expect(visited).toContain(HARNESS + "mutate/run-live.ts");
  });

  test.each([
    ['import { A } from "../../../src/types";', "src/types.ts"],
    ['import type { A } from "../../../src/types";', "src/types.ts"],
    ['export * from "../../../src/types";', "src/types.ts"],
    ['import {\n  A,\n} from "../../../src";', "src/index.ts"],
    ['import "../../../src/types.ts";', "src/types.ts"],
    ['const a = await import("../../../src/types");', "src/types.ts"],
    ['type A = import("../../../src/types").A;', "src/types.ts"],
    ['import { A } from "@bitkyc08/opencodex";', "@bitkyc08/opencodex"],
    ["const a = await import(name);", "computed import"],
    ["const a = await import /* c */ (name);", "computed import"],
    ['const u = "https://x"; await import(name);', "computed import"],
    ['new Worker(import.meta.dir + "/../../../src/types.ts");', "/../../../src/types.ts"],
    ['import type { A } from /* c */ "../../../src/types";', "src/types.ts"],
    ['import type { A } from // c\n  "../../../src/types";', "src/types.ts"],
    ['const a = await import /* c */ ("../../../src/types");', "src/types.ts"],
    ['const engine = await import("../../../../src/lib/ocx-core-brain");', "../../../../src/lib/ocx-core-brain"],
    ['new Worker(new URL("../../../src/types.ts", import.meta.url));', "src/types.ts"],
  ])("%s is reported", (source, target) => {
    expect(violationsOf(source)).toEqual([ENTRYPOINT + " -> " + target]);
  });

  test.each([
    ['const a = require("../../../src/types");', "require"],
    ['const r = require; r("../../../src/types");', "require"],
    ['(0, require)("../../../src/types");', "require"],
    ['require?.("../../../src/types");', "require"],
    ['import.meta.require("../../../src/types");', "require"],
    ['/// <reference path="../../../src/types.ts" />', "reference directive"],
  ])("%s is refused as a form and as a path", (source, form) => {
    expect(violationsOf(source)).toEqual([ENTRYPOINT + " -> " + form, ENTRYPOINT + " -> src/types.ts"]);
  });

  test("an engine import behind another harness file is reported", () => {
    expect(violationsOf('import { A } from "../schema";')).toEqual([SCHEMA + "/index.ts -> src/types.ts"]);
  });
});
