import { getDefaultConfig } from "../../src/config/proxy-env";
import type { OcxConfig } from "../../src/types";

export function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
const defaults = getDefaultConfig();
return {
  ...defaults,
  defaultProvider: "openai",
  providers: {
    openai: {
      adapter: "openai-responses",
      authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      models: ["gpt-6-luna", "gpt-6.1-sol"],
    },
    "antigravity-acp": {
      adapter: "agy-acp",
      baseUrl: "https://antigravity.google/docs/cli/acp",
      models: ["gemini-3.8-flash", "gemini-4-neon"],
    },
    "agy-alias": {
      adapter: "agy-acp",
      alias: "myagy",
      baseUrl: "https://antigravity.google/docs/cli/acp",
      models: ["gemini-3.8-flash"],
    },
  },
  ...overrides,
};
}

export function autoHeaders(trigger: "auto" | "manual" = "auto"): Headers {
return new Headers({
  "x-codex-turn-metadata": JSON.stringify({
    request_kind: "compaction",
    compaction: { trigger, implementation: "responses" },
  }),
});
}
