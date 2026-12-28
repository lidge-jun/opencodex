import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixturePath, repoPath, repoRoot } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { runMatrix, parseMatrix } from "../../scripts/ci/update-compatibility/run";

const fixtures = fixturePath();
const temporary: string[] = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "update-compat-"));
  temporary.push(dir);
  return dir;
}
afterEach(() => { for (const dir of temporary.splice(0)) removeTreeWithRetry(dir); });

const owners = [
  ["U-23"], ["U-14", "U-23"], ["U-14"], ["U-14"], ["U-22"], ["U-22"], ["U-22"],
  ["U-14", "U-22"], ["U-14", "U-22"], ["U-04a", "U-04b"], ["U-06"], ["U-03b", "U-04a", "U-10b"],
  ["U-15"], ["U-19", "U-20"],
];
const stores = ["config", "codex-reset-credit-journal", "api-key-budgets", "thought-signature-replay",
  "responses-state", "responses-state-delta", "api-key-cooldowns", "codex-coordinator", "codex-affinity"];

test("the version matrix rejects missing, duplicate, unowned, skipped and unimplemented rows", () => {
  const data = JSON.parse(readFileSync(fixturePath("update-peer/matrix.json"), "utf8"));
  const rows = parseMatrix(data);
  expect(rows.map(row => row.owningUnits)).toEqual(owners);
  for (const patch of [{ id: "M02" }, { status: "skip" }, { status: "active", pending: [] },
    { extra: true }, { owningUnits: [] }, { pending: [] }, { outcome: "" }]) {
    expect(() => parseMatrix([{ ...rows[0], ...patch }, ...rows.slice(1)])).toThrow();
  }
  expect(() => parseMatrix(rows.slice(1))).toThrow();
  for (const id of ["M10", "M12"]) {
    expect(() => parseMatrix(rows.map(row => row.id === id ? { ...row, pending: [] } : row))).toThrow();
  }
  expect(() => parseMatrix(rows.map(row => ({ ...row, status: "pending", pending: row.owningUnits })))).toThrow();
});

test("the compatibility command binds fourteen receipts to HEAD and reports both unfinished scopes", () => {
  const result = Bun.spawnSync([process.execPath, repoPath("scripts/ci/update-compatibility/run.ts")],
    { cwd: repoRoot(), timeout: 110_000 });
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report.commit).toBe(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repoRoot() }).stdout.toString().trim());
  expect(report.receipts).toHaveLength(14);
  expect(report.pending).toBe(14);
  for (const [i, units] of owners.entries()) {
    const receipt = report.receipts[i];
    const id = "M" + String(i + 1).padStart(2, "0");
    const pending = id === "M10" ? ["U-04b"] : id === "M12" ? ["U-10b"] : units;
    expect(receipt).toMatchObject({ id, owningUnits: units, pending, status: pending === units ? "pending" : "pass" });
    const { evidenceHash, ...payload } = receipt;
    expect(evidenceHash).toBe(Bun.SHA256.hash(JSON.stringify([report.commit, report.fixtureHash, payload]), "hex"));
  }
  expect(report.fixtureHash).toMatch(/^[a-f0-9]{64}$/);
  const details = report.receipts[11].details;
  expect(Object.keys(details)).toEqual(stores);
  for (const id of stores) {
    expect(details[id].before.store).toMatch(/^[a-f0-9]{64}$/);
    expect(details[id].after).toEqual(details[id].before);
    expect(details[id].status).toBe("pass");
  }
}, 120_000);

test("unavailable peer inputs and unverified release bytes fail every dependent row", () => {
  for (const file of ["previous/peer.json", "current/peer.json", "next/peer.json", "capture"]) {
    const root = scratch();
    cpSync(fixturePath("update-peer"), join(root, "update-peer"), { recursive: true });
    const release = "homes/v2.100.38/linux-x64";
    cpSync(fixturePath(release), join(root, release), { recursive: true });
    if (file === "capture") writeFileSync(join(root, release, "clean/config.json"), "{}");
    else rmSync(join(root, "update-peer", file));
    const report = runMatrix(root);
    expect(report.failed).toBe(2);
    expect(report.receipts.filter(row => row.status === "fail").map(row => row.id)).toEqual(["M10", "M12"]);
  }
});

// Exercise the same entry point and exit contract as the workflow. Only this
// test harness supplies a preload, never an environment variable or a CLI flag.
function negativeControl(preload: string): ReturnType<typeof runMatrix> {
  const script = 'import { main } from "./scripts/ci/update-compatibility/run"; main(process.argv[1], process.argv[2])';
  const result = Bun.spawnSync([process.execPath, "-e", script, fixtures, preload], { cwd: repoRoot(), timeout: 110_000 });
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  return JSON.parse(result.stdout.toString());
}

// Transform one real production function per isolated run. A stale mutation, crash, or
// unrelated failure is not evidence: require the precise failed check and unaffected owners.
for (const [target, original, replacement] of [
  ["unknown-config-fields", "if (!raw) return candidate;", "return candidate;"],
  ["format-guard", "if (typeof found === \"number\" && found > format) throw", "if (false) throw"],
  ["newer-version", "for (const [field, supported] of Object.entries(CONFIG_VERSION_LIMITS)) {", "return null; {"],
] as const) test("update matrix detects removal of " + target, () => {
  const preload = join(scratch(), "mutate.ts");
  writeFileSync(preload, `
    Bun.plugin({ name: "remove-guard", setup(build) {
      build.onLoad({ filter: /${target}\\.ts$/ }, async ({path}) => {
        const text = await Bun.file(path).text();
        const parts = text.split(${JSON.stringify(original)});
        if (parts.length !== 2) throw Error("mutation target changed");
        return { loader: "ts", contents: parts.join(${JSON.stringify(replacement)}) };
      });
    } });
  `);
  const report = negativeControl(preload);
  const preservation = target === "unknown-config-fields";
  expect(report.failed).toBe(1);
  expect(report.receipts[9].status).toBe(preservation ? "fail" : "pass");
  if (preservation) expect(report.receipts[9].details.config).toMatchObject({ status: "fail", reason: "unknown-fields" });
  const refusal = report.receipts[11];
  expect(refusal.status).toBe(preservation ? "pass" : "fail");
  for (const id of stores) {
    const removed = id === "config" ? target === "newer-version" : target === "format-guard";
    expect(refusal.details[id], id).toMatchObject(removed ? { status: "fail", reason: "refusal" } : { status: "pass" });
  }
}, 120_000);

test("a write during worker shutdown fails the byte comparison even after typed refusal", () => {
  const preload = join(scratch(), "change-on-exit.ts");
  writeFileSync(preload, `
    import { appendFileSync } from "node:fs";
    if (process.argv.at(-1) === "api-key-cooldowns") {
      process.on("exit", () => appendFileSync("ocx/api-key-cooldowns.json", " "));
    }
  `);
  const report = negativeControl(preload);
  expect(report.failed).toBe(1);
  expect(report.receipts[11].details["api-key-cooldowns"]).toEqual({ status: "fail", reason: "bytes" });
}, 120_000);
