/**
 * PH-13: a real Home and the compiled ocx-child, joined by a recording tunnel, against the rows of
 * tests/fixtures/link/ocx-child-conformance.json. Arguments: the fixture, the ocx-child binary, then the cases.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertEgressBlocked, requireNamespace } from "../../drive/network";
import { assertRelayed, Child, defaults, Home, MODEL, type Files, type Settings } from "./pair";
import { capabilityProof, connectionProof, fingerprintOf, relayProof, send, sendAsChild, UnprovenHome, valuesOf, type Head } from "./wire";

type Row = { id: string };
interface Suite {
  routeCases: (Row & { method: string; path: string; query: string; hostHeader: string; originHeader: string | null; upgradeHeader: string | null;
    expectedAction: string; expectedAuthHeader: string })[];
  framingCases: (Row & { rawHeaders: [string, string][]; expectedOutcome: string; expectedSurvivedHeaders: string[] })[];
  relayAuthCases: (Row & { rawToken: string; keyId: string; linkId: string; nonce: string; generation: string; tokenSha256Hex: string;
    expectedCallerProof: string; expectedListenerProof: string; expectedConnectionProof: string })[];
  settingsDigestCases: (Row & { settings: Settings; expectedDigestHex: string })[];
  childParityCases: (Row & { rawJson: string; expectedValid: boolean })[];
  journalRoundtripCases: (Row & { preAttachToml: string | null; preAttachCatalog: string | null; listenPort: number; initialSettings: Settings;
    syncSettings: Settings | null; midSessionMutation: Mutation; expectedAttachOk: boolean; expectedDetachOutcome: string;
    expectedFinalToml: string | null; expectedFinalCatalog: string | null })[];
  replayRefusalCases: (Row & { method: string; failure: string; expectedStatus: number; expectedRetryAfter: string | null;
    expectedShouldRetry: string | null; expectedBody: string | null })[];
}
type Group = keyof Suite;
interface Mutation { kind: string; appendedToml?: string; prependedRootLine?: string; newBaseUrl?: string; rawOverrideToml?: string; tamperedCatalog?: string }

/** Rows that cannot be played between two programs. Each reason says what is in the way. */
const excluded: Record<string, string> = {
  "framingCases/reject_crlf_in_header_value": "a line break inside a value is two header lines once it is on the wire",
  "framingCases/reject_upgrade_in_relay_headers": "the route table refuses every request with an Upgrade header before its other headers are read",
};
/** The port and the Codex folder that the fixture's rows name. */
const FIXTURE_PORT = "10100";
/** The Home's catalog as the fixture's rows spell it. */
const HOME_CATALOG = '{"models":[{"slug":"home-m1"}]}\n';

const [fixture, binary, ...wanted] = process.argv.slice(2) as [string, string, ...string[]];
const played = new Set<string>();
let suite!: Suite;

/** Compares the rows with rows.json, so that a change of the fixture is noticed and not just played. */
function loadSuite(): Suite {
  const { schema, ...groups } = JSON.parse(readFileSync(fixture, "utf8")) as Suite & { schema: string };
  assert.equal(schema, "ocx.child.conformance/1");
  assert.deepEqual(Object.keys(groups).sort(), Object.keys(groupsOf).sort(), "a group of the fixture has no case, or a case has no group");
  const idsIn = (rows: Record<string, string[]>) => Object.entries(rows).flatMap(([group, ids]) => ids.map(id => group + "/" + id));
  const ids = idsIn(Object.fromEntries(Object.entries(groups).map(([group, rows]) => [group, rows.map(({ id }) => id)])));
  const known = idsIn(JSON.parse(readFileSync(join(import.meta.dir, "rows.json"), "utf8")));
  assert.deepEqual(ids.filter((id, at) => ids.indexOf(id) !== at), [], "the fixture repeats a row");
  assert.deepEqual(ids.filter(id => !known.includes(id)), [], "the fixture has a row that rows.json does not know");
  assert.deepEqual(known.filter(id => !ids.includes(id)), [], "the fixture lacks a row of rows.json");
  for (const id of Object.keys(excluded)) assert(ids.includes(id), "excluded row is not in the fixture: " + id);
  return groups;
}
const rowsOf = <G extends Group>(group: G) => (suite[group] as (Suite[G][number] & Row)[]).filter(({ id }) => !Object.hasOwn(excluded, group + "/" + id));

