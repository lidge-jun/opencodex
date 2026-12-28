import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { handleSystemCommand } from "../../src/cli/system-command";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome, output: ReturnType<typeof spyOn>, errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-replace-retries-");
  output = spyOn(console, "log").mockImplementation(() => {}); errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); home.remove(); });

const paths: string[] = [];
const run = (body: unknown, ...args: string[]) => {
  paths.length = 0;
  return handleSystemCommand(["diagnostics", "windows-replace-retries", ...args], { baseUrl: "http://127.0.0.1:1",
    fetchImpl: async input => { paths.push(new URL(String(input)).pathname); return Response.json(body); } });
};
const printed = () => output.mock.calls.flat().join("\n");
const counters = { "config:EBUSY": { retried: 3, exhausted: 1 } };

test("prints each writer and code, or the counters as JSON", async () => {
  expect(await run({ counters })).toBe(0);
  expect(paths).toEqual(["/api/system/windows-replace-retries"]);
  expect(printed()).toBe("config:EBUSY: 3 retried, 1 gave up");
  output.mockClear();
  expect(await run({ counters }, "--json")).toBe(0);
  expect(JSON.parse(printed())).toEqual({ counters });
});

test("no counters is a normal answer", async () => {
  expect(await run({ counters: {} })).toBe(0);
  expect(printed()).toContain("No Windows file-replace retries");
});

test("an unusable answer or argument is not reported as zero retries", async () => {
  for (const body of [{}, { counters: [] }, { counters: { "config:EBUSY": { retried: "3", exhausted: 0 } } }]) expect(await run(body, "--json")).toBe(1);
  expect(await run({ counters }, "extra")).toBe(2);
  expect(paths).toEqual([]); expect(printed()).toBe("");
});
