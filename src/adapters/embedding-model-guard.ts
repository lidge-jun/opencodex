import type { ProviderAdapter } from "./base";
import type { OcxProviderConfig } from "../types";
import { isDeclaredEmbeddingModel } from "../providers/embedding-models";

/** Fixed chat refusal. The model id is not echoed. */
export const EMBEDDING_MODEL_CHAT_MESSAGE = "This model is configured for embeddings and cannot answer chat requests.";

/**
 * Refuse a chat turn whose resolved model id is an embedding model (#9590).
 * buildRequest throws, which the builder maps to a client 400 without a send.
 * runTurn emits a non-retryable 400 so a combo does not hop to another embedding space.
 */
export function withEmbeddingModelGuard<T extends ProviderAdapter>(adapter: T, provider: OcxProviderConfig): T {
  if (!provider.embeddingModels || provider.embeddingModels.length === 0) return adapter;
  const refused = (modelId: string): boolean => isDeclaredEmbeddingModel(provider, modelId);
  const build = adapter.buildRequest.bind(adapter);
  adapter.buildRequest = (parsed, incoming) => {
    if (refused(parsed.modelId)) throw new Error(EMBEDDING_MODEL_CHAT_MESSAGE);
    return build(parsed, incoming);
  };
  const runTurn = adapter.runTurn?.bind(adapter);
  if (runTurn) {
    adapter.runTurn = async (parsed, incoming, emit) => {
      if (refused(parsed.modelId)) {
        emit({
          type: "error",
          status: 400,
          errorType: "invalid_request_error",
          code: "model_not_found",
          retryable: false,
          message: EMBEDDING_MODEL_CHAT_MESSAGE,
        });
        return;
      }
      await runTurn(parsed, incoming, emit);
    };
  }
  const localTerminal = adapter.localTerminal?.bind(adapter);
  if (localTerminal) {
    adapter.localTerminal = parsed => refused(parsed.modelId) ? undefined : localTerminal(parsed);
  }
  return adapter;
}
