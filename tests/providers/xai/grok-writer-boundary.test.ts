import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../../../scripts/lib/source-mask";

/**
 * The single-writer boundary (WP3, audit blocker 1): injectGrokConfig is the ONLY
 * module allowed to write a grok config.toml. This test walks ALL of src/ — a second
 * writer anywhere fails it, which is the property the criterion actually claims. A
 * string scan of one route file would pass while the capability existed; this cannot.
 */

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (entry.endsWith(".ts")) yield path;
  }
}

// fileURLToPath, not .pathname: on Windows .pathname keeps a leading slash before the
// drive letter (\D:\a\...), which breaks fs calls on CI.
const SRC = fileURLToPath(new URL("../../../src", import.meta.url));

function isGrokConfigWriter(source: string): boolean {
  const code = stripComments(source);
  // A GROK TOML writer: touches a grok-home-resolved config.toml AND a write
  // primitive in executable code (comments alone must not trip this). Codex's
  // own ~/.codex/config.toml writers match neither side of the grok-home pattern.
  const mentionsGrokToml = code.includes("config.toml")
    && (code.includes("grokHome") || code.includes("GROK_HOME"));
  const writes = /atomicWriteFile|writeFileSync|writeFile\(/.test(code);
  return mentionsGrokToml && writes;
}

test("only src/grok/inject.ts writes a grok config.toml", () => {
  const writers: string[] = [];
  for (const path of walk(SRC)) {
    if (isGrokConfigWriter(readFileSync(path, "utf8"))) writers.push(path);
  }
  expect(writers).toEqual([join(SRC, "grok/inject.ts")]);
});

test("grok config.toml writer scanner ignores comments but catches code writes", () => {
  expect(isGrokConfigWriter(`
    /* isolates config.toml inside GROK_HOME */
    export const save = () => writeFileSync(selectedFile, "name");
  `)).toBe(false);
  expect(isGrokConfigWriter(`
    export const save = (grokHome: string) => writeFileSync(join(grokHome, "config.toml"), "");
  `)).toBe(true);
});

test("the management routes reach the writer only through syncGrokConfig", () => {
  const routes = stripComments(readFileSync(join(SRC, "server/management/agent-grok-routes.ts"), "utf8"));
  const support = stripComments(readFileSync(join(SRC, "server/management/agent-settings-routes-support.ts"), "utf8"));
  expect(support).toContain("syncGrokConfig");
  // No direct write primitive in the route file at all — the HTTP surface can only
  // ask the existing writer to run.
  expect(`${routes}\n${support}`).not.toContain("atomicWriteFile");
  expect(`${routes}\n${support}`).not.toContain("writeFileSync");
});

test("worker codex-operations delegates grok restore outside direct grok writers", () => {
  const workerSource = readFileSync(join(SRC, "workers/codex-operations.ts"), "utf8");
  expect(isGrokConfigWriter(workerSource)).toBe(false);
});
