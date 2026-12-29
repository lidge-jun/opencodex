import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

test("service start refuses a changed install environment before it starts the launcher", () => {
  const source = readFileSync(repoPath("src", "service", "cli.ts"), "utf8");

  // The guard is imported, so it cannot be satisfied by a local stub of the same name.
  expect(source).toContain('import { assertServiceEnvironmentMatchesInstall');

  const body = source.slice(source.indexOf("export async function serviceCommand"));
  expect(body).toContain('case "start":');
  const startCase = body.slice(body.indexOf('case "start":'), body.indexOf('case "stop"'));
  const guardAt = startCase.indexOf("assertServiceEnvironmentMatchesInstall();");
  const launchAt = startCase.indexOf("ops.start();");
  expect(guardAt).toBeGreaterThan(-1);
  expect(launchAt).toBeGreaterThan(guardAt);
  // The runtime-ownership refusal now sits between them. It can only PREVENT the start, so
  // the invariant is unchanged: nothing reaches the service manager before the guard has run.
  expect(startCase.slice(guardAt, launchAt)).not.toContain("ops.");
});
