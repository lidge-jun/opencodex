/** The kill table of the credential protocol: the login of Codex itself, while 2.100.38 wants its token. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { withNativeMainExclusiveClaim } from "../../src/codex/native-main-claim";
import { resolveNativeProfileContext } from "../../src/codex/native-profile-store";
import { exchangeCredential, whileOwnerRefreshes } from "../../src/oauth/credential-protocol";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { credentialStores, withNativeStores } from "../../src/oauth/credential-stores";
import { accessFor, blockDatabase, codexHome, expired, hasPrevious, idp, nativeAuth, operate, pool, previousRoot, setUpKillTests, start } from "../helpers/credential-kill-harness";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

setUpKillTests(removeTreeAfterBackgroundWork);

describe.skipIf(!hasPrevious)("an older version that waits for the lock", () => {
  test("the claim on the native login stays until its late save has ended", async () => {
    native();
    let release: (() => void) | undefined;
    const context = resolveNativeProfileContext({ codexHome });
    const answer = await withNativeStores(codexHome, stores => exchangeCredential({
      policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-a", stores, select: rows => rows, saveWaitMs: 100,
      send: async () => { release = blockDatabase("local-credential-publication.sqlite", "BEGIN EXCLUSIVE"); return { refresh: "rt-b", access: accessFor("rt-b"), expires: Date.now() + 3_600_000, partial: false }; },
    }), { waitMs: 5_000 });
    const claim = () => withNativeMainExclusiveClaim(context, async () => "free", { waitMs: 0 }).catch(() => "busy");
    expect([answer.kind === "exchanged" && answer.stored, await claim()]).toEqual([false, "busy"]);
    release!();
    if (answer.kind === "exchanged") await answer.durable;
    for (const until = Date.now() + 5_000; await claim() === "busy" && Date.now() < until;) await Bun.sleep(20);
    expect([await claim(), nativeAuth().tokens.refresh_token]).toEqual(["free", "rt-b"]);
  });

  const native = () => writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: expired.access, refresh_token: "rt-a", account_id: "org-1" } }));
  const byCodex = (work: () => Promise<string>) => withNativeMainExclusiveClaim(resolveNativeProfileContext({ codexHome }), () => whileOwnerRefreshes({
    policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-a", stores: credentialStores({ nativeClaim: true }), saveWaitMs: 100,
    owner: rows => rows.find(row => row.store === "native") }, work), { waitMs: 5_000 });

  test("gets the token that Codex saved, however late the pool account receives it", async () => {
    await pool.seed();
    native();
    let release: (() => void) | undefined;
    let older: ReturnType<typeof start> | undefined;
    const answer = await byCodex(async () => {
      release = pool.block();
      older = start(pool.refresh, { root: previousRoot! });
      await older.waits();
      writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: accessFor("rt-codex"), refresh_token: "rt-codex", account_id: "org-1" } }));
      return "ok";
    });
    expect(answer).toEqual({ kind: "done", value: "ok" });
    expect(pool.stored()).toBe("rt-a");
    await Bun.sleep(5_000);
    expect(older!.child.exitCode).toBeNull();
    release!();
    expect((await older!.result()).error).toBeUndefined();
    expect(pool.stored()).toBe("rt-codex");
    expect(idp.used).toEqual([]);
  });

  test("does not send the token after Codex gave no answer", async () => {
    await pool.seed();
    native();
    await byCodex(async () => { throw new Error("codex app-server exited"); }).catch(() => undefined);
    expect((await operate(pool.refresh, previousRoot!)).error).toBeDefined();
    expect(idp.used).toEqual([]);
  });
});
