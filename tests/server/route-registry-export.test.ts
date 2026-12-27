import { expect, test } from "bun:test";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { repoPath } from "../helpers/repo-root";

test("route registry export is byte-stable and preserves every live route in declaration order", () => {
  function run() {
    const result = Bun.spawnSync([process.execPath, repoPath("scripts/export-route-registry.ts")]);
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  }
  const output = run();
  expect(output).toBe(run());
  expect(JSON.parse(output)).toStrictEqual(MANAGEMENT_ROUTES);
});
