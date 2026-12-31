import { setComboAgySessionPoolForTests } from "./combo-agy-registry-fixture";
import { expect } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { handleResponsesLocal, makeTempDir, makeFakePool, makeConfig, spawnHeaders, restoreFixture } from "./subagent-acp-fixture";

async function assertDirectACPRejectsAWorkspaceSymlinkEscapingTheAllowedRoot({ skip }: { skip: (reason: string) => never }) {
  try {
    const root = makeTempDir("ocx-sub-escape-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const escapeLink = join(allowed, "escape-sub");
    try {
      symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") skip(`Symlink unavailable: ${code}`);
      throw error;
    }
    const ocxHome = join(root, "ocx-home");
    mkdirSync(ocxHome);
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    process.env.CODEX_HOME = ocxHome;
    const releaseSpend = acquireOwnedSpendHome();
    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    try {
      const cfg = makeConfig(allowed);
      const dispatch = (cwd: string, lane: string) => handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders(lane),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            metadata: { cwd },
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      const escapeRes = await dispatch(escapeLink, "sub-lane-sym");
      expect(escapeRes.status).toBe(403);
      const escapeBody = await escapeRes.json() as { error?: { code?: string } };
      expect(escapeBody.error?.code).toBe("workspace_not_authorized");
      expect(calls).toHaveLength(0);

      const allowedRes = await dispatch(allowed, "sub-lane-allowed-control");
      await allowedRes.text();
      expect(allowedRes.status).toBe(200);
      expect(calls).toHaveLength(1);
    } finally {
      releaseSpend();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  } finally {
    restoreFixture();
  }
}

export async function assertSubagentWorkspaceLink({ skip }: { skip: (reason: string) => never }) {
  await assertDirectACPRejectsAWorkspaceSymlinkEscapingTheAllowedRoot({ skip });
}
