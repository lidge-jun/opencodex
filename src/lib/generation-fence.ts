/**
 * Shared comparisons for process-local config generation fences.
 *
 * Reconcile treats the same generation as already applied. A writer at that
 * generation may still commit, and a key that is still live survives an older writer.
 * Keep the positive and negative writer comparisons distinct for non-finite inputs.
 * Arguments take the candidate generation first, so call sites read it before the fence as the
 * inline comparisons these helpers replaced did.
 */
export function generationAlreadyReconciled(generation: number, last: number): boolean {
  return generation <= last;
}

export function generationWriterMayCommit(writerGeneration: number, last: number, live: () => boolean): boolean {
  return writerGeneration >= last || live();
}

export function generationWriterIsStale(writerGeneration: number, last: number, live: () => boolean): boolean {
  return writerGeneration < last && !live();
}
