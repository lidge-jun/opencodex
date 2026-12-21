/** Strip one trailing bracket group, leaving the original id intact when no group matches. */
export function modelIdWithoutBracketSuffix(modelId: string, suffixEnd = modelId.length): string {
  if (suffixEnd === 0 || modelId[suffixEnd - 1] !== "]") return modelId;

  let suffixStart = -1;
  for (let i = suffixEnd - 2; i >= 0 && modelId[i] !== "]"; i--) {
    if (modelId[i] === "[") suffixStart = i;
  }
  return suffixStart === -1 ? modelId : modelId.slice(0, suffixStart);
}

/** Adapter-facing bracket suffix stripping, including trailing whitespace normalization. */
export function stripBracketedModelSuffix(modelId: string): string {
  return modelIdWithoutBracketSuffix(modelId, modelId.trimEnd().length);
}
