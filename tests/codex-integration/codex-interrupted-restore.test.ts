/**
 * A native restore that dies half way. Nothing may resume it by itself once config.toml may have been written: the state
 * says recovering and why, every file stays as it is, and each explicit way out ends in the user's own configuration.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, connect, dieInRestore, files, inject, leftovers, MINE, ORIGINAL, type Point, PROFILE, profile, read, reason, restore, root, start, useRestoreHome } from "../helpers/codex-restore-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useRestoreHome();

// The roster of tests reads this list from the file that uses it.
const TOUCHED = ["after config", "after profile", "after journal"] as const;

test("control: an uninterrupted restore leaves the original files and no record", () => {
  expect(inject()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(leftovers()).toEqual([]);
});

test.each([...TOUCHED])("killed %s: a start changes nothing and the reason is reported", point => {
  inject();
  dieInRestore(point);
  const before = files();
  expect(reason()).toContain("after config.toml may have been written");
  start();
  expect(files()).toEqual(before);
  expect(reason()).toContain("Run ocx restore to finish it");
});

test("killed before config.toml: a start still restores as it always did", () => {
  inject();
  dieInRestore("before config");
  expect(reason()).toContain("before config.toml was written");
  start();
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test.each<Point>(["before config", ...TOUCHED])("killed %s: ocx restore finishes it", point => {
  inject();
  dieInRestore(point, "restoreNativeCodexAsync");
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test.each<Point>(["before config", ...TOUCHED])("killed %s: connecting again and disconnecting brings the originals back", point => {
  inject();
  dieInRestore(point);
  expect(connect()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
});

test.each([...TOUCHED])("killed %s, then the user adds a provider table of their own: it stays until they ask for its removal", point => {
  inject();
  dieInRestore(point);
  writeFileSync(config, `${read(config)}${MINE}`);
  start();
  expect(read(config)).toBe(`${ORIGINAL}${MINE}`);
  expect(restore()).toMatchObject({ success: true });
  expect(Bun.TOML.parse(read(config)!)).toEqual(Bun.TOML.parse(`${ORIGINAL}${MINE}`));
  expect(read(profile)).toBe(PROFILE);
  expect(restore("{ removeProviderTable: true }")).toMatchObject({ success: true });
  expect(Bun.TOML.parse(read(config)!)).toEqual(Bun.TOML.parse(ORIGINAL));
});

test.each(process.platform === "win32" ? ["edited"] : ["edited", "linked"])("a connection after an interrupted restore whose generated profile is %s does not take that for the original", how => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const generated = readFileSync(profile, "utf8"), elsewhere = join(root, "elsewhere.toml");
  if (how === "edited") writeFileSync(profile, generated + "# mine\n");
  else { renameSync(profile, elsewhere); symlinkSync(elsewhere, profile); }
  const before = files();
  expect(connect()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  expect(inject()).toMatchObject({ success: true, status: "skipped", skippedReason: "recovery-pending" });
  expect(files()).toEqual(before);
  expect(reason()).not.toBeNull();
  if (how === "edited") writeFileSync(profile, generated);
  else { rmSync(profile); renameSync(elsewhere, profile); }
  expect(connect()).toMatchObject({ success: true });
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
});
