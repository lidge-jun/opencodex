import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { clearResponseStateForTests, responseContinuationRetainedStoreSnapshot, runPendingResponseStatePersistForTests } from "../../src/responses/state";
import { routingProfileIssues } from "../../src/routing/profile";
import {
  openRequestTaskRecovery, recoverEncryptedAgentTaskWithResult, releaseRequestTaskRecovery, resetAgentTaskRecoveryState,
  restoreCachedEncryptedAgentTasks, type RequestTaskRecovery,
} from "../../src/server/responses/agent-task-recovery";
import { handleResponses } from "../../src/server/responses/core";
import { handleResponsesWithPolicyFallback } from "../../src/server/responses/policy-fallback";
import type { OcxConfig } from "../../src/types";
import {
  codexHeaders, encryptedInput, fakeChatGptJwt, FERNET_TASK, originalFetch, post, recoverySse, routedConfig, SECOND_FERNET_TASK,
} from "../helpers/agent-task-recovery";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

// #10082: a policy route keeps the right to read the request's encrypted task when it moves to the next
// candidate, without handing the ChatGPT login to that candidate.
const TASK = "Read the fixture assignment.";
const ACCOUNT = "acct-caller";
interface Sent { host: string; wire: string; task: "encrypted" | "readable" | "none" }

