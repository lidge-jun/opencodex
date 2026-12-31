/** Several saved Google accounts: only the user switches, and a runtime stays with the account that started it. */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getLoginStatus, signOutOfOAuthAccount } from "../../src/oauth";
import * as state from "../../src/colab/state";
import { colabPolicyRevision } from "../../src/colab/file-policy";
import { setColabServiceForTests } from "../../src/colab/service";
import { type ColabStatus } from "../../src/colab/status";
import { getAccountSet, getCredential, listAccounts, removeAccount, replaceProviderAccountSet, saveAccountCredential, setAccountAlias } from "../../src/oauth/store";
import { MARKER } from "../helpers/google-colab-fixture";
import { settle, ColabHarness, MINUTE, type FakeColab } from "../helpers/google-colab-server";

const ID = "google-colab";
let colab: FakeColab;
let ocx: ColabHarness;
let first: string;
let second: string;

beforeEach(async () => {
  ocx = await ColabHarness.create();
  colab = ocx.colab;
  await ocx.google.signInAs("two");
  [first, second] = listAccounts(ID).map(account => account.id) as [string, string];
});
afterEach(async () => { await ocx.dispose(); });

const inUse = () => getAccountSet(ID)!.activeAccountId;
const use = (accountId: string) => ocx.call("PUT", "/api/oauth/accounts/active", { provider: ID, accountId });
const remove = (accountId: string) => ocx.call("DELETE", `/api/oauth/accounts?provider=${ID}&id=${accountId}`);
const status = async () => (await ocx.call<ColabStatus>("GET", "/api/colab")).body;
/** The accounts whose token was used since the last call. */
const askedAs = () => {
  const names = ocx.google.calls.splice(0).flatMap(call => /FAKE-ACCESS-(\w+)-/.exec(call.authorization ?? "")?.[1] ?? []);
  return [...new Set(names)].sort();
};
/** Let the token of an account run out, so that the next request has to renew it. */
const expire = (accountId: string) => {
  const { credential } = listAccounts(ID).find(account => account.id === accountId)!;
  return saveAccountCredential(ID, accountId, { ...credential, expires: 1 });
};
const revoked = () => Response.json({ error: "invalid_grant" }, { status: 400 });

