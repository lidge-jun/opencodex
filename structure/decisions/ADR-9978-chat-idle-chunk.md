# ADR-9978: decision recorded under "Heartbeat and stall deadline"

- Contract owner: [transports/streaming-health.md](../transports/streaming-health.md#heartbeat-and-stall-deadline)
- Changes the choice in [ADR-5805](ADR-5805-chat-completions-heartbeat-relay.md), which sent only an SSE comment.

SSE parsers in OpenAI SDKs drop comments, so a consumer that times raw Chat chunks sees nothing while a
provider thinks or while tool arguments are buffered for one complete call. After 20 seconds without a chunk
an opened message therefore gets one chunk with an empty `delta` and a null `finish_reason`. The OpenAI Node
accumulator and the Chat consumer in the Aside daemon accept that chunk and add nothing to the message.

A heartbeat no longer opens the assistant role, because a role chunk before any provider event looked like an
empty reply. The idle chunk never precedes the role chunk and never follows the terminal.

It does not help a client that counts only text, thinking and tool events, such as Aside's 300-second timer.
Such a client still needs real progress from the adapter.