/** Counts a row only after its checks have passed. */
async function play(group: Group, id: string, check: () => void | Promise<void>) {
  try {
    await check();
  } catch (error) {
    throw new Error(group + "/" + id, { cause: error });
  }
  played.add(group + "/" + id);
}

async function withHome(use: (home: Home) => Promise<void>, settings?: Settings) {
  const home = new Home();
  try {
    await home.start(settings);
    await use(home);
  } finally {
    await home.end();
  }
}
/** A linked Child. It is detached at the end, unless the case has done so, and must leave nothing. */
async function withChild(home: Home, use: (child: Child) => Promise<void>, before?: Files) {
  const child = new Child(home, binary, before);
  let failure: unknown;
  try {
    assert.equal(await child.attach("box-" + crypto.randomUUID().slice(0, 8)), 0, child.refusal);
    child.tunnel.requests();
    await use(child);
    if (child.relayRuns()) assert.equal((await child.run("disconnect")).code, 0);
    assert(!child.relayRuns(), "the relay outlived the detach");
  } catch (error) {
    failure = error;
  }
  try {
    await child.end();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) throw failure;
}

const authHeaders = ["authorization", "x-opencodex-api-key"];
const callerHeaders = ["api-key", "x-api-key", "x-goog-api-key", "chatgpt-account-id", "cookie", "x-drop-hop", "keep-alive"];

/** What crossed the tunnel carries the link's key, in the right header, on the connection that the Home proved. */
function assertCarried(child: Child, start: string, auth: string) {
  const requests = child.tunnel.requests();
  assert.deepEqual(requests.map(({ request }) => request.start), [start]);
  const [{ challenge, request }] = requests as [typeof requests[number]];
  const expected = auth === "bearer" ? [["Bearer [link key]"], []] : [[], ["[link key]"]];
  assert.deepEqual(authHeaders.map(name => valuesOf(request, name)), expected);
  for (const name of callerHeaders) assert.deepEqual(valuesOf(request, name), [], name + " crossed the tunnel");
  assert.deepEqual(valuesOf(request, "x-opencodex-link-session"), [new URL(challenge.start.split(" ")[1]!, "http://home").searchParams.get("nonce")]);
  return request;
}

const relay = () => withHome(home => withChild(home, async child => {
  assertRelayed(await child.turn());
  const request = assertCarried(child, "POST /v1/responses HTTP/1.1", "bearer");
  assert(request.body.includes("PH-13 link"));
  assert.equal(home.upstream.bodies.length, 1);
  assert(!JSON.stringify(home.upstream.headers).includes("caller"), "the caller's credentials reached the model host");

  const host = "127.0.0.1:" + child.port;
  for (const row of rowsOf("routeCases")) {
    await play("routeCases", row.id, async () => {
      const start = row.method + " " + row.path + row.query + " HTTP/1.1";
      const headers: [string, string][] = [["Host", row.hostHeader.replace(FIXTURE_PORT, String(child.port))]];
      if (row.originHeader !== null) headers.push(["Origin", row.originHeader]);
      if (row.upgradeHeader !== null) headers.push(["Upgrade", row.upgradeHeader], ["Connection", "Upgrade"]);
      const body = row.method === "GET" || row.method === "HEAD" ? "" : "{}";
      if (body) headers.push(["Content-Type", "application/json"], ["Content-Length", "2"]);
      const answer = await send(child.port, start, headers, body);
      if (row.expectedAction === "relay_data") {
        assertCarried(child, start, row.expectedAuthHeader);
        assert.notEqual(answer.status, 503, "the Home was not reached");
        return;
      }
      assert.deepEqual(child.tunnel.requests(), [], "the request crossed the tunnel");
      // ocx-child has no dashboard of its own and answers the Home's management routes by itself.
      const status: Record<string, number> = { relay_management: 404, reject_404: 404, local_healthz: 200, local_readyz: 200, reject_426_websocket: 426, reject_403_origin: 403 };
      assert.equal(answer.status, status[row.expectedAction], row.expectedAction);
      if (row.expectedAction === "relay_management") assert.deepEqual(valuesOf(answer, "cache-control"), ["no-store"]);
      if (row.expectedAction === "local_healthz") assert.equal(JSON.parse(answer.body).ephemeralChild, true);
      if (row.expectedAction === "local_readyz") assert.deepEqual(JSON.parse(answer.body).link.state, "available");
    });
  }
  for (const row of rowsOf("framingCases")) {
    await play("framingCases", row.id, async () => {
      const text = "x".repeat(42);
      const chunked = row.rawHeaders.some(([, value]) => value === "chunked") && row.expectedOutcome === "allow";
      const headers = row.rawHeaders.filter(([name]) => name.toLowerCase() !== "host");
      const answer = await send(child.port, "POST /v1/responses HTTP/1.1", [["Host", host], ...headers], chunked ? "2a\r\n" + text + "\r\n0\r\n\r\n" : text);
      if (row.expectedOutcome !== "allow") {
        assert.equal(answer.status, 400);
        assert.deepEqual(child.tunnel.requests(), [], "the request crossed the tunnel");
        return;
      }
      const request = assertCarried(child, "POST /v1/responses HTTP/1.1", "bearer");
      assert.equal(request.body, text);
      const own = ["host", "accept-encoding", "connection", "x-opencodex-link-session", "authorization", "content-length"];
      assert.deepEqual(request.headers.map(([name]) => name.toLowerCase()).filter(name => !own.includes(name)).sort(), [...row.expectedSurvivedHeaders].sort());
    });
  }
}));

