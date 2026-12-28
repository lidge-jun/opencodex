/** Several saved Google accounts: only the user switches, and a runtime stays with the account that started it. */
import { mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createLocalFile } from "../../src/colab/local-files";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getLoginStatus, signOutOfOAuthAccount } from "../../src/oauth";
import * as state from "../../src/colab/state";
import { colabPolicyRevision } from "../../src/colab/file-policy";
import { setColabServiceForTests } from "../../src/colab/service";
import { statusFields } from "../../src/colab/mcp-results";
import { prepareFilePublication } from "../../src/colab/mcp-proxy";
import type { ColabStatus } from "../../src/colab/status";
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

describe("a runtime of an account that is not in use", () => {
  test("lets its job finish and be read, with its own token", async () => {
    let finish = () => {};
    colab.python = code => new Promise(resolve => { finish = () => resolve({ stdout: `ran ${code}\n` }); });
    const job = await ocx.job("run", { code: "long()" });
    await use(second);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress" });
    // It is not shown any more, because the status is about the account in use.
    expect((await status()).jobs).toEqual([]);
    askedAs();
    // Its connection is renewed with the token of its own account.
    colab.runtimes.get(job.runtime!.id)!.token = "FAKE-PROXY-replaced-MARKER";
    colab.kernel.drop();
    finish();
    await colab.clock.advance(5_000);
    expect(askedAs()).toEqual(["one"]);
    expect(await ocx.follow(job.jobId)).toMatchObject({ status: "done", stdout: "ran long()\n" });
    // Its runtime goes back with the same account later on.
    await colab.clock.advance(31 * MINUTE);
    expect(askedAs()).toEqual(["one"]);
    expect(colab.runtimes.size).toBe(0);
  });

  test("is shown to the user apart from the others, and not to agents", async () => {
    await setAccountAlias(ID, first, "home-alias");
    const one = await ocx.ready({ accelerator: "T4" });
    expect(await status()).toMatchObject({ runtimes: [{ id: one }], savedAccountRuntimes: [] });
    await use(second);
    const shown = await status();
    expect(shown).toMatchObject({ runtimes: [], savedAccountRuntimes: [{ id: one, accelerator: "T4", state: "ready", account: "home-alias" }] });
    const agent = JSON.stringify(statusFields(shown, [], ""));
    expect(agent).toContain('"available":true');
    for (const hidden of [one, "home-alias"]) expect(agent).not.toContain(hidden);
    // Without an alias it is the masked address.
    await setAccountAlias(ID, first, undefined);
    expect((await status()).savedAccountRuntimes).toEqual([expect.objectContaining({ id: one, account: expect.stringMatching(/^p\*+e@example\.com$/) })]);
  });

  for (const agentAccess of [true, false]) {
    test(`only the selected account can cancel its job with agent access ${agentAccess ? "on" : "off"}`, async () => {
      colab.python = (_code, _variables, { print }) => {
        print("before cancel\n");
        return new Promise(() => {});
      };
      const job = await ocx.job("run", { session: "original" });
      const id = job.runtime!.id;
      const cancel = () => ocx.call("POST", `/api/colab/jobs/${job.jobId}`, { action: "cancel", waitMs: 1_000 });
      const interrupts = () => colab.fileRequests.filter(request => request.url.endsWith("/interrupt")).length;
      await use(second);
      expect(inUse()).toBe(second);
      if (!agentAccess) expect((await ocx.call("PUT", "/api/colab/settings", { agentAccess })).status).toBe(200);
      expect(await cancel()).toMatchObject({ status: 404, body: { code: "job_not_found" } });
      await settle();
      expect(interrupts()).toBe(0);
      expect(colab.kernel.state).toBe("busy");
      expect(colab.started).toHaveLength(1);
      expect([...colab.runtimes.keys()]).toEqual([id]);
      expect(ocx.service.jobs.get(job.jobId).cancelled.signal.aborted).toBe(false);
      if (agentAccess) expect(await ocx.follow(job.jobId)).toMatchObject({ status: "in_progress", session: "original", runtime: { id } });

      await use(first);
      expect(inUse()).toBe(first);
      const answer = await cancel();
      expect(answer).toMatchObject({ status: 200, body: { status: "cancelled" } });
      expect(interrupts()).toBe(1);
      if (!agentAccess) {
        expect(answer.body).toMatchObject({ outputWithheld: true, runtime: null });
        expect(answer.body).not.toHaveProperty("stdout");
        await ocx.call("PUT", "/api/colab/settings", { agentAccess: true });
      }
      const ended = await ocx.follow(job.jobId);
      expect(ended).not.toHaveProperty("failure");
      expect(ended).toMatchObject({ status: "cancelled", stdout: "before cancel\n", session: "original", runtime: { id } });
      expect(colab.started).toHaveLength(1);
    });
  }

  test("a finished job cannot be listed, read or cancelled while signed out", async () => {
    const { jobId } = await ocx.job("run");
    expect((await remove(second)).status).toBe(200);
    expect((await ocx.call("POST", `/api/oauth/logout?provider=${ID}`)).status).toBe(200);
    expect(getCredential(ID)).toBeNull();
    expect(ocx.service.jobs.get(jobId).outcome?.status).toBe("done");
    expect((await status()).jobs).toEqual([]);
    expect(ocx.service.jobs.views(null)).toEqual([]);
    for (const action of ["wait", "cancel"]) {
      expect(await ocx.call("POST", `/api/colab/jobs/${jobId}`, { action }))
        .toMatchObject({ status: 404, body: { code: "job_not_found" } });
    }
  });

  test("an upload across a switch requires the next part from the admitted transfer", async () => {
    const id = await ocx.ready();
    const put = (path: string, part: number, last: boolean, continuation?: string | null, upload = "one", client = "client-a") =>
      ocx.raw("PUT", `/api/colab/runtimes/${id}/files?${new URLSearchParams({ path, part: String(part), last: last ? "1" : "0", upload, client })}`,
        { bytes: Buffer.from(`part ${part}. `), continuation });
    const start = await put("/content/a.txt", 1, false);
    expect(start.status).toBe(200);
    const ticket = start.headers.get("x-ocx-colab-next");
    await ocx.google.signInAs("one"); // Renewing the saved row keeps the begun transfer valid.
    await use(second);
    const sent = colab.fileRequests.length;
    expect((await put("b.txt", 1, true)).status).toBe(404);
    expect((await put("a.txt", 2, true)).status).toBe(404);
    expect((await put("b.txt", 2, true, ticket)).status).toBe(404);
    expect((await put("a.txt", 2, true, ticket, "two")).status).toBe(404);
    expect((await put("a.txt", 2, true, ticket, "one", "client-b")).status).toBe(404);
    expect((await put("a.txt", 3, true, ticket)).status).toBe(404);
    expect(colab.fileRequests).toHaveLength(sent);
    expect(ticket).toBeTruthy();
    const last = await put("a.txt", 2, true, ticket);
    expect(last.status).toBe(200);
    expect(last.headers.has("x-ocx-colab-next")).toBe(false);
    expect((await put("a.txt", 2, true, ticket)).status).toBe(404);
    expect(colab.runtimes.get(id)!.files.get("/content/a.txt")!.toString()).toBe("part 1. part 2. ");
  });

  test("a publication receipt follows the originating registration across selection but not removal", async () => {
    const id = await ocx.ready();
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("ok"));
    const get = async () => {
      const response = await ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=4&client=a&verification=defer`);
      expect(await response.text()).toBe("ok");
      return response.headers.get("x-ocx-colab-publish");
    };
    const check = (publication: string | null, client = "a") =>
      ocx.raw("GET", `/api/colab?accessOnly=1&publish=1&client=${client}`, { publication });
    const ticket = await get();
    expect(ticket).toBeTruthy();
    expect(ticket).not.toContain(first);
    expect((await check(ticket, "different")).status).toBe(404);
    const expires = await get();
    await colab.clock.advance(16 * MINUTE);
    expect((await check(expires)).status).toBe(404);
    const live = await get();
    expect((await use(second)).status).toBe(200);
    const afterSwitch = await check(live);
    expect(afterSwitch.status).toBe(200);
    expect(await afterSwitch.json()).toMatchObject({ agentAccess: true, revision: expect.any(String) });
    expect((await check(live)).status).toBe(200); // a local rename can need another attempt
    expect((await remove(first)).status).toBe(200);
    expect((await check(live)).status).toBe(404);
    await ocx.google.signInAs("one");
    expect(inUse()).toBe(second);
    expect((await check(live)).status).toBe(404);
  });

  test.each([false, true])("status after a download grant preserves a single publication (account switch %s)", async switchAccount => {
    const id = await ocx.ready();
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("ok"));
    const file = await ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=4&client=a&verification=defer`);
    const receipt = file.headers.get("x-ocx-colab-publish")!;
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(receipt).toBeTruthy();
    let checks = 0;
    const abort = new AbortController();
    const authorize = await prepareFilePublication(async (path, req) => {
      expect(req.publication).toBe(receipt);
      const answer = await ocx.raw("GET", path, { publication: req.publication });
      if (++checks === 1 && switchAccount) expect((await use(second)).status).toBe(200);
      // The first observation can change the tier. Later reads must not consume the retry either.
      await status();
      await status();
      return answer;
    }, abort.signal, { client: "a", receipt });
    const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-publish-")));
    try {
      const target = await createLocalFile("out.txt", "a", false, { folders: [folder], openCodexHome: ocx.google.home });
      try {
        await target.write(bytes);
        await target.commit(abort.signal, authorize);
      } finally { await target.discard(); }
      expect(readFileSync(target.path, "utf8")).toBe("ok");
      expect(checks).toBe(switchAccount ? 2 : 1);
    } finally { removeTreeWithRetry(folder); }
  });

  test.each(["switch", "remove and add"])("a pending grant after %s rechecks the original receipt", async action => {
    const id = await ocx.ready();
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("ok"));
    const file = await ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=a&offset=0&length=4&client=a&verification=defer`);
    const receipt = file.headers.get("x-ocx-colab-publish")!;
    expect(await file.text()).toBe("ok");
    expect(receipt).toBeTruthy();
    let checks = 0, writes = 0;
    const authorize = await prepareFilePublication(async (path, req) => {
      expect(req.publication).toBe(receipt);
      const answer = await ocx.raw("GET", path, { publication: req.publication });
      if (++checks === 1) {
        expect((await use(second)).status).toBe(200);
        if (action === "remove and add") {
          expect((await remove(first)).status).toBe(200);
          await ocx.google.signInAs("one");
        }
      }
      return answer;
    }, new AbortController().signal, { client: "a", receipt });
    const issue = async () => ++writes;
    expect((await authorize())(issue)).toBe("refresh");
    expect(writes).toBe(0);
    if (action === "switch") expect(await (await authorize())(issue)).toBe(1);
    else await expect(authorize()).rejects.toMatchObject({ code: "access_unverified" });
    expect([checks, writes, inUse()]).toEqual([2, action === "switch" ? 1 : 0, second]);
  });

  test("a range alone grants no cross-account read and a continuation can be spent only once", async () => {
    const id = await ocx.ready();
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("0123456789"));
    const read = (offset: number, continuation?: string | null, path = "a", client = "client-a") =>
      ocx.raw("GET", `/api/colab/runtimes/${id}/files?path=${path}&offset=${offset}&length=4&client=${client}`, { continuation });
    const start = await read(0);
    expect(await start.text()).toBe("0123");
    const ticket = start.headers.get("x-ocx-colab-next");
    await use(second);
    const sent = colab.fileRequests.length;
    expect((await read(4)).status).toBe(404);
    expect((await read(4, ticket, "b")).status).toBe(404);
    expect((await read(4, ticket, "a", "client-b")).status).toBe(404);
    expect((await read(5, ticket)).status).toBe(404);
    expect(colab.fileRequests).toHaveLength(sent);
    const replies = await Promise.all([read(4, ticket), read(4, ticket)]);
    expect(replies.map(response => response.status).sort()).toEqual([200, 404]);
    const next = replies.find(response => response.ok)!;
    expect(await next.text()).toBe("4567");
    const other = next.headers.get("x-ocx-colab-next");
    expect(other).toBeTruthy();
    expect(other).not.toBe(ticket);
    expect((await read(8, ticket)).status).toBe(404);
    const end = await read(8, other);
    expect(await end.text()).toBe("89");
    expect(end.headers.has("x-ocx-colab-next")).toBe(false);
    expect((await read(8, other)).status).toBe(404);
  });

  test("an abandoned download cannot be resumed on another account after expiry", async () => {
    const id = await ocx.ready({ idleMinutes: 60 });
    colab.runtimes.get(id)!.files.set("/content/a", Buffer.from("abcdef"));
    const url = `/api/colab/runtimes/${id}/files?path=a&length=2&offset=`;
    const response = await ocx.raw("GET", url + "0");
    const continuation = response.headers.get("x-ocx-colab-next");
    expect(continuation).toBeTruthy();
    await use(second);
    await colab.clock.advance(16 * MINUTE);
    expect((await ocx.raw("GET", url + "2", { continuation })).status).toBe(404);
    expect(colab.runtimes.has(id)).toBe(true);
  });

  test("is released after its idle time, held to the user's limits and given back at the end", async () => {
    const idle = await ocx.ready({ idleMinutes: 5 });
    await use(second);
    const kept = await ocx.ready({ idleMinutes: 60 });
    askedAs();
    await colab.clock.advance(6 * MINUTE);
    expect([...colab.runtimes.keys()]).toEqual([kept]);
    expect(askedAs()).toEqual(["one"]);

    await use(first);
    await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimeMinutes: 10 } });
    await colab.clock.advance(6 * MINUTE);
    expect(colab.runtimes.size).toBe(0);
    expect(idle).not.toBe(kept);

    await ocx.call("PUT", "/api/colab/settings", { limits: { maxRuntimeMinutes: null } });
    await ocx.ready();
    await use(second);
    await ocx.ready();
    await ocx.service.runtimes.shutdown(Date.now() + 5_000);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
  });

  test("a known ID does not let the agent stop a runtime on an inactive account", async () => {
    const id = await ocx.ready();
    await use(second);
    askedAs();
    expect(await ocx.call("DELETE", `/api/colab/agent/runtimes/${id}`)).toMatchObject({ status: 404, body: { code: "runtime_not_found" } });
    expect(askedAs()).toEqual([]);
    expect(colab.runtimes.has(id)).toBe(true);
    // Selecting the other URL must not confer broader authority.
    expect((await ocx.raw("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(403);
    expect(askedAs()).toEqual([]);
    expect(colab.runtimes.has(id)).toBe(true);
    // The user may still stop their other account's machine explicitly.
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect(colab.runtimes.has(id)).toBe(false);
  });

  for (const during of ["initial token lookup", "renewal after 401"]) {
    test(`agent stop respects a switch during ${during}`, async () => {
      const id = await ocx.ready();
      const initial = during === "initial token lookup";
      if (initial) await expire(first);
      const token = ocx.google.token;
      const answer = ocx.google.intercept!;
      const release = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      ocx.google.token = async form => {
        entered.resolve();
        await release.promise;
        return token(form);
      };
      let sent = 0;
      ocx.google.intercept = async (url, init) => {
        if (init.method === "DELETE" && ++sent === 1 && !initial) return new Response(null, { status: 401 });
        return answer(url, init);
      };
      const stopping = ocx.call("DELETE", `/api/colab/agent/runtimes/${id}`);
      try {
        await entered.promise;
        expect(() => ocx.service.runtimes.find(id)).toThrow();
        expect(await ocx.call("DELETE", `/api/colab/agent/runtimes/${id}`)).toMatchObject({ status: 409, body: { code: "runtime_busy" } });
        expect((await use(second)).status).toBe(200);
      } finally { release.resolve(); }
      expect(await stopping).toMatchObject({ status: 404, body: { code: "runtime_not_found" } });
      expect(sent).toBe(initial ? 0 : 1);
      // A denied stop cannot become an automatic release on the next maintenance pass.
      await colab.clock.advance(MINUTE);
      expect(sent).toBe(initial ? 0 : 1);
      expect(colab.runtimes.has(id)).toBe(true);
      expect((await use(first)).status).toBe(200);
      expect(ocx.service.runtimes.find(id).state).toBe("ready");
    });
  }

  test("agent stop can refresh once when the selected account is unchanged", async () => {
    const id = await ocx.ready();
    let sent = 0;
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE" && ++sent === 1) return new Response(null, { status: 401 });
      return answer(url, init);
    };
    expect((await ocx.call("DELETE", `/api/colab/agent/runtimes/${id}`)).status).toBe(200);
    expect(sent).toBe(2);
    expect(colab.runtimes.has(id)).toBe(false);
  });

  test("is cleaned up by the next start, and can be stopped by name", async () => {
    const id = await ocx.ready();
    const other = await ocx.job("runtimes", { accelerator: "T4" });
    await use(second);
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${other.runtime!.id}`)).status).toBe(200);
    expect([...colab.runtimes.keys()]).toEqual([id]);
    ocx.restart();
    await status();
    await colab.clock.advance(MINUTE);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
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
