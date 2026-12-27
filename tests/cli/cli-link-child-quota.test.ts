import { describe, expect, spyOn, test } from "bun:test";
import { runLinkCommand, type LinkCliDeps } from "../../src/cli/link";
import { childQuotaLines, validateChildOps } from "../../src/cli/link-status-child";
import { validateStatus } from "../../src/cli/link";
import { decodeChildAcpQuota } from "../../src/link/child-quota-advert";
import { parseChildOps } from "../../gui/src/remote-link-child-ops-api";
import { formatQuotaSharePercent } from "../../gui/src/quota/unified-model";

// P16-01: a row's child.acpQuota in `ocx link status`, in the JSON document and as lines for a person.

const LINK = "lnk_0123456789abcdef";
const RESET = Date.parse("2026-12-28T03:00:00.000Z");
const quota = (over: Record<string, unknown> = {}) => ({
  provider: "antigravity", status: "ok", source: "agy_usage_json", detail: null, receivedAt: 1_796_000_000_000, ageMs: 180_000, fresh: true,
  groups: [
    { family: "gemini", name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "five_hour", remainingFraction: 0.29, resetAtMs: RESET }, { id: "gemini-weekly", window: "weekly", remainingFraction: 1 }] },
    { family: "other", name: "Cap", informational: true, buckets: [{ id: "spend-cap", window: "other", remainingFraction: 0.004 }] },
  ], ...over });
const child = (extra: Record<string, unknown> = {}) => ({
  homeVersion: "2.100.0", runningVersion: null, installedVersion: null, installKind: "ocx-child", versionSkew: "unknown",
  update: { route: "replant", reason: "ocx-child", observedAt: null }, catalog: { state: "unknown", pulledAt: null, homeChangedAt: null }, codex: null,
  activity: { idle: true, inFlight: 0, lastDataEndAt: null }, activeJob: null, lastOperation: null, ...extra });
const link = (acpQuota?: unknown) => ({ id: LINK, alias: "build-box", child: validateChildOps(child(acpQuota === undefined ? {} : { acpQuota }), 0) });

describe("reading child.acpQuota", () => {
  test("absent stays absent; a current Home's block passes through unchanged", () => {
    expect(validateChildOps(child(), 0)).not.toHaveProperty("acpQuota");
    expect(validateChildOps(child({ acpQuota: quota() }), 0).acpQuota).toEqual(quota() as never);
  });

  test("a later Home may add keys and words: keys are dropped, words read unknown", () => {
    const view = validateChildOps(child({ acpQuota: quota({ status: "paused", source: "new", extra: 1,
      groups: [{ family: "nova", name: "Nova", extra: 1, buckets: [{ id: "n", window: "monthly", remainingFraction: 0.5, extra: 1 }] }] }) }), 0).acpQuota;
    expect(view).toMatchObject({ status: "unknown", source: "unknown", groups: [{ family: "unknown", name: "Nova", buckets: [{ id: "n", window: "unknown", remainingFraction: 0.5 }] }] });
    expect(JSON.stringify(view)).not.toContain("extra");
  });

  test("the longest text the Home admits is read whole, by the CLI and the dashboard", () => {
    // Two UTF-16 units a character: a limit counted in units refuses what the Home counted in characters.
    const wide = (count: number) => "\u{1F600}".repeat(count);
    const advert = { schema: "ocx.child.acp_quota/1", provider: wide(64), status: "ok", checkedAtMs: 1, detail: wide(160),
      groups: [{ family: "gemini", name: wide(80), buckets: [{ id: wide(80), window: "other", remainingFraction: 1 }] }] };
    const admitted = decodeChildAcpQuota(Buffer.from(JSON.stringify(advert)).toString("base64url"))!;
    const sent = quota({ provider: admitted.provider, detail: admitted.detail, groups: admitted.groups });
    expect(validateChildOps(child({ acpQuota: sent }), 0).acpQuota).toEqual(sent as never);
    expect(parseChildOps(child({ acpQuota: sent }))!.acpQuota).toMatchObject({ provider: wide(64), detail: wide(160), groups: [{ name: wide(80), buckets: [{ id: wide(80) }] }] });
  });

  test.each<[string, unknown]>([
    ["acpQuota", null], ["acpQuota.provider", quota({ provider: 1 })], ["acpQuota.groups", quota({ groups: {} })], ["acpQuota.fresh", quota({ fresh: "yes" })],
    ["acpQuota.ageMs", quota({ ageMs: -1 })],
    ["acpQuota.groups.0.buckets.0.remainingFraction", quota({ groups: [{ family: "gemini", name: "G", buckets: [{ id: "g", window: "weekly", remainingFraction: 2 }] }] })],
    ["acpQuota.detail", quota({ detail: "x".repeat(257) })],
  ])("a wrong %s reads null and costs neither the row's other facts nor the other links", (_field, value) => {
    const activeJob = { jobId: "ljob_0123456789abcdef", op: "sync", state: "running" };
    const row = (id: string, acpQuota: unknown) => ({ id, alias: "a", direction: "hub-initiated", state: "connected", since: "2026-12-01T00:00:00.000Z", reason: null, tunnelPort: 2222,
      child: child({ acpQuota, activeJob }) });
    const status = validateStatus({ role: "home", listener: { state: "listening", port: 19100 }, links: [row(LINK, value), row("lnk_fedcba9876543210", quota())], child: null });
    expect(status.links.map(link => link.child!.acpQuota)).toEqual([null, quota()] as never);
    expect(status.links.map(link => link.child!.activeJob)).toEqual([activeJob, activeJob] as never);
    expect(childQuotaLines([{ id: LINK, alias: "a", child: status.links[0]!.child }])).toEqual([`a (${LINK}): this ocx version cannot read the quota this Child reported`]);
  });
});

