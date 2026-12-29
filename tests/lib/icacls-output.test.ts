/** What icacls prints for /findsid on English and Korean Windows, read as UTF-8 the way its callers do. */
import { expect, test } from "bun:test";
import { icaclsNamesPath } from "../../src/lib/icacls-output.mjs";

const HOME = "\\\\?\\C:\\Users\\\uD64D\uAE38\uB3D9\\.opencodex (1)\\config.json";
/** \uD64D\uAE38\uB3D9 in code page 949. */
const NAME = [0xc8, 0xab, 0xb1, 0xe6, 0xb5, 0xbf];
const found = (path: (string | number[])[]) => Buffer.concat(["SID Found: ", ...path, ".\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n"]
  .map(part => Buffer.from(part as string))).toString("utf8");
const NOT_FOUND = "No files with a matching SID was found.\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n";

test("finds the path whatever became of the characters outside ASCII", () => {
  const [before, after] = HOME.split("\uD64D\uAE38\uB3D9") as [string, string];
  for (const name of ["\uD64D\uAE38\uB3D9", "???", NAME]) expect(icaclsNamesPath(found([before, name, after]), HOME)).toBe(true);
  expect(icaclsNamesPath(found(["D:\\", NAME]), "D:\\\uD64D\uAE38\uB3D9")).toBe(true);
  expect(icaclsNamesPath(found(["C:\\plain [a]+.json"]), "C:\\plain [a]+.json")).toBe(true);
});

test("does not find it in the output for a SID without an entry, or in the one for another path", () => {
  for (const path of [HOME, "D:\\\uD64D\uAE38\uB3D9", "C:\\plain.json"]) expect(icaclsNamesPath(NOT_FOUND, path)).toBe(false);
  expect(icaclsNamesPath(found(["C:\\plainXjson"]), "C:\\plain.json")).toBe(false);
  expect(icaclsNamesPath(found(["C:\\Users\\", NAME, "\\other.json"]), "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
});

test("matches in bounded linear time on alternating non-ASCII and ASCII paths", () => {
  for (const path of [
    `C:\\${"\uAC00a".repeat(28)}\\config.json`,
    `C:\\${"\u00E9a".repeat(28)}\\config.json`,
  ]) {
    const matching = found(["C:\\", "?a".repeat(28), "\\config.json"]);
    const nonMatchingPairs = `SID Found: C:\\${"xa".repeat(42)}\\other.json.\r\n`;
    const nonMatchingDense = `SID Found: C:\\${"a".repeat(80)}\\other.json.\r\n`;
    const startedAt = performance.now();
    expect(icaclsNamesPath(matching, path)).toBe(true);
    expect(icaclsNamesPath(nonMatchingPairs, path)).toBe(false);
    expect(icaclsNamesPath(nonMatchingDense, path)).toBe(false);
    expect(performance.now() - startedAt).toBeLessThan(250);
  }
});

test("enforces non-empty same-line gaps, boundary positions, metacharacters, and repeated prefixes", () => {
  // Empty path or empty output never matches.
  expect(icaclsNamesPath(NOT_FOUND, "")).toBe(false);
  expect(icaclsNamesPath(found(["C:\\plain.json"]), "")).toBe(false);
  expect(icaclsNamesPath("", "")).toBe(false);
  expect(icaclsNamesPath("", HOME)).toBe(false);
  expect(icaclsNamesPath("", "C:\\plain.json")).toBe(false);

  // Zero-character gap where non-ASCII characters stood is rejected.
  expect(icaclsNamesPath("C:\\Users\\\\config.json", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath(found(["C:\\Users\\", "", "\\config.json"]), "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);

  // Trailing non-ASCII requires at least one non-newline character on the same line.
  expect(icaclsNamesPath("SID Found: D:\\\r\nnext", "D:\\\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("SID Found: D:\\\rnext", "D:\\\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("SID Found: D:\\", "D:\\\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("SID Found: D:\\?", "D:\\\uD64D\uAE38\uB3D9")).toBe(true);

  // Leading non-ASCII requires at least one non-newline character before the ASCII suffix on the same line.
  expect(icaclsNamesPath("\\config.json", "\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath("prefix\r\n\\config.json", "\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath("???\\config.json", "\uD64D\uAE38\uB3D9\\config.json")).toBe(true);

  // Non-ASCII-only path requires at least one non-newline character.
  expect(icaclsNamesPath("", "\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("\r\n", "\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("\r", "\uD64D\uAE38\uB3D9")).toBe(false);
  expect(icaclsNamesPath("?", "\uD64D\uAE38\uB3D9")).toBe(true);

  // Gaps cannot cross CR, LF, or CRLF line boundaries.
  expect(icaclsNamesPath("SID Found: C:\\Users\\\r\n\\config.json", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath("SID Found: C:\\Users\\\n\\config.json", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath("SID Found: C:\\Users\\\r\\config.json", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);

  // Regex metacharacters in non-ASCII paths are matched literally.
  const metaPath = "C:\\dir [a]+(1).$^\\\uD64D\uAE38\uB3D9\\f{2}|*.json";
  expect(icaclsNamesPath(found(["C:\\dir [a]+(1).$^\\", "???", "\\f{2}|*.json"]), metaPath)).toBe(true);
  expect(icaclsNamesPath(found(["C:\\dir a+1.$^\\", "???", "\\ff|x.json"]), metaPath)).toBe(false);

  // Multiple occurrences of the prefix on one line or across lines.
  expect(icaclsNamesPath("SID Found: C:\\Users\\\\config.json C:\\Users\\???\\config.json.", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(true);
  expect(icaclsNamesPath("SID Found: C:\\Users\\ C:\\Users\\???\\config.json.", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(true);
  expect(icaclsNamesPath("SID Found: C:\\Users\\ C:\\Users\\other.json.", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(false);
  expect(icaclsNamesPath("SID Found: C:\\Users\\\r\nSID Found: C:\\Users\\???\\config.json.\r\n", "C:\\Users\\\uD64D\uAE38\uB3D9\\config.json")).toBe(true);
});
