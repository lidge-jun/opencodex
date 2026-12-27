import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { Readable } from "node:stream";
import { handleAgentCommand } from "../../src/cli/agent";
import { cmdAccount } from "../../src/cli/account";
import { CAPABILITIES } from "../../src/cli/capabilities";
import type { Capability } from "../../src/cli/capability-types";
import { handleModelsRuntimeCommand } from "../../src/cli/models-runtime";
import { handleProviderCommand } from "../../src/cli/provider";
import { handleSystemCommand } from "../../src/cli/system-command";
import { MANAGEMENT_ROUTES } from "../../src/server/management/route-registry";
import { scanNameUses, scanWriteFields, type ParameterBody, type TrackedEndpoint } from "../helpers/gui-write-fields";
import { repoPath, repoRoot } from "../helpers/repo-root";

/**
 * The dashboard and the CLI write the same two settings endpoints, and a field added to one of them
 * used to reach the dashboard only. This gate lists every top-level field the dashboard sends and
 * requires a dedicated CLI option that really sends it, or a dated row in the follow-up ledger. Generic
 * commands such as `ocx config set` do not count as covered, and the ledger names them.
 */
const LEDGER = "devlog/_plan/261227_cli_gui_parity/020_followups.md";
const SETTINGS = "PUT /api/settings";
const PROVIDERS = "PATCH /api/providers";
const ENDPOINTS: readonly TrackedEndpoint[] = [
  { method: "PUT", path: "/api/settings" },
  { method: "PATCH", path: "/api/providers" },
];

/** Bodies that reach the request as a parameter or a computed key, and where their fields are declared. */
const PARAMETER_BODIES: readonly ParameterBody[] = [
  { file: "gui/src/pages/use-dashboard-data.ts", endpoint: SETTINGS, expression: "[key]",
    source: { kind: "type", file: "gui/src/pages/use-dashboard-data.ts", name: "CodexPreference" } },
  { file: "gui/src/components/main-hard-lock-banner.tsx", endpoint: SETTINGS, expression: "body",
    source: { kind: "calls", name: "act" } },
  { file: "gui/src/pages/use-providers-crud.ts", endpoint: PROVIDERS, expression: "patch",
    source: { kind: "type", file: "gui/src/components/provider-workspace/types.ts", name: "ProviderUpdatePatch" } },
];

/** Files that name a tracked URL outside a request call, with the count. Each is a plain GET. */
const READ_ONLY_REFERENCES = new Map([["gui/src/pages/dashboard-core-poll.ts", 1]]);

type Runtime = { deps: { baseUrl: string; stdinImpl?: Readable } };
type Covered = Readonly<{
  /** Declared capability path. */
  command: string;
  /** Declared option that carries the field; omitted when an operand or the command itself does. */
  option?: string;
  /** Arguments after the command path that make the real handler send the field. */
  argv: readonly string[];
  /** Piped input for an option that never accepts its value as an argument. */
  stdin?: string;
  /** The route and field that carry the value when the tracked endpoint always refuses this field. */
  via?: Readonly<{ endpoint: string; field: string }>;
}>;
type Owed = Readonly<{
  topic: string;
  since: string;
  /** The name is an ordinary word, so only modules that call the endpoint are searched for it. */
  commonWord?: boolean;
  /** Endpoint modules that use the same word for something else, with the exact number of uses. */
  otherUses?: Readonly<Record<string, number>>;
}>;

const system = (option: string, value: string): Covered =>
  ({ command: "system settings", option, argv: [option, value, "--json"] });
const edit = (option: string, value: string, name = "ark"): Covered =>
  ({ command: "provider edit", option, argv: [name, option, value, "--json"] });

