import { describe, expect, test } from "bun:test";

const modulePath = "../../src/providers/quota/agy-acp";
async function parse(value: unknown) {
  const mod = await import(modulePath).catch(() => undefined);
  return mod?.parseAgyUsage(value) ?? null;
}
const valid = { status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { window: "5h", remaining_fraction: 1.2, reset_time: "1970-01-01T00:00:00Z" },
    { window: "weekly", remaining_fraction: -1, reset_time: "2026-12-04T04:22:19Z" },
    { window: "weekly", remaining_fraction: Infinity },
  ] },
] } } };
describe("agy usage parsing", () => {
  test("maps and clamps windows and ignores epoch resets", async () => {
    expect((await parse(valid))?.customWindows).toEqual([
      { label: "Gem", percent: 0 },
      { label: "Gem (Weekly)", percent: 100, resetAt: Date.parse("2026-12-04T04:22:19Z") },
    ]);
  });
  test("rejects answers that are not usage", async () => {
    for (const value of [null, { ...valid, status: "ERROR" }, { ...valid, num_turns: 1 },
      { ...valid, command: { ...valid.command, name: "other" } },
      { ...valid, command: { name: "usage", data: {} } }]) expect(await parse(value)).toBeNull();
  });
});