const reconnect = () => withHome(home => withChild(home, async child => {
  const { tunnel } = child;
  const ready = async () => (await fetch(child.url("/readyz"))).json() as Promise<{ status: string; link: { state: string; reason?: string } }>;
  for (const row of rowsOf("replayRefusalCases")) {
    await play("replayRefusalCases", row.id, async () => {
      const turns = home.upstream.bodies.length;
      if (row.failure === "not_sent") await tunnel.close();
      else tunnel.fault = row.failure === "transport_lost" ? "lost" : "garbled";
      const body = row.method === "GET" ? "" : JSON.stringify({ model: MODEL, input: [{ role: "user", content: row.id }], stream: true });
      const answer = await send(child.port, row.method + (row.method === "GET" ? " /v1/catalog" : " /v1/responses") + " HTTP/1.1", [
        ["Host", "127.0.0.1:" + child.port], ["Content-Type", "application/json"], ["Content-Length", String(Buffer.byteLength(body))]], body);
      assert.equal(answer.status, row.expectedStatus);
      assert.deepEqual(valuesOf(answer, "retry-after"), row.expectedRetryAfter === null ? [] : [row.expectedRetryAfter]);
      assert.deepEqual(valuesOf(answer, "x-should-retry"), row.expectedShouldRetry === null ? [] : [row.expectedShouldRetry]);
      if (row.expectedBody !== null) assert.equal(answer.body, row.expectedBody);
      const sent = row.failure === "not_sent" ? 0 : 1;
      assert.equal(tunnel.requests().length, sent, "the Child repeated the request");
      assert.equal(home.upstream.bodies.length - turns, row.method === "POST" ? sent : 0, "turns at the model host");
      if (row.failure === "not_sent") {
        assert.deepEqual((await ready()).link, { state: "unavailable", reason: "home_unreachable" });
        await tunnel.open();
      }
      tunnel.fault = null;
      // The same Child goes on with the same link as soon as the way is there again.
      assert.equal((await ready()).status, "ready");
      assertRelayed(await child.turn());
      tunnel.requests();
    });
  }
  const { pid } = child.daemon!;
  await home.stop();
  assert.equal((await ready()).link.state, "unavailable");
  assert.equal((await child.turn()).status, 503);
  await home.start();
  assertRelayed(await child.turn());
  assert.equal((await ready()).status, "ready");
  assert(child.relayRuns() && child.daemon!.pid === pid);
}));