const COVERED: Readonly<Record<string, Readonly<Record<string, Covered>>>> = {
  [SETTINGS]: {
    codexAutoStart: system("--auto-start", "on"),
    codexDesktopAuthless: system("--desktop-authless", "on"),
    codexClientCompaction: system("--client-compaction", "on"),
    showCodexCredits: system("--show-codex-credits", "on"),
    codexAccountPickerEnabled: system("--account-picker", "on"),
    codexMainAccountHardLock: system("--main-account-hard-lock", "on"),
    codexMainAccountHardLockThresholds: { command: "system settings", option: "--main-account-hard-lock-short",
      argv: ["--main-account-hard-lock-short", "90", "--main-account-hard-lock-long", "95", "--json"] },
    codexMainAccountHardLockUnlock: system("--main-account-hard-lock-unlock", "short"),
    codexMainAccountHardLockResume: system("--main-account-hard-lock-resume", "short"),
    ultraFastTier: system("--ultra-fast-tier", "on"),
    ultraFastAccountIds: system("--ultra-fast-accounts", "all"),
    fastRows: system("--fast-rows", "on"),
    replayRefusalRetryable: system("--replay-refusal-retryable", "on"),
    autoSpeed: system("--auto-speed", "on"),
    codexMainAccountHardLockFallback: system("--main-account-hard-lock-fallback-model", "p/a"),
    compactionAdditionalInstructions: system("--compaction-instructions", "text"),
    compactionRecovery: { command: "system settings", option: "--compaction-recovery", argv: ["--compaction-recovery", "on", "--compaction-recovery-model", "p/a", "--json"] },
    expectedCompactionRecoveryRevision: { command: "system settings", option: "--expected-revision",
      argv: ["--compaction-recovery", "clear", "--expected-revision", "r1", "--json"] },
    reasoningRetention: system("--reasoning-retention", "on"),
    codexQuotaAutoRefresh: { command: "account quota-activation", option: "--window", argv: ["openai", "a", "--window", "weekly", "on", "--json"] },
    memoryModels: { command: "agent memory-models set", option: "--extract-model", argv: ["--extract-model", "p/a", "--json"] },
    compactionRouting: { command: "agent compaction-routing set", option: "--model", argv: ["--model", "p/a", "--json"] },
  },
  [PROVIDERS]: {
    setDefault: { command: "provider set-default", option: "--live", argv: ["ark", "--live", "--json"] },
    adapter: edit("--adapter", "openai-chat"),
    baseUrl: edit("--base-url", "https://example.test/v1"),
    defaultModel: edit("--default-model", "m"),
    apiKeyTransport: edit("--api-key-transport", "bearer"),
    authMode: edit("--auth-mode", "key"),
    note: edit("--note", "text"),
    disabled: edit("--enabled", "off"),
    allowPrivateNetwork: edit("--allow-private-network", "on"),
    liveModels: edit("--live-models", "on"),
    upstreamHttpVersion: edit("--upstream-http-version", "http1.1"),
    fastEnabled: edit("--fast", "on"),
    contextWindow: edit("--context-window", "200000"),
    xaiResponsesOptIn: edit("--xai-chat", "on", "xai"),
    requestPacing: { command: "provider pacing", option: "--rpm", argv: ["ark", "--rpm", "30", "--json"] },
    codexAccountMode: { command: "provider account-mode", argv: ["pool", "--json"] },
    project: edit("--project", "my-project"),
    location: edit("--location", "us-central1"),
    // The dashboard type names apiKey, but the PATCH answers 400 for it and points at the key endpoints.
    // cli-provider-edit-fields.test.ts pins that refusal, so this entry fails if the server starts accepting it.
    apiKey: { command: "provider edit", option: "--api-key-stdin", argv: ["ark", "--api-key-stdin", "--json"],
      stdin: "synthetic-replacement\n", via: { endpoint: "POST /api/providers/keys", field: "key" } },
    preserveResponsesReasoningContent: edit("--preserve-responses-reasoning", "on"),
    transientRetryOn5xx: edit("--transient-retry", '{"attempts":3}'),
    codexDaybreakModel: edit("--daybreak-model", "gpt-5.6", "openai"),
    modelContextWindows: edit("--model-context-window", "m=200000"),
    openRouterRouting: edit("--openrouter-routing", '{"order":["anthropic"]}'),
    modelOpenRouterRouting: edit("--model-openrouter-routing", 'a/b={"only":["anthropic"]}'),
    autoReviewModel: edit("--auto-review-model", "m"),
    autoReviewModelOverrides: edit("--auto-review-override", "m=other/reviewer"),
    restrictToLocalInteractive: edit("--restrict-to-local-interactive", "on", "antigravity-acp"),
    quotaPolling: edit("--quota-polling", "off", "antigravity-acp"),
    accountPoolStrategy: edit("--account-pool-strategy", "round-robin", "antigravity-acp"),
  },
};

