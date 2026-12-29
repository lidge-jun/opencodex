/** The kill table of the credential protocol: a new login in 2.100.38 after an unknown outcome. */
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { saveCredential } from "../../src/oauth/store";
import { drainForDowngrade } from "../../src/update/credential-drain.mjs";
import { authRow, codexHome, expired, hasPrevious, home, idp, kimi, operate, pool, previousRoot, setUpKillTests, storedAuth } from "../helpers/credential-kill-harness";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

setUpKillTests(removeTreeAfterBackgroundWork);

describe.skipIf(!hasPrevious)("an older version that waits for the lock", () => {
  /** No process of this version runs again. The user signs in with the older one, and that access token expires too. */
  const drainFirst = [["a downgrade with the drain", true], ["a plain npm install without it", false]] as const;
  const downgrade = (withDrain: boolean) => {
    if (withDrain) expect(drainForDowngrade({ home, codexHome, bun: () => process.execPath, say: () => {} })).toBeNull();
  };
  describe.each(drainFirst)("after an unknown outcome and %s", (_name, withDrain) => {
    test.each(["kimi", "xai", "anthropic"])("%s refreshes again after a new login, and never sends the used token", async provider => {
      idp.other = path => path.endsWith("/openid-configuration") ? Response.json({ authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
        token_endpoint: "https://auth.x.ai/oauth2/token", device_authorization_endpoint: "https://auth.x.ai/oauth2/device/authorize" }) : Response.json({}, { status: 404 });
      await saveCredential(provider, { ...expired, accountId: "user-1" });
      idp.failWith = 503;
      expect((await operate(["auth-active", provider])).error).toBeDefined();
      idp.failWith = undefined;
      downgrade(withDrain);
      expect(readdirSync(home).filter(name => /^auth\.refresh\..*\.lock$/.test(name))).toEqual([]);
      for (const operation of [["auth-active", provider], ["auth", provider, authRow(provider)!.id]]) expect((await operate(operation, previousRoot!)).error).toBeDefined();
      expect(idp.used).toEqual(["rt-a"]);

      expect((await operate(["login", provider, "rt-login", expired.access], previousRoot!)).error).toBeUndefined();
      expect(storedAuth(provider).paused).toBeUndefined();
      const { value, error } = await operate(["auth-active", provider], previousRoot!);
      expect({ error, renewed: typeof value === "string" && value !== expired.access }).toEqual({ error: undefined, renewed: true });
      expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-login"], false]);
      expect(storedAuth(provider).credential.refresh).toBe("rt-2");
    }, 200_000);

    test("a Codex pool account refreshes again after a new login, and never sends the used token", async () => {
      await pool.seed();
      idp.failWith = 503;
      expect((await operate(pool.refresh)).error).toBeDefined();
      idp.failWith = undefined;
      downgrade(withDrain);
      expect((await operate(pool.refresh, previousRoot!)).error).toBeDefined();
      expect(idp.used).toEqual(["rt-a"]);
      if (withDrain) expect((await operate(["codex-pause"], previousRoot!)).value).toMatchObject({ reason: "account_permission_denied" });

      expect((await operate(["codex-login", "rt-login", expired.access], previousRoot!)).error).toBeUndefined();
      expect((await operate(pool.refresh, previousRoot!)).error).toBeUndefined();
      expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-login"], false]);
      expect(pool.stored()).toBe("rt-2");
    }, 200_000);
  });
});