const capabilities = async () => {
  // The harness's own proofs are right for the fixture before they judge anything else.
  for (const row of rowsOf("relayAuthCases")) {
    await play("relayAuthCases", row.id, () => {
      const fingerprint = fingerprintOf(row.rawToken);
      assert.equal(fingerprint, row.tokenSha256Hex);
      assert.equal(relayProof(fingerprint, "caller", row.keyId, row.linkId, row.nonce), row.expectedCallerProof);
      assert.equal(relayProof(fingerprint, "listener", row.keyId, row.linkId, row.nonce), row.expectedListenerProof);
      assert.equal(connectionProof(fingerprint, row.keyId, row.linkId, row.nonce, row.generation), row.expectedConnectionProof);
    });
  }
  await withHome(home => withChild(home, async child => {
    const { tunnel, link } = child;
    const fingerprint = fingerprintOf(link.key);
    const nonceOf = (challenge: Head) => new URL(challenge.start.split(" ")[1]!, "http://home").searchParams;
    const sign = (challenge: Head, list: string) => capabilityProof(fingerprint, link.apiKeyId, link.linkId, nonceOf(challenge).get("nonce")!, list);
    const readiness = async () => {
      const response = await fetch(child.url("/readyz"));
      return { status: response.status, link: (await response.json() as { link: { state: string; reason?: string } }).link };
    };
    /** Changes the list, and its proof if a signature is given. */
    const answerWith = (list: string, signature?: (challenge: Head) => string) => (proven: Head, challenge: Head) => proven.headers.map(([name, value]): [string, string] => {
      if (name.toLowerCase() === "x-opencodex-link-caps") return [name, list];
      return [name, signature && name.toLowerCase() === "x-opencodex-link-caps-proof" ? signature(challenge) : value];
    });

    assertRelayed(await child.turn());
    const [{ challenge, proven }] = tunnel.requests() as [Required<ReturnType<typeof tunnel.requests>[number]>];
    const query = nonceOf(challenge);
    assert.deepEqual([query.get("version"), query.get("key"), query.get("link")], ["2", link.apiKeyId, link.linkId]);
    assert.equal(query.get("proof"), relayProof(fingerprint, "caller", link.apiKeyId, link.linkId, query.get("nonce")!));
    assert.deepEqual(valuesOf(challenge, "x-opencodex-link-offer"), ["relay-auth/2"]);
    for (const name of authHeaders) assert.deepEqual(valuesOf(challenge, name), [], "a credential was sent before the Home had proved itself");
    assert.deepEqual(valuesOf(proven, "x-opencodex-link-proof"), [relayProof(fingerprint, "listener", link.apiKeyId, link.linkId, query.get("nonce")!)]);
    const [list] = valuesOf(proven, "x-opencodex-link-caps") as [string];
    assert(list.split(",").includes("relay-auth/2"));
    assert.deepEqual(list.split(","), list.split(",").sort());
    assert.deepEqual(valuesOf(proven, "x-opencodex-link-caps-proof"), [sign(challenge, list)]);

    // A list that does not match its proof is dropped. It neither ends the link nor makes demands.
    tunnel.rewrite = answerWith("future/1;req");
    assertRelayed(await child.turn());
    assert.equal(tunnel.requests().length, 1);

    // The same demand with a valid proof is one that this Child cannot meet, so nothing may be sent.
    const turns = home.upstream.bodies.length;
    tunnel.rewrite = answerWith("future/1;req,relay-auth/2", challenge => sign(challenge, "future/1;req,relay-auth/2"));
    const refused = await child.turn();
    assert.deepEqual([refused.status, JSON.parse(refused.text).code], [503, "link_relay_auth_failed"]);
    assert.deepEqual(await readiness(), { status: 503, link: { state: "unavailable", reason: "link_required_capability_unsupported" } });
    assert.deepEqual(tunnel.everything(), [], "a request crossed the tunnel");
    // Losing the way does not lift the refusal. An answer that the Home has signed does.
    await tunnel.close();
    assert.equal((await child.turn()).status, 503);
    assert.equal((await readiness()).link.reason, "link_required_capability_unsupported");
    assert.equal(home.upstream.bodies.length, turns);
    await tunnel.open();
    tunnel.rewrite = null;
    assertRelayed(await child.turn());
    assert.equal((await readiness()).link.state, "available");

    // A Home that cannot prove itself never gets the key.
    tunnel.requests();
    tunnel.rewrite = proven => proven.headers.map(([name, value]) => [name, name.toLowerCase() === "x-opencodex-link-proof" ? "0".repeat(64) : value]);
    assert.equal((await child.turn()).status, 503);
    assert.deepEqual(tunnel.everything(), []);
    tunnel.rewrite = null;
  }));
};