describe("switching", () => {
  test("a management token cannot select the next Colab account or induce a switch on removal", async () => {
    for (const provider of [ID, ID.toUpperCase()]) {
      const blocked = await ocx.raw("PUT", "/api/oauth/accounts/active", { json: { provider, accountId: second } });
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ code: "agent_consent_required" });
      expect(inUse()).toBe(first);
    }
    expect((await ocx.raw("POST", `/api/oauth/logout?provider=${ID}`)).status).toBe(409);
    expect((await ocx.raw("DELETE", `/api/oauth/accounts?provider=${ID}&id=${first}`)).status).toBe(409);
    expect(inUse()).toBe(first);
    expect(listAccounts(ID)).toHaveLength(2);
    expect((await use(second)).status).toBe(200);
    expect(inUse()).toBe(second);
  });

  test("guarded removal cannot end an inactive registration or its work", async () => {
    const id = await ocx.ready();
    expect((await use(second)).status).toBe(200);
    expect((await ocx.call("PUT", "/api/colab/settings", { agentAccess: false })).status).toBe(200);
    for (const key of ["id", "idWithoutSwitch"]) {
      const blocked = await ocx.raw("DELETE", `/api/oauth/accounts?provider=${ID}&${key}=${first}`);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ code: "agent_consent_required" });
      expect(listAccounts(ID).map(row => row.id)).toEqual([first, second]);
      expect(inUse()).toBe(second);
      expect(colab.runtimes.has(id)).toBe(true);
      expect(ocx.google.calls.filter(call => call.method === "DELETE")).toEqual([]);
    }
    expect((await remove(first)).status).toBe(200);
    expect(colab.runtimes.has(id)).toBe(false);
  });

  test("a login saves an account, and only the user puts it in use", async () => {
    expect(inUse()).toBe(first);
    const one = await ocx.ready();
    expect(await use(second)).toEqual({ status: 200, body: { ok: true, provider: ID, activeAccountId: second } });
    askedAs();
    // The new account has no runtime, so new work starts one there.
    expect((await status()).runtimes).toEqual([]);
    const two = (await ocx.job("run")).runtime!.id;
    expect(two).not.toBe(one);
    expect([colab.runtimes.get(one)!.owner, colab.runtimes.get(two)!.owner]).toEqual([first, second]);
    expect(askedAs()).toEqual(["two"]);
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: one })).toMatchObject({ status: 404, body: { code: "runtime_not_found" } });
  });

  test("one shared limit of one runtime is enforced separately for each account", async () => {
    expect((await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimes: 1 } })).status).toBe(200);
    const one = await ocx.ready();
    expect((await use(second)).status).toBe(200);
    const two = await ocx.ready();
    expect(two).not.toBe(one);
    for (const account of [second, first]) {
      if (account !== inUse()) expect((await use(account)).status).toBe(200);
      expect(await ocx.call("POST", "/api/colab/runtimes", {})).toMatchObject({
        status: 409, body: { code: "limit_reached", error: expect.stringContaining("this account") },
      });
      expect(inUse()).toBe(account);
    }
    expect(colab.runtimes.size).toBe(2);
  });

  test("nothing switches by itself: not at a limit, not without the hardware, not when the sign-in has expired", async () => {
    colab.onCreate = () => Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: MARKER } }, { status: 429 });
    const limited = await ocx.call<{ jobId: string }>("POST", "/api/colab/runtimes", { waitMs: 0 });
    await colab.clock.advance(20 * MINUTE);
    expect(await ocx.follow(limited.body.jobId)).toMatchObject({ status: "failed" });
    expect(inUse()).toBe(first);
    expect((await ocx.call("POST", "/api/colab/runtimes", { accelerator: "A100" })).status).toBe(409);
    expect(inUse()).toBe(first);

    await expire(first);
    ocx.google.token = revoked;
    expect(await ocx.call("POST", "/api/colab/runtimes", {})).toMatchObject({ status: 409, body: { code: "sign_in_again" } });
    expect(await status()).toMatchObject({ signIn: { state: "sign_in_again" }, problem: { code: "sign_in_again" } });
    expect(inUse()).toBe(first);
    expect(askedAs()).toEqual(["one"]);
  });

  test("a switch to an expired sign-in says so at once", async () => {
    await expire(second);
    ocx.google.token = revoked;
    expect(await use(second)).toEqual({ status: 200, body: { ok: true, provider: ID, activeAccountId: second, needsReauth: true } });
    expect(await use(first)).toEqual({ status: 200, body: { ok: true, provider: ID, activeAccountId: first } });
    // Signing in again renews the saved one and switches nothing.
    await ocx.google.signInAs("two");
    expect(listAccounts(ID).map(account => account.needsReauth ?? false)).toEqual([false, false]);
    expect(inUse()).toBe(first);
  });
});

