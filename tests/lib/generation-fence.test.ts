import { describe, expect, test } from "bun:test";
import { generationAlreadyReconciled, generationWriterMayCommit } from "../../src/lib/generation-fence";

describe("the shared config generation fence", () => {
  test("a reconcile at the same generation is not newer", () => {
    expect(generationAlreadyReconciled(4, 4)).toBe(true);
    expect(generationAlreadyReconciled(4, 3)).toBe(true);
    expect(generationAlreadyReconciled(4, 5)).toBe(false);
  });

  test("a writer at the same generation may commit, and a live key survives an older writer", () => {
    expect(generationWriterMayCommit(4, 4, false)).toBe(true);
    expect(generationWriterMayCommit(4, 5, false)).toBe(true);
    expect(generationWriterMayCommit(4, 3, false)).toBe(false);
    expect(generationWriterMayCommit(4, 3, true)).toBe(true);
  });
});
