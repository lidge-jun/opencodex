import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cmdAccount } from "../../src/cli/account";
import type { AccountDeps } from "../../src/cli/account-api";
import { AccountOperationError, runAccountAction } from "../../src/cli/account-usage";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { runCatalogAction } from "../../src/cli/catalog-command-result";
import { noteCredentialArgv } from "../../src/cli/secret-args";
import { createTempHome, type TempHome } from "../helpers/temp-home";

/**
 * Every `ocx account` subcommand refuses arguments the same way: exit 2 before any request, and one
 * JSON object on stdout when `--json` is present. A new subcommand fails here until it has a row.
 */
const MISSING_IS_VALID = new Set(["list", "low-quota-events", "quota", "agy", "agy status", "agy list", "anthropic-reset-grants", "grok-reset-coupons",
  "main doctor", "main list", "main register", "main add", "main recover",
  "codex-app-server list", "codex-app-server quota", "grok-acp list", "grok-acp quota", "grok-legacy-oauth status",
  "grok-legacy-oauth login", "grok-legacy-oauth cancel", "grok-legacy-oauth quota", "claude-cli list", "claude-cli add",
  "claude-cli refresh-quota", "claude-cli settings", "vibe-acp list", "vibe-acp add", "vibe-acp settings"]);
const INVALID: Readonly<Record<string, readonly (readonly string[])[]>> = {
  list: [["--bogus"], ["no-such-provider"]],
  history: [["openai", "pool-a", "--limit", "201"], ["openai", "--pool-windows", "extra"]],
  "low-quota-events": [["--limit"], ["--limit", "-1"], ["--limit=1.5"], ["--limit=9007199254740992"], ["--limit=1", "--limit=2"], ["--bad"]],
  diagnostics: [["--refresh"], ["a", "b"], ["--bad"]],
  failover: [["anthropic", "3"], ["openai", "21"], ["openai", "-1"], ["openai", "2.5"], ["openai", "3", "extra"]],
  quota: [["--refresh", "--refresh"], ["openai", "extra"], ["--bogus"]],
  current: [["openai", "extra"], ["no-such-provider"]],
  use: [["openai"], ["no-such-provider", "a"]],
  clear: [["openai", "extra"], ["anthropic"]],
  refresh: [["openai", "extra"], ["no-such-provider"]],
  "auto-switch": [["openai"], ["openai", "threshold", "101"], ["openai", "threshold", "101", "--account", "a"], ["anthropic", "on"]],
  alias: [["openai", "a"], ["openai", "main", "name"], ["openai", "a", "auto"]],
  "preserve-signed-in": [["anthropic"], ["openai", "off", "--apply-to-bound"]],
  priority: [["openai"], ["openai", "a", "101"], ["no-such-provider", "a"]],
  pause: [["openai"], ["openai", "a", "--if-healthy"]],
  resume: [["openai"], ["openai", "a", "extra"]],
  "reset-affinity": [["openai"], ["anthropic", "extra"]],
  "pause-exhausted": [["anthropic"], ["openai", "extra"]],
  routes: [["openai"], ["anthropic", "--clear", "--file", "x"], ["anthropic", "--file", "/nonexistent/routes.json"]],
  pool: [["anthropic", "--native-messages", "yes"], ["openai", "--native-messages", "on"],
    ["kiro", "--max-concurrent-per-account", "0"], ["kiro", "--max-concurrent-per-account", "101"],
    ["kiro", "--max-concurrent-per-account", "1.2"], ["openai", "--max-concurrent-per-account", "3"],
    ["deepseek", "--cache-affinity", "unknown"], ["openai", "--cache-affinity", "auto"],
    ["kiro", "--failover-threshold", "2"], ["openai", "--failover-threshold", "21"],
    ["openai", "--failover-threshold", "-1"], ["openai", "--failover-threshold", "2.5"],
    ["openai", "--threshold", "101"], ["openai", "--bogus"]],
  credits: [["openai", "a"], ["openai", "a", "maybe"]],
  "use-remaining": [["openai", "a"], ["openai", "a", "maybe"]],
  "quota-activation": [["openai", "a", "on"], ["openai", "a", "--window", "monthly", "on"]],
  login: [["openai", "--bogus"], ["anthropic", "--device"], ["openai", "--open-browser", "maybe"]],
  reauth: [["openai", "--bogus"], ["anthropic", "--add-account", "on"]],
  code: [["openai", "--code"], ["openai", "one", "two"]],
  cancel: [["openai"], ["anthropic", "extra"]],
  remove: [["openai"], ["openai", "a"], ["openai", "main", "--yes"]],
  "clear-cooldown": [["openai"], ["xai", "a"]],
  probe: [["anthropic"], ["google-antigravity", "a", "extra"]],
  "add-key": [["openai"], ["no-such-provider"]],
  import: [["openai"], ["google-antigravity", "--format", "other"], ["google-antigravity", "--format", "cockpit-tools"]],
  "import-orca": [["--source", "x"], ["--bogus"]],
  agy: [["bogus"], ["use"], ["remove"], ["login"], ["use", "../x"], ["login", "../x"], ["login", "a", "b"], ["remove", "default"], ["add", "Not Valid"], ["add", "a", "b"]],
  "agy status": [["--bogus"], ["--provider"], ["extra"]],
  "agy list": [["--bogus"], ["extra"]],
  "codex-app-server list": [["extra"], ["--bogus"]],
  "codex-app-server add": [["default"], ["Not Valid"], ["a", "b"]],
  "codex-app-server use": [["default"], ["a", "b"]],
  "codex-app-server label": [["a"], ["a", "b", "c"]],
  "codex-app-server remove": [["a"], ["default", "--yes"]],
  "codex-app-server quota": [["default"], ["a", "b"]],
  "grok-acp list": [["extra"], ["--bogus"]],
  "grok-acp add": [["default"], ["../x"]],
  "grok-acp use": [["a", "b"]],
  "grok-acp label": [["default"], ["a", "b", "c"]],
  "grok-acp remove": [["a"], ["default", "--yes"]],
  "grok-acp quota": [["a", "b"], ["--bogus"]],
  "grok-legacy-oauth status": [["extra"], ["--flow"]],
  "grok-legacy-oauth login": [["extra"], ["--add-account", "maybe"], ["--id", "a", "--add-account", "on"]],
  "grok-legacy-oauth cancel": [["extra"], ["--flow"]],
  "grok-legacy-oauth quota": [["extra"], ["--id"]],
  "claude-cli list": [["extra"], ["--bogus"]],
  "claude-cli add": [["default"], ["a", "b"]],
  "claude-cli use": [["a", "b"], ["../x"]],
  "claude-cli label": [["a"], ["a", "x".repeat(65)]],
  "claude-cli remove": [["a"], ["default", "--yes"]],
  "claude-cli refresh-quota": [["a", "b"], ["--bogus"]],
  "claude-cli settings": [["--strategy", "x"], ["--delegation-mode", "x"], ["--auto-quota-probe", "x"]],
  "vibe-acp list": [["extra"], ["--bogus"]],
  "vibe-acp add": [["name"], ["--label"]],
  "vibe-acp use": [["a", "b"], ["../x"]],
  "vibe-acp label": [["a"], ["a", "x".repeat(65)]],
  "vibe-acp clear-cooldown": [["a", "b"]],
  "vibe-acp remove": [["a"], ["default", "--yes"]],
  "vibe-acp settings": [["--strategy", "x"], ["--pinned-profile", "../x"], ["--restrict-to-local-interactive", "x"]],
  "reset-credits": [
    ["main", "--consume"], ["main", "extra"], ["main", "--yes"], ["--consume", "--yes"],
    ["main", "--consume", "--yes"], ["main", "--operation-id", "old"], ["main", "--credit-id", "old"],
    ["main", "--account-receipt", "old"], ["main", "--confirm-account", "--yes"],
  ],
  "grok-reset-coupons": [
    ["--consume"], ["a", "extra"], ["--yes"], ["--consume", "--yes"], ["main", "--consume", "--yes"],
    ["main", "--token-id", "old"], ["--operation-id", "old"], ["--consume=yes"],
  ],
  "anthropic-reset-grants": [["a", "extra"], ["--provider", "other"]],
  "main doctor": [["extra"], ["--yes"]],
  "main list": [["extra"], ["--rollback"]],
  "main register": [["--bogus"], ["work", "extra"], ["x".repeat(65)]],
  "main add": [["--bogus"], ["work", "extra"], ["x".repeat(65)]],
  "main reauth": [["--device", "extra"], ["--device", "--yes"]],
  "main reauth status": [["--device", "--flow", "f"]],
  "main reauth cancel": [["--flow", "f", "--no-wait"]],
  "main switch": [["work"], ["work", "extra", "--yes"]],
  "main recover": [["--rollback"], ["extra"]],
};
const declared = CAPABILITIES.filter(row => row.command[0] === "account").map(row => row.command.slice(1).join(" "));

