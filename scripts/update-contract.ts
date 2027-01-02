/**
 * `update-contract.json`: which on-disk formats a packaged build reads and writes.
 *
 * `prepare:package` writes the file into the package root from the store table in
 * src/state/formats.ts. It names the commit it was built from, so it stays out of git, like the
 * compatibility manifest. The updater of an installed version reads it from the staged package
 * (src/update/state-compatibility.mjs), and the release checks it once more in the packed tarball
 * (desktop/scripts/verify-release-assets.ts).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareStrictSemver, parseStrictSemver } from "../src/lib/strict-semver";
import { STATE_ROLLBACK_FLOOR, STATE_STORE_FORMATS, type StateStoreFormat } from "../src/state/formats";
import {
  parseUpdateContract, UPDATE_CONTRACT_FILENAME, UPDATE_CONTRACT_SCHEMA, type UpdateContract,
} from "../src/update/state-compatibility.mjs";

const REPO_ROOT = resolve(import.meta.dir, "..");
/** Where the verify-release job of release.yml downloads the package it is about to publish. */
export const RELEASE_NPM_PACKAGE = "npm-artifact/package.tgz";

type Stores = readonly StateStoreFormat[];

function resolvedContractRollbackFloor(version: string, override?: string | null): string | null {
  if (override !== undefined) return override;
  const parsedVersion = parseStrictSemver(version);
  const parsedFloor = parseStrictSemver(STATE_ROLLBACK_FLOOR);
  if (!parsedVersion || !parsedFloor) return null;
  return compareStrictSemver(parsedVersion, parsedFloor) >= 0 ? STATE_ROLLBACK_FLOOR : null;
}

export function buildUpdateContract(
  { version, buildSha, stores = STATE_STORE_FORMATS, rollbackFloor }: { version: string; buildSha: string; stores?: Stores; rollbackFloor?: string | null },
): UpdateContract {
  const contract: UpdateContract = {
    schema: UPDATE_CONTRACT_SCHEMA,
    version,
    buildSha,
    engines: ["ts"],
    reads: Object.fromEntries(stores.map(({ id, oldestReadable, format }) => [id, [oldestReadable, format]])),
    writes: Object.fromEntries(stores.map(({ id, format }) => [id, format])),
    rollbackFloor: resolvedContractRollbackFloor(version, rollbackFloor),
  };
  // The updater's own rules, so that no package can ship a contract every updater refuses.
  const parsed = parseUpdateContract(JSON.stringify(contract), version);
  if (!parsed.ok) throw new Error(`cannot build ${UPDATE_CONTRACT_FILENAME}: ${parsed.reason}`);
  return contract;
}

/** Write the contract of this checkout beside its package.json. */
export function writeUpdateContract(root: string): string {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const buildSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const path = join(root, UPDATE_CONTRACT_FILENAME);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(buildUpdateContract({ version, buildSha }), null, 2) + "\n");
  renameSync(temporary, path);
  return path;
}

function tar(args: string[], what: string): string {
  const result = Bun.spawnSync(["tar", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`cannot read ${what} of the npm package`);
  return result.stdout.toString();
}

/**
 * Check the contract inside a packed tarball. Throws unless it is there once, is valid and names this
 * version and commit.
 *
 * The store list is compared with the table of `repoRoot`, which is the trusted revision in a release.
 * That revision can be newer than the released source and its table different. Then the list cannot be
 * recomputed without running code of the candidate, so it is left to `prepare:package`, and the result
 * is false.
 */
export function verifyPackedUpdateContract(
  tarball: string,
  { version, buildSha, repoRoot = REPO_ROOT, stores = STATE_STORE_FORMATS }: { version: string; buildSha: string; repoRoot?: string; stores?: Stores },
): boolean {
  const entry = `package/${UPDATE_CONTRACT_FILENAME}`;
  const found = tar(["-tzf", tarball], "the file list").split(/\r?\n/).filter(path => path === entry).length;
  if (found !== 1) throw new Error(`the npm package contains ${UPDATE_CONTRACT_FILENAME} ${found} times, expected once`);
  const read = (path: string) => tar(["-xzOf", tarball, `package/${path}`], path);
  const packedVersion = (JSON.parse(read("package.json")) as { version?: string }).version;
  if (packedVersion !== version) throw new Error(`the npm package has version ${packedVersion}, expected ${version}`);
  const parsed = parseUpdateContract(read(UPDATE_CONTRACT_FILENAME), version);
  if (!parsed.ok) throw new Error(`packed ${UPDATE_CONTRACT_FILENAME}: ${parsed.reason}`);
  if (parsed.contract.buildSha !== buildSha) throw new Error(`packed ${UPDATE_CONTRACT_FILENAME} names commit ${parsed.contract.buildSha}, expected ${buildSha}`);
  const table = "src/state/formats.ts";
  if (read(table) !== readFileSync(join(repoRoot, table), "utf8")) return false;
  if (!Bun.deepEquals(parsed.contract, buildUpdateContract({ version, buildSha, stores }), true)) {
    throw new Error(`packed ${UPDATE_CONTRACT_FILENAME} does not match ${table}`);
  }
  return true;
}
