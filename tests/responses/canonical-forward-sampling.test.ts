import { describe, expect, test } from "bun:test";
import { stripCanonicalForwardSamplingParams } from "../../src/adapters/openai-responses/canonical-forward";

describe("stripCanonicalForwardSamplingParams", () => {
  test("strips presence_penalty and frequency_penalty with the other sampling controls", () => {
    const body = {
      model: "gpt-6.3-astra",
      input: [{ role: "user", content: "hi" }],
      temperature: 0.2,
      top_p: 0.9,
      stop: ["END"],
      user: "u-1",
      presence_penalty: 0.5,
      frequency_penalty: 0.75,
    };

    expect(stripCanonicalForwardSamplingParams(body)).toEqual({
      model: "gpt-6.3-astra",
      input: [{ role: "user", content: "hi" }],
    });
    expect(body.presence_penalty).toBe(0.5);
    expect(body.frequency_penalty).toBe(0.75);
  });

  test("no-ops when only non-sampling fields are present", () => {
    const body = { model: "gpt-6.3-astra", input: [] as unknown[] };
    expect(stripCanonicalForwardSamplingParams(body)).toEqual(body);
  });
});
