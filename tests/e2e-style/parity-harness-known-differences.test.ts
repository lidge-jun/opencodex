import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunView } from "../../native/ocx-e2e/compare/allowlist";
import { viewContent } from "../../native/ocx-e2e/compare/body-view";
import { findDifferences } from "../../native/ocx-e2e/compare/diff";
import { judge, type JudgedDifference } from "../../native/ocx-e2e/compare/judge";
import {
  checkKnownDifferences, describeKnown, knownDifferencesSchema, NEW_GROUP, unknownScenarios, updateKnownDifferences, type KnownDifferences,
} from "../../native/ocx-e2e/compare/known-differences";
import type { JsonValue } from "../../native/ocx-e2e/schema";
import type { TraceComparison } from "../../native/ocx-e2e/verifier/comparator";
import { parseKnownDifferences, writeKnownDifferences } from "../../native/ocx-e2e/verifier/known-registry";
import { computeHarnessHash, parseCliArgs, readHarnessFiles } from "../../native/ocx-e2e/verifier/run-m1";
import { M1_SCENARIOS } from "../../native/ocx-e2e/sim/cases";
import { repoPath } from "../helpers/repo-root";

const NOW = new Date("2027-01-10T12:00:00.000Z");
type Answer = { [field: string]: JsonValue };

/** The differences between two answers of a client step. */
function differ(ts: Answer, rust: Answer): JudgedDifference[] {
  const output = (answer: Answer): JsonValue => ({ client: { t1: answer } });
  return judge({ caseId: "R01", a: { engine: "ts", output: output(ts) }, b: { engine: "rust", output: output(rust) } }).differences;
}

const TS = { status: 503, ends: ["a"], model: "m" };
const RUST = { status: 200, ends: ["a"] };
const group = (differences: string[], fields: Partial<KnownDifferences["groups"][number]> = {}): KnownDifferences["groups"][number] =>
  ({ id: "status", reason: "Rust answers 200.", owner: "@owner", expires: "2027-02-01", differences, ...fields });
const listOf = (differences: readonly JudgedDifference[], fields?: Parameters<typeof group>[1]): KnownDifferences =>
  ({ v: 1, groups: [group(differences.map((difference) => describeKnown("R01", difference)), fields)] });
const LIST = listOf(differ(TS, RUST));
const check = (ts: Answer, rust: Answer, list = LIST, now = NOW) => checkKnownDifferences("R01", differ(ts, rust), { list, now });

