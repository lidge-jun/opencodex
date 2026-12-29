// Scanner/inventory cases are best-effort known-pattern lint, not a security
// boundary or completeness proof. The runtime cases exercise the authority guard.
import { repoPath } from "../helpers/repo-root";
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openUpdateLintParser } from "../helpers/update-lint-parser";
import { updateLintFindings, type UpdateLintFindings } from "../helpers/update-lint-findings";
import { nodeForUpdateLint, updateLintFindingsFromNode } from "../helpers/update-lint-node";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { files, rawMutationViolations, standaloneCoreReviewMatches } from "../helpers/update-mutation-scanner";
import { helperControlContracts } from "../helpers/update-helper-control-contracts";

const api = openUpdateLintParser();
afterAll(() => api?.close());
// These two cases read the repository itself, so they must run wherever a change is tested. Where the parser
// cannot start under Bun, Node reads the same findings. The cases of made-up code run on Windows only.
const node = api ? null : nodeForUpdateLint();
let read: Promise<UpdateLintFindings> | undefined;
const findings = () => read ??= api ? Promise.resolve(updateLintFindings(api)) : updateLintFindingsFromNode(node!);
const lint = (name: string, run: () => Promise<void>) => test.skipIf(!api && !node)(name, run, 60_000);

lint("known-pattern lint finds no unclassified update primitive references", async () => {
  const { scanned, failures } = await findings();
  expect(scanned.length).toBeGreaterThan(35); expect(failures).toEqual([]);
});

test("one refused mutation closes every later kind despite home re-matching", () => {
  for (const throws of [false, true]) {
    let home: "same" | "unknown" = "same", broken = false;
    const policy = createUpdateServiceHomePolicy(() => { if (broken && throws) throw new Error("fixture probe"); return { kind: home }; }, () => {});
    expect(policy.authorizeMutation("tray")).toBe(true);
    home = "unknown"; broken = true;
    expect(policy.authorizeMutation("shim")).toBe(false);
    home = "same"; broken = false;
    for (const kind of ["runtime", "service", "tray", "shim", "package", "publish", "package-publish"] as const) expect(policy.authorizeMutation(kind)).toBe(false);
    expect(policy.authorizeMutation("own-child")).toBe(true); expect(policy.authorizeMutation("own-tray")).toBe(true);
  }
});

test("confirmed service disappearance skips service control while retaining foreground and package-only contracts", () => {
  let kind: "same" | "absent" = "same";
  const policy = createUpdateServiceHomePolicy(() => ({ kind }), () => {});
  kind = "absent";
  expect(policy.authorizeMutation("service")).toBe(false);
  expect(policy.authorizeMutation("runtime")).toBe(true); expect(policy.authorizeMutation("publish")).toBe(true);
  const restricted = createUpdateServiceHomePolicy(() => ({ kind: "unknown" }), () => {});
  expect(restricted.authorizeMutation("package")).toBe(true); expect(restricted.authorizeMutation("package-publish")).toBe(true);
  expect(restricted.authorizeMutation("runtime")).toBe(false); expect(restricted.authorizeMutation("package-publish")).toBe(false);
});

test("standalone core review digests reject any source edit", () => {
  const file = "src/update/activation-journal.mjs";
  const source = readFileSync(repoPath(file), "utf8");
  expect(standaloneCoreReviewMatches(file, source)).toBe(true);
  expect(standaloneCoreReviewMatches(file, `${source}\n// changed`)).toBe(false);
});

test("the scanner rejects edits to both standalone core review files", () => {
  for (const file of ["src/update/activation-journal.mjs", "src/update/lkg.mjs"]) {
    const exact = readFileSync(repoPath(file), "utf8");
    const source = { text: exact };
    expect(rawMutationViolations(source, file)).toEqual([]);
    const changed = { text: `${exact}\n// changed` };
    expect(rawMutationViolations(changed, file)).toContain(`standalone core review digest mismatch for ${file}`);
  }
});

lint("known-pattern helper inventory has explicit control-site contracts", async () => {
  const { helpers, sites, policyViolations } = (await findings()).inventory;
  expect(policyViolations).toEqual([]);
  const matched = new Set<number>();
  for (const [file, context, prefix, count, contract] of helperControlContracts) {
    const indices = sites.flatMap((site, index) => site.file === file && site.context === context && site.call.startsWith(prefix) ? [index] : []);
    expect(indices.length, `${file}:${context}: ${prefix} (${contract})`).toBe(count);
    for (const index of indices) { expect(matched.has(index)).toBe(false); matched.add(index); }
  }
  expect(sites.filter((_, index) => !matched.has(index))).toEqual([]);
  expect(helpers.length).toBeGreaterThan(30);
  expect(files).toContain("src/update/job-windows-restart.ts");
  if (process.env.OCX_TEST_UPDATE_GUARD_TABLE === "1") console.log(JSON.stringify({ helpers, helperSites: sites }, null, 2));
});
