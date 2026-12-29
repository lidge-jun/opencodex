import { createHash } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refreshGrantFingerprintForToken } from "../../src/codex/account-store";

/** Hold the refresh lock of one token as a release before OCP1 would. Returns its release. */
export function holdOlderCodexRefreshLock(home: string, refreshToken: string): () => void {
  const digest = createHash("sha256").update(refreshGrantFingerprintForToken(refreshToken)).digest("hex").slice(0, 32);
  const path = join(home, "codex-refresh-" + digest + ".lock");
  // Dated ahead, because the callers move the clock to make a flight stale and not this lock.
  writeFileSync(path, JSON.stringify({ acquiredAt: Date.now() + 600_000, pid: 12_345 }) + "\n");
  return () => { unlinkSync(path); };
}