describe("known differences between the engines", () => {
  test("a run with exactly the listed differences passes", () => {
    expect(LIST.groups[0]!.differences).toEqual([
      "R01 down.events|/client/t1/model|missing",
      expect.stringMatching(/^R01 down\.events\|\/client\/t1\/status\|0\|0\|value ts=[0-9a-f]{12} rust=[0-9a-f]{12}$/),
    ]);
    expect(check(TS, RUST)).toEqual({ known: 2, problems: [] });
  });

  test("a difference that is not listed fails", () => {
    const { known, problems } = check(TS, { ...RUST, ends: ["b"] });
    expect(known).toBe(2);
    expect(problems).toEqual([expect.stringMatching(/^new difference: R01 down\.events\|\/client\/t1\/ends\/0\|/)]);
  });

  test("a listed difference that no longer occurs fails", () => {
    expect(check(TS, { ...RUST, status: 503 })).toEqual({ known: 1, problems: ["a known difference no longer occurs, so remove it from known-differences.json: " + LIST.groups[0]!.differences[1]] });
    expect(check(TS, TS).problems).toHaveLength(2);
  });

  test("another value at a listed place fails, on either side", () => {
    for (const [ts, rust] of [[TS, { ...RUST, status: 201 }], [{ ...TS, status: 502 }, RUST]] as const) {
      const { problems } = check(ts, rust);
      expect(problems.map((problem) => problem.slice(0, 14))).toEqual(["new difference", "a known differ"]);
    }
  });

  test("another place for a key that only Rust sends fails", () => {
    const answer = (body: string) => ({ body: viewContent(body, { run: new RunView("R01"), pointer: "/client/t1/body" }) });
    const [ts, listed, moved] = (['{"a":1,"c":3}', '{"a":1,"b":2,"c":3}', '{"b":2,"a":1,"c":3}'] as const).map(answer) as unknown as [Answer, Answer, Answer];
    const list = listOf(differ(ts, listed));
    expect(check(ts, listed, list).problems).toEqual([]);
    expect(check(ts, moved, list).problems).toHaveLength(2);
  });

  test("a field that Rust lacks is listed by its place, until Rust sends anything there", () => {
    expect(check({ ...TS, model: "another, longer name" }, RUST).problems).toEqual([]);
    expect(check(TS, { ...RUST, model: null }).problems).toHaveLength(2);
    expect(check(TS, { ...RUST, model: "m" }).problems).toHaveLength(1);
  });

  test("a group applies through its last day and for at most 90 days", () => {
    const on = (expires: string, now: string) => check(TS, RUST, listOf(differ(TS, RUST), { expires }), new Date(now)).problems;
    expect(on("2027-02-01", "2027-02-01T23:59:59.999Z")).toEqual([]);
    expect(on("2027-02-01", "2027-02-02T00:00:00.000Z")).toEqual(["the known differences status of @owner do not apply: it has expired"]);
    expect(on("2027-06-01", "2027-02-02T00:00:00.000Z")).toEqual(["the known differences status of @owner do not apply: it must expire within 90 days"]);
  });

  test("the lines of other scenarios do not matter, and scenarios that do not exist are reported", () => {
    const list = { v: 1 as const, groups: [...LIST.groups, group(["R011 x|/a|missing"], { id: "other", expires: "2020-01-01" })] };
    expect(check(TS, RUST, list)).toEqual({ known: 2, problems: [] });
    expect(unknownScenarios(list, M1_SCENARIOS)).toEqual(["R011 x|/a|missing"]);
  });

  test("the list has to be complete and without repetition", () => {
    const errors = (groups: unknown[]) => knownDifferencesSchema.safeParse({ v: 1, groups }).error?.issues.map((issue) => issue.path.join(".") + " " + issue.message) ?? [];
    const good = LIST.groups[0]!;
    expect(errors([good])).toEqual([]);
    for (const field of ["reason", "owner", "expires"]) expect(errors([{ ...good, [field]: "" }])).toHaveLength(1);
    expect(errors([{ ...good, expires: "phase-20" }])).toHaveLength(1);
    expect(errors([{ ...good, differences: [] }])).toHaveLength(1);
    expect(errors([{ ...good, note: "" }])).toHaveLength(1);
    expect(errors([good, { ...good, differences: ["R02 x"] }])).toEqual(["groups.1 uses the id status again"]);
    expect(errors([good, { ...good, id: "b", differences: [good.differences[0]] }])).toEqual(["groups.1 lists a difference again: " + good.differences[0]]);
  });

  test("an update keeps unchanged lines in their group, drops what is gone and leaves new ones undescribed", () => {
    const found = differ(TS, { ...RUST, ends: ["b"], model: "m" });
    const updated = updateKnownDifferences(LIST, new Map([["R01", found]]));
    expect(updated.groups.map(({ id, differences }) => [id, differences.map((line) => line.split("|")[1])])).toEqual([["status", ["/client/t1/status"]], [NEW_GROUP, ["/client/t1/ends/0"]]]);
    expect(updated.groups[0]).toMatchObject({ reason: "Rust answers 200.", owner: "@owner", expires: "2027-02-01" });
    expect(knownDifferencesSchema.safeParse(updated).success).toBe(false);
    expect(updateKnownDifferences(updated, new Map([["R01", [...found].reverse()]]))).toEqual(updated);
    expect(updateKnownDifferences(LIST, new Map([["R01", []]]))).toEqual({ v: 1, groups: [] });
    // Describing the group where it is does not help. Otherwise the next update could put other differences into it.
    const described = { ...updated, groups: updated.groups.map((entry) => ({ ...entry, reason: "r", owner: "o", expires: "2027-02-01" })) };
    expect(knownDifferencesSchema.safeParse(described).error?.issues.map((issue) => issue.message)).toEqual([expect.stringContaining("move each line")]);
    const moved = { ...described, groups: described.groups.map((entry) => ({ ...entry, id: entry.id === NEW_GROUP ? "ends" : entry.id })) };
    expect(knownDifferencesSchema.safeParse(moved).success).toBe(true);
    const later = updateKnownDifferences(moved, new Map([["R01", differ(TS, { ...RUST, ends: ["b"], model: "m", extra: "x" })]]));
    expect(later.groups.map(({ id, differences }) => [id, differences.length])).toEqual([["status", 1], ["ends", 1], [NEW_GROUP, 1]]);
    // The reason of a group describes the values that were seen, so another value on either side is a new difference.
    for (const [ts, rust] of [[TS, { ...RUST, status: 201 }], [{ ...TS, status: 502 }, RUST]] as const) {
      const changed = updateKnownDifferences(LIST, new Map([["R01", differ(ts, rust)]]));
      expect(changed.groups.map(({ id, differences }) => [id, differences.map((line) => line.split("|")[1])])).toEqual([["status", ["/client/t1/model"]], [NEW_GROUP, ["/client/t1/status"]]]);
      expect(knownDifferencesSchema.safeParse(changed).success).toBe(false);
    }
  });

  test("an update needs a full run against a current Rust binary", () => {
    const rust = ["--engine-a", "ts", "--engine-b", "rust", "--rust-bin", "x"];
    expect(parseCliArgs([...rust, "--update-known-differences"]).updateKnownDifferences).toBe(true);
    expect(parseCliArgs(rust).updateKnownDifferences).toBe(false);
    for (const args of [["--engine-b", "ts"], [...rust, "--cases", "R01"], [...rust, "--allow-stale-rust-bin"], [...rust, "--upstream-script", "x.ts"], [...rust, "--upstream-url", "http://127.0.0.1:9"]]) {
      expect(() => parseCliArgs([...args, "--update-known-differences"])).toThrow("--update-known-differences needs");
    }
  });

  test("an update keeps the file after a failed run, and a new difference stays in it as a draft", () => {
    const folder = mkdtempSync(join(tmpdir(), "ocx-known-differences-"));
    try {
      const path = join(folder, "known-differences.json");
      const before = JSON.stringify(LIST);
      writeFileSync(path, before);
      const found = (rust: Answer, problems: string[] = []) => new Map([["R01" as const, { problems, differences: differ(TS, rust) } as unknown as TraceComparison]]);
      expect(() => writeKnownDifferences(path, found({ ...RUST, model: "m" }), ["The upstream did not stop"])).toThrow("The upstream did not stop");
      expect(() => writeKnownDifferences(path, found({ ...RUST, model: "m" }, ["a leak"]), [])).toThrow("R01 a leak");
      expect(readFileSync(path, "utf8")).toBe(before);
      // The draft of another run is not in the way.
      mkdirSync(path + ".tmp");
      const shorter = writeKnownDifferences(path, found({ ...RUST, model: "m" }), []);
      rmdirSync(path + ".tmp");
      expect(parseKnownDifferences(shorter).groups.map(({ id, differences }) => [id, differences.length])).toEqual([["status", 1]]);
      const draft = writeKnownDifferences(path, found({ ...RUST, ends: ["b"], model: "m" }), []);
      expect(draft).toEqual(readFileSync(path));
      expect(() => parseKnownDifferences(draft)).toThrow("known-differences.json is not valid");
      expect(() => parseKnownDifferences(null)).toThrow("known-differences.json is missing");
      expect(readdirSync(folder)).toEqual(["known-differences.json"]);
      expect(JSON.parse(readFileSync(path, "utf8")).groups.at(-1)).toMatchObject({ id: NEW_GROUP, owner: "", differences: [expect.any(String)] });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("the harness hash names the bytes of the list that decided the run", () => {
    const files = readHarnessFiles();
    const now = computeHarnessHash(files);
    expect(now).toBe(computeHarnessHash());
    files.set("native/ocx-e2e/known-differences.json", Buffer.from("{}"));
    expect(computeHarnessHash(files)).not.toBe(now);
  });

  test("the committed list is valid and sorted", () => {
    const list = knownDifferencesSchema.parse(JSON.parse(readFileSync(repoPath("native", "ocx-e2e", "known-differences.json"), "utf8")));
    expect(unknownScenarios(list, M1_SCENARIOS)).toEqual([]);
    for (const { differences } of list.groups) expect(differences).toEqual([...differences].sort());
  });

  test("every kind of value gives a line that stays the same", () => {
    const line = (ts: JsonValue, rust: JsonValue) => findDifferences({ client: { t1: { a: ts } } }, { client: { t1: { a: rust } } }).length;
    expect([line(1, 2), line(null, "null"), line([1], { 0: 1 })]).toEqual([1, 1, 1]);
    const lines = [[1, 2], [null, "null"], [{ $number: "1.0" }, 1]].map(([ts, rust]) => describeKnown("R01", differ({ a: ts! }, { a: rust! })[0]!));
    expect(new Set(lines.map((text) => text.replace(/^.*?ts=/, ""))).size).toBe(3);
  });
});

test("the harness hash uses the comparator's loaded rule snapshot", async () => {
  const { ALLOW_RULES } = await import("../../native/ocx-e2e/compare/allowlist");
  const file = "native/ocx-e2e/rules.json";
  const files = readHarnessFiles();
  expect(files.get(file)?.toString()).toBe(JSON.stringify({ rules: ALLOW_RULES }));
  const original = computeHarnessHash(files);
  files.set(file, Buffer.from('{"rules":[]}'));
  expect(computeHarnessHash(files)).not.toBe(original);
  expect(computeHarnessHash()).toBe(original);
});
