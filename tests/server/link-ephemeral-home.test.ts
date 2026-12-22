// INV-LINK-EPHEMERAL-01: a lease key is admitted only on the link ingress; replacement and expiry shut it out at once; no ssh.
/**
 * link.ephemeral/1 against a real Home: an ephemeral link issued through the management API authenticates with Relay
 * Auth v2 on the real link listener; a new generation refuses the previous generation's key at once; an expired lease
 * is refused at once and its record (which is its key) is swept by the supervisor; and nothing on the way runs ssh.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { OcxConfig } from "../../src/types";
import { linkStorePath } from "../../src/link/paths";
import { readLinkStore, writeLinkStore } from "../../src/link/store";
import { tombstonesPath } from "../../src/link/tombstones";
import { LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_VERSION, LINK_RELAY_SESSION_HEADER, linkRelayProof } from "../../src/link/relay-auth";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS } from "../helpers/remove-tree";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const ENV_KEY = "link-ephemeral-env-admission";
const ADMIN_KEY = "link-ephemeral-admin-admission";
const previous = { apiToken: process.env.OPENCODEX_API_AUTH_TOKEN, adminToken: process.env.OPENCODEX_ADMIN_AUTH_TOKEN };
let home: TempHome;
let server: { stop(closeActiveConnections?: boolean): Promise<void>; url: URL } | null = null;
let restores: Array<() => void> = [];
const sshCalls: string[] = [];

function watchSsh(): void {
  const isSsh = (command: unknown) => typeof command === "string" && /(^|[\\/])ssh(-keygen)?(\.exe)?$/.test(command);
  const first = (args: unknown[]): unknown => {
    const head = args[0];
    if (Array.isArray(head)) return head[0];
    if (head && typeof head === "object" && Array.isArray((head as { cmd?: unknown[] }).cmd)) return (head as { cmd: unknown[] }).cmd[0];
    return head;
  };
  const wrap = (target: object, names: string[]) => {
    for (const name of names) {
      const original = (target as Record<string, (...args: unknown[]) => unknown>)[name]!;
      const spy = spyOn(target as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        if (isSsh(first(args))) sshCalls.push(String(first(args)));
        return original.apply(this, args);
      });
      restores.push(() => spy.mockRestore());
    }
  };
  wrap(childProcess, ["execFile", "execFileSync", "spawn", "spawnSync"]);
  wrap(Bun, ["spawn", "spawnSync"]);
}

beforeEach(async () => {
  home = createTempHome("ocx-link-ephemeral-home-");
  process.env.OPENCODEX_API_AUTH_TOKEN = ENV_KEY;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_KEY;
  sshCalls.length = 0;
  watchSsh();
  const { saveConfig } = await import("../../src/config");
  saveConfig({
    port: 0, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, apiKey: "fixture-provider", liveModels: false, models: ["test-model"] } },
    apiKeys: [], clientIntegrations: { codex: false }, webSearchSidecar: { enabled: false },
  } as unknown as OcxConfig);
  const { startServer } = await import("../../src/server");
  server = startServer(0);
});

afterEach(async () => {
  try { await server?.stop(true); } finally {
    server = null;
    try { await home.removeAfterBackgroundWork(); } finally {
      for (const restore of restores.splice(0).reverse()) restore();
      if (previous.apiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN; else process.env.OPENCODEX_API_AUTH_TOKEN = previous.apiToken;
      if (previous.adminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN; else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previous.adminToken;
    }
  }
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

type Issued = { linkId: string; apiKeyId: string; key: string; listenerPort: number; replacedLinkId: string | null };

async function issue(instanceId: string, generation: number, leaseTtlSeconds = 600): Promise<Issued> {
  const response = await fetch(new URL("/api/link/ephemeral", server!.url), {
    method: "POST",
    headers: { authorization: "Bearer " + ADMIN_KEY, "content-type": "application/json" },
    body: JSON.stringify({ instanceId, generation, leaseTtlSeconds, tunnelPort: 19200 }),
  });
  if (response.status !== 200) throw new Error("issue failed " + response.status + " " + await response.text());
  return await response.json() as Issued;
}

/**
 * Relay Auth v2 as the Child performs it: the challenge and the data request on one TCP connection, because a proof
 * never authorizes another socket. Returns the two status codes and whether the Home's proof verified.
 */
