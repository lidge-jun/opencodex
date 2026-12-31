/** Many round-robin requests at once: an automatic rotation must not cost another request its turn. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  clearAnthropicAccountPoolState, clearAnthropicSessionAffinityForAccount, commitAnthropicSelectionRouting, forgetAnthropicFailoverQuorum, resetAnthropicRoutingForManualSelection,
  resolveAnthropicAccountForSession, takeAnthropicRotationTurn,
} from "../../../src/oauth/anthropic-routing";
import { clearAnthropicRatePauses, pauseAnthropicRateAdmission } from "../../../src/oauth/anthropic-rate-limit-policy";
import { anthropicModelExhausted } from "../../../src/oauth/anthropic-model-quota";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import {
  captureOAuthAccountSelection, commitOAuthAccountSelection, getAccountSet, sameAutomaticSelectionLine, saveCredential,
  setAccountPaused, setActiveAccount, setAnthropicAccountPriorityForInstance,
} from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests, setCachedProviderAccountQuotaForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import { nativeOAuthBindingIsCurrent, resolveNativeOAuthBinding } from "../../../src/server/messages-native-oauth";
import type { RequestLogContext } from "../../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";
import { removeTreeWithRetry } from "../../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let originalFetch: typeof globalThis.fetch;
let unexpectedGlobalFetches = 0;
let home: string;
let releaseSpendHome: (() => void) | undefined;
let sent: { authorization: string | null; apiKey: string | null; body: Record<string, unknown> }[];

beforeEach(() => {
  home = "";
  originalFetch = globalThis.fetch;
  unexpectedGlobalFetches = 0;
  globalThis.fetch = (async () => {
    unexpectedGlobalFetches += 1;
    throw new Error("Unexpected global fetch in Anthropic quota dispatch test");
  }) as typeof fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-quota-dispatch-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearGenericFailoverHealth();
  clearAccountQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  // Dispatching without starting a server means taking the spend-journal lease here, and
  // releasing it before this case's directory is removed.
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  try {
    // Provider code may catch the guard's rejection; the attempted network call still fails the test.
    expect(unexpectedGlobalFetches).toBe(0);
  } finally {
    try {
      // Cancel the debounced persistence before restoring the real home.
      clearAccountQuotaCache();
      clearAnthropicAccountPoolState();
      forgetAnthropicFailoverQuorum();
      clearGenericFailoverHealth();
      resetProviderQuotaReconcileStateForTests();
      clearResponseStateForTests();
    } finally {
      globalThis.fetch = originalFetch;
      if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = originalHome;
      if (home) removeTreeWithRetry(home);
    }
  }
});

function credential(index: number) {
  return {
    access: `synthetic-anthropic-access-${index}`,
    refresh: `synthetic-anthropic-refresh-${index}`,
    expires: Date.now() + 3_600_000,
    accountId: `synthetic-account-${index}`,
  };
}

async function seed(count = 2): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", credential(index));
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function quotaHeaders(fiveHour: string, weekly: string): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-5h-utilization": fiveHour,
    "anthropic-ratelimit-unified-7d-utilization": weekly,
  };
}

function limited(fiveHour = "1", weekly = "0.61"): Response {
  return Response.json({ type: "error", error: { type: "rate_limit_error", message: "synthetic quota exhausted" } }, {
    status: 429,
    headers: { ...quotaHeaders(fiveHour, weekly), "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "30" },
  });
}

function answer(stream: boolean, fiveHour = "0.23", weekly = "0.47", text = "The answer is complete."): Response {
  const usage = { input_tokens: 8, output_tokens: 6 };
  const message = { id: "msg_synthetic", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text }], stop_reason: "end_turn", usage };
  if (!stream) return Response.json(message, { headers: quotaHeaders(fiveHour, weekly) });
  const frames = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
    { type: "message_stop" },
  ];
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { ...quotaHeaders(fiveHour, weekly), "content-type": "text/event-stream" },
  });
}

function configFor(reply: (body: Record<string, unknown>) => Response | Promise<Response>, headers?: Record<string, string>): OcxConfig {
  const transport = (async (_input, init) => {
    const wireHeaders = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push({ authorization: wireHeaders.get("authorization"), apiKey: wireHeaders.get("x-api-key"), body });
    return reply(body);
  }) as typeof fetch;
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://anthropic-quota.test", authMode: "oauth",
    models: ["claude-sonnet-4-5"], fetch: transport, ...(headers ? { headers } : {}),
  };
  return {
    port: 0, defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: false, strategy: "round-robin" },
    providers: { anthropic: provider },
  };
}

function post(config: OcxConfig, body: Record<string, unknown> = {}, log: RequestLogContext = {}) {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false, ...body }),
  }), config, log);
}

const pooled = (reply: Parameters<typeof configFor>[0]): OcxConfig => ({
  ...configFor(reply), anthropicAccountPool: { enabled: true, strategy: "round-robin", stickyLimit: 1 },
});
const bearer = (index: number) => ["Bearer", credential(index).access].join(" ");

async function outcome(response: Response): Promise<string> {
  const text = await response.text();
  return response.ok ? "200" : `${response.status} ${/"message":"([^"]*)"/.exec(text)?.[1]}`;
}
function tally(results: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const result of results) counts[result] = (counts[result] ?? 0) + 1;
  return counts;
}

/** A screenshot large enough that the proxy resizes it off the event loop between account selection and dispatch. */
function screenshot(side = 1800): string {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(side, 0); header.writeUInt32BE(side, 4); header.set([8, 0, 0, 0, 0], 8);
  const pixels = Buffer.alloc((side + 1) * side); randomBytes(256).copy(pixels, side + 2);
  pixels[side + 1] = 0;
  return "data:image/png;base64," + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 1 })), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/** seed() chooses an account by hand, which the next new conversation uses up. */
