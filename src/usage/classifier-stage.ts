export type ClassifierStageFilter = 'all' | 'stage1' | 'stage2';

export function parseClassifierStageFilter(values: readonly string[]): ClassifierStageFilter | undefined {
  if (values.length === 0) return undefined;
  if (values.length !== 1) throw new Error('classifierStage must be specified once');
  const value = values[0];
  if (value !== 'all' && value !== 'stage1' && value !== 'stage2') {
    throw new Error('classifierStage must be all, stage1, or stage2');
  }
  return value;
}

export function matchesClassifierStage(stage: unknown, filter?: ClassifierStageFilter): boolean {
  if (filter === undefined) return true;
  if (stage !== 'stage1' && stage !== 'stage2') return false;
  return filter === 'all' || stage === filter;
}
