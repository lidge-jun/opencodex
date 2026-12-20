// Offline differential probe; no server imports or live request data.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { sseFieldValue } from "../../src/lib/sse-fields";

const cases: [string, string][] = [];
for (const field of ["data", "event", "id", "retry"]) {
  for (const prefix of [field, field + "base", field.toUpperCase(), "", " " + field]) {
    for (const join of ["", ":", ": ", ":  ", ":\t", " : "]) {
      for (const body of ["", "한글", "x:y ", '{"t":1}', "[DONE]", "\t", "𐐀"]) {
        cases.push([field, prefix + join + body]);
      }
    }
  }
}
function oracle() {
  return cases.map(([field, line]) => {
    const value = sseFieldValue(line, field);
    return value === null ? "-" : "+" + value;
  });
}
const expected = oracle();
assert.deepEqual(oracle(), expected);
const result = spawnSync("cargo", ["run", "--offline", "--locked", "--quiet", "--example", "field_probe"], {
  cwd: import.meta.dir,
  input: cases.map(([field, line]) => field + "\t" + line + "\n").join(""),
  encoding: "utf8",
  timeout: 60000,
});
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr);
const rows = result.stdout.split("\n");
assert.equal(rows.pop(), "");
function compare(actual: string[]) {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.equal(value, expected[i], "SSE mismatch at synthetic case " + i));
}
compare(rows);
// Negative control: simulate dropping the first colonless empty field.
assert.throws(() => compare(["-", ...rows.slice(1)]), /SSE mismatch at synthetic case 0/);
console.log(cases.length + " SSE field cases matched; mutated trace rejected");