async function useUpManualChoice(config: OcxConfig): Promise<void> {
  expect(await outcome(await post(config, { prompt_cache_key: "first" }))).toBe("200");
  sent.length = 0;
}

/** Conversations that keep taking turns at the same time, each bound to its own account. */
async function converse(config: OcxConfig, conversations: number, turns: number): Promise<Record<string, number>> {
  const results: string[] = [];
  await Promise.all(Array.from({ length: conversations }, async (_, conversation) => {
    for (let turn = 0; turn < turns; turn++) {
      const content = [{ type: "input_text", text: "What changed?" }, { type: "input_image", image_url: screenshot() }];
      results.push(await outcome(await post(config, { prompt_cache_key: `conversation-${conversation}`, input: [{ role: "user", content }] })));
    }
  }));
  return tally(results);
}

test("conversations bound to different accounts do not cost each other a turn", async () => {
  await seed(8);
  const config = pooled(async body => { await Bun.sleep(5); return answer(body.stream === true); });
  await useUpManualChoice(config);
  expect(await converse(config, 12, 4)).toEqual({ 200: 48 });
  expect(sent).toHaveLength(48);
  expect(new Set(sent.map(row => row.authorization)).size).toBe(8);
}, 60_000);

test("a 429 moves each of many simultaneous conversations to an account that still has quota", async () => {
  await seed(8);
  const spent = new Set([0, 1, 2].map(bearer));
  const config = pooled(body => spent.has(sent.at(-1)!.authorization!) ? limited() : answer(body.stream === true));
  expect(await converse(config, 12, 3)).toEqual({ 200: 36 });
  expect(sent.filter(row => !spent.has(row.authorization!))).toHaveLength(36);
}, 60_000);

test("conversations that start in the same instant are spread over the pool", async () => {
  await seed(8);
  const config = pooled(() => answer(false));
  await useUpManualChoice(config);
  const start = (key: string) => post(config, { prompt_cache_key: key }).then(outcome);
  expect(tally(await Promise.all(Array.from({ length: 16 }, (_, n) => start(`new-${n}`))))).toEqual({ 200: 16 });
  expect(Object.values(tally(sent.map(row => row.authorization!)))).toEqual(Array(8).fill(2));

  // Simultaneous requests of one new conversation stay together.
  sent.length = 0;
  expect(tally(await Promise.all(Array.from({ length: 5 }, () => start("one-conversation"))))).toEqual({ 200: 5 });
  expect(new Set(sent.map(row => row.authorization)).size).toBe(1);
});

test("a placement is shared only while its account can serve the requested model", async () => {
  await seed(4);
  const config = pooled(() => answer(false));
  await useUpManualChoice(config);
  const options = { config, sessionKey: "placed", model: "claude-opus-4-6" };
  const place = () => takeAnthropicRotationTurn(resolveAnthropicAccountForSession("placed", config, Date.now(), null, options.model), options);
  const first = place();
  expect(place()).toMatchObject({ accountId: first.accountId, reason: "affinity" });
  setCachedProviderAccountQuotaForTests("anthropic", first.accountId!, { customWindows: [{ label: "Opus", scope: "model", percent: 100 }] });
  expect(anthropicModelExhausted(first.accountId!, options.model)).toBe(true);
  expect(place().accountId).not.toBe(first.accountId);
});

