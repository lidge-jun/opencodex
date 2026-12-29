/** `ocx quota`: request shape, table rows and status, and the reading of a Remote Link Child. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { cmdPoolThreshold } from "../../src/cli/account-policy";
import { cmdAccountObservation } from "../../src/cli/account-observations";
import { handleQuotaCommand } from "../../src/cli/quota";
import { childQuotaLines } from "../../src/cli/link-status-child";
import { quotaLines } from "../../src/cli/quota-table";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import type {
  UnifiedAccountQuota, UnifiedProviderQuota, UnifiedQuotaSnapshot, UnifiedQuotaWindow,
} from "../../src/providers/quota-unified/unified-projection";
import type { LiveProxy } from "../../src/server/proxy-liveness";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const HOUR = 3_600_000;

let home: TempHome;
let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-cli-quota-");
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); home.remove(); });

const printed = (): string => output.mock.calls.flat().join("\n");
const failed = (): string => errors.mock.calls.flat().join("\n");

function window(kind: UnifiedQuotaWindow["kind"], usedPercent: number | undefined, extra: Partial<UnifiedQuotaWindow> = {}): UnifiedQuotaWindow {
  const label = { five_hour: "5h", weekly: "Weekly", monthly: "Monthly", credits: "Credits", model_family: "Family", custom: "Custom" }[kind];
  const remainingPercent = usedPercent === undefined
    ? undefined
    : usedPercent >= 99.5
      ? 0
      : Math.max(0, 100 - Math.floor(Math.max(0, Math.min(100, usedPercent))));
  return { id: kind, kind, label, ...(usedPercent !== undefined ? { usedPercent, remainingPercent } : {}), ...extra };
}
function account(accountId: string, windows: UnifiedQuotaWindow[], extra: Partial<UnifiedAccountQuota> = {}): UnifiedAccountQuota {
  return { accountId, label: accountId, active: false, paused: false, needsReauth: false, quotaMode: "probe", updatedAt: NOW - 5 * 60_000, windows, ...extra };
}
function provider(name: string, extra: Partial<UnifiedProviderQuota> = {}): UnifiedProviderQuota {
  return { provider: name, label: name, adapter: "test", observed: false, windows: [], accounts: [], passiveKeyLimits: [], ...extra };
}
function snapshot(...providers: UnifiedProviderQuota[]): UnifiedQuotaSnapshot {
  return { schema: "ocx.unified-quotas/1", generatedAt: NOW, providers, passiveKeyLimits: [] };
}
/** The table as one record per row, keyed by header, split where the header columns start. */
function table(value: UnifiedQuotaSnapshot, machine?: string): Array<Record<string, string>> {
  const [header, ...rows] = quotaLines(value, { now: NOW, ...(machine ? { machine } : {}) });
  const columns = [...header!.matchAll(/\S+(?: \S+)*/g)].map(match => ({ name: match[0], at: match.index }));
  return rows.filter(row => row !== "* active account").map(row => Object.fromEntries(columns.map((column, index) =>
    [column.name, row.slice(column.at, columns[index + 1]?.at).trim()])));
}
const statusOf = (value: UnifiedAccountQuota | UnifiedProviderQuota): string =>
  table(snapshot("accountId" in value ? provider("p", { accounts: [value] }) : value))[0]!.STATUS!;

function runtime(reply: unknown, status = 200) {
  const calls: string[] = [];
  const deps: RuntimeApiDeps = {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: (async input => {
      calls.push(String(input).replace("http://127.0.0.1:1", ""));
      return Response.json(reply, { status });
    }) as typeof fetch,
  };
  return { deps, calls };
}