async function relayAuth(port: number, link: Issued, key = link.key, between?: () => Promise<void>): Promise<{ challenge: number; proofVerified: boolean; data: number | null }> {
  const fingerprint = serviceApiTokenFingerprint(key);
  const nonce = randomBytes(32).toString("hex");
  const query = new URLSearchParams({ version: LINK_RELAY_AUTH_VERSION, key: link.apiKeyId, link: link.linkId, nonce,
    proof: linkRelayProof(fingerprint, "caller", link.apiKeyId, link.linkId, nonce)! });
  const expected = linkRelayProof(fingerprint, "listener", link.apiKeyId, link.linkId, nonce);
  let buffer = "";
  let wake: (() => void) | undefined;
  const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: {
    data(_socket, chunk) { buffer += Buffer.from(chunk).toString("latin1"); wake?.(); },
    close() { wake?.(); },
  } });
  const nextResponse = async (): Promise<{ status: number; headers: Map<string, string> } | null> => {
    const deadline = Date.now() + 5_000;
    while (!buffer.includes("\r\n\r\n")) {
      if (Date.now() > deadline || socket.readyState !== 1) return null;
      await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 50); });
    }
    const end = buffer.indexOf("\r\n\r\n");
    const [statusLine, ...lines] = buffer.slice(0, end).split("\r\n");
    const headers = new Map(lines.map(line => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()] as [string, string]));
    const length = Number(headers.get("content-length") ?? "0");
    while (buffer.length < end + 4 + length && Date.now() < deadline) await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 50); });
    buffer = buffer.slice(end + 4 + length);
    return { status: Number(statusLine!.split(" ")[1]), headers };
  };
  try {
    socket.write("GET " + LINK_RELAY_AUTH_PATH + "?" + query.toString() + " HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    const challenge = await nextResponse();
    if (!challenge) return { challenge: 0, proofVerified: false, data: null };
    const proofVerified = challenge.status === 204 && challenge.headers.get("x-opencodex-link-proof") === expected;
    if (challenge.status !== 204) return { challenge: challenge.status, proofVerified, data: null };
    await between?.();
    socket.write("GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer " + key + "\r\n" + LINK_RELAY_SESSION_HEADER + ": " + nonce + "\r\n\r\n");
    const data = await nextResponse();
    return { challenge: challenge.status, proofVerified, data: data?.status ?? null };
  } finally { socket.end(); }
}

const bearer = async (origin: string, key: string) => (await fetch(origin + "/v1/models", { headers: { authorization: "Bearer " + key } })).status;
const tombstones = () => existsSync(tombstonesPath()) ? JSON.parse(readFileSync(tombstonesPath(), "utf8")).tombstones as unknown[] : [];
const configuredKeyIds = () => (JSON.parse(readFileSync(home.path("config.json"), "utf8")) as OcxConfig).apiKeys?.map(key => key.id) ?? [];

test("an ephemeral link authenticates with Relay Auth v2, a new generation shuts the old one out, and an expired lease is swept, all without ssh", async () => {
  const g1 = await issue("microvm-7", 1);
  const linkOrigin = "http://127.0.0.1:" + g1.listenerPort;
  expect(await relayAuth(g1.listenerPort, g1)).toEqual({ challenge: 204, proofVerified: true, data: 200 });
  expect(await bearer(linkOrigin, g1.key)).toBe(200);
  // A lease key is link-only: the Home keeps no copy of it as a config key (the public ingress admits config keys only;
  // tests/server/link-ephemeral-routes.test.ts covers that refusal on a non-loopback bind).
  expect(configuredKeyIds()).toEqual([]);
  expect(readFileSync(linkStorePath(), "utf8")).not.toContain(g1.key);

  // A session g1 proved before the replacement is refused when its data request arrives after it.
  let g2!: Issued;
  expect(await relayAuth(g1.listenerPort, g1, g1.key, async () => { g2 = await issue("microvm-7", 2); }))
    .toEqual({ challenge: 204, proofVerified: true, data: 404 });
  expect(g2.replacedLinkId).toBe(g1.linkId);
  expect(g2.listenerPort).toBe(g1.listenerPort);
  // The previous generation is refused on every path the moment the new one is issued.
  expect((await relayAuth(g1.listenerPort, g1)).challenge).toBe(404);
  expect(await bearer(linkOrigin, g1.key)).toBe(401);
  expect(await relayAuth(g2.listenerPort, g2)).toEqual({ challenge: 204, proofVerified: true, data: 200 });
  expect(readLinkStore(linkStorePath()).links.map(link => link.id)).toEqual([g2.linkId]);
  expect(configuredKeyIds()).toEqual([]);
  expect(tombstones()).toEqual([]);

  // The VM is destroyed and its lease runs out: admission refuses at once, the sweep removes the record and the key.
  const store = readLinkStore(linkStorePath());
  writeLinkStore(linkStorePath(), { ...store, links: store.links.map(link => ({ ...link, lease: { ...link.lease!, expiresAt: new Date(Date.now() - 1).toISOString() } })) });
  expect((await relayAuth(g2.listenerPort, g2)).challenge).toBe(404);
  expect(await bearer(linkOrigin, g2.key)).toBe(401);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && readLinkStore(linkStorePath()).links.length > 0) await Bun.sleep(100);
  expect(readLinkStore(linkStorePath()).links).toEqual([]);
  expect(tombstones()).toEqual([]);
  expect(sshCalls).toEqual([]);
}, 40_000);
