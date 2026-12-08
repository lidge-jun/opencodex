import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCodexHomeOwner, CODEX_HOME_JOURNAL_FILE, CodexHomeOwnerRefusal, inspectCodexHomeOwner, readCodexHomeJournal } from "../../src/codex/codex-home-owner";
import { repoRoot } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

// #9425: an unclean Windows shutdown left opencodex-journal.json at full length with every byte NUL,
// and every Codex write then refused with "Codex home ownership could not be verified".
setDefaultTimeout(SPAWN_BUDGET_MS);
let root: string, codexHome: string, ownHome: string, otherHome: string;
let previous: string | undefined;
const journalPath = () => join(codexHome, CODEX_HOME_JOURNAL_FILE);
const foreignJournal = () => JSON.stringify({ version: 1, originalConfig: "", originalProfile: null, opencodexHome: otherHome });

beforeEach(() => {
  previous = process.env.OPENCODEX_HOME;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-owner-zeroed-")));
  codexHome = join(root, "codex"); ownHome = join(root, "own"); otherHome = join(root, "other");
  for (const home of [codexHome, ownHome, otherHome]) mkdirSync(home);
  process.env.OPENCODEX_HOME = ownHome;
});
afterEach(() => {
  if (previous === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previous;
  removeTreeWithRetry(root);
});

test.each([["zero-filled", 12_755], ["empty", 0]])("a %s journal reads as missing, leaves the file in place and admits writes", (_kind, size) => {
  writeFileSync(journalPath(), Buffer.alloc(size));
  expect(readCodexHomeJournal(journalPath())).toEqual({ kind: "missing" });
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unbound" });
  expect(() => assertCodexHomeOwner(codexHome)).not.toThrow();
  expect(readFileSync(journalPath()).equals(Buffer.alloc(size))).toBe(true);
});

test("the next journal writer replaces a zero-filled journal with a bound snapshot", () => {
  writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-6.1-sol"\n');
  writeFileSync(journalPath(), Buffer.alloc(12_755));
  const child = spawnSync(process.execPath, ["--eval", `const j = require("./src/codex/journal");
    j.writeJournal({currentStateIsNative:true});
    console.log(require("node:fs").readFileSync(j.JOURNAL_PATH,"utf8"));`], { cwd: repoRoot(),
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "", OPENCODEX_HOME: ownHome },
    encoding: "utf8", timeout: SPAWN_BUDGET_MS - 5_000 });
  expect(child.status, child.stderr).toBe(0);
  const written = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
  expect(written.opencodexHome).toBe(ownHome);
  expect(written.originalConfig).toBe(Buffer.from('model = "gpt-6.1-sol"\n').toString("base64"));
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "owned" });
});

test("a journal with any non-NUL byte still fails closed", () => {
  const bytes = Buffer.alloc(4096);
  bytes[2048] = 0x7b;
  writeFileSync(journalPath(), bytes);
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unknown" });
  expect(() => assertCodexHomeOwner(codexHome)).toThrow(CodexHomeOwnerRefusal);
  expect(readFileSync(journalPath()).equals(bytes)).toBe(true);
});

test("a zero-filled journal with a second hard link still fails closed", () => {
  writeFileSync(journalPath(), Buffer.alloc(512));
  linkSync(journalPath(), join(root, "other-name.json"));
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unknown" });
  expect(() => assertCodexHomeOwner(codexHome)).toThrow("could not be verified");
});

test("a readable journal bound to another live home is still refused as foreign", () => {
  writeFileSync(journalPath(), foreignJournal());
  expect(() => assertCodexHomeOwner(codexHome)).toThrow("bound to another OpenCodex home");
});

test.skipIf(process.platform === "win32")("a zero-filled journal reached through a symlink still fails closed", () => {
  const target = join(root, "zeroed-target.json");
  writeFileSync(target, Buffer.alloc(512));
  symlinkSync(target, journalPath());
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unknown" });
  expect(() => assertCodexHomeOwner(codexHome)).toThrow("could not be verified");
});