describe("ocx quota request", () => {
  test("--json prints the payload unchanged and the flags become the query", async () => {
    const payload = { ...snapshot(provider("a b")), futureField: { kept: true } };
    const plain = runtime(payload);
    expect(await handleQuotaCommand(["--json"], plain.deps)).toBe(0);
    expect(plain.calls).toEqual(["/api/unified-quotas"]);
    expect(JSON.parse(printed())).toEqual(payload);

    const filtered = runtime(payload);
    expect(await handleQuotaCommand(["--provider", "a b", "--refresh"], filtered.deps)).toBe(0);
    expect(filtered.calls).toEqual(["/api/unified-quotas?provider=a+b&refresh=1"]);
  });

  test("account quota rejects malformed nested readings before JSON or text output", async () => {
    const row = account("a", [window("weekly", 25)]);
    const valid = provider("openai", { accounts: [row] });
    const future = { ...valid, accounts: [{ ...row, future: { detail: 1 },
      windows: [{ ...row.windows[0]!, futureWindow: "kept" }] }], future: true };
    const payload = snapshot(future);
    expect(await cmdAccountObservation("quota", ["--json"], runtime(payload).deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual(payload);
    for (const bad of [
      { accounts: null }, { accounts: undefined }, { accounts: [null] }, { accounts: [{}] },
      { windows: [null] }, { passiveKeyLimits: [null] },
      ...[{ accountId: "" }, { label: 3 }, { active: "yes" }, { paused: null }, { needsReauth: 0 },
        { quotaMode: null }, { quotaUnavailable: "false" }, { windows: {} }, { windows: [null] }, { windows: [{}] }].map(patch =>
        ({ accounts: [{ ...row, ...patch }] })),
    ]) {
      for (const args of [["--json"], []]) {
        output.mockClear();
        const deps = runtime({ ...payload, providers: [{ ...valid, ...bad }] }).deps;
        expect(await cmdAccountObservation("quota", [...args], deps)).toBe(1);
        if (args.length) expect(JSON.parse(printed())).toMatchObject({ ok: false, reason: "unconfirmed" });
        else expect(printed()).toBe("");
      }
    }
  });

  test("usage errors exit 2 before any request", async () => {
    const { deps, calls } = runtime(snapshot());
    for (const argv of [["extra"], ["--bogus"], ["--provider"], ["--provider", " "], ["--json", "--json"]]) {
      expect(await handleQuotaCommand(argv, deps)).toBe(2);
    }
    expect(calls).toEqual([]);
  });

  test("a failed request exits 1, and an empty answer names the provider", async () => {
    expect(await handleQuotaCommand([], runtime({ error: "boom" }, 500).deps)).toBe(1);
    expect(failed()).toContain("boom");
    expect(await handleQuotaCommand(["--provider", "nope"], runtime(snapshot()).deps)).toBe(0);
    expect(printed()).toBe("No quota reading for provider nope. Not every provider reports quota here. Configured ids: ocx provider list");
  });
});

describe("ocx quota table", () => {
  test("one aligned row per account with shares, countdowns, age and the active mark", () => {
    const lines = quotaLines(snapshot(provider("anthropic", { accounts: [
      account("작업", [window("five_hour", 28.9, { resetAt: NOW + 2 * HOUR + 10 * 60_000 }), window("weekly", 91, { resetAt: NOW + 76 * HOUR })], { active: true }),
      account("spare", []),
    ] })), { now: NOW });
    const width = (text: string, needle: string) => Bun.stringWidth(text.slice(0, text.indexOf(needle)));
    expect(width(lines[1]!, "72% left")).toBe(width(lines[0]!, "5H LEFT"));
    expect(lines[1]).toContain("9% left");
    expect(lines[1]).toContain("5h 2h10m, weekly 3d4h");
    expect(lines[1]).toContain("[critical]");
    expect(lines[1]).toContain("5m ago");
    expect(lines[2]).toContain("[unknown]");
    expect(lines.at(-1)).toBe("* active account");
    expect(lines[0]).not.toContain("MACHINE");
    expect(lines[0]).not.toContain("OTHER");
  });

  test("thresholds match the dashboard and an exhausted share never shows a remainder", () => {
    for (const [used, status] of [[69.9, "[ok]"], [70, "[warn]"], [90, "[critical]"], [99.4, "[critical]"], [99.5, "[exhausted]"]] as const) {
      expect(statusOf(account("a", [window("weekly", used)]))).toBe(status);
    }
    expect(table(snapshot(provider("p", { accounts: [account("a", [window("weekly", 99.6)])] })))[0]!["WEEKLY LEFT"]).toBe("0% left");
  });

  test("sign-in, pause and a failed read come before the percentages, and an open circuit is named", () => {
    const used = [window("weekly", 20)];
    expect(statusOf(account("a", used, { needsReauth: true, paused: true }))).toBe("[sign in again]");
    expect(statusOf(account("a", used, { paused: true }))).toBe("[paused]");
    expect(statusOf(account("a", used, { quotaUnavailable: true, quotaFailure: "timeout" }))).toBe("[read failed: timeout]");
    expect(statusOf(account("a", used, { circuitState: "open" }))).toBe("[ok] circuit open");
    expect(statusOf(account("a", used, { circuitState: "half-open" }))).toBe("[ok] circuit half-open");
    expect(statusOf(account("a", used, { circuitState: "closed" }))).toBe("[ok]");
  });

  test("windows that do not limit the account now never set its status", () => {
    expect(statusOf(account("a", [
      window("weekly", 10),
      window("weekly", 100, { id: "model", scope: "model", label: "Opus" }),
      window("model_family", 100, { id: "m", modelId: "m-1" }),
      window("five_hour", 100, { id: "idle", notInEffect: true }),
      window("monthly", 100, { resetAt: NOW - 1 }),
    ]))).toBe("[ok]");
    expect(statusOf(account("a", [window("five_hour", 100, { resetAt: NOW - 1 })]))).toBe("[unknown]");
    expect(statusOf(account("a", [window("custom", undefined, { rejected: true, resetAt: NOW + HOUR })]))).toBe("[exhausted]");
  });

  test("a refused window says so beside its percentage, and an idle one is marked", () => {
    const row = table(snapshot(provider("p", { accounts: [account("a", [
      window("weekly", 60, { rejected: true }),
      window("custom", 60, { id: "f", label: "Fable", scope: "model", rejected: true }),
      window("five_hour", 5, { id: "idle", notInEffect: true }),
    ])] })))[0]!;
    expect(row.STATUS).toBe("[exhausted]");
    expect(row["WEEKLY LEFT"]).toBe("40% left, limit reached");
    expect(row.OTHER).toBe("Fable 40% left, limit reached; 5h 95% left (not in effect)");
  });

  test("the Kiro trial pool is ignored beside the monthly window and counts without one", () => {
    const trial = window("custom", 100, { id: "Free trial", label: "Free trial" });
    expect(statusOf(account("a", [window("monthly", 12), trial]))).toBe("[ok]");
    expect(statusOf(account("a", [trial]))).toBe("[exhausted]");
  });

  test("the Kiro bonus pool does not exhaust an account whose monthly window has room", () => {
    const row = table(snapshot(provider("kiro", { accounts: [account("a", [
      window("monthly", 12, { creditPair: { used: 120, limit: 1000 } }),
      window("custom", 99.99, { id: "Bonus credits", label: "Bonus credits" }),
    ])] })))[0]!;
    expect(row.STATUS).toBe("[ok]");
    expect(row["CREDITS LEFT"]).toBe("880 credits left");
    expect(row.OTHER).toContain("Bonus credits 0% left");
  });

  test("one spent Antigravity family is named and only all of them exhaust the account", () => {
    const gemini = (used: number) => window("model_family", used, { id: "Gem", label: "Gem", group: "gemini" });
    const claude = (used: number) => window("model_family", used, { id: "Cla", label: "Cla", group: "claude_gpt" });
    expect(statusOf(account("a", [gemini(100), claude(75)]))).toBe("[warn, Gemini exhausted]");
    expect(statusOf(account("a", [gemini(100), claude(100)]))).toBe("[exhausted]");
    expect(statusOf(account("a", [gemini(10), claude(20)]))).toBe("[ok]");
    const expired = { ...gemini(30), resetAt: NOW - HOUR };
    expect(statusOf(account("a", [expired, claude(100)]))).toBe("[unknown, Claude/GPT exhausted]");
    expect(statusOf(account("a", [expired, claude(20)]))).toBe("[ok]");
  });

  test("a provider reading newer than the active account's always has its own row and age", () => {
    const weekly = (used: number, resetAt = NOW + 48 * HOUR) => [window("weekly", used, { resetAt })];
    const rows = (updatedAt: number | undefined, windows: UnifiedQuotaWindow[], extra: Partial<UnifiedAccountQuota> = {}) =>
      table(snapshot(provider("xai", { updatedAt, windows, accounts: [account("a", weekly(40), { active: true, ...extra }), account("b", weekly(40))] })))
        .map(row => [row.ACCOUNT, row["WEEKLY LEFT"], row.STATUS, row.READ]);
    const spare = ["b", "60% left", "[ok]", "5m ago"];
    const active = ["a *", "60% left", "[ok]", "5m ago"];
    expect(rows(NOW, weekly(95))).toEqual([["(provider)", "5% left", "[critical]", "just now"], active, spare]);
    // Same share: the row still carries the newer age, and a moved reset or a failed account read stays visible.
    expect(rows(NOW, weekly(40))).toEqual([["(provider)", "60% left", "[ok]", "just now"], active, spare]);
    expect(rows(NOW, weekly(40), { quotaUnavailable: true })).toEqual([["(provider)", "60% left", "[ok]", "just now"], ["a *", "60% left", "[read failed]", "5m ago"], spare]);
    expect(rows(NOW, weekly(40), { updatedAt: undefined })[0]![0]).toBe("(provider)");
    expect(rows(NOW, weekly(40), { active: false })[0]![0]).toBe("(provider)");
    expect(rows(NOW - 5 * 60_000 + 11_000, weekly(40))).toHaveLength(3);
    // An older reading, one taken at the same moment and one without a time add nothing.
    for (const at of [NOW - HOUR, NOW - 5 * 60_000, undefined]) expect(rows(at, weekly(95))).toEqual([active, spare]);
  });

  test("a provider reading a few seconds newer is left out only when it says the same", () => {
    const accountAt = NOW - 5 * 60_000;
    const own = window("weekly", 40, { resetAt: NOW + 48 * HOUR });
    const shown = (theirs: UnifiedQuotaWindow[], ours = [own], extra: Partial<UnifiedAccountQuota> = {}, others: UnifiedAccountQuota[] = [], newerBy = 10_000) =>
      table(snapshot(provider("xai", { updatedAt: accountAt + newerBy, windows: theirs,
        accounts: [account("a", ours, { active: true, updatedAt: accountAt, ...extra }), ...others] }))).some(row => row.ACCOUNT === "(provider)");
    const count = (changed: Partial<UnifiedQuotaWindow>) => shown([{ ...own, ...changed }]) ? 2 : 1;
    expect(count({})).toBe(1);
    expect(shown([own], [own], {}, [], 10_001)).toBe(true);
    for (const drift of [60_000, -60_000]) expect(count({ resetAt: NOW + 48 * HOUR + drift })).toBe(1);
    for (const drift of [60_001, -60_001]) expect(count({ resetAt: NOW + 48 * HOUR + drift })).toBe(2);
    expect(count({ usedPercent: 40.3 })).toBe(1);
    expect(count({ usedPercent: 40.9 })).toBe(1);
    expect(count({ usedPercent: 39.9 })).toBe(2);
    expect(count({ usedPercent: 95, remainingPercent: 5 })).toBe(2);
    expect(count({ usedPercent: undefined, remainingPercent: undefined })).toBe(2);
    expect(count({ resetAt: undefined })).toBe(2);
    expect(count({ rejected: true })).toBe(2);
    expect(count({ notInEffect: true })).toBe(2);
    const counted = (used: number, limit: number) => [{ ...own, creditPair: { used, limit } }];
    expect(shown(counted(400, 1000), counted(400, 1000))).toBe(false);
    expect(shown(counted(405, 1000), counted(400, 1000))).toBe(true);
    expect(shown(counted(400, 1010), counted(400, 1000))).toBe(true);

    const fiveHour = window("five_hour", 10, { resetAt: NOW + HOUR });
    expect(shown([fiveHour, own], [own, fiveHour])).toBe(false);
    expect(shown([{ ...fiveHour, usedPercent: 95 }, own], [own, fiveHour])).toBe(true);
    // A limit only the active account holds, then limits only the provider and a spare account hold.
    expect(shown([own], [own, fiveHour])).toBe(true);
    expect(shown([own, fiveHour], [own], {}, [account("b", [fiveHour])])).toBe(true);
    expect(shown([{ ...own, kind: "five_hour" }], [own], {}, [account("b", [{ ...own, kind: "five_hour" }])])).toBe(true);
    const custom = (label: string, used: number) => window("custom", used, { label });
    expect(shown([custom("A", 10), custom("B", 20)], [custom("A", 20), custom("B", 10)])).toBe(true);
    const spent = (used: number) => [window("weekly", used, { resetAt: NOW + HOUR })];
    expect(shown(spent(99.6), spent(100))).toBe(false);
    expect(shown(spent(99.6), spent(99.4))).toBe(true);
    // Three resets of one label, two minutes apart: the middle one has no match.
    const at = (minutes: number) => window("custom", 10, { label: "A", resetAt: NOW + minutes * 60_000 });
    expect(shown([at(1), at(5)], [at(1), at(3), at(5)])).toBe(true);
    expect(shown([at(1), at(3), at(5)], [at(1), at(5)])).toBe(true);
    // The account row states something else than its windows, so the reading's own status needs a row.
    for (const state of [{ quotaUnavailable: true }, { quotaFailure: "timeout" }, { needsReauth: true }, { paused: true }] as const) {
      expect(shown([own], [own], state)).toBe(true);
    }
  });

  test("two reset times on either side of now never count as the same reading", () => {
    const rows = (accountReset: number, providerReset: number) => table(snapshot(provider("xai", {
      updatedAt: NOW - 1_000, windows: [window("weekly", 100, { resetAt: NOW + providerReset })],
      accounts: [account("a", [window("weekly", 100, { resetAt: NOW + accountReset })], { active: true, updatedAt: NOW - 10_000 })],
    }))).map(row => [row.ACCOUNT, row.STATUS]);
    expect(rows(-1_000, 8_000)).toEqual([["(provider)", "[exhausted]"], ["a *", "[unknown]"]]);
    expect(rows(8_000, -1_000)).toEqual([["(provider)", "[unknown]"], ["a *", "[exhausted]"]]);
    expect(rows(0, 5_000)).toHaveLength(2);
    expect(rows(-1_000, -5_000)).toEqual([["a *", "[unknown]"]]);
    expect(rows(1_000, 8_000)).toEqual([["a *", "[exhausted]"]]);
  });

  test("a failed read is named with or without its reason", () => {
    expect(statusOf(account("a", [], { quotaUnavailable: true }))).toBe("[read failed]");
    expect(statusOf(account("a", [], { quotaFailure: "timeout" }))).toBe("[read failed: timeout]");
  });

  test("a provider window its accounts lack adds a row, labelled as the pool when it is a combined one", () => {
    const accounts = [account("a", [window("weekly", 40)], { active: true })];
    const rows = (extra: Partial<UnifiedProviderQuota>) =>
      table(snapshot(provider("p", { updatedAt: NOW - HOUR, windows: [window("monthly", 5)], accounts, ...extra }))).map(row => row.ACCOUNT);
    expect(rows({})).toEqual(["(provider)", "a *"]);
    expect(rows({ aggregation: {} as UnifiedProviderQuota["aggregation"] })).toEqual(["(pool)", "a *"]);
  });

  test("a spent allowance is not exhaustion while the router can still use the provider", () => {
    const spent = { creditsUsd: { used: 20, limit: 20, remaining: 0, percent: 100 }, windows: [window("credits", 100)] };
    expect(statusOf(provider("ollama", { ...spent, routingQuota: { state: "available", updatedAt: NOW, validUntil: NOW + HOUR } }))).toBe("[critical]");
    expect(statusOf(provider("ollama", { ...spent, routingQuota: { state: "exhausted", updatedAt: NOW, validUntil: NOW + HOUR } }))).toBe("[exhausted]");
    const available = { routingQuota: { state: "available" as const, updatedAt: NOW, validUntil: NOW + HOUR } };
    expect(statusOf(provider("p", { ...available, windows: [window("weekly", 100)] }))).toBe("[exhausted]");
  });

  test("a balance without numbers prints unknown instead of failing the table", () => {
    const rows = table(snapshot(provider("a", { creditsUsd: { used: 1, limit: 2, remaining: null, percent: 50 } as never }),
      provider("b", { workbuddyCredits: { total: 1, used: null, remaining: 1 } as never })));
    expect(rows.map(row => row["CREDITS LEFT"])).toEqual(["unknown", "unknown"]);
  });

  test("balances, an unlimited plan and WorkBuddy credits keep their own units", () => {
    const usd = { used: 12, limit: 40, remaining: 28, percent: 30 };
    const [balance, unlimited, workbuddy] = table(snapshot(
      provider("a", { creditsUsd: usd, windows: [window("credits", 30, { resetAt: NOW + 48 * HOUR })] }),
      provider("b", { creditsUsd: { used: 0, limit: 0, remaining: 0, percent: 0, unlimited: true } }),
      provider("c", { workbuddyCredits: { total: 500, used: 125.5, remaining: 374.5, frozen: 0, groups: [] } }),
    ));
    expect(balance).toMatchObject({ "CREDITS LEFT": "$28.00 left", "RESETS IN": "credits expire 2d", STATUS: "[ok]" });
    expect(unlimited!["CREDITS LEFT"]).toBe("unlimited");
    expect(workbuddy).toMatchObject({ "CREDITS LEFT": "374.50 credits left", STATUS: "[unknown]" });
  });

  test("header limits give one row per key and model, and an old counter without a reset sets no status", () => {
    const reading = { dimension: "requests" as const, window: "minute" as const, limit: 100, stale: false };
    const rows = table(snapshot(provider("mistral", { passiveKeyLimits: [
      { provider: "mistral", keyId: "k1", model: "small", windows: [{ ...reading, remaining: 0, observedAt: NOW - 1000 }] },
      { provider: "mistral", keyId: "k1", model: "large", windows: [{ ...reading, remaining: 0, observedAt: NOW - 120_000 }] },
      { provider: "mistral", keyId: "k1", model: "tiny", windows: [{ ...reading, remaining: 90, observedAt: NOW - HOUR, resetAt: NOW + HOUR }] },
      { provider: "mistral", keyId: "k1", model: "stale", windows: [{ ...reading, remaining: 0, observedAt: NOW - 1000, stale: true }] },
    ] })));
    expect(rows.map(row => [row.ACCOUNT, row.STATUS])).toEqual([
      ["k1 small", "[exhausted]"], ["k1 large", "[unknown]"], ["k1 tiny", "[ok]"], ["k1 stale", "[unknown]"],
    ]);
    expect(rows[2]!.OTHER).toBe("requests/minute 90 of 100 left, resets 1h");
  });

  test("an open key pool circuit shows even when only header limits are held", () => {
    const rows = table(snapshot(provider("groq", { circuitState: "open", passiveKeyLimits: [{ provider: "groq", keyId: "k", model: "m", windows: [] }] })));
    expect(rows[0]).toMatchObject({ ACCOUNT: "(provider)", STATUS: "[unknown] circuit open" });
  });

  test("terminal control bytes in a label are escaped", () => {
    const lines = quotaLines(snapshot(provider("p", { accounts: [account("\u001b[31mred", [])] })), { now: NOW });
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(lines[1]).toContain("\\x1b[31mred");
  });
});

describe("ocx quota on a Remote Link Child", () => {
  const KEY = `ocx_data_${"f".repeat(40)}`;
  const LINK_ID = `lnk_${"a".repeat(16)}`;
  const live = async () => ({ pid: process.pid, port: 10100, hostname: "127.0.0.1", source: "config", role: "client" }) as LiveProxy;

  function linked(reply: unknown) {
    writeFileSync(home.path("config.json"), JSON.stringify({
      port: 10100, providers: {}, defaultProvider: "openai", runtimeRole: "client",
      client: {
        serverUrl: "http://127.0.0.1:23458", managementUrl: "http://127.0.0.1:23458", managementTransport: "direct",
        transport: "link", link: { tunnelPort: 23458, linkId: LINK_ID }, selectedClients: ["codex"],
        tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "link-key-1", tokenFingerprint: serviceApiTokenFingerprint(KEY),
        protocolVersion: 1, connectedAt: "2026-10-01T00:00:00.000Z",
      },
    }));
    writeFileSync(home.path("service-api-token"), `${KEY}\n`, { mode: 0o600 });
    const seen: string[] = [];
    const fetchImpl = (async input => {
      const url = new Request(input).url;
      seen.push(url);
      return Response.json(url.endsWith("/api/providers") ? [{ name: "openai" }] : reply);
    }) as typeof fetch;
    return { seen, deps: { findLiveProxy: live, linkHome: { fetchImpl } } satisfies RuntimeApiDeps };
  }

  test("Codex threshold status reads only Home active state and policy writes stay local-only", async () => {
    const { seen, deps } = linked({ autoSwitchThreshold: 0, upstreamFailoverThreshold: 12, private: "not for output" });
    for (const args of [["openai"], ["openai", "status"]]) {
      output.mockClear();
      expect(await cmdPoolThreshold("failover", [...args, "--json"], deps)).toBe(0);
      expect(JSON.parse(printed())).toEqual({ ok: true, provider: "openai", upstreamFailoverThreshold: 12, enabled: true });
    }
    output.mockClear();
    expect(await cmdPoolThreshold("auto-switch", ["openai", "status", "--json"], deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual({ provider: "openai", autoSwitchThreshold: 0, enabled: false });
    expect(await cmdPoolThreshold("auto-switch", ["openai", "on"], deps)).toBe(1);
    expect(await cmdPoolThreshold("failover", ["openai", "0"], deps)).toBe(1);
    expect(await cmdPoolThreshold("auto-switch", ["xai", "status"], deps)).toBe(1);
    expect(seen).toEqual(Array(3).fill("http://127.0.0.1:23458/v1/link-management/api/codex-auth/active"));
  });

  test("Home threshold status refuses missing and out-of-range evidence", async () => {
    for (const reply of [{}, { autoSwitchThreshold: 101, upstreamFailoverThreshold: 21 }]) {
      const { seen, deps } = linked(reply);
      expect(await cmdPoolThreshold("auto-switch", ["openai", "status"], deps)).toBe(1);
      expect(await cmdPoolThreshold("failover", ["openai", "status"], deps)).toBe(1);
      expect(seen).toHaveLength(2);
      expect(printed()).toBe("");
    }
  });

  test("the Home answers and the machine column names it", async () => {
    const { seen, deps } = linked(snapshot(provider("openai", { accounts: [account("main", [window("weekly", 5)])] })));
    expect(await handleQuotaCommand(["--provider", "openai"], deps)).toBe(0);
    expect(seen).toEqual(["http://127.0.0.1:23458/v1/link-management/api/unified-quotas?provider=openai"]);
    const [header, row] = printed().split("\n");
    expect(header).toContain("MACHINE");
    expect(row!.slice(header!.indexOf("MACHINE"))).toStartWith("Home");
    output.mockClear();
    expect(await cmdAccountObservation("quota", ["openai", "--json"], deps)).toBe(0);
    expect(JSON.parse(printed()).providers[0].accounts[0].accountId).toBe("main");
    expect(seen.slice(1)).toEqual(["http://127.0.0.1:23458/v1/link-management/api/providers", seen[0]!]);
  });

  test("a standalone proxy that still answers here is not labelled as the Home", async () => {
    const { deps } = linked(snapshot());
    const local = runtime(snapshot(provider("openai", { accounts: [account("main", [])] })));
    const standalone = async () => ({ ...await live(), role: "standalone" }) as LiveProxy;
    expect(await handleQuotaCommand([], { ...deps, findLiveProxy: standalone, fetchImpl: local.deps.fetchImpl })).toBe(0);
    expect(printed()).not.toContain("MACHINE");
  });

  test("--refresh is refused with nothing sent", async () => {
    const { seen, deps } = linked(snapshot());
    expect(await handleQuotaCommand(["--refresh"], deps)).toBe(1);
    expect(await cmdAccountObservation("quota", ["openai", "--refresh"], deps)).toBe(1);
    expect(await cmdAccountObservation("diagnostics", ["xai"], deps)).toBe(1);
    expect(seen).toEqual([]);
    expect(failed()).toContain("GET /api/unified-quotas runs on the Home");
    // Remote-link child quota must not round 0.005000001 down to 0% left before flooring.
    const childLines = childQuotaLines([{
      id: LINK_ID, alias: "build-box",
      child: { acpQuota: {
        provider: "antigravity", status: "ok", source: "agy_usage_json", detail: null, receivedAt: NOW, ageMs: 60_000, fresh: true,
        groups: [{ family: "gemini", name: "Gemini", buckets: [
          { id: "near", window: "five_hour", remainingFraction: 0.005000001 },
          { id: "cut", window: "weekly", remainingFraction: 0.005 },
          { id: "drift", window: "other", remainingFraction: 0.92 },
        ] }],
      } } as never,
    }]);
    expect(childLines[1]).toBe("  Gemini: 5-hour 1% left, weekly 0% left, drift 92% left");
  });
});