describe("the lines for a person", () => {
  test("each window with what is left", () => {
    expect(childQuotaLines([link(), link(quota())])).toEqual([
      `build-box (${LINK}): Antigravity quota on this Child, received 3 min ago`,
      "  Gemini Models: 5-hour 29% left (resets 2026-12-28T03:00:00.000Z), weekly 100% left",
      "  Cap (information only): spend-cap 0% left",
    ]);
  });

  test("the percent left is the one the dashboard shows", () => {
    for (let step = 0; step <= 1_000; step += 1) {
      const remainingFraction = step / 1_000;
      const line = childQuotaLines([link(quota({ groups: [{ family: "other", name: "G", buckets: [{ id: "b", window: "other", remainingFraction }] }] }))])[1];
      // The input RemoteLinkChildQuota.tsx hands the shared bar.
      expect(line).toBe(`  G: b ${formatQuotaSharePercent(Math.round((1 - remainingFraction) * 1e8) / 1e6, { mode: "remaining" })}% left`);
    }
  });

  test("an old report says so, and a status without limits is named", () => {
    expect(childQuotaLines([link(quota({ fresh: false, ageMs: 7_200_000, status: "needs_login", groups: [], detail: "Sign in" }))])).toEqual([
      `build-box (${LINK}): Antigravity quota on this Child, received 2 h ago (outdated)`, "  not signed in on the Child: Sign in"]);
    expect(childQuotaLines([link(quota({ groups: [] }))])[1]).toBe("  no limits reported");
  });

  test("text from the Child cannot steer the terminal, and an impossible reset is left out", () => {
    const lines = childQuotaLines([link(quota({ groups: [{ family: "other", name: "a\u202eb\u001b[2J", buckets: [{ id: "x", window: "other", remainingFraction: 0, resetAtMs: 9e15 }] }] }))]);
    expect(lines[1]).toBe("  a\\u202eb\\x1b[2J: x 0% left");
  });
});

describe("ocx link status", () => {
  async function run(args: string[], terminal: boolean) {
    const row = { id: LINK, alias: "build-box", direction: "client-initiated", state: "connected", since: "2026-12-01T00:00:00.000Z", reason: null, tunnelPort: 2222, child: child({ acpQuota: quota() }) };
    const deps: LinkCliDeps = { baseUrl: "http://127.0.0.1:19101", readAdminToken: () => "ocx_admin_test-token", stdoutIsTerminal: () => terminal,
      fetchImpl: (async () => Response.json({ role: "home", listener: { state: "listening", port: 19100 }, links: [row], child: null })) as unknown as typeof fetch };
    const out: string[] = [], err: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => { out.push(parts.join(" ")); });
    const write = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write);
    try { expect(await runLinkCommand(["status", ...args], deps)).toBe(0); } finally { log.mockRestore(); write.mockRestore(); }
    return { out, err };
  }

  test("stdout is the same JSON document in every case; only a person at a terminal gets the lines, on stderr", async () => {
    const [json, piped, person] = [await run(["--json"], true), await run([], false), await run([], true)];
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!).links[0].child.acpQuota).toEqual(quota());
    expect(piped.out).toEqual(json.out);
    expect(person.out).toEqual(json.out);
    expect(json.err).toEqual([]);
    expect(piped.err).toEqual([]);
    expect(person.err.join("")).toContain("Gemini Models: 5-hour 29% left");
  });
});
