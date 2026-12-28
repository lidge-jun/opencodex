// CLI surface for the Grok reset-coupon management endpoints. The management
// routes have their own coverage; this file pins the account-auth subcommand
// contract: local flag validation refuses before any fetch, and the read path
// reaches the coupon listing endpoint and prints the tokens.
import { describe, expect, test } from "bun:test";
import { handleAccountAuthCommand } from "../../../src/cli/account-auth";
import type { RuntimeApiDeps } from "../../../src/cli/runtime-api";

interface Captured {
  method: string;
  path: string;
  body: unknown;
}

function deps(respond: (captured: Captured) => unknown, calls: Captured[]): RuntimeApiDeps {
  return {
    baseUrl: "http://127.0.0.1:10100",
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const captured: Captured = {
        method: init?.method ?? "GET",
        path: `${parsed.pathname}${parsed.search}`,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      };
      calls.push(captured);
      const reply = respond(captured);
      return reply instanceof Response ? reply : new Response(JSON.stringify(reply), { status: 200 });
    }) as unknown as typeof fetch,
  };
}

function capture(): { lines: string[]; errors: string[]; restore: () => void } {
  const lines: string[] = [];
  const errors: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  return { lines, errors, restore: () => { console.log = log; console.error = err; } };
}

describe("ocx account grok-reset-coupons", () => {
  test("complete coupon spend requests are rejected before choosing an account or sending", async () => {
    const calls: Captured[] = [];
    const out = capture();
    const operation = ["--operation-id", "11111111-1111-4111-8111-111111111111"];
    try {
      for (const flags of [[], operation, ["--token-id", "tok-1", ...operation]]) {
        expect(await handleAccountAuthCommand("grok-reset-coupons", ["--consume", "--yes", ...flags],
          deps(() => ({}), calls))).toBe(2);
      }
    } finally { out.restore(); }
    expect(calls).toEqual([]);
    expect(out.lines).toEqual([]);
    expect(out.errors.join("\n")).not.toContain("tok-1");
  });

  test("an omitted account requests the selected account inventory", async () => {
    const calls: Captured[] = [];
    const out = capture();
    try {
      expect(await handleAccountAuthCommand("grok-reset-coupons", ["--json"], deps(() => ({ remaining: 0 }), calls))).toBe(0);
    } finally { out.restore(); }
    expect(calls).toEqual([{ method: "GET", path: "/api/grok/reset-coupons", body: undefined }]);
    expect(JSON.parse(out.lines[0]!)).toEqual({ remaining: 0 });
  });

  test("--consume without --yes refuses locally, before any fetch", async () => {
    const calls: Captured[] = [];
    const out = capture();
    let code: number;
    try {
      code = await handleAccountAuthCommand("grok-reset-coupons", ["--consume"], deps(() => ({}), calls));
    } finally {
      out.restore();
    }
    expect(code).toBe(2);
    expect(out.errors.join("\n")).toContain("OCX dashboard");
    expect(calls).toHaveLength(0);
  });

  test("--operation-id that is not a UUIDv4 refuses before any fetch", async () => {
    const calls: Captured[] = [];
    const out = capture();
    let code: number;
    try {
      code = await handleAccountAuthCommand(
        "grok-reset-coupons",
        ["main", "--consume", "--yes", "--operation-id", "nope"],
        deps(() => ({}), calls),
      );
    } finally {
      out.restore();
    }
    expect(code).toBe(2);
    expect(out.errors.join("\n")).toContain("OCX dashboard");
    expect(calls).toHaveLength(0);
  });

  test("a read GETs the coupon list for the account and prints the tokens", async () => {
    const calls: Captured[] = [];
    const out = capture();
    let code: number;
    try {
      code = await handleAccountAuthCommand(
        "grok-reset-coupons",
        ["main", "--json"],
        deps(() => ({
          accountId: "__main__",
          tokens: [{ tokenId: "tok-1", validityStart: "2026-09-01", validityEnd: "2026-10-01" }],
          remaining: 1,
        }), calls),
      );
    } finally {
      out.restore();
    }
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.path).toBe("/api/grok/reset-coupons?accountId=__main__");
    expect(out.lines.join("\n")).toContain("tok-1");
  });
});