describe("removing an account", () => {
  // An operator may still opt into a no-switch reservation. Bare tokens are refused in "switching".
  const guarded = async (id: string) => {
    const response = await ocx.raw("DELETE", `/api/oauth/accounts?provider=${ID}&idWithoutSwitch=${id}`, { principal: "gui-session" });
    return { status: response.status, body: await response.json() };
  };

  for (const kind of ["run", "runtimes"] as const) {
    test(`a ${kind} job follows the registration selected by runtime admission`, async () => {
      // Stand in for another writer replacing the saved row just before start reads it.
      const owner = ocx.service.runtimes;
      const start = owner.start.bind(owner);
      const swap = spyOn(owner, "start").mockImplementationOnce(async (...args) => {
        await removeAccount(ID, first);
        await ocx.google.signInAs("one");
        expect((await use(first)).status).toBe(200);
        return start(...args);
      });
      try {
        const job = await ocx.job(kind);
        expect(job).toMatchObject({ status: "done", runtime: { state: "ready" } });
        expect(ocx.service.jobs.view(ocx.service.jobs.get(job.jobId))).not.toHaveProperty("outputWithheld");
        const row = listAccounts(ID).find(r => r.id === first)!;
        expect(JSON.stringify([job, ocx.ledger, await status()])).not.toContain(row.loginOnlyRegistrationId!);
      } finally { swap.mockRestore(); }
    });
  }

  test("restoring a Colab snapshot keeps extensions without reopening old jobs", async () => {
    const job = await ocx.job("run");
    const snapshot = getAccountSet(ID)!;
    const original = snapshot.accounts.find(row => row.id === first)!;
    expect(original.loginOnlyRegistrationId).toBeTruthy();
    expect(job.status).toBe("done");
    await replaceProviderAccountSet(ID, {
      ...snapshot, accounts: snapshot.accounts.map(row => ({ ...row, futureColabMetadata: { version: 2 } })),
    });
    const saved = getAccountSet(ID)!.accounts.find(row => row.id === first)!;
    expect(saved.loginOnlyRegistrationId).toBeTruthy();
    expect(saved.loginOnlyRegistrationId).not.toBe(original.loginOnlyRegistrationId);
    expect(inUse()).toBe(first);
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const disk = JSON.parse(readFileSync(join(ocx.google.home, "auth.json"), "utf8"));
    expect(disk[ID].accounts[0].futureColabMetadata).toEqual({ version: 2 });
    expect(await ocx.call("POST", `/api/colab/jobs/${job.jobId}`, { action: "wait", waitMs: 0 }))
      .toMatchObject({ status: 404, body: { code: "job_not_found" } });
  });

  test("removal in another proxy fences cached transfers, including after the same account is added back", async () => {
    const id = await ocx.ready();
    const proxy = ocx.service;
    const root = `/api/colab/runtimes/${id}/files`;
    const stock = colab.runtimes.get(id)!.files;
    stock.set("/content/read", Buffer.from("abcdef"));
    const read = (offset: number, continuation?: string | null) =>
      ocx.raw("GET", `${root}?path=read&offset=${offset}&length=2`, { continuation });
    const upload = (part: number, continuation?: string | null) => ocx.raw("PUT",
      `${root}?path=write&upload=one&part=${part}&last=${part === 1 ? 0 : 1}`, { bytes: Buffer.from("x"), continuation });
    const next = (r: Response) => r.headers.get("x-ocx-colab-next");
    const downloadTicket = next(await read(0));
    const secondTicket = next(await read(0));
    const uploadTicket = next(await upload(1));
    for (const ticket of [downloadTicket, secondTicket, uploadTicket]) expect(ticket).toBeTruthy();
    const sent = colab.fileRequests.length;
    ocx.restart({ ownerGone: () => false });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await remove(first)).toMatchObject({ status: 200, body: { cleanupIncomplete: true } });
    expect(colab.runtimes.has(id)).toBe(true);
    expect(ocx.ledger.runtimes).toMatchObject([{ id, confirmed: true, stopWanted: true }]);
    setColabServiceForTests(proxy);
    try {
      // Automatic promotion pauses new work. After explicit resumption the
      // previous registration must still reject its outstanding receipts.
      expect((await read(2, downloadTicket)).status).toBe(403);
      expect((await ocx.call("PUT", "/api/colab/settings", { agentAccess: true })).status).toBe(200);
      expect((await read(2, downloadTicket)).status).toBe(404);
      expect((await upload(2, uploadTicket)).status).toBe(404);
      await ocx.google.signInAs("one");
      expect((await use(first)).status).toBe(200);
      expect((await read(2, secondTicket)).status).toBe(404);
      expect((await read(0)).status).toBe(404);
      expect(colab.fileRequests).toHaveLength(sent);
      expect(stock.has("/content/write")).toBe(false);
      // Reauthentication may already have retried the refused DELETE. Respect the cleanup backoff.
      expect(colab.runtimes.has(id)).toBe(true);
      colab.onRest = undefined;
      await colab.clock.advance(MINUTE);
      expect(colab.runtimes.has(id)).toBe(false);
      expect(ocx.ledger.runtimes).toEqual([]);
    } finally { setColabServiceForTests(ocx.service); }
  });

  test("a file response in flight is withheld when the registration disappears", async () => {
    const id = await ocx.ready();
    const response = ocx.service.runtimes.transfer(id, { client: null, kind: "download" }, async () => {
      expect(await removeAccount(ID, first)).toBe(true);
      return Buffer.from("withheld");
    });
    await expect(response).rejects.toMatchObject({ code: "runtime_not_found" });
  });

  test("adding the same identity back cannot recover a released runtime's cached output", async () => {
    colab.python = () => ({ stdout: "private output\n" });
    const { jobId } = await ocx.job("run", { session: "private-session", releaseAfter: true });
    expect(colab.runtimes.size).toBe(0);
    await use(second);
    const read = (action = "wait") => ocx.call("POST", `/api/colab/jobs/${jobId}`, { action, waitMs: 0 });
    expect(await read()).toMatchObject({ status: 200, body: { stdout: "private output\n" } });
    expect((await guarded(first)).status).toBe(200);
    expect(await read()).toMatchObject({ status: 404, body: { code: "job_not_found" } });
    await ocx.google.signInAs("one");
    expect((await use(first)).status).toBe(200);
    expect(inUse()).toBe(first);
    expect((await status()).jobs).toEqual([]);
    expect(ocx.service.jobs.views(null)).toEqual([]);
    for (const action of ["wait", "cancel"]) {
      expect(await read(action)).toMatchObject({ status: 404, body: { code: "job_not_found" } });
    }
    expect(await ocx.job("run")).toMatchObject({ status: "done", stdout: "private output\n" });
  });

  test("a wait interrupted by logout keeps only the local stop receipt", async () => {
    await remove(second);
    colab.python = (_code, _variables, { print }) => {
      print("private output\n");
      return new Promise(() => {});
    };
    const { jobId } = await ocx.job("run", { session: "private-session" });
    const pending = ocx.follow(jobId, { waitMs: MINUTE });
    await settle();
    expect((await ocx.call("POST", `/api/oauth/logout?provider=${ID}`)).status).toBe(200);
    const receipt = {
      jobId, kind: "run", status: "failed", outputWithheld: true, runtime: null, client: null, elapsedMs: expect.any(Number),
      failure: { code: "not_signed_in", message: expect.stringContaining("sign-in ended") },
    };
    expect(await pending).toEqual(receipt);
    expect(await ocx.follow(jobId)).toEqual(receipt);
    expect((await status()).jobs).toEqual([]);
  });

  test("a replacement in the shared account store during a wait withholds even a successful result", async () => {
    let finish = () => {};
    colab.python = () => new Promise(resolve => { finish = () => resolve({ stdout: "private output\n" }); });
    const { jobId } = await ocx.job("run", { session: "private-session" });
    const pending = ocx.follow(jobId, { waitMs: MINUTE });
    await settle();
    // A change outside this proxy does not fire its local runtime's sign-out signal.
    expect(await removeAccount(ID, first)).toBe(true);
    await ocx.google.signInAs("one");
    expect((await use(first)).status).toBe(200);
    finish();
    expect(await pending).toEqual({
      jobId, kind: "run", status: "done", outputWithheld: true, runtime: null, client: null, elapsedMs: expect.any(Number),
    });
    expect(ocx.service.jobs.get(jobId).outcome?.stdout).toBe("private output\n");
    expect(ocx.service.jobs.views(first)).toEqual([]);
    const visible = ocx.service.runtimes.views(first);
    expect(visible).toHaveLength(1); // Keep the information needed to release a billable runtime.
    expect(visible[0]).toMatchObject({ sessions: [], runningJobs: 0 });
    expect(await ocx.follow(jobId)).toMatchObject({ code: "job_not_found" });
  });

  for (const change of ["switch", "remove"]) {
    test(`a ${change} during a status request hides the previous job list`, async () => {
      await ocx.job("run", { session: "private-session", releaseAfter: true });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const answer = ocx.google.intercept!;
      ocx.google.intercept = async (url, init) => {
        const response = await answer(url, init);
        if (String(url).includes("runtimespecs")) { entered.resolve(); await release.promise; }
        return response;
      };
      const pending = status();
      try {
        await entered.promise;
        expect((await use(second)).status).toBe(200);
        if (change === "remove") expect((await guarded(first)).status).toBe(200);
      } finally { release.resolve(); }
      expect((await pending).jobs).toEqual([]);
    });
  }

  test("a switch that won the race leaves the selected account's work untouched", async () => {
    await use(second);
    const id = await ocx.ready();
    expect(await guarded(second)).toMatchObject({ status: 409, body: { code: "agent_consent_required" } });
    expect(inUse()).toBe(second);
    expect(colab.runtimes.has(id)).toBe(true);
    expect(ocx.google.calls.filter(call => call.method === "DELETE")).toEqual([]);
    expect(await ocx.job("run", { runtime: id })).toMatchObject({ status: "done" });
  });

  for (const mode of ["guarded", "logout"] as const) {
    test(`a fresh sign-in during ${mode} cleanup survives the pending removal`, async () => {
      await ocx.ready();
      if (mode === "guarded") await use(second);
      const selected = inUse();
      const current = () => getAccountSet(ID)!.accounts.find(row => row.id === first);
      const old = current()!.loginId;
      const release = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const answer = ocx.google.intercept!;
      ocx.google.intercept = async (url, init) => {
        if (init.method === "DELETE") { entered.resolve(); await release.promise; }
        return answer(url, init);
      };
      const pending = mode === "guarded" ? guarded(first) : ocx.call("POST", `/api/oauth/logout?provider=${ID}`);
      let fresh: string | undefined;
      try {
        await entered.promise;
        // Exercise the reauthentication commit independently of the browser's own runtime cleanup.
        const prior = current()!;
        expect(await saveAccountCredential(ID, first, { ...prior.credential }, { rotateLoginId: true })).toBe(true);
        fresh = current()!.loginId;
        expect(fresh).toBeDefined();
        expect(fresh).not.toBe(old);
      } finally { release.resolve(); }
      const result = await pending;
      expect(result).toMatchObject({ status: 409, body: { code: "login_changed", cleanup: { stopped: 1, unconfirmed: 0, ledgerComplete: true } } });
      expect(JSON.stringify(result.body)).not.toContain(fresh!);
      expect(current()?.loginId).toBe(fresh);
      expect(inUse()).toBe(selected);
      expect((await use(first)).status).toBe(200);
      expect(await ocx.job("run")).toMatchObject({ status: "done" });
    });
  }

  test("an accepted removal blocks a later selection but permits cleanup and token refresh", async () => {
    const id = await ocx.ready();
    await use(second);
    await expire(first);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") { entered.resolve(); await release.promise; }
      return answer(url, init);
    };
    const removing = guarded(first);
    try {
      await entered.promise;
      expect(await use(first)).toMatchObject({ status: 503, body: { error: { code: "oauth_mutation_busy" } } });
      expect(inUse()).toBe(second);
      expect((await guarded(first)).status).toBe(503);
      // Guarded removal reserves this provider across all proxies until the cleanup commits.
      await expect(ocx.service.runtimes.start({}, 30)).rejects.toMatchObject({ code: "settings_busy" });
    } finally { release.resolve(); }
    expect((await removing).status).toBe(200);
    expect(colab.runtimes.has(id)).toBe(false);
    expect(listAccounts(ID).map(a => a.id)).toEqual([second]);
    await ocx.google.signInAs("one");
    const added = listAccounts(ID).find(a => a.id !== second)!;
    expect((await use(added.id)).status).toBe(200);
  });

  for (const guardedFirst of [true, false]) {
    test(`conflicting removals fail before cleanup even when ${guardedFirst ? "guarded removal" : "explicit logout"} goes first`, async () => {
      const one = await ocx.ready();
      await use(second);
      const two = await ocx.ready();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const answer = ocx.google.intercept!;
      let deletes = 0;
      ocx.google.intercept = async (url, init) => {
        if (init.method === "DELETE" && ++deletes === 1) {
          entered.resolve();
          await release.promise;
        }
        return answer(url, init);
      };
      const logout = () => ocx.call("POST", `/api/oauth/logout?provider=${ID}`);
      const firstRequest = guardedFirst ? guarded(first) : logout();
      try {
        await entered.promise;
        const conflict = guardedFirst ? logout() : guarded(first);
        expect(await conflict).toMatchObject({ status: 503, body: { error: { code: "oauth_mutation_busy" } } });
        expect((await remove(guardedFirst ? second : first)).status).toBe(503);
        expect(deletes).toBe(1);
        expect(inUse()).toBe(second);
      } finally { release.resolve(); }
      expect((await firstRequest).status).toBe(200);
      expect([...colab.runtimes.keys()]).toEqual([guardedFirst ? two : one]);
      expect(inUse()).toBe(guardedFirst ? second : first);
      expect((await logout()).status).toBe(200);
      expect(colab.runtimes.size).toBe(0);
    });
  }

  test("removal of a saved account reports incomplete cleanup separately from credential deletion", async () => {
    const id = await ocx.ready();
    await use(second);
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await remove(first)).toMatchObject({
      status: 200, body: { ok: true, cleanupIncomplete: true, warning: expect.stringContaining(id) },
    });
    expect(listAccounts(ID).map(account => account.id)).toEqual([second]);
    expect(inUse()).toBe(second);
    expect(colab.runtimes.has(id)).toBe(true);
    ocx.restart();
    ocx.google.calls.length = 0;
    const current = await status();
    expect(current).toMatchObject({ cleanupIncomplete: true, runtimes: [], savedAccountRuntimes: [] });
    expect(JSON.stringify(current)).not.toContain(id);
    expect(ocx.google.calls.some(call => call.url.includes(id))).toBe(false);
    // Restoring a credential makes cleanup retryable, not complete.
    await ocx.google.signInAs("one");
    expect(inUse()).toBe(second);
    await ocx.service.runtimes.lookOnce();
    expect(colab.runtimes.has(id)).toBe(true);
    expect(await status()).toMatchObject({ cleanupIncomplete: true, savedAccountRuntimes: [{ id }] });
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
    expect(colab.runtimes.has(id)).toBe(false);
  });

  test("gives back only its runtimes, with its own token, and leaves the account in use", async () => {
    const one = await ocx.ready();
    await use(second);
    const two = await ocx.ready();
    askedAs();
    expect((await remove(first)).status).toBe(200);
    expect(ocx.google.calls.filter(call => call.method === "DELETE").map(call => [call.authorization, call.url.endsWith(one)])).toEqual([["Bearer FAKE-ACCESS-one-MARKER", true]]);
    expect([...colab.runtimes.keys()]).toEqual([two]);
    expect(await status()).not.toHaveProperty("cleanupIncomplete");
    expect(listAccounts(ID).map(account => account.id)).toEqual([second]);
    expect(inUse()).toBe(second);
    expect((await remove(first)).status).toBe(404);
  });

  test("a dashboard selection never reveals the previous account ID", async () => {
    const response = await ocx.call("PUT", "/api/oauth/accounts/active", { provider: ID, accountId: second });
    expect(response.status).toBe(200);
    expect(response.body).not.toHaveProperty("previousActiveAccountId");
    expect(inUse()).toBe(second);
  });

  test("guarded logout and ambiguous logout leave the active account and its runtimes alone", async () => {
    const id = await ocx.ready();
    const path = `/api/oauth/logout?providerWithoutSwitch=${ID}`;
    expect(await ocx.call("POST", path)).toMatchObject({ status: 409, body: { code: "agent_consent_required" } });
    expect((await ocx.call("POST", path + "&provider=" + ID)).status).toBe(400);
    expect((await ocx.call("POST", "/api/oauth/logout?providerWithoutSwitch=anthropic")).status).toBe(400);
    expect(colab.runtimes.has(id)).toBe(true);
    expect(inUse()).toBe(first);
    await remove(second);
    for (const target of [path, `/api/oauth/logout?provider=${ID}`]) {
      const denied = await ocx.raw("POST", target, { principal: "admin-token" });
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({ code: "agent_consent_required" });
      expect(colab.runtimes.has(id)).toBe(true);
      expect(inUse()).toBe(first);
    }
    expect((await ocx.raw("POST", path, { principal: "gui-session" })).status).toBe(200);
    expect(colab.runtimes.size).toBe(0);
  });

  test.each(["missing", "damaged"])("recover %s settings by removing inactive accounts first", async problem => {
    const path = state.getColabStatePath();
    if (problem === "missing") unlinkSync(path);
    else writeFileSync(path, "{");
    await expect(signOutOfOAuthAccount(ID)).rejects.toMatchObject({
      code: "settings_" + problem, message: expect.stringContaining("inactive"),
    });
    expect(inUse()).toBe(first);
    expect(listAccounts(ID)).toHaveLength(2);
    expect((await remove(second)).status).toBe(200);
    expect(inUse()).toBe(first);
    expect((await ocx.call("POST", `/api/oauth/logout?provider=${ID}`)).status).toBe(200);
    expect(listAccounts(ID)).toEqual([]);
    if (problem === "damaged") expect(readFileSync(path, "utf8")).toBe("{");
  });

  test("an automatic successor cannot be published if the pause fails", async () => {
    const pause = spyOn(state, "pauseForColabPromotion").mockImplementationOnce(() => {
      throw new state.ColabSettingsError("settings_not_saved");
    });
    try {
      await expect(signOutOfOAuthAccount(ID)).rejects.toMatchObject({ code: "settings_not_saved" });
      expect(inUse()).toBe(first);
      expect(listAccounts(ID).map(row => row.id)).toEqual([first, second]);
    } finally { pause.mockRestore(); }
    expect((await signOutOfOAuthAccount(ID)).outcome).toBe("removed");
    expect(inUse()).toBe(second);
    expect(state.readColabState().agentAccess).toBe(false);
  });

  test("signing out of the one in use names the saved one that takes over", async () => {
    const one = await ocx.ready();
    await setAccountAlias(ID, second, "lab");
    expect(await ocx.call("POST", `/api/oauth/logout?provider=${ID}`)).toEqual({ status: 200, body: { success: true, accountInUse: "lab" } });
    expect(colab.runtimes.has(one)).toBe(false);
    expect(inUse()).toBe(second);
    expect((await status()).agentAccess).toBe(false);
    expect((await ocx.call("POST", "/api/colab/runtimes", { waitMs: 0 })).status).toBe(403);
    expect((await ocx.call("PUT", "/api/colab/settings", { agentAccess: true })).status).toBe(200);
    expect((await status()).agentAccess).toBe(true);
    expect(await ocx.call("POST", `/api/oauth/logout?provider=${ID}`)).toEqual({ status: 200, body: { success: true } });
    expect(getCredential(ID)).toBeNull();
  });

  test("a switch while its runtimes are given back does not change which account goes", async () => {
    await ocx.ready();
    let deleted = () => {};
    const waiting = new Promise<undefined>(resolve => { deleted = () => resolve(undefined); });
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") await waiting;
      return answer(url, init);
    };
    const signedOut = ocx.call("POST", `/api/oauth/logout?provider=${ID}`);
    await settle();
    await use(second);
    deleted();
    expect((await signedOut).status).toBe(200);
    expect(listAccounts(ID).map(account => account.id)).toEqual([second]);
    expect((await status()).agentAccess).toBe(true);
  });
});