const owed = (topic: string, more: Partial<Owed> = {}): Owed => ({ topic, since: "2026-12-27", ...more });

const OWED: Readonly<Record<string, Readonly<Record<string, Owed>>>> = {
  [SETTINGS]: {},
  [PROVIDERS]: {},
};

/** Routes the ledger owed as commands. Each names the command that now sends it. */
const COVERED_ROUTES: Readonly<Record<string, Covered>> = {
  "GET /api/unified-quotas": { command: "account quota", argv: ["openai", "--json"] },
  "GET /api/codex-auth/low-quota-events": { command: "account low-quota-events", argv: ["--json"] },
  "PUT /api/pool/settings": { command: "account failover", argv: ["openai", "3", "--json"] },
  "GET /api/antigravity-acp/accounts": { command: "account agy status", argv: ["--json"] },
  "POST /api/model-discovery/acknowledge": { command: "models acknowledge", argv: ["ark/new", "--json"] },
  "GET /api/system/windows-replace-retries": { command: "system diagnostics windows-replace-retries", argv: ["--json"] },
};

type GateInput = Readonly<{
  endpoint: string;
  sent: Iterable<string>;
  covered: Readonly<Record<string, Covered>>;
  owed: Readonly<Record<string, Owed>>;
  capabilities: readonly Capability[];
  ledger: string;
  /** Modules that use each owed name as data with their counts, and the modules that call the endpoint. */
  uses: ReadonlyMap<string, ReadonlyMap<string, number>>;
  endpointModules: ReadonlySet<string>;
}>;

/** Everything wrong with one endpoint's tables. Pure, so each failure has a fixture below. */
function gateProblems(input: GateInput): string[] {
  const { endpoint, covered, owed: debts } = input;
  const problems: string[] = [];
  const sent = new Set(input.sent);
  for (const field of sent) {
    if (!Object.hasOwn(covered, field) && !Object.hasOwn(debts, field)) {
      problems.push(`${endpoint} ${field}: the dashboard sends it and no CLI option is recorded. Add the option, or an owed entry with a ledger row`);
    }
  }
  for (const [field, entry] of Object.entries(covered)) {
    if (Object.hasOwn(debts, field)) problems.push(`${endpoint} ${field}: both covered and owed`);
    if (!sent.has(field)) problems.push(`${endpoint} ${field}: covered, but the dashboard no longer sends it`);
    const capability = input.capabilities.find(row => row.command.join(" ") === entry.command);
    if (!capability) { problems.push(`${endpoint} ${field}: no capability ${entry.command}`); continue; }
    const carrier = entry.via?.endpoint ?? endpoint;
    if (!capability.routes.some(route => `${route.method} ${route.path}` === carrier)) problems.push(`${endpoint} ${field}: ${entry.command} does not declare ${entry.via ? carrier : "this route"}`);
    if (entry.option !== undefined) {
      if (!capability.flags.some(flag => flag.name === entry.option)) problems.push(`${endpoint} ${field}: ${entry.command} does not declare ${entry.option}`);
      if (!entry.argv.includes(entry.option)) problems.push(`${endpoint} ${field}: the example does not use ${entry.option}`);
    }
  }
  for (const [field, entry] of Object.entries(debts)) {
    if (!sent.has(field)) problems.push(`${endpoint} ${field}: owed, but the dashboard no longer sends it`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.since)) problems.push(`${endpoint} ${field}: no date`);
    if (!input.ledger.includes(`| \`${endpoint}\` | \`${field}\` | ${entry.topic} | ${entry.since} | `)) problems.push(`${endpoint} ${field}: no matching ledger row`);
    const allowed = entry.otherUses ?? {};
    const found = new Map([...input.uses.get(field) ?? []].filter(([file]) => !entry.commonWord || input.endpointModules.has(file)));
    for (const [file, count] of found) {
      if (count !== (allowed[file] ?? 0)) problems.push(`${endpoint} ${field}: ${file} uses it ${count} time(s), ${allowed[file] ?? 0} recorded. If a command sends it now, move it to the covered table`);
    }
    for (const file of Object.keys(allowed)) if (!found.has(file)) problems.push(`${endpoint} ${field}: ${file} no longer uses the word`);
  }
  return problems;
}

