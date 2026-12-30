import { expect, test } from "bun:test";
import { normalizeBody, validateDraft } from "../src/components/codex-set/custom-layer-state";

test("17+18+19. bodies round-trip, tabs and CRLF normalize, control chars are refused", () => {
  expect(normalizeBody("a\tb\r\nc")).toBe("a    b\nc");
  expect(normalizeBody("quote \" and back\\slash")).toBe("quote \" and back\\slash");
  const bad = validateDraft({ id: null, title: "t", body: "ok\u0007bad", enabled: true }, []);
  expect(bad).toEqual({ kind: "invalid-character", position: 2 });
  expect(validateDraft({ id: null, title: "t", body: "fine", enabled: true }, [])).toBeNull();
});

test("a lone surrogate is refused client-side, like the server refuses it", () => {
  const lone = "ok" + String.fromCharCode(0xd800) + "bad";
  expect(validateDraft({ id: null, title: "t", body: lone, enabled: true }, []))
    .toEqual({ kind: "invalid-character", position: 2 });
  expect(validateDraft({ id: null, title: "t", body: "emoji \u{1f600} fine", enabled: true }, [])).toBeNull();
});

test("composed overflow respects the 128 KiB ceiling across enabled layers only", () => {
  const bulky = { id: "zzzzzz", title: "Bulky", body: "y".repeat(70 * 1024), enabled: true };
  const draft = { id: null, title: "Another", body: "z".repeat(60 * 1024), enabled: true };
  expect(validateDraft(draft, [bulky])).toEqual({ kind: "composed-too-large", bytes: 133122 });
  expect(validateDraft(draft, [{ ...bulky, enabled: false }])).toBeNull();
});
