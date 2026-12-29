export function generationAlreadyReconciled(generation: number, last: number): boolean {
  return generation <= last;
}

export function generationWriterMayCommit(writerGeneration: number, last: number, live: () => boolean): boolean {
  return writerGeneration >= last || live();
}

export function generationWriterIsStale(writerGeneration: number, last: number, live: () => boolean): boolean {
  return writerGeneration < last && !live();
}