function readTree(root: string, keep: (name: string) => boolean): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = `${directory}${sep}${name}`;
      if (statSync(path).isDirectory()) walk(path);
      else if (keep(name)) files.set(relative(repoRoot(), path).split(sep).join("/"), readFileSync(path, "utf8"));
    }
  };
  walk(repoPath(...root.split("/")));
  return files;
}

const gui = readTree("gui/src", name => /\.tsx?$/.test(name));
/** Metadata files describe options in prose, so they say nothing about what a command sends. */
const cli = readTree("src/cli", name => name.endsWith(".ts") && !name.endsWith(".d.ts")
  && !name.startsWith("capabilit") && name !== "registry.ts");
const ledger = readFileSync(repoPath(...LEDGER.split("/")), "utf8");
const scan = scanWriteFields(gui, ENDPOINTS, PARAMETER_BODIES, READ_ONLY_REFERENCES);

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterAll(() => { for (const server of servers) server.stop(true); });

/** A loopback proxy stand-in that records bodies and echoes writes, so confirming reads see them. */
function recorder(): Runtime & { bodies: Array<{ key: string; body: Record<string, unknown> }>; requests: string[] } {
  const requests: string[] = [];
  const bodies: Array<{ key: string; body: Record<string, unknown> }> = [];
  // Partial edits read these blocks first, as the proxy reports them when nothing is stored.
  const state: Record<string, unknown> = { codexMainAccountHardLockFallback: null, compactionRecovery: null,
    compactionRecoveryRevision: "r1", reasoningRetention: null };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if (request.method === "GET") {
        if (url.pathname === "/api/providers") return Response.json([{ name: "openai" }]);
        if (url.pathname === "/api/unified-quotas") return Response.json({ schema: "ocx.unified-quotas/1", generatedAt: Date.now(), providers: [], passiveKeyLimits: [] });
        if (url.pathname === "/api/codex-auth/low-quota-events") return Response.json({ events: [] });
        if (url.pathname === "/api/pool/settings") return Response.json({ provider: "openai", kind: "codex", supported: [],
          enabled: null, enabledEffective: true, strategy: "quota", stickyLimit: 1, autoSwitchThreshold: 80,
          upstreamFailoverThreshold: 3, quotaWindow: null, maxConcurrentPerAccount: null, routes: null });
        if (url.pathname === "/api/codex-auth/accounts") return Response.json({ accounts: [{ id: "a", alias: "a", email: "a@example.test" }] });
        if (url.pathname === "/api/providers/keys") return Response.json({ activeId: "k1", keys: [] });
        if (url.pathname === "/api/model-discovery") return Response.json({ providers: { ark: {} }, recentArrivals: { ark: [{ id: "new" }] } });
        if (url.pathname === "/api/config") return Response.json({ defaultProvider: "ark", providers: { ark: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } });
        return Response.json(state);
      }
      const body = await request.json() as Record<string, unknown>;
      bodies.push({ key: `${request.method} ${url.pathname}`, body });
      Object.assign(state, body);
      if (url.pathname === "/api/providers/keys") return Response.json({ ok: true, id: "k1" }, { status: 201 });
      return Response.json({ ok: true, success: true, name: url.searchParams.get("name"), ...body });
    },
  });
  servers.push(server);
  return { bodies, requests, deps: { baseUrl: `http://127.0.0.1:${server.port}` } };
}

async function invoke(entry: Covered, deps: Runtime["deps"]): Promise<void> {
  const [root, sub, ...nested] = entry.command.split(" ");
  const argv = [...nested, ...entry.argv];
  if (root === "system") await handleSystemCommand([sub!, ...argv], deps);
  else if (root === "agent") await handleAgentCommand([sub!, ...argv], deps);
  else if (root === "account") await cmdAccount([sub!, ...argv], deps);
  else if (root === "provider") await handleProviderCommand([sub!, ...argv], deps);
  else if (root === "models") await handleModelsRuntimeCommand(sub!, argv, deps);
  else throw new Error(`no runner for ${entry.command}`);
}

