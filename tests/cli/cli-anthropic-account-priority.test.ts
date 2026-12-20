import { expect, test } from "bun:test";
import { cmdPriority } from "../../src/cli/account-extended";
import type { AccountDeps } from "../../src/cli/account-api";

type Call = { method: string; path: string; body?: unknown };

function harness(rows: Record<string, unknown>[], respond?: (body: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const deps: AccountDeps = { baseUrl: "http://127.0.0.1:10100",
    loadConfigImpl: () => ({ providers: { anthropic: { adapter: "anthropic", authMode: "oauth" } } }) as never,
    fetchImpl: (async (url, init) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ method, path: new URL(String(url)).pathname, ...(body ? { body } : {}) });
      if (method === "GET") return Response.json({ provider: "anthropic", accounts: rows });
      return Response.json(respond ? respond(body!) : { ok: true, provider: body!.provider, accountId: body!.accountId, priority: body!.priority ?? 0 });
    }) as typeof fetch };
  return { calls, deps };
}

async function captured(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const log = console.log; const error = console.error; const out: string[] = []; const err: string[] = [];
  console.log = value => { out.push(String(value)); }; console.error = value => { err.push(String(value)); };
  try { return { code: await run(), out, err }; } finally { console.log = log; console.error = error; }
}

test("writes the order through the OAuth account route, by id or alias", async () => {
  const { calls, deps } = harness([{ id: "a", priority: 0 }, { id: "b", alias: "work", priority: 0 }]);
  for (const [word, value] of [["first", 2], ["-1", -1], ["reset", null]] as const) {
    const result = await captured(() => cmdPriority(["anthropic", "work", word, "--json"], deps));
    expect(result.code).toBe(0);
    expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/oauth/accounts/priority", body: { provider: "anthropic", accountId: "b", priority: value } });
    expect(JSON.parse(result.out[0]!)).toEqual({ ok: true, provider: "anthropic", id: "b", priority: value ?? 0, preset: value === 2 ? "first" : value === -1 ? "later" : "normal" });
  }
});

test("omitting the value reads without writing", async () => {
  const { calls, deps } = harness([{ id: "a", priority: -2 }]);
  const result = await captured(() => cmdPriority(["anthropic", "a"], deps));
  expect(result.code).toBe(0);
  expect(result.out[0]).toBe("anthropic: a selection order is -2 (last)");
  expect(calls.map(call => call.method)).toEqual(["GET"]);
});

test("an old proxy, an unknown account and a mismatched response fail without inventing a value", async () => {
  const old = harness([{ id: "a" }]);
  expect((await captured(() => cmdPriority(["anthropic", "a", "first"], old.deps))).code).not.toBe(0);
  expect(old.calls.map(call => call.method)).toEqual(["GET"]);

  const missing = harness([{ id: "a", priority: 0 }]);
  expect((await captured(() => cmdPriority(["anthropic", "nope", "first"], missing.deps))).code).not.toBe(0);
  expect(missing.calls.map(call => call.method)).toEqual(["GET"]);

  for (const reply of [{ ok: true, provider: "anthropic2", accountId: "a", priority: 2 }, { ok: true, provider: "anthropic", accountId: "a", priority: 500 }]) {
    const wrong = harness([{ id: "a", priority: 0 }], () => reply);
    const result = await captured(() => cmdPriority(["anthropic", "a", "first"], wrong.deps));
    expect(result.code).not.toBe(0);
    expect(result.out).toEqual([]);
  }

  const invalid = harness([{ id: "a", priority: 0 }]);
  expect((await captured(() => cmdPriority(["anthropic", "a", "101"], invalid.deps))).code).not.toBe(0);
  expect(invalid.calls).toEqual([]);
});