describe("what an agent can see", () => {
  test("no answer mentions that other accounts are saved", async () => {
    await setAccountAlias(ID, second, "spare-alias");
    const read = async () => {
      const response = await ocx.raw("GET", "/api/colab");
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const answers = [
      await read(),
      await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", waitMs: 0 }),
      await ocx.call("POST", "/api/colab/runtimes", { accelerator: "A100" }),
      await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1", runtime: "ocx-000000000000" }),
    ];
    await settle();
    await expire(first);
    ocx.google.token = revoked;
    answers.push(await read(), await ocx.call("POST", "/api/colab/runtimes", {}));
    const text = JSON.stringify(answers);
    for (const hidden of ["two", "spare-alias", first, second]) expect(text).not.toContain(hidden);
    expect(text).not.toMatch(/another (?:Google )?account|other accounts?|saved account|colab use|switch/i);
  });

  test("only operators get the saved Colab roster through shared OAuth reads", async () => {
    await setAccountAlias(ID, second, "second-login");
    for (const route of ["accounts", "status"]) {
      const path = `/api/oauth/${route}?provider=${ID}`;
      const user = await ocx.raw("GET", path, { principal: "gui-session" });
      const normal = await user.json() as { accounts: unknown[]; activeAccountId: string };
      expect(normal.accounts).toHaveLength(2);
      expect(normal.activeAccountId).toBe(first);
      for (const extra of ["", "&quota=1&refresh=1"]) {
        const reply = await ocx.raw("GET", path + extra);
        const body = await reply.json() as Record<string, unknown>;
        if (route === "accounts") expect(reply.status).toBe(403);
        else expect(body.loggedIn).toBe(true);
        for (const key of ["accounts", "activeAccountId", "email", "plan", "alias"]) expect(body).not.toHaveProperty(key);
        for (const item of [first, second, "second-login"]) expect(JSON.stringify(body)).not.toContain(item);
      }
    }
  });

  test("status polling leaves file grants valid even when the displayed plan changes", async () => {
    const revision = colabPolicyRevision();
    expect(revision).toBeString();
    const answer = ocx.google.intercept!;
    for (const tier of ["PRO", "PRO", "PRO_PLUS"]) {
      ocx.google.intercept = async (url, init) => url.pathname.endsWith("/subscription")
        ? Response.json({ tier: "SUBSCRIPTION_TIER_" + tier }) : answer(url, init);
      await status();
      expect(colabPolicyRevision()).toBe(revision);
      expect(getLoginStatus(ID).accounts?.find(row => row.id === first)?.plan).toBe(tier.toLowerCase());
    }
    await use(second);
    expect(colabPolicyRevision()).not.toBe(revision);
  });

  test("token status lists only active work without operator identities or paused data", async () => {
    const owned = await ocx.ready();
    await use(second);
    await setAccountAlias(ID, first, "private-alias");
    const active = await ocx.ready();
    const operator = await status();
    expect(operator.savedAccountRuntimes.some(row => row.id === owned)).toBe(true);
    const limited = await (await ocx.raw("GET", "/api/colab")).json() as ColabStatus;
    expect(limited.signIn.email).toBeNull();
    expect(limited.client.projectNumber).toBeNull();
    expect(limited).not.toHaveProperty("savedAccountRuntimes");
    expect(limited).not.toHaveProperty("cleanupIncomplete");
    expect(limited.runtimes.map(row => row.id)).toEqual([active]);
    for (const hidden of [owned, "private-alias", "@example.com", "123456789012"]) expect(JSON.stringify(limited)).not.toContain(hidden);
    await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
    const calls = ocx.google.calls.length;
    expect(await (await ocx.raw("GET", "/api/colab")).json()).toEqual({ agentAccess: false });
    expect(ocx.google.calls).toHaveLength(calls);
    expect((await status()).savedAccountRuntimes).toHaveLength(1);
  });

  test.each(["switch", "pause"])("token status rechecks a concurrent %s before returning work", async mode => {
    const id = await ocx.ready();
    const answer = ocx.google.intercept!;
    let once = false;
    ocx.google.intercept = async (url, init) => {
      if (!once && url.pathname.endsWith("/subscription")) {
        once = true;
        if (mode === "switch") await use(second);
        else await ocx.call("PUT", "/api/colab/settings", { agentAccess: false });
      }
      return answer(url, init);
    };
    const reply = await ocx.raw("GET", "/api/colab");
    expect(once).toBe(true);
    expect(await reply.text()).not.toContain(id);
    expect(reply.status).toBe(mode === "switch" ? 409 : 200);
  });

  test.each(["newer", "unchanged", "replaced"])("a late Colab plan respects the latest observation (%s)", async mode => {
    if (mode === "unchanged") await status();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    let calls = 0;
    ocx.google.intercept = async (url, init) => {
      if (!url.pathname.endsWith("/subscription")) return answer(url, init);
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
        return Response.json({ tier: "SUBSCRIPTION_TIER_FREE" });
      }
      return Response.json({ tier: mode === "unchanged" ? "SUBSCRIPTION_TIER_PRO" : "SUBSCRIPTION_TIER_PRO_PLUS" });
    };
    const early = status();
    try {
      await Promise.race([entered.promise, early.then(() => { throw new Error("no observation"); })]);
      if (mode === "replaced") {
        const row = listAccounts(ID).find(row => row.id === first)!;
        await saveAccountCredential(ID, first, { ...row.credential, plan: "pro" }, { rotateLoginId: true });
      } else {
        expect((await status()).plan).toBe(mode === "unchanged" ? "pro" : "pro_plus");
      }
    } finally { release.resolve(); }
    await early;
    expect(getLoginStatus(ID).accounts?.find(row => row.id === first)?.plan).toBe(mode === "newer" ? "pro_plus" : "pro");
  });

  test("the plan is kept for the user's list", async () => {
    await status();
    const list = await ocx.call<{ accounts: { id: string; plan: string | null }[] }>("GET", `/api/oauth/accounts?provider=${ID}`);
    expect(list.body.accounts.map(({ id, plan }) => [id, plan])).toEqual([[first, "pro"], [second, null]]);
  });
});