/** What the real handler sent for one covered entry. */
async function record(entry: Covered): Promise<Pick<ReturnType<typeof recorder>, "bodies" | "requests">> {
  const { bodies, requests, deps } = recorder();
  const quiet = (["log", "error"] as const).map(name => spyOn(console, name).mockImplementation(() => {}));
  const exitCode = process.exitCode;
  try {
    await invoke(entry, entry.stdin === undefined ? deps : { ...deps, stdinImpl: Readable.from([entry.stdin]) });
  } finally {
    quiet.forEach(spy => spy.mockRestore());
    process.exitCode = exitCode ?? 0;
  }
  return { bodies, requests };
}

/** Keys the real handler sent to `endpoint` for one covered entry. */
async function sentKeys(entry: Covered, endpoint: string): Promise<string[]> {
  return (await record(entry)).bodies.filter(row => row.key === endpoint).flatMap(row => Object.keys(row.body));
}

describe("dashboard settings fields have a CLI option or a dated follow-up", () => {
  test("every write to a tracked endpoint is readable", () => {
    expect(scan.problems).toEqual([]);
    expect([...scan.fields.keys()].sort()).toEqual([PROVIDERS, SETTINGS].sort());
  });

  test.each([SETTINGS, PROVIDERS])("%s has no unexplained field", endpoint => {
    const names = scanNameUses(cli, new Set(Object.keys(OWED[endpoint]!)));
    expect(names.problems).toEqual([]);
    const path = endpoint.split(" ")[1]!;
    const endpointModules = new Set([...cli].filter(([, source]) => new RegExp(`${path}(?=["'\`?])`).test(source)).map(([file]) => file));
    expect(endpointModules.size).toBeGreaterThan(0);
    expect(gateProblems({
      endpoint, sent: scan.fields.get(endpoint)!.keys(), covered: COVERED[endpoint]!, owed: OWED[endpoint]!,
      capabilities: CAPABILITIES, ledger, uses: names.uses, endpointModules,
    })).toEqual([]);
  });

  test.each(Object.entries(COVERED).flatMap(([endpoint, rows]) =>
    Object.entries(rows).map(([field, entry]) => [endpoint, field, entry] as const)))("%s %s is sent by the recorded command", async (endpoint, field, entry) => {
    expect(await sentKeys(entry, entry.via?.endpoint ?? endpoint)).toContain(entry.via?.field ?? field);
  });

  test("only the field the endpoint is proven to refuse goes through another route", () => {
    // A new entry needs its own proof that the tracked endpoint refuses the field, as apiKey has in cli-provider-edit-fields.test.ts.
    const rerouted = Object.entries(COVERED).flatMap(([endpoint, rows]) =>
      Object.entries(rows).filter(([, entry]) => entry.via).map(([field]) => `${endpoint} ${field}`));
    expect(rerouted).toEqual([`${PROVIDERS} apiKey`]);
  });

  test.each(Object.entries(COVERED_ROUTES))("%s is sent by the recorded command and is no longer owed", async (route, entry) => {
    const capability = CAPABILITIES.find(row => row.command.join(" ") === entry.command);
    expect(capability?.routes.map(row => `${row.method} ${row.path}`)).toContain(route);
    expect((await record(entry)).requests).toContain(route);
    expect(MANAGEMENT_ROUTES.find(row => `${row.method} ${row.path}` === route)?.exempt).toBeUndefined();
    expect(ledger).not.toContain(`| \`${route}\` |`);
  });

  test("the ledger has no row the tables lack, and names every route it owns", () => {
    const rows = [...ledger.matchAll(/^\| `((?:PUT|PATCH) \/api\/[^`]+)` \| `([A-Za-z0-9]+)` \|/gm)].map(match => `${match[1]} ${match[2]}`);
    const expected = Object.entries(OWED).flatMap(([endpoint, fields]) => Object.keys(fields).map(field => `${endpoint} ${field}`));
    expect(rows.sort()).toEqual(expected.sort());
    const owned = MANAGEMENT_ROUTES.filter(route => route.exempt?.ownerDoc === LEDGER).map(route => `${route.method} ${route.path}`);
    // Exact in both directions, so the comparison still means something while the ledger is empty.
    const routeSection = ledger.split(/^## Routes$/m)[1]!;
    const routeRows = [...routeSection.matchAll(/^\| `([A-Z]+ \/api\/[^`]+)` \|/gm)].map(match => match[1]!);
    expect(routeRows.sort()).toEqual(owned.sort());
  });
});