let home: TempHome;
let stdout: ReturnType<typeof spyOn>, stderr: ReturnType<typeof spyOn>, network: ReturnType<typeof spyOn>;
beforeEach(() => {
  home = createTempHome("ocx-account-usage-");
  stdout = spyOn(console, "log").mockImplementation(() => {});
  stderr = spyOn(console, "error").mockImplementation(() => {});
  network = spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("Network denied"); });
});
afterEach(() => { network.mockRestore(); stdout.mockRestore(); stderr.mockRestore(); home.remove(); });

const deps = (calls: string[]): AccountDeps => ({
  baseUrl: "http://127.0.0.1:1",
  fetchImpl: (async input => { calls.push(String(input)); return Response.json({}); }) as typeof fetch,
  loadConfigImpl: () => ({ port: 10100, defaultProvider: "openai", providers: {} }) as never,
});

const cases = Object.entries(INVALID).flatMap(([command, rows]) =>
  [...(MISSING_IS_VALID.has(command) ? [] : [[]]), ...rows].map(args => [command, args] as const));

describe("ocx account usage errors", () => {
  test("every declared subcommand has a row", () => {
    expect(declared.filter(command => !Object.hasOwn(INVALID, command))).toEqual([]);
    expect(Object.keys(INVALID).filter(command => !declared.includes(command) && command !== "main reauth")).toEqual([]);
  });

  test.each(cases)("%s %j exits 2 with prose on stderr and nothing sent", async (command, args) => {
    const calls: string[] = [];
    expect(await cmdAccount([...command.split(" "), ...args], deps(calls))).toBe(2);
    expect(calls).toEqual([]);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalled();
  });

  test.each(cases)("%s %j --json exits 2 with one JSON object on stdout", async (command, args) => {
    const calls: string[] = [];
    expect(await cmdAccount([...command.split(" "), ...args, "--json"], deps(calls))).toBe(2);
    expect(calls).toEqual([]);
    expect(stdout).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(stdout.mock.calls[0]![0] as string) as Record<string, unknown>;
    expect(printed).toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(String(printed.error).length).toBeGreaterThan(0);
    expect(String(printed.error)).not.toStartWith("Error:");
    if (printed.usage !== undefined) expect(String(printed.usage)).toStartWith(`ocx account ${command.split(" ")[0]}`);
    expect(stderr).not.toHaveBeenCalled();
  });

  test("reset inspection errors never repeat obsolete selector values", async () => {
    const calls: string[] = [];
    for (const [command, flag] of [["reset-credits", "--account-receipt"], ["grok-reset-coupons", "--token-id"]]) {
      for (const args of [[flag, "private-operand"], [flag + "=private-operand", "--json"]]) {
        expect(await cmdAccount([command, "main", "--consume", "--yes", ...args], deps(calls))).toBe(2);
      }
    }
    expect(calls).toEqual([]);
    expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls])).not.toContain("private-operand");
  });

  test.each([[[]], [["bogus"]]])("account %j without a known subcommand exits 2 in both forms", async args => {
    expect(await cmdAccount(args, deps([]))).toBe(2);
    expect(stdout).not.toHaveBeenCalled();
    expect(await cmdAccount([...args, "--json"], deps([]))).toBe(2);
    expect(JSON.parse(stdout.mock.calls[0]![0] as string)).toMatchObject({ ok: false, code: "invalid_arguments" });
  });

  test("a named account that does not exist exits 4, also in JSON", async () => {
    const roster: AccountDeps = { ...deps([]), fetchImpl: (async () => Response.json({ accounts: [] })) as unknown as typeof fetch };
    for (const args of [["pause", "openai", "nope"], ["remove", "openai", "nope", "--yes"], ["pause", "xai", "nope"], ["credits", "openai", "nope", "on"],
      ["use-remaining", "openai", "nope", "on"], ["quota-activation", "openai", "nope", "--window", "weekly", "on"], ["auto-switch", "openai", "on", "--account", "nope"]]) {
      stdout.mockClear();
      expect(await cmdAccount([...args, "--json"], roster)).toBe(4);
      expect(JSON.parse(stdout.mock.calls[0]![0] as string)).toMatchObject({ ok: false, code: "account_not_found" });
    }
  });

  test("remove keeps the proxy's not-found and conflict codes", async () => {
    for (const [status, code] of [[404, 4], [409, 5], [500, 1]] as const) {
      const fetchImpl = (async (_input, init) => init?.method === "DELETE" ? Response.json({ error: "refused" }, { status })
        : Response.json({ accounts: [{ id: "a" }], activeAccountId: "a" })) as typeof fetch;
      expect(await cmdAccount(["remove", "xai", "a", "--yes"], { ...deps([]), fetchImpl })).toBe(code);
    }
  });

  test("a credential typed as an operand never reaches stdout", async () => {
    const secret = "synthetic-private-value";
    try {
      for (const args of [["remove", "--token", secret], ["use", "--api-key", secret], [`--token=${secret}`], ["remove", "openai", "--token", secret]]) {
        stdout.mockClear();
        noteCredentialArgv(["account", ...args, "--json"]);
        expect(await cmdAccount([...args, "--json"], deps([]))).toBe(2);
        expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls])).not.toContain(secret);
      }
    } finally { noteCredentialArgv([]); }
  });

  test("a failed operation is not reported as a usage error", async () => {
    const run = () => runAccountAction("login", ["--json"], async () => { throw new AccountOperationError("login timed out"); }, runCatalogAction);
    expect(await run()).toBe(1);
    expect(stderr.mock.calls).toEqual([["Error: login timed out"]]);
    expect(stdout).not.toHaveBeenCalled();
  });
});

test.each([["strategy", "openai", "quota"], ["sticky", "openai", "4"]])(
  "retired pool form %s %s %s cannot reach a writer", async (...args) => {
    const calls: string[] = [];
    expect(await cmdAccount([...args, "--json"], deps(calls))).toBe(2);
    expect(calls).toEqual([]);
    expect(JSON.parse(stdout.mock.calls[0]![0] as string)).toMatchObject({ ok: false, code: "invalid_arguments" });
  });
