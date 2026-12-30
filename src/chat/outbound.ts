import { ResponsesChatStream, type StreamOptions } from "./responses-chat-stream";

export {
  appendedUtf8Bytes,
  chatCompletionsUsage,
  chunkBase,
  completionId,
  dataFrame,
} from "./outbound-wire";
export {
  ChatCompletionsStreamError,
  type ChatCompletionsStreamFailure,
  chatCompletionsErrorBody,
  chatCompletionsErrorResponse,
  chatCompletionsFailedResponse,
  chatCompletionsIncompleteOutcome,
  chatCompletionsStreamErrorPayload,
  isChatCompletionsStreamError,
  ownedChatErrorResponse,
} from "./outbound-errors";
export {
  ChatCompletionsCollectorSource,
  collectChatCompletion,
} from "./chat-completion-collector";
export { responsesJsonToChatCompletion } from "./responses-chat-json";

export function responsesSseToChatCompletionsSse(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  opts: StreamOptions,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(new ResponsesChatStream(upstream, model, opts));
}
