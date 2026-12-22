import { describe, expect, test } from "bun:test";
import type { TFn } from "../src/i18n/shared";
import { effortLabel, persistentEffortReading, reasoningEffortDisplay } from "../src/pages/logs-effort-label";

/**
 * #9733: Codex sends Persistent as reasoning effort `disabled`. A mid-thread switch logged as
 * `xhigh → disabled (configuration_update=disabled)` read as if reasoning were turned off.
 * A Codex client can also request Persistent directly. Provider mapping alone is ambiguous.
 */
const t = ((key: string) => `<${key}>`) as TFn;
const update = { requestedEffort: "xhigh", effectiveEffort: "disabled", reasoningWireField: "configuration_update", reasoningWireValue: "disabled" };

describe("Persistent effort display", () => {
  for (const client of ["codex_desktop", "codex_cli", "codex_ide"]) {
    test(`names a ${client} Persistent request without inventing wire evidence`, () => {
      const log = { client, requestedEffort: "disabled" };
      expect(reasoningEffortDisplay(log, t)).toEqual({
        label: "<logs.effort.persistent>",
        title: "requestedEffort=disabled\n<logs.effort.persistentHint>",
      });
      const changed = { ...log, effectiveEffort: "high", reasoningWireField: "configuration_update", reasoningWireValue: "high" };
      expect(reasoningEffortDisplay(changed, t)).toEqual({
        label: "<logs.effort.persistent> → high",
        wire: "configuration_update=high",
        title: "configuration_update=high\nrequestedEffort=disabled\n<logs.effort.persistentHint>",
      });
      expect(reasoningEffortDisplay({ ...log, requestedEffort: "persistent->max", effectiveEffort: "disabled" }, t).label)
        .toBe("<logs.effort.persistent> → max → disabled");
    });
  }

  test("only the client's requested stage identifies Persistent outside a configuration update", () => {
    const log = { client: "codex_desktop", requestedEffort: "disabled" };
    for (const client of [null, "other", "claude_code", "codex_desktop_extra", 3]) {
      expect(reasoningEffortDisplay({ ...log, client }, t)).toEqual({ label: "disabled" });
    }
    const mapped = { ...log, requestedEffort: "high", effectiveEffort: "disabled",
      reasoningWireField: "reasoning.effort", reasoningWireValue: "disabled" };
    expect(reasoningEffortDisplay(mapped, t).label).toBe("high → disabled");
    expect(reasoningEffortDisplay({ ...log, requestedEffort: "high->disabled" }, t).label).toBe("high → disabled");
    expect(reasoningEffortDisplay({ ...log, reasoningWireField: "thinking.type", reasoningWireValue: "disabled" }, t).label)
      .toBe("disabled");
    expect(reasoningEffortDisplay({ requestedEffort: "disabled" }, t, mapped).label).toBe("disabled");
    expect(reasoningEffortDisplay({ effectiveEffort: "disabled" }, t, log).label).toBe("disabled");
  });

  test("a configuration_update of disabled is named Persistent and keeps the protocol detail", () => {
    expect(persistentEffortReading(update)).toBe("codex");
    expect(reasoningEffortDisplay(update, t)).toEqual({
      label: "xhigh → <logs.effort.persistent>",
      wire: "configuration_update=disabled",
      title: "configuration_update=disabled\n<logs.effort.persistentHint>",
    });
  });

  test("the wire value is matched case-insensitively, and both spellings collapse into one step", () => {
    expect(persistentEffortReading({ ...update, reasoningWireValue: " Disabled " })).toBe("codex");
    expect(effortLabel({ requestedEffort: "persistent", effectiveEffort: "disabled" }, "P")).toBe("P");
    expect(effortLabel({ requestedEffort: "max->disabled", effectiveEffort: "disabled" }, "P")).toBe("max → P");
  });

  test("only whole steps are renamed", () => {
    expect(effortLabel({ requestedEffort: "xhigh", effectiveEffort: "disabled-ish" }, "P")).toBe("xhigh → disabled-ish");
  });

  test("a top-level reasoning.effort of disabled keeps the raw value and only gains a hint", () => {
    const topLevel = { requestedEffort: "disabled", effectiveEffort: "disabled", reasoningWireField: "reasoning.effort", reasoningWireValue: "disabled" };
    expect(persistentEffortReading(topLevel)).toBe("possible");
    expect(reasoningEffortDisplay(topLevel, t)).toEqual({
      label: "disabled",
      wire: "reasoning.effort=disabled",
      title: "reasoning.effort=disabled\n<logs.effort.persistentPossibleHint>",
    });
  });

  test("a provider that really turns thinking off is left alone", () => {
    for (const fields of [
      { requestedEffort: "none", effectiveEffort: "disabled", reasoningWireField: "thinking.type", reasoningWireValue: "disabled" },
      { requestedEffort: "low", effectiveEffort: "disabled", reasoningWireField: "reasoning_effort", reasoningWireValue: "disabled" },
      { requestedEffort: "xhigh", effectiveEffort: "disabled" },
    ]) {
      expect(persistentEffortReading(fields)).toBeUndefined();
      expect(reasoningEffortDisplay(fields, t).label).toBe(`${fields.requestedEffort} → disabled`);
    }
  });

  test("other efforts are unchanged", () => {
    const high = { requestedEffort: "max->high", effectiveEffort: "high", reasoningWireField: "configuration_update", reasoningWireValue: "high" };
    expect(persistentEffortReading(high)).toBeUndefined();
    expect(reasoningEffortDisplay(high, t)).toEqual({ label: "max → high", wire: "configuration_update=high", title: "configuration_update=high" });
    expect(reasoningEffortDisplay({}, t)).toEqual({ label: "-" });
  });
});
