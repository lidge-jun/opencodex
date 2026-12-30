import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as store from "../../src/oauth/store";
import * as ledger from "../../src/colab/ledger";
import { readFileSync, rmSync, writeFileSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { type ColabStatus } from "../../src/colab/status";
import { handleLogoutCommand } from "../../src/cli/logout-command";
import { ColabSettingsError, updateColabSettings } from "../../src/colab/state";
import { changeLedger } from "../../src/colab/ledger";
import { colabLedgerPath } from "../../src/lib/colab-ledger-path";
import { getAccountSet, getCredential, saveAccountCredential, listAccounts, setAccountAlias } from "../../src/oauth/store";
import { currentColabAccount } from "../../src/colab/google-api";
import { settle, ColabHarness, MINUTE, type FakeColab } from "../helpers/google-colab-server";
import { googleError, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";
import { tmpdir } from "node:os";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createLocalFile } from "../../src/colab/local-files";
import * as state from "../../src/colab/state";
import { statusFields } from "../../src/colab/mcp-results";
import { prepareFilePublication } from "../../src/colab/mcp-proxy";

const SECOND = 1_000;
let colab: FakeColab;
let ocx: ColabHarness;

beforeEach(async () => { ocx = await ColabHarness.create(); colab = ocx.colab; });
afterEach(async () => { await ocx.dispose(); });

const status = async () => (await ocx.call<ColabStatus>("GET", "/api/colab")).body;
const failedOperation = (error: Record<string, unknown>) => Response.json({ name: "operations/create-1", done: true, error: { message: MARKER, ...error } });
const endless = () => new Promise<never>(() => {});
const deletions = () => colab.requests.filter(request => request.startsWith("DELETE"));
/** Google takes the creation and answers every question about it that it is not finished. */
const neverFinished = (answer: (method: string, path: string) => Response | undefined = () => undefined) => {
  colab.onCreate = () => Response.json({ name: "operations/slow" });
  colab.onRest = (method, path) => path === "operations/slow" ? Response.json({ name: path }) : answer(method, path);
};
const noProxy = { findLiveProxy: async () => null, agentDriven: () => false };

/** Google has created the runtime, but the proxy has not received the acknowledgement. */
async function delayedCreation() {
  const reply = Promise.withResolvers<Response>();
  colab.onCreate = id => { colab.addRuntime(id); return reply.promise; };
  const runtimes = ocx.service.runtimes;
  const pending = await runtimes.start({}, 30);
  await settle();
  expect(colab.runtimes.has(pending.id)).toBe(true);
  return { runtimes, pending, finish: () => reply.resolve(Response.json({ name: "operations/create-1", done: true })) };
}

const ID = "google-colab";
const inUse = () => getAccountSet(ID)!.activeAccountId;
const use = (accountId: string) => ocx.call("PUT", "/api/oauth/accounts/active", { provider: ID, accountId });
const remove = (accountId: string) => ocx.call("DELETE", `/api/oauth/accounts?provider=${ID}&id=${accountId}`);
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

describe("a runtime of an account that is not in use", () => {
  let first: string;
  let second: string;
  beforeEach(async () => {
    await ocx.google.signInAs("two");
    [first, second] = listAccounts(ID).map(account => account.id) as [string, string];
  });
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

describe("the end of the sign-in", () => {
  test("gives every runtime back first, while a job runs and one is starting", async () => {
    colab.python = endless;
    const job = await ocx.job("run");
    colab.onCreate = id => { colab.addRuntime(id); return new Promise(() => {}); };
    const start = await ocx.job("runtimes", { accelerator: "T4" });
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toEqual({ status: 200, body: { success: true } });
    expect(getCredential("google-colab")).toBeNull();
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    for (const { jobId } of [job, start]) expect(await ocx.follow(jobId)).toMatchObject({ status: "failed", failure: { code: "not_signed_in", message: expect.stringContaining("sign-in ended") } });
    expect(await ocx.call("POST", "/api/colab/run", { client: "client-a", code: "1" })).toMatchObject({ status: 409, body: { code: "not_signed_in" } });
  });

  test("names what Google did not confirm, and cleans it up after the same account signs in again", async () => {
    const id = await ocx.ready();
    colab.onRest = method => method === "DELETE" ? new Response(MARKER, { status: 503 }) : undefined;
    const signedOut = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    // Nothing starts while the sign-out is under way.
    await settle();
    expect(await ocx.call("POST", "/api/colab/runtimes", {})).toMatchObject({ status: 409, body: { code: "not_signed_in" } });
    await colab.clock.advance(20 * SECOND);
    expect(await signedOut).toMatchObject({ status: 200, body: { success: true, cleanupIncomplete: true, warning: expect.stringContaining(id) } });
    expect(getCredential("google-colab")).toBeNull();
    expect(await status()).toMatchObject({ signIn: { state: "signed_out" }, cleanupIncomplete: true, runtimes: [{ id, state: "stopping" }] });
    colab.onRest = undefined;
    await ocx.google.signIn();
    await status();
    await colab.clock.advance(20 * SECOND);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(await status()).not.toHaveProperty("cleanupIncomplete");
  });

  test("ocx logout gives back the runtimes of a proxy as well", async () => {
    const id = await ocx.ready();
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await handleLogoutCommand(["google-colab"], noProxy)).toBe(6);
    expect(ocx.logs).toContain(`Logged out of google-colab.\nGoogle did not confirm that ${id} stopped.`);
    colab.onRest = undefined;
    // Signing in to the same account again is the next chance.
    ocx.restart();
    await ocx.google.signIn();
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    await colab.clock.advance(20 * SECOND);
    expect(proxy.runtimes.views()).toEqual([]);
  });

  test("ocx logout lets the running proxy do it", async () => {
    const id = await ocx.ready();
    const requests: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
      // Simulate the authorized user. The CLI account suite exercises the actual bound logout proof.
      return ocx.raw(init.method!, new URL(url).pathname + new URL(url).search, { principal: "gui-session" });
    }) as unknown as typeof fetch;
    const deps = { baseUrl: "http://127.0.0.1:1", fetchImpl, agentDriven: () => false };
    expect(await handleLogoutCommand(["google-colab"], deps)).toBe(6);
    expect(requests).toEqual(["POST /api/oauth/logout"]);
    expect(getCredential("google-colab")).toBeNull();
    expect(ocx.logs).toContain(`Logged out of google-colab.\nGoogle did not confirm that ${id} stopped.`);
    // Without an account there is nothing to ask for.
    expect(await handleLogoutCommand(["google-colab"], deps)).toBe(4);
    expect(requests).toHaveLength(1);
  });

  test("a second proxy cannot admit a runtime while logout releases the first one", async () => {
    await ocx.ready();
    const proxy = ocx.service;
    ocx.restart({ ownerGone: () => false });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") { entered.resolve(); await release.promise; }
      return answer(url, init);
    };
    const logout = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    try {
      await entered.promise;
      await expect(proxy.runtimes.start({}, 30)).rejects.toMatchObject({ code: "settings_busy" });
    } finally {
      release.resolve();
      expect((await logout).status).toBe(200);
    }
    expect(colab.creations).toHaveLength(1);
    expect([colab.runtimes.size, ocx.ledger.runtimes]).toEqual([0, []]);
    expect(getCredential("google-colab")).toBeNull();
  });

  test("a create retry in another proxy stays stopped throughout logout", async () => {
    colab.onCreate = (_id, attempt) => attempt === 1 ? googleError(429, { status: "RESOURCE_EXHAUSTED" }) : undefined;
    const proxy = ocx.service;
    const pending = await proxy.runtimes.start({}, 30);
    await settle();
    expect(colab.creations).toHaveLength(1);
    ocx.restart({ ownerGone: () => false });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method === "DELETE") { entered.resolve(); await release.promise; }
      return answer(url, init);
    };
    const logout = ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    try {
      await entered.promise;
      // The first retry is due after six seconds. The logout deadline is fifteen.
      await colab.clock.advance(9 * SECOND);
      expect(colab.creations).toHaveLength(1);
      await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    } finally {
      release.resolve();
      await colab.clock.advance(20 * SECOND);
      expect((await logout).status).toBe(200);
    }
    expect(ocx.ledger.runtimes).toEqual([]);
  });

  test("a delayed create acknowledgement cannot restore a row another proxy removed at logout", async () => {
    const { runtimes, pending, finish } = await delayedCreation();
    ocx.restart({ ownerGone: () => false });
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toEqual({ status: 200, body: { success: true } });
    expect([getCredential("google-colab"), colab.runtimes.size, ocx.ledger.runtimes]).toEqual([null, 0, []]);
    finish();
    await expect(pending.ready).rejects.toMatchObject({ code: "runtime_not_found" });
    expect(runtimes.view(pending)).toBeNull();
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(deletions()).toHaveLength(1);
  });

  test("a pause during hardware lookup blocks reservation and submission", async () => {
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (String(url).includes("runtimespecs")) updateColabSettings({ agentAccess: false });
      return response;
    };
    try {
      await expect(ocx.service.runtimes.start({}, 30)).rejects.toMatchObject({ code: "agent_access_off" });
      expect([colab.creations, deletions(), ocx.ledger.runtimes]).toEqual([[], [], []]);
    } finally { ocx.google.intercept = answer; }
  });

  test.each(["reserved", "refresh", "uncertain"])("a pause before runtime submission preserves earlier uncertainty (%s)", async stage => {
    const admit = store.withLoginOnlyAdmission;
    const gate = spyOn(store, "withLoginOnlyAdmission").mockImplementationOnce(async (provider, register) => {
      await admit(provider, register);
      if (stage === "reserved") updateColabSettings({ agentAccess: false });
    });
    if (stage === "refresh") {
      colab.onCreate = (_id, attempt) => attempt === 1 ? googleError(401, {}) : undefined;
      ocx.google.token = () => { updateColabSettings({ agentAccess: false }); return Promise.resolve(tokenAnswer("one")); };
    }
    if (stage === "uncertain") colab.onCreate = (id, attempt) => {
      if (attempt !== 1) return;
      colab.addRuntime(id);
      throw new Error("lost acknowledgement");
    };
    try {
      const start = await ocx.service.runtimes.start({}, 30);
      await settle();
      if (stage === "uncertain") {
        updateColabSettings({ agentAccess: false });
        await colab.clock.advance(9 * SECOND);
      }
      await expect(start.ready).rejects.toMatchObject({ code: "agent_access_off" });
      expect(colab.creations).toHaveLength(stage === "reserved" ? 0 : 1);
      expect(deletions()).toHaveLength(stage === "uncertain" ? 1 : 0);
      expect(ocx.ledger.runtimes).toEqual([]);
    } finally { gate.mockRestore(); }
  });

  test("a start waiting for specs cannot use a replacement login after sign-out", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (String(url).includes("runtimespecs")) { entered.resolve(); await release.promise; }
      return response;
    };
    const pending = ocx.service.runtimes.start({}, 30);
    try {
      await entered.promise;
      expect((await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).status).toBe(200);
      await ocx.google.signIn();
    } finally { release.resolve(); }
    await expect(pending).rejects.toMatchObject({ code: "account_changed" });
    expect(colab.creations).toHaveLength(0);
    expect(ocx.ledger.runtimes).toEqual([]);
    expect(await ocx.ready()).toMatch(/^ocx-/);
  });

  test("a late ledger row from a legacy writer during removal is named", async () => {
    const proxy = ocx.service;
    const { runtimes } = ocx.restart();
    let late = "";
    const { value, left } = await runtimes.endAccount(currentColabAccount()!, async () => { late = (await proxy.runtimes.start({}, 30)).id; return "gone"; });
    expect([value, left]).toEqual(["gone", [late]]);
  });

  for (const broken of ["before", "after"]) {
    test(`a ledger unreadable only ${broken} credential removal still counts as incomplete cleanup`, async () => {
      const path = colabLedgerPath();
      if (broken === "before") writeFileSync(path, "{");
      try {
        const result = await ocx.service.runtimes.endAccount(currentColabAccount()!, async () => {
          if (broken === "before") rmSync(path);
          else writeFileSync(path, "{");
          return "removed";
        });
        expect(result).toEqual({ value: "removed", left: [], complete: false });
      } finally {
        if (broken === "after") rmSync(path);
      }
    });
  }

  test("with a damaged ledger gives back what this process knows, and says that there may be more", async () => {
    await ocx.ready();
    writeFileSync(colabLedgerPath(), "{");
    const { status: code, body } = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
    expect([code, colab.runtimes.size]).toEqual([200, 0]);
    expect(body).toEqual({ success: true, removed: true, cleanupIncomplete: true, warning: expect.stringContaining("could not read its list of Colab runtimes") });
    rmSync(colabLedgerPath(ocx.google.home));
    expect(getCredential("google-colab")).toBeNull();
  });

  async function confirmedStopAfterLogin(markerFails: boolean) {
    const id = await ocx.ready();
    const account = getAccountSet("google-colab")!.activeAccountId;
    const credential = getCredential("google-colab")!;
    const path = colabLedgerPath();
    const answer = ocx.google.intercept!;
    let stopped = false;
    const marker = markerFails ? spyOn(ledger, "changeLedger").mockRejectedValueOnce(new ColabSettingsError("ledger_not_saved")) : undefined;
    const failure = spyOn(ledger, "dropLedgerRow").mockRejectedValue(new ColabSettingsError("ledger_not_saved"));
    ocx.google.intercept = async (url, init) => {
      const response = await answer(url, init);
      if (init.method === "DELETE") {
        stopped = !colab.runtimes.has(id);
        await saveAccountCredential("google-colab", account, { ...credential }, { rotateLoginId: true });
      }
      return response;
    };
    try {
      const conflict = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
      expect(stopped).toBe(true);
      expect(deletions()).toHaveLength(1);
      expect(readFileSync(path, "utf8")).toContain(id);
      expect(conflict).toMatchObject({ status: 409, body: {
        code: "login_changed", cleanup: { stopped: 1, unconfirmed: 0, ledgerComplete: false },
      } });
      expect(getCredential("google-colab")).not.toBeNull();
      if (markerFails) expect(ocx.ledger.runtimes[0]).not.toHaveProperty("stopWanted");
      await ocx.service.runtimes.lookOnce();
      expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [] });
    } finally {
      failure.mockRestore();
      marker?.mockRestore();
      ocx.google.intercept = answer;
    }
    await ocx.service.runtimes.lookOnce();
    expect(ocx.ledger.runtimes).toEqual([]);
    expect((await status()).cleanupIncomplete).toBeUndefined();
    await colab.clock.advance(MINUTE + SECOND);
    expect(deletions()).toHaveLength(1);
  }

  test("a confirmed stop with two failed ledger writes is hidden until local cleanup", () => confirmedStopAfterLogin(true));
  test("a confirmed stop survives a failed ledger write during a login conflict", () => confirmedStopAfterLogin(false));

  test("a login conflict reports an unconfirmed stop even if the ledger update failed", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const credential = getCredential("google-colab")!;
    const account = getAccountSet("google-colab")!.activeAccountId;
    const entry = readFileSync(path);
    writeFileSync(path, "{");
    const answer = ocx.google.intercept!;
    ocx.google.intercept = async (url, init) => {
      if (init.method !== "DELETE") return answer(url, init);
      await saveAccountCredential("google-colab", account, { ...credential }, { rotateLoginId: true });
      return new Response(null, { status: 403 });
    };
    try {
      const conflict = await ocx.call("POST", "/api/oauth/logout?provider=google-colab");
      expect(conflict).toMatchObject({ status: 409, body: {
        code: "login_changed", cleanup: { stopped: 0, unconfirmed: 1, ledgerComplete: false },
        error: expect.stringContaining("Manage sessions"),
      } });
      expect(JSON.stringify(conflict)).not.toContain(id);
      expect(getCredential("google-colab")).not.toBeNull();
      expect(colab.runtimes.has(id)).toBe(true);
    } finally {
      writeFileSync(path, entry);
      ocx.google.intercept = answer;
    }
    expect((await status()).cleanupIncomplete).toBe(true);
    ocx.restart();
    expect((await status()).cleanupIncomplete).toBe(true);
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("a surviving unmarked row warns after a failed stop and a fresh registration", async () => {
    const id = await ocx.ready();
    const path = colabLedgerPath();
    const saved = readFileSync(path, "utf8");
    await ocx.google.signInAs("one");
    expect((await status()).cleanupIncomplete).toBeUndefined();
    writeFileSync(path, "{");
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect(await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).toMatchObject({
      status: 200, body: { cleanupIncomplete: true },
    });
    ocx.restart();
    expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [] });
    writeFileSync(path, saved);
    await ocx.google.signInAs("one");
    expect(await status()).toMatchObject({ cleanupIncomplete: true, runtimes: [{ id }] });
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("a legacy ledger cannot confirm the registration of a restored runtime", async () => {
    const id = await ocx.ready();
    await changeLedger(rows => rows.map(({ registrationTag: _tag, ...row }) => row));
    ocx.restart();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect((await status()).cleanupIncomplete).toBe(true);
    colab.onRest = undefined;
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });

  test("retiring an unresolved runtime keeps the warning and an explicit stop target", async () => {
    const id = await ocx.ready();
    colab.onRest = method => method === "DELETE" ? new Response(null, { status: 403 }) : undefined;
    expect((await ocx.call("POST", "/api/oauth/logout?provider=google-colab")).status).toBe(200);
    // Discard the removal response. A new process has only the saved logins and ledger.
    colab.onRest = undefined;
    ocx.restart();
    ocx.google.calls.length = 0;
    expect(await status()).toMatchObject({ signIn: { state: "signed_out" }, cleanupIncomplete: true });
    expect(ocx.google.calls).toHaveLength(0);
    await ocx.google.signInAs("two");
    ocx.google.calls.length = 0;
    const other = await status();
    expect(other).toMatchObject({ cleanupIncomplete: true, runtimes: [], savedAccountRuntimes: [] });
    expect(JSON.stringify(other)).not.toContain(id);
    await colab.clock.advance(10 * MINUTE);
    expect(ocx.google.calls.filter(call => call.url.includes(id))).toEqual([]);
    // Age ends automatic retries. It is not a receipt from Google.
    expect(ocx.ledger.runtimes).toHaveLength(1);
    await colab.clock.advance(8 * 24 * 60 * MINUTE);
    await ocx.ready();
    await colab.clock.advance(MINUTE);
    expect(ocx.ledger.runtimes.map(row => row.id)).not.toContain(id);
    ocx.restart();
    expect((await status()).cleanupIncomplete).toBe(true);
    expect(JSON.stringify(await status())).not.toContain(id);
    expect(ocx.google.calls.filter(call => call.url.includes(id))).toEqual([]);
    await ocx.google.signInAs("one");
    expect(await status()).toMatchObject({ retiredRuntimes: [{ id }] });
    expect(await (await ocx.raw("GET", "/api/colab")).text()).not.toContain(id);
    expect((await ocx.call("DELETE", `/api/colab/runtimes/${id}`)).status).toBe(200);
    expect((await status()).cleanupIncomplete).toBeUndefined();
  });
});
