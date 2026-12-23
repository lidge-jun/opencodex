# ADR-9735: decision recorded under "Google tool-result adjacency repair"

- Contract owner: [providers/google.md](../providers/google.md#google-tool-result-adjacency-repair)
- Purpose: stop Vertex AI Gemini 3+ models from rejecting adjacent text-only orphan tool results
  with HTTP 400 ("Requests ending with a model turn are not supported") (#9735).
- Prior constraint: ADR-7280 separated adjacent orphan batches on Vertex only when they contained
  representable `inline_data` images, leaving text-only orphan batches inside the `functionResponse`
  user turn. Live probes across Vertex `gemini-4-neon`, `gemini-4-argon`, `gemini-4-carbon`, and
  `gemini-4-hydrogen` showed text-only sibling parts beside `functionResponse` trigger the same
  HTTP 400, for example when Codex code-mode `exec` emits duplicate text-only
  `custom_tool_call_output` items for one `call_id` (`notify()` alongside `text()`) or when an
  adjacent unmatched text-only `toolResult` follows a matched or missing response.
- Alternatives: drop or merge duplicate text outputs into the matched `functionResponse`, or
  separate all non-empty adjacent orphan batches into the following user turn. Dropping loses
  output; merging only covers duplicate `call_id` items and still fails on unmatched adjacent
  orphans; separating every non-empty orphan batch handles both without fabricating call ownership.
- Choice: for Vertex Gemini 3+ (`nestToolResultImages`), move any non-empty adjacent `orphanParts`
  batch (text-only or image-bearing) into a following `user` turn after the complete
  `functionResponse` batch. Standalone orphans, AI Studio, Cloud Code Assist, Vertex Gemini 2.x,
  and non-Gemini Vertex routes retain their existing shape.
- Consequences: no history mutation, invented success, configuration, or retry. The existing
  Vertex regression file (`tests/adapters/google/google-vertex-thought-signature.test.ts`) covers
  duplicate and unmatched text-only orphans, missing-response combinations, and route isolation.
