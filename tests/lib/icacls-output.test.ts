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