describe("the scanner reads or refuses each request shape", () => {
  const url = "`${apiBase}/api/settings`";
  const settings = [ENDPOINTS[0]!];
  const read = (source: string, parameters: ParameterBody[] = [], file = "a.tsx", more: Array<[string, string]> = []) => {
    const result = scanWriteFields(new Map([[file, source], ...more]), settings, parameters);
    return { fields: [...(result.fields.get(SETTINGS)?.keys() ?? [])], problems: result.problems };
  };

  test.each([
    ["object literal", `fetch(${url}, { method: "PUT", body: JSON.stringify({ first: 1, "second": { nested: 2 } }) })`, ["first", "second"]],
    ["shorthand", `fetch(${url}, { method: "PUT", body: JSON.stringify({ first, second }) })`, ["first", "second"]],
    ["conditional spreads", `fetch(${url}, { method: "PUT", body: JSON.stringify({ ...(on ? { first: { model } } : {}), ...(two && { second: 1 }) }) })`, ["first", "second"]],
    ["method inside a spread", `fetch(${url}, { signal, ...(change && { method: "PUT", body: JSON.stringify({ first: change }) }) })`, ["first"]],
    ["local object assigned below a callback", `const body = {}; const send = () => fetch(${url}, { method: "PUT", body: JSON.stringify(body) }); body.first = 1; send();`, ["first"]],
    ["both branches", `fetch(${url}, { method: "put", body: JSON.stringify(on ? { first: 1 } : { ...(two ? undefined : { second: 1 }) }) })`, ["first", "second"]],
    ["method inside a conditional", `fetch(${url}, { ...(attempt ? { method: "PUT", body: JSON.stringify({ first: 1, second: 2 }) } : { cache: "no-store" }) })`, ["first", "second"]],
    ["local object", `async () => { const body: Record<string, unknown> = {}; if (a) body.first ??= 1; body.second = 2; await targetFetch(capture, ${url}, { method: "PUT", body: JSON.stringify(body) }); }`, ["first", "second"]],
    ["query string and JSX", `const x = () => <p>it's {fetch(\`${"${apiBase}"}/api/settings?name=${"${n}"}\`, { method: "PUT", body: JSON.stringify({ first: 1 }) })}</p>`, ["first"]],
  ])("%s", (_name, source, fields) => {
    expect(read(source)).toEqual({ fields, problems: [] });
  });

  test.each([
    ["GET", `fetch(${url}, { signal })`],
    ["another method", `fetch(${url}, { method: "POST", body: JSON.stringify(anything) })`],
    ["a longer path", "fetch(`${apiBase}/api/settings/other`, { method: \"PUT\", body: JSON.stringify({ first: 1 }) })"],
    ["a comment", `// fetch(${url}, { method: "PUT" })\nexport const a = 1;`],
  ])("%s is not a tracked write", (_name, source) => {
    expect(read(source)).toEqual({ fields: [], problems: [] });
  });

  test.each([
    ["parameter body", `fetch(${url}, { method: "PUT", body: JSON.stringify(patch) })`, "cannot list the fields of patch"],
    ["computed key", `fetch(${url}, { method: "PUT", body: JSON.stringify({ [key]: 1 }) })`, "cannot list the fields of [key]"],
    ["spread variable", `fetch(${url}, { method: "PUT", body: JSON.stringify({ first: 1, ...rest }) })`, "cannot list the fields of ...rest"],
    ["local object passed on", `{ const body = {}; fill(body); fetch(${url}, { method: "PUT", body: JSON.stringify(body) }); }`, "body passed on"],
    ["variable in one branch", `fetch(${url}, { method: "PUT", body: JSON.stringify({ ...(on ? { first: 1 } : rest) }) })`, "cannot list the fields of ...rest"],
    ["variable behind &&", `fetch(${url}, { method: "PUT", body: JSON.stringify({ ...(extra && extra) }) })`, "cannot list the fields of ...extra"],
    ["variable behind ??", `fetch(${url}, { method: "PUT", body: JSON.stringify({ ...(extra ?? {}) }) })`, "cannot list the fields of ...extra"],
    ["local object replaced", `{ let body = {}; body = other; fetch(${url}, { method: "PUT", body: JSON.stringify(body) }); }`, "body passed on or replaced"],
    ["local object changed below a callback", `const body = {}; const send = () => fetch(${url}, { method: "PUT", body: JSON.stringify(body) }); fill(body); send();`, "body passed on or replaced"],
    ["URL helper", 'fetch(apiUrl("/api/settings"), { method: "PUT", body: JSON.stringify({ first: 1 }) })', "goes through apiUrl"],
    ["URL object", `fetch(new URL(${url}), { method: "PUT", body: JSON.stringify({ first: 1 }) })`, "goes through URL"],
    ["request helper", `putJson(${url}, { first: 1 })`, "goes through putJson"],
    ["options variable", `fetch(${url}, options)`, "request options are not readable"],
    ["options in one branch", `fetch(${url}, { ...(on ? options : { cache: "no-store" }) })`, "request options are not readable"],
    ["two methods", `fetch(${url}, { ...(on ? { method: "PUT", body: JSON.stringify({ first: 1 }) } : { method: "PUT", body: JSON.stringify({ second: 1 }) }) })`, "has more than one method"],
    ["method variable in one branch", `fetch(${url}, { method: on ? "GET" : verb, body: JSON.stringify({ first: 1 }) })`, "method is not a literal"],
    ["method variable", `fetch(${url}, { method, body: JSON.stringify({ first: 1 }) })`, "method is not a literal"],
    ["options spread variable", `fetch(${url}, { ...options })`, "request options are not readable"],
    ["raw body", `fetch(${url}, { method: "PUT", body: text })`, "body is not one JSON.stringify"],
    ["detached URL", `const target = ${url}; fetch(target, { method: "PUT" })`, "outside a request call"],
  ])("%s is refused", (_name, source, message) => {
    expect(read(source).problems.join("\n")).toContain(message);
  });

  test("parameter entries resolve a string union, an object type and local calls", () => {
    const key: ParameterBody = { file: "a.ts", endpoint: SETTINGS, expression: "[key]", source: { kind: "type", file: "b.ts", name: "Key" } };
    const computed = `fetch(${url}, { method: "PUT", body: JSON.stringify({ [key]: 1 }) })`;
    expect(read(computed, [key], "a.ts", [["b.ts", 'type Key = "first" | "second";']])).toEqual({ fields: ["first", "second"], problems: [] });
    expect(read(computed, [key], "a.ts", [["b.ts", "export type Key = {\n  /** note */\n  first?: { inner: string };\n  second: Record<string, number | null> | null;\n};"]]))
      .toEqual({ fields: ["first", "second"], problems: [] });
    for (const type of ["type Key = Other & { first: 1 };", "type Key = { first: 1 } & Other;", "type Key = {\n  first?: string\n  second?: string;\n};", "type Key = { [name: string]: 1 };"]) {
      expect(read(computed, [key], "a.ts", [["b.ts", type]]).problems.join()).toContain("cannot read type Key");
    }
    const calls: ParameterBody = { file: "a.ts", endpoint: SETTINGS, expression: "body", source: { kind: "calls", name: "act" } };
    const act = `const act = body => fetch(${url}, { method: "PUT", body: JSON.stringify(body) });`;
    expect(read(`${act} act({ first: 1 }); act({ second: 1 });`, [calls], "a.ts")).toEqual({ fields: ["first", "second"], problems: [] });
    expect(read(`${act} act(other);`, [calls], "a.ts").problems.join()).toContain("cannot list the fields of argument of act: other");
    expect(read(`${act} act({ first: 1 }); const alias = act; alias({ second: 1 });`, [calls], "a.ts").problems.join()).toContain("used without a direct call");
    expect(read("export const a = 1;", [calls], "a.ts").problems).toEqual(["a.ts: unused parameter entry body"]);
  });

  test("name uses are data positions only", () => {
    const uses = (source: string) => scanNameUses(new Map([["a.ts", source]]), new Set(["autoSpeed"])).uses.get("autoSpeed")?.get("a.ts") ?? 0;
    for (const source of ['x = { autoSpeed: 1 }', "patch.autoSpeed = 1", "patch.autoSpeed ??= 1", 'x = "autoSpeed"', "x = { autoSpeed }"]) expect(uses(source)).toBe(1);
    for (const source of ['x = "sets autoSpeed on"', "// autoSpeed: 1\nx = 1", "x = y.autoSpeed"]) expect(uses(source)).toBe(0);
  });
});

