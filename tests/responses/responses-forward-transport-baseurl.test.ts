import { describe, expect, test } from "bun:test";
import { buildResponsesTransport } from "../../src/adapters/openai-responses/transport";
import type { OcxProviderConfig } from "../../src/types";

const forwardProvider = (baseUrl: string): OcxProviderConfig => ({
  adapter: "openai-responses",
  authMode: "forward",
  baseUrl,
});

const incoming = { headers: new Headers() };

describe("buildResponsesTransport baseUrl normalization", () => {
  test("noncanonical forward baseUrl drops every trailing slash", () => {
    const { url } = buildResponsesTransport(forwardProvider("https://relay.example.test/v1///"), incoming);
    expect(url).toBe("https://relay.example.test/v1/responses");
  });

  test("a single trailing slash is dropped", () => {
    const { url } = buildResponsesTransport(forwardProvider("https://relay.example.test/"), incoming);
    expect(url).toBe("https://relay.example.test/responses");
  });

  test("a baseUrl without a trailing slash is unchanged", () => {
    const { url } = buildResponsesTransport(forwardProvider("https://relay.example.test/v1"), incoming);
    expect(url).toBe("https://relay.example.test/v1/responses");
  });

  test("interior slash runs are preserved", () => {
    const { url } = buildResponsesTransport(forwardProvider("https://relay.example.test//v1//"), incoming);
    expect(url).toBe("https://relay.example.test//v1/responses");
  });

  test("a mid-path slash run does not stall normalization", () => {
    const baseUrl = `https://relay.example.test${"/".repeat(2_000)}v1`;
    const { url } = buildResponsesTransport(forwardProvider(baseUrl), incoming);
    expect(url).toBe(`${baseUrl}/responses`);
  });
});
