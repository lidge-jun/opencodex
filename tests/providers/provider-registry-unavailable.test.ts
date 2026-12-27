import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helperPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function runRegistryProbe(file: string, id: string) {
  const home = mkdtempSync(join(tmpdir(), "ocx-registry-"));
  try {
    const result = Bun.spawnSync([process.execPath, helperPath(file), id], {
      env: { ...process.env, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex"), HOME: home,
        OPENCODEX_ADMIN_AUTH_TOKEN: "", OPENCODEX_API_AUTH_TOKEN: "" },
      timeout: 20_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    removeTreeWithRetry(home);
  }
}

test.each(["alibaba-token-plan", "alibaba-token-plan-intl"])(
  "unsupported %s defers migration and unsupported rows refuse dispatch without breaking startup",
  id => runRegistryProbe("registry-unavailable.ts", id), 30_000,
);

test.each(["fallback", "messages", "override", "shared", "alias", "live", "memories", "history", "vision", "combo", "advisor", "search", "nonstream", "editor", "default"])(
  "registry capability boundary for %s", probe => runRegistryProbe("registry-review.ts", probe), 30_000,
);
