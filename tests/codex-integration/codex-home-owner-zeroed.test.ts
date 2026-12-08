import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCodexHomeOwner, CODEX_HOME_JOURNAL_FILE, CodexHomeOwnerRefusal, inspectCodexHomeOwner, quarantineZeroedCodexHomeJournal } from "../../src/codex/codex-home-owner";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #9425: an unclean Windows shutdown left opencodex-journal.json at full length with every byte NUL.
let root: string, codexHome: string, ownHome: string, otherHome: string;
let previous: string | undefined;
const journalPath = () => join(codexHome, CODEX_HOME_JOURNAL_FILE);
const sidecars = () => readdirSync(codexHome).filter(name => name.startsWith(`${CODEX_HOME_JOURNAL_FILE}.zeroed-`))
  .map(name => join(codexHome, name, CODEX_HOME_JOURNAL_FILE));
const foreignJournal = () => JSON.stringify({ version: 1, originalConfig: "", originalProfile: null, opencodexHome: otherHome });
const quiet = <T>(run: () => T): T => {
  const warn = console.warn;
  console.warn = () => {};
  try { return run(); } finally { console.warn = warn; }
};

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

test.each([["zero-filled", 12_755], ["empty", 0]])("a write gate moves a %s journal aside and adopts the Codex home", (_kind, size) => {
  writeFileSync(journalPath(), Buffer.alloc(size));
  // Read-only inspection never moves evidence and still fails closed.
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unknown" });
  expect(existsSync(journalPath())).toBe(true);
  quiet(() => assertCodexHomeOwner(codexHome));
  expect(existsSync(journalPath())).toBe(false);
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "unbound" });
  const [moved, ...rest] = sidecars();
  expect(rest).toEqual([]);
  expect(readFileSync(moved!).equals(Buffer.alloc(size))).toBe(true);
});

test("a journal with any non-NUL byte is still refused and left in place", () => {
  const bytes = Buffer.alloc(4096);
  bytes[2048] = 0x7b;
  writeFileSync(journalPath(), bytes);
  expect(() => quiet(() => assertCodexHomeOwner(codexHome))).toThrow(CodexHomeOwnerRefusal);
  expect(readFileSync(journalPath()).equals(bytes)).toBe(true);
  expect(sidecars()).toEqual([]);
});

test("a readable journal bound to another live home is still refused as foreign", () => {
  writeFileSync(journalPath(), foreignJournal());
  expect(() => quiet(() => assertCodexHomeOwner(codexHome))).toThrow("bound to another OpenCodex home");
  expect(sidecars()).toEqual([]);
});

test("a journal another writer published before the move is put back and the gate refuses", () => {
  writeFileSync(journalPath(), Buffer.alloc(1024));
  const result = quiet(() => quarantineZeroedCodexHomeJournal(codexHome, { beforeRename: () => {
    const next = join(codexHome, "next.json");
    writeFileSync(next, foreignJournal());
    renameSync(next, journalPath());
  } }));
  expect(result).toEqual({ kind: "refused" });
  expect(readFileSync(journalPath(), "utf8")).toBe(foreignJournal());
  expect(inspectCodexHomeOwner(codexHome)).toEqual({ kind: "foreign", boundHome: otherHome });
  expect(readdirSync(codexHome).filter(name => name.includes(".zeroed-"))).toEqual([]);
});

test("a zeroed file rewritten in place before the move is put back and the gate refuses", () => {
  writeFileSync(journalPath(), Buffer.alloc(1024));
  const result = quiet(() => quarantineZeroedCodexHomeJournal(codexHome, { beforeRename: () => writeFileSync(journalPath(), foreignJournal()) }));
  expect(result).toEqual({ kind: "refused" });
  expect(readFileSync(journalPath(), "utf8")).toBe(foreignJournal());
});

test("when the put-back would replace a newer journal both files stay and the gate refuses", () => {
  writeFileSync(journalPath(), Buffer.alloc(1024));
  const newer = JSON.stringify({ version: 1, originalConfig: "", originalProfile: null, opencodexHome: ownHome });
  const result = quiet(() => quarantineZeroedCodexHomeJournal(codexHome, {
    beforeRename: () => {
      const next = join(codexHome, "next.json");
      writeFileSync(next, foreignJournal());
      renameSync(next, journalPath());
    },
    afterRename: () => writeFileSync(journalPath(), newer),
  }));
  expect(result).toEqual({ kind: "refused" });
  expect(readFileSync(journalPath(), "utf8")).toBe(newer);
  expect(sidecars().map(path => readFileSync(path, "utf8"))).toEqual([foreignJournal()]);
});

test.skipIf(process.platform === "win32")("a zero-filled journal reached through a symlink is not moved", () => {
  const target = join(root, "zeroed-target.json");
  writeFileSync(target, Buffer.alloc(512));
  symlinkSync(target, journalPath());
  expect(() => quiet(() => assertCodexHomeOwner(codexHome))).toThrow("could not be verified");
  expect(readFileSync(target).equals(Buffer.alloc(512))).toBe(true);
  expect(sidecars()).toEqual([]);
});
