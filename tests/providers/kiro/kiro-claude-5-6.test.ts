import { expect, test } from "bun:test";
import { kiroEmulatesUnsupportedEffort, kiroNativeEffortField } from "../../../src/adapters/kiro/reasoning";
import { kiroRejectedSchemaKeys } from "../../../src/adapters/kiro-tools";
import { KIRO_MODELS, KIRO_MODEL_CONTEXT_WINDOWS, KIRO_MODEL_REASONING_EFFORTS } from "../../../src/providers/kiro-models";

for (const id of ["claude-opus-5.6", "claude-sonnet-5.6"]) {
  test(`${id} has a preemptive catalog row and native effort wire`, () => {
    expect(KIRO_MODELS).toContain(id);
    expect(KIRO_MODEL_CONTEXT_WINDOWS[id]).toBe(1_000_000);
    expect(KIRO_MODEL_REASONING_EFFORTS[id]).toEqual(["low", "medium", "high", "xhigh", "max"]);
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(kiroNativeEffortField(id, effort)).toBe("output_config");
    }
    // The 5.5 schema exceptions rest on live evidence that 5.6 does not have.
    expect(kiroRejectedSchemaKeys(id).has("pattern")).toBe(true);
    expect(kiroRejectedSchemaKeys(id).has("maximum")).toBe(true);
  });
}

test("5.6 preserves the corresponding 5.5 minimal-effort behavior", () => {
  expect(kiroEmulatesUnsupportedEffort("claude-sonnet-5.6", "minimal")).toBe(true);
  expect(kiroEmulatesUnsupportedEffort("claude-opus-5.6", "minimal")).toBe(false);
});