let previousHome: string | undefined;
let home = "";
let releaseSpend: (() => void) | undefined;
let sent: Sent[] = [];
const realNow = Date.now;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-policy-task-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpend = acquireOwnedSpendHome();
  clearResponseStateForTests();
  resetAgentTaskRecoveryState();
  sent = [];
});
afterEach(async () => {
  Date.now = realNow;
  resetAgentTaskRecoveryState();
  clearResponseStateForTests();
  releaseSpend?.();
  // The first policy fallback of the process opens routing-history.sqlite in this home. Windows cannot
  // remove the home until the drain has closed that database.
  await drainAndRemoveFixtureRoots({ roots: [{ path: home, remove: removeTreeAfterBackgroundWork }], restoreEnvironment: () => {
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
  } });
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

const recovered = () => new Response(recoverySse(TASK), { headers: { "content-type": "text/event-stream" } });
/** Records every outgoing request. `down` hosts answer 503. */
function upstream(down: string[] = [], chatgpt: () => Response | Promise<Response> = recovered) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = [...new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))];
    const body = typeof init?.body === "string" ? init.body : "";
    const host = new URL(url).host;
    sent.push({ host, wire: JSON.stringify([url, headers, body]), task: body.includes(TASK) ? "readable" : body.includes(FERNET_TASK) ? "encrypted" : "none" });
    if (host === "chatgpt.com") return chatgpt();
    if (down.includes(host)) return Response.json({ error: { message: "down" } }, { status: 503 });
    if (host === "claude.invalid") return Response.json({ id: "msg", type: "message", role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
    return Response.json({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
}
const route = () => sent.map(({ host, task }) => [host, task]);

function policy(candidates: string[], extra: Partial<OcxConfig> = {}, recovery: OcxConfig["agentTaskRecovery"] = { enabled: true }): OcxConfig {
  const base = routedConfig(recovery);
  const chat = (name: string) => ({ adapter: "openai-chat" as const, baseUrl: `https://${name}.invalid/v1`, authMode: "key" as const, apiKey: `key-${name}`, models: ["m"] });
  return {
    ...base,
    providers: {
      ...base.providers, one: chat("one"), two: chat("two"), three: chat("three"),
      claude: { adapter: "anthropic", baseUrl: "https://claude.invalid", authMode: "key", apiKey: "key-claude", models: ["claude-opus-5-6"] },
    },
    routingProfiles: { daily: { alias: "daily", candidates: candidates.map(entry => ({ provider: entry.split("/")[0]!, model: entry.split("/")[1]! })) } },
    ...extra,
  } as OcxConfig;
}
const bare = (extra: Record<string, string> = {}) => new Request("http://localhost/v1/responses", { method: "POST", headers: { originator: "codex_cli_rs", ...extra } });
const owned = (headers: HeadersInit = codexHeaders(ACCOUNT)) => new Request("http://localhost/v1/responses", { method: "POST", headers });
const chatgptSends = () => sent.filter(entry => entry.host === "chatgpt.com").length;

describe("encrypted agent task across policy candidates", () => {
  test("the next candidate gets the readable task, and the login reaches only chatgpt.com", async () => {
    upstream(["one.invalid", "two.invalid"]);
    const headers = codexHeaders(ACCOUNT);
    const token = headers.get("authorization")!.slice("Bearer ".length);
    const response = await post(policy(["one/m", "two/m", "three/m"]), "policy/daily", encryptedInput(), headers);
    expect(response.status).toBe(200);
    expect(route()).toEqual([["chatgpt.com", "encrypted"], ["one.invalid", "readable"], ["two.invalid", "readable"], ["three.invalid", "readable"]]);
    for (const secret of [token, ACCOUNT]) {
      expect(sent.filter(entry => entry.wire.includes(secret)).map(entry => entry.host)).toEqual(["chatgpt.com"]);
    }
  });

  test("the request handed to the next candidate has no login, and the handle is its only way to the task", async () => {
    upstream(["one.invalid"]);
    const seen: [string | null, string | null, number][] = [];
    await handleResponsesWithPolicyFallback(new Request("http://localhost/v1/responses", {
      method: "POST", headers: codexHeaders(ACCOUNT), body: JSON.stringify({ model: "policy/daily", input: encryptedInput(), stream: false }),
    }), policy(["one/m", "two/m"]), { model: "", provider: "" }, {}, {
      runCore: async (req, config, log, options) => {
        seen.push([req.headers.get("authorization"), req.headers.get("chatgpt-account-id"), JSON.stringify(options!.requestTaskRecovery!() ?? {}).length]);
        return handleResponses(req, config, log, options);
      },
    });
    expect(seen).toEqual([[expect.stringContaining("Bearer "), ACCOUNT, 2], [null, null, 2]]);
  });

  test("an older task of the history stays readable for the next candidate after the cache dropped it", async () => {
    upstream(["one.invalid"]);
    const config = policy(["one/m", "two/m"], {}, { enabled: true, cacheEntries: 1 });
    // Both turns use one login. The cache is kept per token, and a new token would differ after a full second.
    const headers = codexHeaders(ACCOUNT);
    // An earlier turn of the thread recovered the first task.
    expect((await post(config, "three/m", encryptedInput(), headers)).status).toBe(200);
    sent = [];
    const tail = encryptedInput({ ciphertext: SECOND_FERNET_TASK });
    expect((await post(config, "policy/daily", [...encryptedInput(), ...tail], headers)).status).toBe(200);
    expect(sent.map(entry => entry.host)).toEqual(["chatgpt.com", "one.invalid", "two.invalid"]);
    // Both tasks are readable for both candidates. An unreadable one would be left out without a word.
    for (const entry of sent.slice(1)) expect(entry.wire.split(TASK)).toHaveLength(3);
  });

  test("a login that expires after the recovery ends the request before the next candidate", async () => {
    const expires = Math.floor(realNow() / 1000) + 60;
    const headers = codexHeaders(ACCOUNT);
    headers.set("authorization", `Bearer ${fakeChatGptJwt(ACCOUNT, { exp: expires })}`);
    upstream(["one.invalid"]);
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await answer(input, init);
      // The first candidate got the task and fails. By then the login has expired.
      if (sent.at(-1)!.host === "one.invalid") Date.now = () => (expires + 1) * 1000;
      return response;
    }) as typeof fetch;
    const response = await post(policy(["one/m", "two/m"]), "policy/daily", encryptedInput(), headers);
    const body = await response.text();
    expect(response.status).toBe(400);
    expect(JSON.parse(body).error.code).toBe("unreadable_encrypted_agent_task");
    expect(body).toContain("admission_denied");
    expect(body).not.toContain(TASK);
    expect(route()).toEqual([["chatgpt.com", "encrypted"], ["one.invalid", "readable"]]);
  });

  test("a shadow-intercepted helper request moves on in the same way", async () => {
    upstream(["one.invalid"]);
    const headers = codexHeaders(ACCOUNT);
    headers.delete("x-openai-subagent");
    const config = policy(["one/m", "two/m"], { shadowCallIntercept: { enabled: true, model: "policy/daily", sourceModels: ["gpt-5.6-luna"] } });
    const response = await post(config, "gpt-5.6-luna", encryptedInput(), headers);
    expect(response.status).toBe(200);
    expect(route()).toEqual([["chatgpt.com", "encrypted"], ["one.invalid", "readable"], ["two.invalid", "readable"]]);
  });

  test("a combo cannot be a policy candidate", () => {
    const config = policy(["one/m", "combo/pair"], { combos: { pair: { strategy: "failover", targets: [{ provider: "two", model: "m" }] } } } as Partial<OcxConfig>);
    expect(routingProfileIssues("daily", config.routingProfiles!.daily!, config).map(issue => issue.message)).toEqual([expect.stringContaining('provider "combo" is not configured')]);
  });

  test("a first candidate skipped before any recovery leaves the recovery to the next one", async () => {
    upstream();
    const response = await post(policy(["claude/claude-opus-5-6", "two/m"]), "policy/daily", encryptedInput(), codexHeaders(ACCOUNT), undefined,
      { tools: [{ type: "function", name: "todo", parameters: { type: "object" } }], toolChoice: "required" });
    expect(response.status).toBe(200);
    expect(route()).toEqual([["chatgpt.com", "encrypted"], ["two.invalid", "readable"]]);
  });

  test("a candidate the fallback rules refuse never gets the task", async () => {
    upstream(["one.invalid"]);
    const response = await post(policy(["one/m", "two/m"], { fallback: { routes: { "policy/daily": { provider: false } } } }), "policy/daily", encryptedInput(), codexHeaders(ACCOUNT));
    expect(response.status).toBe(503);
    expect(route()).toEqual([["chatgpt.com", "encrypted"], ["one.invalid", "readable"]]);
  });

  test("the readable task is not saved, also not for the next candidate", async () => {
    upstream(["one.invalid"]);
    expect((await post(policy(["one/m", "two/m"]), "policy/daily", encryptedInput(), codexHeaders(ACCOUNT))).status).toBe(200);
    await runPendingResponseStatePersistForTests();
    expect(responseContinuationRetainedStoreSnapshot().count).toBe(0);
    const snapshot = join(home, "responses-state.json");
    expect(existsSync(snapshot) ? readFileSync(snapshot, "utf8") : "").not.toContain(TASK);
  });

  test("the recovery opens only for a policy route that carries an encrypted task", async () => {
    upstream();
    const opened: unknown[] = [];
    const run = (model: string, input: unknown) => handleResponsesWithPolicyFallback(new Request("http://localhost/v1/responses", {
      method: "POST", headers: codexHeaders(ACCOUNT), body: JSON.stringify({ model, input, stream: false }),
    }), policy(["one/m", "two/m"]), { model: "", provider: "" }, {}, {
      runCore: async (req, _config, _log, options) => {
        options!.onRequestBodyParsed?.(await req.json());
        opened.push(options!.requestTaskRecovery!());
        return Response.json({});
      },
    });
    await run("one/m", encryptedInput());
    expect(opened).toEqual([undefined]);
    // Asked for a request without an encrypted task, the core never calls it.
    let asked = 0;
    const plain = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
    const context = { requestRecovery: () => { asked += 1; return undefined; } };
    expect(restoreCachedEncryptedAgentTasks(owned(), plain, routedConfig(), context)).toBe(0);
    expect((await recoverEncryptedAgentTaskWithResult(owned(), plain, {}, routedConfig(), context)).recovered).toBe(false);
    expect(asked).toBe(0);
  });
});

describe("a request's own task recovery", () => {
  const open = (input: unknown = encryptedInput(), req = owned()) => openRequestTaskRecovery(req, input, routedConfig());
  /** What the next candidate asks: its request has no login. */
  const next = (handle: RequestTaskRecovery, input: unknown = encryptedInput(), context: Record<string, unknown> = {}, options = {}) =>
    recoverEncryptedAgentTaskWithResult(bare(), input, options, routedConfig(), { requestRecovery: () => handle, parentThreadId: null, ...context });

  test("only the task, account and thread of the original request are admitted", async () => {
    upstream();
    const denied = { recovered: false, reason: "admission_denied" } as const;
    expect(await next(open(), encryptedInput({ ciphertext: SECOND_FERNET_TASK }))).toEqual(denied);
    expect(await next(open(), encryptedInput({ taskName: "/root/other" }))).toEqual(denied);
    expect(await next(open(), encryptedInput(), { parentThreadId: "another-thread" })).toEqual(denied);
    const mismatched = codexHeaders(ACCOUNT);
    mismatched.set("chatgpt-account-id", "acct-other");
    expect(await next(open(encryptedInput(), owned(mismatched)))).toEqual(denied);
    expect(sent).toEqual([]);
    expect(await next(open())).toEqual({ recovered: true });
  });

  test("candidates that ask at the same time share one recovery", async () => {
    upstream();
    const handle = open();
    expect(await Promise.all([next(handle), next(handle), next(handle)])).toEqual([{ recovered: true }, { recovered: true }, { recovered: true }]);
    resetAgentTaskRecoveryState();
    expect(await next(handle)).toEqual({ recovered: true });
    expect(chatgptSends()).toBe(1);
  });

  test("one cancelled caller does not stop the recovery for another, and the last one to leave does", async () => {
    let answer!: () => void;
    const held = new Promise<void>(resolve => { answer = resolve; });
    upstream([], () => held.then(recovered));
    const handle = open();
    const [first, second] = [new AbortController(), new AbortController()];
    const cancelled = next(handle, encryptedInput(), { abortSignal: first.signal });
    const waiting = next(handle, encryptedInput(), { abortSignal: second.signal });
    first.abort();
    expect(await cancelled).toEqual({ recovered: false, reason: "caller_cancelled" });
    answer();
    expect(await waiting).toEqual({ recovered: true });

    resetAgentTaskRecoveryState();
    sent = [];
    let stopped = false;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      sent.push({ host: "chatgpt.com", wire: "", task: "encrypted" });
      init!.signal!.addEventListener("abort", () => { stopped = true; reject(init!.signal!.reason); }, { once: true });
    })) as typeof fetch;
    const alone = open();
    const only = new AbortController();
    const pending = next(alone, encryptedInput(), { abortSignal: only.signal });
    only.abort();
    expect(await pending).toEqual({ recovered: false, reason: "caller_cancelled" });
    // The request's one recovery is used up, so a later candidate does not send again.
    expect((await next(alone)).recovered).toBe(false);
    expect([stopped, chatgptSends()]).toEqual([true, 1]);
  });

  test("a failed recovery is remembered and not sent again", async () => {
    upstream([], () => new Response("no", { status: 403 }));
    const handle = open();
    const failed = { recovered: false, reason: "recovery_http_rejected" } as const;
    expect([await next(handle), await next(handle)]).toEqual([failed, failed]);
    expect(chatgptSends()).toBe(1);
  });

  test("a second encrypted task of the same request is not sent", async () => {
    upstream();
    const second = encryptedInput({ ciphertext: SECOND_FERNET_TASK });
    const handle = open([...encryptedInput(), ...second]);
    expect(await next(handle)).toEqual({ recovered: true });
    expect(await next(handle, second)).toEqual({ recovered: false, reason: "recovery_unavailable" });
    expect(chatgptSends()).toBe(1);
  });

  test("a login that expires before a send stops the send", async () => {
    const expires = Math.floor(realNow() / 1000) + 60;
    const headers = codexHeaders(ACCOUNT);
    headers.set("authorization", `Bearer ${fakeChatGptJwt(ACCOUNT, { exp: expires })}`);
    upstream([], () => { Date.now = () => (expires + 1) * 1000; return new Response("busy", { status: 503 }); });
    // The first send is answered with a retryable status after the login has expired.
    const handle = open(encryptedInput(), owned(headers));
    expect((await next(handle, encryptedInput(), {}, { retries: 2, timeoutMs: 10 * 60_000 })).recovered).toBe(false);
    expect(chatgptSends()).toBe(1);
    // A new candidate is refused by the same check before anything is sent.
    expect(await next(open(encryptedInput(), owned(headers)))).toEqual({ recovered: false, reason: "admission_denied" });
    expect(chatgptSends()).toBe(1);
  });

  test("a cancelled or finished request sends nothing and gets no text", async () => {
    upstream();
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await next(open(), encryptedInput(), { abortSignal: cancelled.signal })).toEqual({ recovered: false, reason: "caller_cancelled" });
    const ended = open();
    releaseRequestTaskRecovery(ended);
    expect(await next(ended)).toEqual({ recovered: false, reason: "admission_denied" });
    expect(sent).toEqual([]);
    const running = open();
    const input = encryptedInput();
    const pending = next(running, input);
    releaseRequestTaskRecovery(running);
    expect(await pending).toEqual({ recovered: false, reason: "caller_cancelled" });
    expect(JSON.stringify(input)).not.toContain(TASK);
  });

  test("the handle shows neither the login nor the text", async () => {
    upstream();
    const handle = open();
    expect(await next(handle)).toEqual({ recovered: true });
    expect(JSON.stringify(handle)).toBe("{}");
    expect([...Object.getOwnPropertyNames(handle), ...Object.getOwnPropertySymbols(handle)]).toEqual([]);
    for (const shown of [inspect(handle, { depth: 9, showHidden: true }), Bun.inspect(handle)]) for (const secret of [ACCOUNT, "fakesig", TASK]) expect(shown).not.toContain(secret);
  });
});

