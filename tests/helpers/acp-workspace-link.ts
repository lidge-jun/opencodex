import { expect } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { authorizeComboAgyWorkspaceAndSession } from "../../src/task-delegation-combo/combo-agy-session-auth";
import { makeTempDir, makeConfig, linkType, restoreFixture } from "./combo-acp-fixture";

async function assertRejectsAWorkspaceLinkEscapingTheAuthorizedRoot() {
  try {
    const root = makeTempDir("ocx-cagy-link-");
    const allowed = join(root, "allowed"), outside = join(root, "outside"), configDir = join(root, "config");
    mkdirSync(allowed); mkdirSync(outside); mkdirSync(configDir);
    const escapeLink = join(allowed, "escape");
    symlinkSync(outside, escapeLink, linkType);
    const escaped = await authorizeComboAgyWorkspaceAndSession({
      config: makeConfig(allowed), body: { metadata: { cwd: escapeLink } },
      headers: new Headers(), ownerPrincipal: "u1", configDir,
    });
    expect(escaped).toMatchObject({ ok: false, code: "workspace_not_authorized" });
  } finally {
    restoreFixture();
  }
}

export async function assertAcpWorkspaceLink() {
  await assertRejectsAWorkspaceLinkEscapingTheAuthorizedRoot();
}
