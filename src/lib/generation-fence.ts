/**
 * One comparison for every process-local config generation fence.
 *
 * Reconcile treats the same generation as already applied. A writer at that
 * generation may still commit, and a key that is still live survives an older writer.
 * The two spellings `generation <= last` and `writerGeneration < last && !live` are the
 * same rule; keeping both inlined is how they drift.
 */
export function generationAlreadyReconciled(last: number, generation: number): boolean {
  return generation <= last;
}

export function generationWriterMayCommit(last: number, writerGeneration: number, live: boolean): boolean {
  return writerGeneration >= last || live;
}
