import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../src/i18n/provider";
import { ClaudeCodeClassifierSection } from "../src/pages/claude-code-classifier";
import { claudeCodeSaveBody, isClaudeCodeDraftDirty, revertEditable, type ClaudeCodeEditable } from "../src/pages/claude-code-save";
import type { ClaudeCodeState } from "../src/pages/claude-code-types";

const BASE_STATE: ClaudeCodeState = {
  enabled: true,
  cliFirstParty: false,
  cliFirstPartyApplied: false,
  desktopFirstParty: false,
  interceptRunning: true,
  interceptEligible: true,
  sharedProxy: "none",
  authMode: "auto",
  autoConnectSupported: true,
  systemEnv: false,
  fastMode: null,
  maxContextTokens: null,
  autoContext: true,
  autoCompactWindow: null,
  contextAccounting: "1m",
  injectAgents: true,
  smallFastModel: "",
  classifierModel: "",
  classifierStage1: "",
  classifierEffort: null,
  classifierStage1Effort: null,
  effectiveModelEnv: {},
  available: ["openai/gpt-5.4", "anthropic/claude-haiku-4-5"],
  aliases: [],
  port: 10100,
};

const editable = (patch: Partial<ClaudeCodeState> = {}): ClaudeCodeEditable => ({
  state: { ...BASE_STATE, ...patch },
  rows: [],
});

test("2-stage classifier fields participate in save body, dirty tracking, and revert", () => {
  const baseline = editable();
  const draft = editable({
    classifierStage1: "native",
    classifierStage1Effort: "none",
    classifierModel: "openai/gpt-5.4",
    classifierEffort: "high",
  });

  expect(isClaudeCodeDraftDirty(draft, baseline)).toBe(true);
  const body = claudeCodeSaveBody(draft.state, []);
  expect(body.classifierStage1).toBe("native");
  expect(body.classifierStage1Effort).toBe("none");
  expect(body.classifierModel).toBe("openai/gpt-5.4");
  expect(body.classifierEffort).toBe("high");

  const reverted = revertEditable(draft.state, baseline.state);
  expect(reverted.classifierStage1).toBe("");
  expect(reverted.classifierStage1Effort).toBeNull();
  expect(reverted.classifierModel).toBe("");
  expect(reverted.classifierEffort).toBeNull();
});

test("ClaudeCodeClassifierSection renders localized controls without native <select>", () => {
  const html = renderToStaticMarkup(
    <LanguageProvider>
      <ClaudeCodeClassifierSection
        state={{
          ...BASE_STATE,
          classifierStage1: "native",
          classifierStage1Effort: "none",
          classifierModel: "openai/gpt-5.4",
          classifierEffort: "high",
        }}
        availableModels={BASE_STATE.available}
        onChange={() => undefined}
      />
    </LanguageProvider>,
  );

  expect(html).not.toContain("<select");
  expect(html).toContain("Stage-1 fast screen");
  expect(html).toContain("Stage-1 effort");
  expect(html).toContain("Stage-2 / default classifier");
  expect(html).toContain("Stage-2 / default effort");
});
