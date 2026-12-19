import { expect, test } from "bun:test";
import { validateAuthorizedWorkspace } from "../../src/agy-delegation/workspace";

test("keeps configured and requested workspaces separate from the application home", async () => {
  const fs = { realpath: async (path: string) => path, isDirectory: async () => true };
  const options = { fs, platform: "win32" as const, configDir: "C:/Parent/State" };
  const repo = "C:/parent/work";
  for (const dir of ["C:/PARENT", "C:/parent/state", "C:/parent/State/sub"]) {
    expect(await validateAuthorizedWorkspace(dir, [dir], options)).toMatchObject({ ok: false, code: "workspace_not_authorized" });
  }
  expect((await validateAuthorizedWorkspace(repo, ["C:/parent"], options)).ok).toBe(false);
  expect((await validateAuthorizedWorkspace(repo, ["C:/parent", repo], options)).ok).toBe(true);
  for (const dir of ["C:/parent/state-tools", "D:/parent"]) {
    expect((await validateAuthorizedWorkspace(dir, [dir], options)).ok).toBe(true);
  }
});

test("checks the resolved configuration directory and workspace aliases", async () => {
  const fs = {
    realpath: async (path: string) => ({ "/state": "/data/app", "/alias": "/data" } as Record<string, string>)[path] ?? path,
    isDirectory: async () => true,
  };
  const options = { fs, platform: "linux" as const, configDir: "/state" };
  expect((await validateAuthorizedWorkspace("/alias", ["/alias"], options)).ok).toBe(false);
  expect((await validateAuthorizedWorkspace("/data/work", ["/alias"], options)).ok).toBe(false);
  expect((await validateAuthorizedWorkspace("/data/work", ["/data/work"], options)).ok).toBe(true);
});