const parity = () => withHome(home => withChild(home, async child => {
  const { linkId } = child.link;
  const digest = (await child.status()).appliedCodexSettingsDigest;
  assert.equal((await home.links()).find(({ id }) => id === linkId)?.appliedCodexSettingsDigest, digest, "the Home does not show what the Child applied");
  for (const row of rowsOf("childParityCases")) {
    await play("childParityCases", row.id, async () => {
      const report = row.rawJson.replace(/lnk_[0-9a-f]{16}/, linkId);
      const answer = await sendAsChild(home.listenerPort, child.link, "POST /v1/link-management/child-parity HTTP/1.1", report);
      assert.equal(answer.status, row.expectedValid ? 204 : 400);
    });
  }
}));

/** What a user or the Codex app does to the files while the machine is linked. */
function mutate(child: Child, { kind, ...change }: Mutation) {
  const { config } = child.files();
  const bare = config!.split("\n").slice(0, -1).filter(line => !line.trim().startsWith("#")).join("\n") + "\n";
  const local = (text: string) => text.replaceAll(FIXTURE_PORT, String(child.port));
  switch (kind) {
    case "none": return;
    case "strip_comments_and_append_table": return writeFileSync(child.config, bare + change.appendedToml);
    case "strip_comments_and_prepend_root": return writeFileSync(child.config, change.prependedRootLine + bare);
    case "replace_root_base_url": {
      const own = 'openai_base_url = "http://127.0.0.1:' + child.port + '/v1"';
      assert(config!.includes(own), "no managed base URL");
      return writeFileSync(child.config, config!.replace(own, 'openai_base_url = "' + change.newBaseUrl + '"'));
    }
    case "corrupt_managed_span": return writeFileSync(child.config, local(change.rawOverrideToml!));
    case "tamper_catalog": return writeFileSync(child.catalog, change.tamperedCatalog!);
    default: throw new Error("unknown change " + kind);
  }
}

async function roundtrip(home: Home, row: Suite["journalRoundtripCases"][number]) {
  const child = new Child(home, binary, { config: row.preAttachToml, catalog: row.preAttachCatalog });
  const refused = row.expectedDetachOutcome === "refuse_conflict";
  const local = (text: string | null) => text?.replaceAll(FIXTURE_PORT, String(child.port)) ?? null;
  let failure: unknown;
  let served = "";
  try {
    const code = await child.attach("box-" + crypto.randomUUID().slice(0, 8));
    assert.equal(code === 0, row.expectedAttachOk, child.refusal);
    if (code !== 0) assert(child.refusal.includes("child_external_provider_conflict"), child.refusal);
    if (code === 0) {
      served = (await sendAsChild(home.listenerPort, child.link, "GET /v1/catalog HTTP/1.1", "")).body;
      assert.deepEqual(JSON.parse(served), JSON.parse(HOME_CATALOG));
      assert.equal(child.files().catalog, served, "the Child changed the Home's catalog");
      if (row.syncSettings) {
        await home.stop();
        await home.start(row.syncSettings);
        await child.syncChanged();
      }
      const { fastMode, subagentDefaults } = row.syncSettings ?? row.initialSettings;
      const applied = child.files().config!;
      if (fastMode !== null) assert(applied.includes("fast_mode = " + fastMode));
      if (subagentDefaults) assert(applied.includes('default_subagent_model = "' + subagentDefaults.model + '"'));
      mutate(child, row.midSessionMutation);
    }
    const before = child.files();
    const detached = await child.run("disconnect", "--json");
    // 4 means a conflict. Any other failure has another code.
    assert.equal(detached.code, refused ? 4 : 0, detached.stderr);
    const files = child.files();
    if (refused) {
      assert.deepEqual(files, before, "a refused detach changed something");
      assert(child.state().includes("child/codex-journal.json"), "a refused detach lost its record");
    }
    else {
      const outcome = { ExactRestore: "exact_restore", SurgicalRestore: "surgical_restore", NotAttached: "not_attached" }[JSON.parse(detached.stdout).outcome as string];
      assert.equal(outcome, row.expectedDetachOutcome);
      assert.deepEqual(child.state().filter(path => path !== "child.lock"), [], "private state left behind");
      assert.equal(child.relayRuns(), false);
    }
    // The fixture gives no expectation for the settings beside a changed catalog.
    if (row.midSessionMutation.kind !== "tamper_catalog") assert.equal(files.config, local(row.expectedFinalToml));
    // A real Home writes its catalog anew for each answer, without the line break at the end of the fixture's copy.
    assert.equal(files.catalog, row.expectedFinalCatalog === HOME_CATALOG ? served : row.expectedFinalCatalog);
  } catch (error) {
    failure = error;
  }
  try {
    await child.end(refused && child.relayRuns());
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) throw failure;
}