test("a placement outlives commits and placements on other accounts", async () => {
  const ids = await seed(6);
  const config = pooled(() => answer(false));
  await useUpManualChoice(config);
  const place = (accounts?: string[]) => {
    const routeDecision = accounts ? { position: 1, accounts, fallback: false } : null;
    const options = { config, sessionKey: "placed", model: "claude-sonnet-4-5", routeDecision };
    return takeAnthropicRotationTurn(resolveAnthropicAccountForSession("placed", config, Date.now(), routeDecision, options.model), options).accountId!;
  };
  // Two models of one new conversation whose routes allow different accounts.
  const [first, second] = [place(ids.slice(0, 3)), place(ids.slice(3))];
  expect([place(ids.slice(0, 3)), place(ids.slice(3))]).toEqual([first, second]);

  // A request that chose its account earlier commits after the conversation was placed again.
  const placed = place(), earlier = ids.find(id => id !== placed)!;
  const before = captureOAuthAccountSelection("anthropic")!;
  const committed = (await commitOAuthAccountSelection("anthropic", earlier, { expectedSelection: before, requireUsableAccount: true }))!;
  expect(commitAnthropicSelectionRouting(earlier, before, committed, { config, sessionKey: "placed", reason: "affinity" })).toBe(true);
  clearAnthropicSessionAffinityForAccount(earlier);
  expect(place()).toBe(placed);
});

test("a placement made while the chosen account was throttled does not replace the manual choice", async () => {
  const ids = await seed(3);
  const config = pooled(() => answer(false));
  const options = { config, sessionKey: "placed", model: "claude-sonnet-4-5" };
  const place = () => takeAnthropicRotationTurn(resolveAnthropicAccountForSession("placed", config, Date.now(), null, options.model), options);
  await setActiveAccount("anthropic", ids[1]!);
  resetAnthropicRoutingForManualSelection(ids[1]!);
  pauseAnthropicRateAdmission(ids[1]!, Date.now() + 60_000);
  expect(place().accountId).not.toBe(ids[1]!);
  clearAnthropicRatePauses();
  expect(place()).toMatchObject({ accountId: ids[1]!, reason: "manual" });
});

