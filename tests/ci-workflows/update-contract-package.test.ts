/**
 * update-contract.json has to describe the build it ships with: written from the store table when the
 * package is prepared, packed by npm, and checked in the tarball before a release is published.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildUpdateContract, RELEASE_NPM_PACKAGE, verifyPackedUpdateContract, writeUpdateContract } from "../../scripts/update-contract";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { UPDATE_CONTRACT_FILENAME } from "../../src/update/state-compatibility.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const SHA = "b".repeat(40);
const { version, files } = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { version: string; files: string[] };

let root = "";
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-contract-package-"))); });
afterEach(() => removeTreeWithRetry(root));

function run(args: string[], cwd: string): string {
  const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

describe("the update contract of this checkout", () => {
  test("lists every store of the table with the formats it reads and writes", () => {
    const contract = buildUpdateContract({ version, buildSha: SHA });
    expect(Object.keys(contract)).toEqual(["schema", "version", "buildSha", "engines", "reads", "writes", "rollbackFloor"]);
    expect(contract).toMatchObject({ schema: 1, version, buildSha: SHA, engines: ["ts"], rollbackFloor: "2.97.0" });
    expect(contract.reads).toEqual(Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, [store.oldestReadable, store.format]])));
    expect(contract.writes).toEqual(Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, store.format])));
    expect(contract.reads).toMatchObject({ config: [1, 2], auth: [1, 1], "link-child-state": [1, 1] });
  });

  test("a table the updater would refuse cannot be turned into a contract", () => {
    const stores = STATE_STORE_FORMATS.map(store => store.id === "config" ? { ...store, oldestReadable: 3 } : store);
    expect(() => buildUpdateContract({ version, buildSha: SHA, stores })).toThrow("the read range of config is invalid");
    expect(() => buildUpdateContract({ version, buildSha: "HEAD" })).toThrow("buildSha is not a commit");
  });

  test("preparing the package writes it beside package.json with the version and commit of the checkout", () => {
    const env = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false"];
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@fixture/pkg", version: "9.8.7" }));
    run(["git", "init", "-q"], root);
    run(["git", "add", "package.json"], root);
    run(["git", ...env, "commit", "-q", "-m", "fixture"], root);
    writeUpdateContract(root);
    expect(JSON.parse(readFileSync(join(root, UPDATE_CONTRACT_FILENAME), "utf8")))
      .toEqual(buildUpdateContract({ version: "9.8.7", buildSha: run(["git", "rev-parse", "HEAD"], root) }));
    expect(readdirSync(root).sort()).toEqual([".git", "package.json", UPDATE_CONTRACT_FILENAME]);
    expect(readFileSync(repoPath("scripts", "prepare-package.ts"), "utf8")).toContain("writeUpdateContract(root);");
  });

  test("it ships in the package and stays out of git", () => {
    expect(files).toContain(UPDATE_CONTRACT_FILENAME);
    expect(run(["git", "ls-files", "--", UPDATE_CONTRACT_FILENAME], repoPath())).toBe("");
    expect(run(["git", "check-ignore", UPDATE_CONTRACT_FILENAME], repoPath())).toBe(UPDATE_CONTRACT_FILENAME);
  });
});

describe.skipIf(process.platform === "win32")("the update contract in the npm tarball", () => {
  const table = "src/state/formats.ts";

  /** Pack a small package with real npm, the real files list and this table. */
  function pack(contract: string | undefined, formats = readFileSync(repoPath(table), "utf8")): string {
    const source = join(root, "source");
    mkdirSync(join(source, dirname(table)), { recursive: true });
    writeFileSync(join(source, "package.json"), JSON.stringify({ name: "ocx-contract-fixture", version, files }));
    cpSync(repoPath(".gitignore"), join(source, ".gitignore"));
    writeFileSync(join(source, table), formats);
    if (contract !== undefined) writeFileSync(join(source, UPDATE_CONTRACT_FILENAME), contract);
    run(["npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", root], source);
    return join(root, readdirSync(root).find(name => name.endsWith(".tgz"))!);
  }
  const contract = (change: object = {}): string => JSON.stringify({ ...buildUpdateContract({ version, buildSha: SHA }), ...change });
  const verify = (tarball: string) => verifyPackedUpdateContract(tarball, { version, buildSha: SHA });

  test("npm packs it although git ignores it, and the release check accepts it", () => {
    expect(verify(pack(contract()))).toBe(true);
  });

  test("a package without it is not released", () => {
    expect(() => verify(pack(undefined))).toThrow("contains update-contract.json 0 times");
  });

  test("a contract for another version, commit or schema is not released", () => {
    expect(() => verify(pack(contract({ version: "0.0.1" })))).toThrow("its version differs from package.json");
    expect(() => verify(pack(contract({ buildSha: "c".repeat(40) })))).toThrow("names commit " + "c".repeat(40));
    expect(() => verify(pack(contract({ schema: 2 })))).toThrow("it uses schema 2");
    expect(() => verifyPackedUpdateContract(pack(contract()), { version: "0.0.1", buildSha: SHA })).toThrow("expected 0.0.1");
  });

  test("a contract that disagrees with the packed table is not released", () => {
    const { reads, writes } = buildUpdateContract({ version, buildSha: SHA });
    expect(() => verify(pack(contract({ reads: { ...reads, config: [1, 3] } })))).toThrow("does not match src/state/formats.ts");
    delete reads.auth;
    delete writes.auth;
    expect(() => verify(pack(contract({ reads, writes })))).toThrow("does not match src/state/formats.ts");
  });

  test("a source with another table is reported as not compared", () => {
    expect(verify(pack(contract(), "// the table of an older commit\n"))).toBe(false);
  });

  test("the release job runs the check on the package it is about to publish", () => {
    const release = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8")) as any;
    const steps: any[] = release.jobs["verify-release"].steps;
    const download = steps.findIndex(step => step.name === "Download npm package by immutable artifact ID");
    const check = steps.findIndex(step => step.run?.includes("desktop/scripts/verify-release-assets.ts"));
    expect(steps[download].with.path).toBe(dirname(RELEASE_NPM_PACKAGE));
    expect(check).toBeGreaterThan(download);
    expect(steps[check]["working-directory"]).toBeUndefined();
    expect(steps[check].run).toContain('--version "$RELEASE_VERSION"');
    expect(steps[check].run).toContain('--sha "$SOURCE_SHA"');
    expect(release.jobs.publish.needs).toContain("verify-release");
    const script = readFileSync(repoPath("desktop", "scripts", "verify-release-assets.ts"), "utf8");
    expect(script.slice(script.indexOf("if (import.meta.main)"))).toContain("verifyPackedUpdateContract(RELEASE_NPM_PACKAGE, { version, buildSha: sha })");
  });
});
