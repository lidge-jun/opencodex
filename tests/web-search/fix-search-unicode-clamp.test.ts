import { describe, expect, test } from "bun:test";
import { replayedWebSearchContent } from "../../src/responses/web-search-replay";
import { mapExaSearchResponse } from "../../src/web-search/exa-executor";
import { formatWebSearchResult } from "../../src/web-search/format-result";
import { mapOllamaSearchResponse } from "../../src/web-search/ollama-executor";

describe("search text that reaches the routed model", () => {
  test("Exa and Ollama excerpts end on a whole character", () => {
    const excerpt = "a".repeat(999) + "😀tail";
    for (const { text } of [
      mapExaSearchResponse({ results: [{ url: "https://example.test/a", text: excerpt }] }),
      mapOllamaSearchResponse({ results: [{ url: "https://example.test/a", content: excerpt }] }),
    ]) {
      expect(text).toContain("a".repeat(999) + " [https://example.test/a]");
      expect(text.isWellFormed()).toBe(true);
    }
  });

  test("replayed search cells cap queries and source titles on a whole character", () => {
    const long = "q".repeat(2_047) + "😀tail";
    const replayed = replayedWebSearchContent({
      action: { type: "search", query: long },
      sources: [{ title: long, url: "https://example.test/a" }],
    });
    expect(replayed.arguments).toEqual({ query: "q".repeat(2_047) + "…" });
    expect(replayed.result).toContain("- " + "q".repeat(2_047) + "… <https://example.test/a>");
    expect(replayed.result.isWellFormed()).toBe(true);
  });
});

describe("single search result Unicode boundaries", () => {
  test.each([false, true])("never splits query or answer surrogate pairs (structured=%s)", structured => {
    const query = "q".repeat(199) + "😀tail";
    const text = "a".repeat(3999) + "😀tail";
    const result = formatWebSearchResult(query, { text, sources: [] }, structured);
    const shown = structured ? JSON.parse(result.split("\n")[1]!) : { query: result, answer: result };
    expect(shown.query).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(shown.answer).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(shown.answer).toContain("…[truncated]");
  });
  test("preserves complete pairs exactly at the limit", () => {
    const text = "a".repeat(3998) + "😀";
    const result = formatWebSearchResult("q".repeat(198) + "😀", { text, sources: [] }, true);
    const data = JSON.parse(result.split("\n")[1]!);
    expect(data.answer).toBe(text);
    expect(data.query).toEndWith("😀");
  });
  test("keeps a pair that ends exactly at the limit when truncation occurs", () => {
    const result = formatWebSearchResult("q".repeat(198) + "😀tail", { text: "a".repeat(3998) + "😀tail", sources: [] }, true);
    const data = JSON.parse(result.split("\n")[1]!);
    expect(data.answer).toBe("a".repeat(3998) + "😀\n…[truncated]");
    expect(data.query).toBe("q".repeat(198) + "😀…");
  });
});
