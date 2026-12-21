import { describe, expect, test } from "bun:test";
import { generationAlreadyReconciled, generationWriterIsStale, generationWriterMayCommit } from "../../src/lib/generation-fence";

describe("the shared config generation fence", () => {
  test("a reconcile at the same generation is not newer", () => {
    expect(generationAlreadyReconciled(4, 4)).toBe(true);
    expect(generationAlreadyReconciled(3, 4)).toBe(true);
    expect(generationAlreadyReconciled(5, 4)).toBe(false);
  });

  test("a writer at the same generation may commit, and a live key survives an older writer", () => {
    expect(generationWriterMayCommit(4, 4, () => false)).toBe(true);
    expect(generationWriterMayCommit(5, 4, () => false)).toBe(true);
    expect(generationWriterMayCommit(3, 4, () => false)).toBe(false);
    expect(generationWriterMayCommit(3, 4, () => true)).toBe(true);
  });
  test("short circuits live checks", () => {
    const fail = () => { throw new Error("unexpected live check"); };
    expect(generationWriterMayCommit(4, 4, fail)).toBe(true);
    expect(generationWriterIsStale(4, 4, fail)).toBe(false);
  });

  test("reads the candidate generation before the fence, like the inline comparisons", () => {
    const reads: string[] = [];
    const generation = () => { reads.push("generation"); return 5; };
    const last = () => { reads.push("last"); return 4; };
    generationAlreadyReconciled(generation(), last());
    generationWriterMayCommit(generation(), last(), () => false);
    generationWriterIsStale(generation(), last(), () => false);
    expect(reads).toEqual(["generation", "last", "generation", "last", "generation", "last"]);
  });

  test("preserves both original predicates for unordered generation values", () => {
    for (const last of [4, NaN]) for (const writer of [3, 4, 5, NaN]) for (const live of [false, true]) {
      expect(generationWriterIsStale(writer, last, () => live)).toBe(writer < last && !live);
      expect(generationWriterMayCommit(writer, last, () => live)).toBe(writer >= last || live);
    }
  });
});
