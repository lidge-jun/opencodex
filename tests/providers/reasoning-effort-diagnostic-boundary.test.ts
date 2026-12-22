import { describe, expect, test } from "bun:test";
import {
  hasConflictingReasoningEffortCode,
  isReasoningEffortRejection,
} from "../../src/providers/reasoning-effort-diagnostic";

describe("reasoning effort diagnostic boundary", () => {
  test("classifies a direct unsupported effort error", () => {
    expect(isReasoningEffortRejection("reasoning_effort is not supported")).toBe(true);
  });

  test("does not treat a temperature validation error as an effort error", () => {
    const text = JSON.stringify({ error: { message: "temperature is out of range", param: "temperature", code: "invalid_parameter" } });
    expect(isReasoningEffortRejection(text)).toBe(false);
  });

  test("does not classify an authorization failure as an optional effort retry", () => {
    const text = JSON.stringify({ error: { message: "Access denied", code: "permission_denied" } });
    expect(isReasoningEffortRejection(text)).toBe(false);
  });

  test("treats incomplete structured diagnostics as conflicting evidence", () => {
    const text = '{"error":{"message":"reasoning_effort is not supported"';
    expect(hasConflictingReasoningEffortCode(text)).toBe(true);
    expect(isReasoningEffortRejection(text)).toBe(false);
  });

  test("sequential unrelated parameter diagnostics never become effort retries", () => {
    const unsupported = (field: string) => JSON.stringify({
      error: { message: `${field} is not supported`, param: "reasoning_effort", code: "unsupported_parameter" },
    });
    for (const field of ["temperature", "input", "temperature", "input"]) {
      expect(isReasoningEffortRejection(unsupported(field))).toBe(false);
    }
  });

  test("does not classify excessively long diagnostics", () => {
    const text = "reasoning_effort is not supported" + " ".repeat(2048) + "request failed";
    expect(hasConflictingReasoningEffortCode(text)).toBe(true);
    expect(isReasoningEffortRejection(text)).toBe(false);
  });
});
