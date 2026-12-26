/** Exact native id declared on embeddingModels. Chat catalogs and chat routes must not select it. */
export function isDeclaredEmbeddingModel(
  provider: { embeddingModels?: readonly string[] | undefined } | undefined,
  modelId: string,
): boolean {
  return provider?.embeddingModels?.includes(modelId) === true;
}
