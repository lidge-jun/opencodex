import { describe, expect, test } from "bun:test";
import { chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { withLocalCredentialFixture } from "../helpers/local-credentials";

// Watch notifications arrive asynchronously; give any pending ones time to reach the observer.
const settle = () => Bun.sleep(400);
const mode = (path: string) => statSync(path).mode & 0o7777;
type Inventory = typeof import("../../src/local-credentials/inventory");

/** Poll until the observer attests a generation other than `previous` (bounded for slow watch delivery). */
async function nextGeneration(inventory: Inventory, previous: string, deadlineMs = 8_000): Promise<string | undefined> {
  const until = Date.now() + deadlineMs;
  while (Date.now() < until) {
    const generation = (await inventory.collectLocalCredentials())?.generation;
    if (typeof generation === "string" && generation !== previous) return generation;
    await Bun.sleep(100);
  }
  return undefined;
}

// #9477: re-applying an unchanged mode still bumps ctime and emits a watch event, so a read path
// that hardens unconditionally made the credential observer reconcile (and re-scan) on every read.
describe.skipIf(process.platform === "win32")("read-path credential hardening", () => {
  test("repeated reads of private files at their intended modes do not advance the local credential generation", async () => {
    await withLocalCredentialFixture(async f => {
      const accounts = join(f.home, "codex-accounts.json");
      f.put(accounts, {});
      chmodSync(f.home, 0o700);
      f.start();
      await settle();
      const before = await f.inventory.collectLocalCredentials();
      expect(before?.generation).toBeString();
      const store = await import("../../src/codex/account-store");
      const { loadConfig } = await import("../../src/config");
      for (let i = 0; i < 5; i++) {
        store.listCodexAccountIds();
        loadConfig();
      }
      await settle();
      const after = await f.inventory.collectLocalCredentials();
      expect(after?.generation).toBeString();
      expect(after?.generation).toBe(before?.generation);
      // Control: the same-mode chmod the read path used to perform does wake the observer here,
      // so the unchanged generation above is not an artifact of a watcher that never fires.
      chmodSync(accounts, 0o600);
      expect(await nextGeneration(f.inventory, after!.generation)).toBeString();
    });
  }, 20_000);

  test("a read still repairs a drifted file and directory mode", async () => {
    await withLocalCredentialFixture(async f => {
      const accounts = join(f.home, "codex-accounts.json");
      f.put(accounts, {});
      chmodSync(accounts, 0o644);
      chmodSync(f.home, 0o755);
      const store = await import("../../src/codex/account-store");
      store.listCodexAccountIds();
      expect(mode(accounts)).toBe(0o600);
      expect(mode(f.home)).toBe(0o700);
    });
  });
});