/** One Home for all rows of a case. "use" starts it again if it has other settings, "forget" says that it may have. */
async function withSettings(body: (home: Home, use: (settings: Settings) => Promise<void>, forget: () => void) => Promise<void>) {
  const home = new Home();
  let current = "";
  const use = async (settings: Settings) => {
    if (JSON.stringify(settings) === current) return;
    await home.stop();
    await home.start(settings);
    current = JSON.stringify(settings);
  };
  try {
    await body(home, use, () => { current = ""; });
  } finally {
    await home.end();
  }
}

const settings = () => withSettings(async (home, use) => {
  for (const row of rowsOf("settingsDigestCases")) {
    await use(row.settings);
    await play("settingsDigestCases", row.id, () => withChild(home, async child => {
      assert.equal((await child.status()).appliedCodexSettingsDigest, row.expectedDigestHex);
    }));
  }
});

const cleanup = () => withSettings(async (home, use, forget) => {
  for (const row of rowsOf("journalRoundtripCases").sort((a, b) => JSON.stringify(a.initialSettings).localeCompare(JSON.stringify(b.initialSettings)))) {
    await use(row.initialSettings);
    await play("journalRoundtripCases", row.id, () => roundtrip(home, row));
    if (row.syncSettings) forget();
  }
  // A detach that names its link leaves its receipt and nothing else. The Home then forgets the link.
  await use(defaults);
  await withChild(home, async child => {
    const { linkId } = child.link;
    const other = await child.run("disconnect", "--expect-link", "lnk_" + "f".repeat(16));
    assert.equal(other.code, 5);
    assertRelayed(await child.turn());
    assert.equal((await child.run("disconnect", "--expect-link", linkId, "--purge")).code, 0);
    assert.deepEqual(child.state().filter(path => path !== "child.lock"), ["link-receipts/" + linkId + ".json"]);
    // The Home closes its listener with its last link, so another one keeps it open for the check of the revoked key.
    const kept = await home.issue("kept", child.tunnel.port);
    const catalogOf = (link: typeof kept) => sendAsChild(home.listenerPort, link, "GET /v1/catalog HTTP/1.1", "");
    assert.equal((await catalogOf(child.link)).status, 200);
    const revoked = await home.manage("DELETE", "/api/link/" + linkId);
    assert.equal(revoked.status, 200, await revoked.text());
    assert.deepEqual((await home.links()).filter(({ id }) => id === linkId), []);
    await assert.rejects(catalogOf(child.link), error => error instanceof UnprovenHome && error.answer === "HTTP/1.1 404 Not Found", "the key of a revoked link still works");
    assert.equal((await catalogOf(kept)).status, 200);
  });
});

const groupsOf: Record<Group, string> = {
  routeCases: "relay", framingCases: "relay", replayRefusalCases: "reconnect", relayAuthCases: "capabilities",
  childParityCases: "parity", settingsDigestCases: "settings", journalRoundtripCases: "cleanup",
};
const cases: Record<string, () => Promise<void>> = { relay, reconnect, capabilities, parity, settings, cleanup };

if (fixture === "--list") {
  console.log(Object.keys(cases).join("\n"));
  process.exit(0);
}
suite = loadSuite();
assert(existsSync(binary), "no ocx-child at " + binary);
await requireNamespace(import.meta.path, process.argv.slice(2));
await assertEgressBlocked();
for (const id of wanted.length > 0 ? wanted : Object.keys(cases)) {
  assert(Object.hasOwn(cases, id), "unknown case");
  await cases[id]!();
  const due = (Object.keys(groupsOf) as Group[]).filter(group => groupsOf[group] === id).map(group => ({ group, rows: rowsOf(group).map(row => group + "/" + row.id) }));
  for (const { group, rows } of due) {
    assert(rows.length > 0, "no row of " + group + " is played");
    assert.deepEqual(rows.filter(row => !played.has(row)), [], "rows without a result");
  }
  console.log("PASS " + id + " " + due.flatMap(({ rows }) => rows).length);
}