test("native Messages spreads conversations that start in the same instant too", async () => {
  await seed(8);
  const config = pooled(() => answer(false));
  await useUpManualChoice(config);
  const bindings = await Promise.all(Array.from({ length: 16 }, (_, n) =>
    resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5", sessionKey: `native-${n}` })));
  expect(Object.values(tally(bindings.map(binding => binding.snapshot.accountId)))).toEqual(Array(8).fill(2));
  expect(bindings.every(nativeOAuthBindingIsCurrent)).toBe(true);
});

/** Four requests in flight on one account that then answers 429 to each of them, one after the other. */
async function lateRefusals(config: OcxConfig, key: string): Promise<{ refused: string[]; retried: string[] }> {
  let refusing: string | undefined;
  const reply = (config.providers.anthropic as OcxProviderConfig & { fetch: typeof fetch }).fetch;
  (config.providers.anthropic as OcxProviderConfig & { fetch: typeof fetch }).fetch = (async (input, init) => {
    const answered = reply(input, init);
    // The fixture records a send before it answers, so this is the number of this very send.
    const mine = sent.length, authorization = sent.at(-1)!.authorization!;
    const response = await answered;
    if (authorization !== refusing) return response;
    await Bun.sleep(mine * 30);
    return limited();
  }) as typeof fetch;
  await useUpManualChoice(config);
  expect(await outcome(await post(config, { prompt_cache_key: key }))).toBe("200");
  refusing = sent[0]!.authorization!;
  sent.length = 0;
  expect(tally(await Promise.all(Array.from({ length: 4 }, () => post(config, { prompt_cache_key: key }).then(outcome))))).toEqual({ 200: 4 });
  const accounts = sent.map(row => row.authorization!);
  return { refused: accounts.filter(account => account === refusing), retried: accounts.filter(account => account !== refusing) };
}

test("parallel requests of one conversation follow the first replacement after a 429", async () => {
  await seed(6);
  const { refused, retried } = await lateRefusals(pooled(() => answer(false)), "busy-conversation");
  expect(refused).toHaveLength(4);
  expect(new Set(retried).size).toBe(1);
  sent.length = 0;
}, 30_000);

test("with the pool off, late refusals use the account that already took over", async () => {
  const ids = await seed(4);
  // Every account has a known reading, and the one that takes over soon has the highest. A late refusal that
  // ranked the accounts again would therefore move on to the next one.
  const used = new Map(ids.map((_, index) => [bearer(index), 0.2 + index / 100]));
  for (const [index, id] of ids.entries()) setCachedProviderAccountQuotaForTests("anthropic", id, { fiveHourPercent: 20 + index, weeklyPercent: 10 });
  const { retried } = await lateRefusals(configFor(() => {
    const account = sent.at(-1)!.authorization!;
    used.set(account, used.get(account)! + 0.05);
    return answer(false, used.get(account)!.toFixed(2), "0.10");
  }), "pool-off");
  expect(new Set(retried).size).toBe(1);
  expect(retried).toEqual(Array(4).fill(bearer(ids.indexOf(captureOAuthAccountSelection("anthropic")!.accountId))));
}, 30_000);

for (const lane of ["Responses", "native Messages"] as const) {
  test(`an operator change made while ${lane} waits for a token refresh decides where the request goes`, async () => {
    const ids = await seed(4);
    const config = pooled(() => answer(false));
    await useUpManualChoice(config);
    const chosen = ids.indexOf(resolveAnthropicAccountForSession("waiting", config).accountId!), preferred = (chosen + 2) % 4;
    const file = join(home, "auth.json"), store = JSON.parse(readFileSync(file, "utf8"));
    store.anthropic.accounts[chosen].credential.expires = Date.now() + 1000;
    writeFileSync(file, JSON.stringify(store));
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    globalThis.fetch = (async () => {
      started.resolve();
      await release.promise;
      return Response.json({ access_token: `synthetic-anthropic-renewed-${chosen}`, refresh_token: `synthetic-anthropic-refresh-${chosen}`, expires_in: 3600 });
    }) as unknown as typeof fetch;
    const used = lane === "Responses"
      ? post(config, { prompt_cache_key: "waiting" }).then(outcome).then(result => { expect(result).toBe("200"); return sent.at(-1)!.authorization!; })
      : resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5", sessionKey: "waiting" }).then(binding => bearer(ids.indexOf(binding.snapshot.accountId)));
    await started.promise;
    await setAnthropicAccountPriorityForInstance("anthropic", ids[preferred]!, 50);
    release.resolve();
    expect(await used).toBe(bearer(preferred));
    expect(captureOAuthAccountSelection("anthropic")!.accountId).toBe(ids[preferred]!);
  }, 30_000);
}

test("only automatic moves keep a selection on the same line", async () => {
  const [first, second, third] = await seed(3) as [string, string, string];
  const start = captureOAuthAccountSelection("anthropic")!;
  const move = async (accountId: string) => (await commitOAuthAccountSelection("anthropic", accountId, {
    expectedSelection: captureOAuthAccountSelection("anthropic")!, requireUsableAccount: true,
  }))!;
  await move(second);
  const moved = await move(third);
  expect(sameAutomaticSelectionLine("anthropic", start, moved)).toBe(true);
  // A proposal made before those moves is still accepted, but only when the caller allows it.
  const proposal = { expectedSelection: start, requireUsableAccount: true };
  expect(await commitOAuthAccountSelection("anthropic", first, proposal)).toBeNull();
  expect(await commitOAuthAccountSelection("anthropic", first, { ...proposal, allowAutomaticMoves: true })).toMatchObject({ accountId: first });

  for (const operatorChange of [() => setActiveAccount("anthropic", second), () => setAccountPaused("anthropic", third, true)]) {
    const before = captureOAuthAccountSelection("anthropic")!;
    await operatorChange();
    const after = captureOAuthAccountSelection("anthropic")!;
    expect(sameAutomaticSelectionLine("anthropic", before, after)).toBe(false);
    expect(await commitOAuthAccountSelection("anthropic", first, { expectedSelection: before, allowAutomaticMoves: true, requireUsableAccount: true })).toBeNull();
    expect(captureOAuthAccountSelection("anthropic")).toEqual(after);
  }
});

test("a native binding survives another conversation's rotation, but not a manual choice or a pause", async () => {
  const ids = await seed(3);
  const config = pooled(() => answer(false));
  const bind = () => resolveNativeOAuthBinding(config, { model: "claude-sonnet-4-5" });
  const binding = await bind();
  const other = ids.find(id => id !== binding.snapshot.accountId)!;
  await commitOAuthAccountSelection("anthropic", other, { expectedSelection: captureOAuthAccountSelection("anthropic")!, requireUsableAccount: true });
  expect(captureOAuthAccountSelection("anthropic")!.accountId).toBe(other);
  expect(nativeOAuthBindingIsCurrent(binding)).toBe(true);
  await setActiveAccount("anthropic", other);
  resetAnthropicRoutingForManualSelection(other);
  expect(nativeOAuthBindingIsCurrent(binding)).toBe(false);

  const next = await bind();
  expect(nativeOAuthBindingIsCurrent(next)).toBe(true);
  await setAccountPaused("anthropic", next.snapshot.accountId, true);
  expect(nativeOAuthBindingIsCurrent(next)).toBe(false);
});