describe("the gate fails for the reason it names", () => {
  const capability: Capability = { command: ["system", "settings"], summary: "s", mutates: true, json: "none",
    routes: [{ method: "PUT", path: "/api/settings" }], flags: [{ name: "--one", summary: "s" }] };
  const one: Covered = { command: "system settings", option: "--one", argv: ["--one"] };
  const two = owed("topic");
  const base: GateInput = {
    endpoint: SETTINGS, sent: ["one", "two"], covered: { one }, owed: { two }, capabilities: [capability],
    ledger: "| `PUT /api/settings` | `two` | topic | 2026-12-27 | none |", uses: new Map(), endpointModules: new Set(["src/cli/x.ts"]),
  };

  test("the passing fixture passes", () => expect(gateProblems(base)).toEqual([]));

  test.each<[string, Partial<GateInput>, string]>([
    ["new dashboard field", { sent: ["one", "two", "three"] }, "three: the dashboard sends it"],
    ["covered field dropped", { sent: ["two"] }, "one: covered, but the dashboard no longer sends it"],
    ["owed field dropped", { sent: ["one"] }, "two: owed, but the dashboard no longer sends it"],
    ["field in both tables", { covered: { one, two: one } }, "two: both covered and owed"],
    ["missing capability", { capabilities: [] }, "no capability system settings"],
    ["route not declared", { capabilities: [{ ...capability, routes: [] }] }, "does not declare this route"],
    ["carrier route not declared", { covered: { one: { ...one, via: { endpoint: "POST /api/other", field: "key" } } } }, "does not declare POST /api/other"],
    ["option not declared", { capabilities: [{ ...capability, flags: [] }] }, "does not declare --one"],
    ["example without the option", { covered: { one: { ...one, argv: [] } } }, "the example does not use --one"],
    ["owed without a ledger row", { ledger: "" }, "two: no matching ledger row"],
    ["owed without a date", { owed: { two: { ...two, since: "soon" } } }, "two: no date"],
    ["owed field the CLI now uses", { uses: new Map([["two", new Map([["src/cli/new.ts", 1]])]]) }, "src/cli/new.ts uses it 1 time(s), 0 recorded"],
    ["common word in an endpoint module", { owed: { two: { ...two, commonWord: true } }, uses: new Map([["two", new Map([["src/cli/x.ts", 1]])]]) }, "src/cli/x.ts uses it 1 time(s)"],
    ["another use in a recorded module", { owed: { two: { ...two, otherUses: { "src/cli/x.ts": 1 } } }, uses: new Map([["two", new Map([["src/cli/x.ts", 2]])]]) }, "uses it 2 time(s), 1 recorded"],
    ["stale exception", { owed: { two: { ...two, otherUses: { "src/cli/gone.ts": 1 } } } }, "src/cli/gone.ts no longer uses the word"],
  ])("%s", (_name, change, message) => {
    expect(gateProblems({ ...base, ...change }).join("\n")).toContain(message);
  });

  test("a common word outside endpoint modules is ignored", () => {
    expect(gateProblems({ ...base, owed: { two: { ...two, commonWord: true } }, uses: new Map([["two", new Map([["src/cli/other.ts", 3]])]]) })).toEqual([]);
  });

  test("a recorded command that sends another field is caught", async () => {
    expect(await sentKeys(COVERED[SETTINGS]!.codexAutoStart!, SETTINGS)).not.toContain("fastRows");
  });
});
