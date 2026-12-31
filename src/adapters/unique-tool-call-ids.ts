import type { ProviderAdapter } from "./base";
import type { AdapterEvent, OcxMessage } from "../types";
import { createToolCallIdReminter, reservedToolCallIdsFromHistory } from "./openai-chat/tool-call-id-remint";

/** Give every tool call in a conversation a wire id the client has not already stored. */
export function withUniqueToolCallIds(adapter: ProviderAdapter): ProviderAdapter {
  // Set where the request is built and consumed by the two emission paths below — the same
  // build-into-parse handoff the openai-chat adapter already uses for its requested model id.
  let remintToolCallId: (rawId: string) => string = id => id;

  const remintEvents = (events: AdapterEvent[]): AdapterEvent[] =>
    events.map(event => event.type === "tool_call_start" ? { ...event, id: remintToolCallId(event.id) } : event);

  return {
    ...adapter,

    async buildRequest(parsed, incoming) {
      const history: OcxMessage[] | undefined = parsed.context?.messages;
      remintToolCallId = createToolCallIdReminter(
        Array.isArray(history) ? reservedToolCallIdsFromHistory(history) : [],
      );
      return adapter.buildRequest(parsed, incoming);
    },

    async *parseStream(response, budget, tierMetadata, streamContext): AsyncGenerator<AdapterEvent> {
      for await (const event of adapter.parseStream(response, budget, tierMetadata, streamContext)) {
        yield event.type === "tool_call_start" ? { ...event, id: remintToolCallId(event.id) } : event;
      }
    },

    ...(adapter.parseResponse
      ? {
        async parseResponse(response, budget, tierMetadata) {
          return remintEvents(await adapter.parseResponse!(response, budget, tierMetadata));
        },
      }
      : {}),
  };
}
