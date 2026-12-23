import { describe, expect, test } from "bun:test";
import { decodeTomlStringToken, findInlineEntry, findInlineTableEnd, findTomlAssignment } from "../../src/codex/toml-value-scan";
import { isAtomicResidualError } from "../../src/codex/features";
import { AtomicWriteResidualTempError, AtomicWriteSecretResidualError } from "../../src/config";

describe("migration memo release gate", () => {
  test("both residual classes retain the destination memo", () => {
    expect(isAtomicResidualError(new AtomicWriteResidualTempError("/tmp/x.ocx.1.1.tmp", true))).toBe(true);
    expect(isAtomicResidualError(new AtomicWriteSecretResidualError("/tmp/x.ocx.1.1.tmp"))).toBe(true);
    expect(isAtomicResidualError(new Error("ordinary failure"))).toBe(false);
    expect(isAtomicResidualError(new TypeError("not a residual"))).toBe(false);
  });
});

test("the extracted TOML scanner preserves quoted delimiters and finds the real key", () => {
  const input = [
    'notes = """',
    'display = "not a setting"',
    '"""',
    'appearance = { title = "x, y } # z", "display" = "compact" } # keep comment',
    'display = "ordinary"',
  ].join("\n");
  const assignment = findTomlAssignment(input, "display")!;
  expect(decodeTomlStringToken(input.slice(assignment.valueStart, assignment.valueEnd).trim())).toBe("ordinary");
  const open = input.indexOf("{");
  const close = findInlineTableEnd(input, open);
  expect(input[close]).toBe("}");
  const field = findInlineEntry(input, open + 1, close, "title")!;
  expect(decodeTomlStringToken(input.slice(field.valueStart, field.valueEnd))).toBe("x, y } # z");
  const inline = findInlineEntry(input, open + 1, close, "display")!;
  expect(decodeTomlStringToken(input.slice(inline.valueStart, inline.valueEnd))).toBe("compact");
});
