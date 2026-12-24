/** One module opens the usage ledger for reading; everything else addresses it by offset. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentUsageLogRevision, openUsageLedger, readUsageLedgerExactly } from "../../src/usage/ledger-file";
import { readUsageEntries, usageLogPath } from "../../src/usage/log";
import { isWindowsSensitive } from "../../scripts/ci/windows-test-set";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-file-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const NAMES_LEDGER = /\busageLogPath\b|["'`]usage\.jsonl["'`]/;
const READS_BY_DESCRIPTOR = /\b(openSync|readSync|fstatSync|createReadStream)\b/;
const READS_ANY_WAY = /\b(openSync|readSync|fstatSync|createReadStream|readFileSync|readFile|openAsBlob)\b|\bBun\.file\(/;

/** The reader itself, the compressed parts it is made of, and what moves rows between the files. */
const STORAGE = ["src/usage/ledger-compaction.ts", "src/usage/ledger-file.ts", "src/usage/ledger-layout.ts", "src/usage/ledger-outgoing.ts", "src/usage/ledger-part.ts"];

/**
 * Why a source file counts as a second ledger reader, or null. A text scan: it cannot see a general
 * helper elsewhere that is handed the ledger path by a file that does not read anything itself.
 */
function directLedgerRead(path: string, source: string): string | null {
  if (STORAGE.includes(path)) return null;
  if (NAMES_LEDGER.test(source) && READS_ANY_WAY.test(source)) return "names the ledger and reads files itself";
  // These modules also receive the path as an argument.
  if (/^src\/(usage|routing\/history)\//.test(path) && READS_BY_DESCRIPTOR.test(source)) return "reads by descriptor";
  return null;
}

test("only one module in src reads the ledger file", () => {
  const files = readdirSync(repoPath("src"), { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".ts"))
    .map(name => `src/${name.replaceAll("\\", "/")}`);
  expect(files).toContain("src/usage/log.ts");
  expect(files).toContain("src/routing/history/ingest.ts");
  const offenders = files
    .map(path => ({ path, reason: directLedgerRead(path, readFileSync(repoPath(path), "utf8")) }))
    .filter(file => file.reason !== null);
  expect(offenders).toEqual([]);
});

test("the check above recognizes each kind of direct read", () => {
  expect(directLedgerRead("src/server/a.ts", 'readFileSync(usageLogPath(), "utf-8")')).not.toBeNull();
  expect(directLedgerRead("src/server/a.ts", 'Bun.file(join(dir, "usage.jsonl"))')).not.toBeNull();
  expect(directLedgerRead("src/server/a.ts", 'import { usageLogPath as ledger } from "../usage/log"; readFileSync(ledger(), "utf8")')).not.toBeNull();
  expect(directLedgerRead("src/usage/deep/a.ts", 'openSync(path, "r")')).not.toBeNull();
  expect(directLedgerRead("src/server/a.ts", "recordOwnedConfigPath(dir, usageLogPath())")).toBeNull();
  expect(directLedgerRead("src/usage/debug.ts", 'readFileSync(usageDebugPath(), "utf8")')).toBeNull();
});

test("reading all entries keeps CRLF rows, a complete last row without a newline, and skips a torn one", () => {
  const row = (requestId: string) => JSON.stringify({ requestId, timestamp: 1, provider: "a", model: "한글", status: 200, durationMs: 1, usageStatus: "reported" });
  const read = (text: string) => { writeFileSync(usageLogPath(), text); return readUsageEntries().map(entry => [entry.requestId, entry.model]); };
  expect(readUsageEntries()).toEqual([]);
  expect(read("")).toEqual([]);
  expect(read([row("r1") + "\r", row("r2"), row("r3")].join("\n"))).toEqual([["r1", "한글"], ["r2", "한글"], ["r3", "한글"]]);
  expect(readFileSync(usageLogPath()).includes("}\r\n")).toBe(true);
  expect(read([row("r1"), row("r2").slice(0, 20)].join("\n"))).toEqual([["r1", "한글"]]);
  // More than one read, with a character split across the boundary somewhere.
  const many = Array.from({ length: 12_000 }, (_, index) => row("n" + index));
  const all = read(many.join("\n"));
  expect(all).toHaveLength(12_000);
  expect(all.every(([, model]) => model === "한글")).toBe(true);
});

test("an open ledger keeps reading its own file after a replacement", () => {
  writeFileSync(usageLogPath(), "first\n");
  const ledger = openUsageLedger();
  try {
    const before = ledger.revision();
    writeFileSync(`${usageLogPath()}.next`, "second ledger\n");
    // Windows refuses to replace a file that is open for reading.
    if (process.platform !== "win32") renameSync(`${usageLogPath()}.next`, usageLogPath());
    expect(readUsageLedgerExactly(ledger, 6, 0)?.toString()).toBe("first\n");
    expect(ledger.revision().ino).toBe(before.ino);
    if (process.platform !== "win32") expect(currentUsageLogRevision()?.ino).not.toBe(before.ino);
  } finally { ledger.close(); }
});

test("a read past the end is reported, and a missing ledger is not an empty one", () => {
  expect(currentUsageLogRevision()).toBeNull();
  expect(() => openUsageLedger()).toThrow("ENOENT");
  writeFileSync(usageLogPath(), "abc\n");
  const ledger = openUsageLedger();
  expect(readUsageLedgerExactly(ledger, 3, 1)?.toString()).toBe("bc\n");
  expect(readUsageLedgerExactly(ledger, 4, 1)).toBeNull();
  ledger.close();
  ledger.close();
});

/**
 * Left out on purpose: the size limit writes nothing and only removes whole parts, so what these files check does
 * not depend on the system, and they take minutes there. The complete Windows run still has them, and
 * usage-ledger-faults-delete and usage-ledger-switch check on Windows how files are removed.
 * usage-ledger-model-windows-rules brings the rules of Windows to other systems. On Windows, usage-ledger-model has them.
 */
const NOT_ON_WINDOWS = [...[1, 2, 3, 4].map(part => "usage-ledger-line-ends-limit-" + part + ".test.ts"), "usage-ledger-model-windows-rules.test.ts"];

test("the tests that rename, delete or restore ledger files belong to the Windows release set of CI", () => {
  const names = readdirSync(repoPath("tests/usage")).filter(name => /^usage-ledger-(faults|line-ends|compaction|layout|model|switch)/.test(name));
  expect(names.length).toBeGreaterThan(NOT_ON_WINDOWS.length + 13);
  expect(names.filter(name => !isWindowsSensitive("tests/usage/" + name, readFileSync(repoPath("tests/usage/" + name), "utf8"))).sort()).toEqual(NOT_ON_WINDOWS);
});
