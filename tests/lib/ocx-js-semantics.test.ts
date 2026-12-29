import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";
import {
  generateCorpus, loadCorpus, mutateExpectedLeaves, runCase, type Corpus, type CorpusCase,
} from "../../native/ocx-e2e/vectors/js-semantics/generate";

const CORPUS_PATH = repoPath("native", "ocx-e2e", "vectors", "js-semantics", "corpus.json");
const GROUPS = ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S09", "S10", "S11", "S19"];
const corpus = loadCorpus();

function expectOf(caseRow: CorpusCase): unknown {
  return runCase(caseRow.operation, caseRow.input);
}

function compareCase(caseRow: CorpusCase): void {
  expect(expectOf(caseRow), caseRow.id).toStrictEqual(caseRow.expect);
}

describe("real-Bun JavaScript semantics corpus", () => {
  test("uses the pinned generator policy and exact committed bytes", () => {
    expect(corpus.version).toBe(1);
    expect(corpus.generatedBy).toBe("native/ocx-e2e/vectors/js-semantics/generate.ts");
    expect(corpus.policy).toEqual({
      bunPin: expect.stringMatching(/^package\.json:testRunnerBun=\d+\.\d+\.\d+$/),
      timezone: "UTC",
      locale: "en-US-u-ca-gregory-nu-latn",
    });
    expect(readFileSync(CORPUS_PATH, "utf8")).toBe(JSON.stringify(generateCorpus(), null, 2) + "\n");
  });

  test("covers every requested semantics group", () => {
    expect([...new Set(corpus.cases.map(row => row.semantics))].sort()).toEqual([...GROUPS].sort());
    expect(new Set(corpus.cases.map(row => row.id)).size).toBe(corpus.cases.length);
  });

  test.each(corpus.cases.map(row => [row.id, row] as const))("%s matches this Bun execution", (_id, caseRow) => {
    compareCase(caseRow);
  });

  test("every expected leaf mutation is rejected by the Bun reader", () => {
    for (const caseRow of corpus.cases) {
      for (const changed of mutateExpectedLeaves(caseRow.expect)) {
        expect(expectOf(caseRow), `${caseRow.id}: mutated expected`).not.toStrictEqual(changed);
      }
    }
  });

  test("unsupported Rust cases are structured coverage debt", () => {
    for (const caseRow of corpus.cases) {
      if (caseRow.rust.status === "unsupported") {
        expect(caseRow.rust.owner).toEqual(expect.any(String));
        expect(caseRow.rust.phase).toEqual(expect.any(String));
        expect(caseRow.rust.reason).toEqual(expect.any(String));
      }
    }
  });
});

export function corpusForTest(): Corpus {
  return corpus;
}
