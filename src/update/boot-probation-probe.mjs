/**
 * One look at the proxy of a home, for the boot probation controller (boot-probation.mjs).
 *
 * The controller runs from a copy outside the package, under Node or Bun, so this file uses builtins and
 * the repository's builtin-only helpers.
 *
 * The admin token leaves this process only over a socket whose other end has just proven that it holds the
 * secret in this home's runtime record. Every request of one look uses that one socket. If it closes, the
 * look ends, because whoever listens on the port next has proven nothing. Only addresses of this machine are
 * dialled: another host could pass the challenge on to the proxy and hand its proof back.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { Agent, request as httpRequest } from "node:http";
import { BlockList, connect, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { observeRecordedHolder, startIdentityOf } from "../lib/process-holder.mjs";

/**
 * What a launcher knows about the proxy it spawned goes into a note first, one file for each spawned proxy. Only that
 * launcher writes it, so none can replace or hide what another one wrote, in whatever order they come. The ID of the
 * start does not name a proxy: while an updater holds the journal, several share one. settleNotes() carries the notes
 * into the journal.
 */
export const notePath = (home, attempt, id) => join(home, "update", "attempts", attempt, `proxy-${id}.note.json`);
const NOTE_NAME = /^proxy-([0-9a-f-]+)\.note\.json$/;
/** "refused": it gave way to a proxy that was serving already. Such an exit never gets into the journal. */
const EXIT_KINDS = new Set(["stop", "restart", "signal", "error", "unknown", "refused"]);

/** The same process: an equal PID with a creation identity that is not known to differ. */
export function sameProcess(left, right) {
  if (!left || !right || left.pid !== right.pid) return false;
  return !left.startId || !right.startId || left.startId === right.startId;
}

const CHALLENGE_HEADER = "x-opencodex-attestation-challenge";
const PROOF_HEADER = "x-opencodex-attestation-proof";
const ADMIN_TOKEN_HEADER = "x-opencodex-attestation-admin-token";
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const ADMIN_TOKEN = /^ocx_admin_[A-Za-z0-9_-]{43}$/;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
/** Longer than the server's own 10 s limit, so a stuck request path is answered by the server when it can. */
const SELF_CHECK_TIMEOUT_MS = 12_000;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The text of a small regular file, or undefined when it does not exist. Anything else throws. A link counts as the
 * file it leads to, as it does for the owners of these files.
 */
export function readSmallFile(path, limit = MAX_RECORD_BYTES) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("not a small regular file");
    const bytes = Buffer.alloc(stat.size);
    let length = 0;
    for (let count = -1; count !== 0 && length < bytes.length; length += count) count = readSync(fd, bytes, length, bytes.length - length, length);
    return bytes.toString("utf8", 0, length);
  } finally { closeSync(fd); }
}

/** Far more than the proxies of the starts that the journal lists. */
const COUNTED_EXITS_KEPT = 256;

const startIds = record => record.startAttempts?.length ? record.startAttempts.map(({ id }) => id) : [null];

/** The ID of the last start in the journal, or null. */
export const lastStartId = record => startIds(record).at(-1) ?? null;

/** All notes of one attempt. What cannot be read is not there. */
export function readNotes(home, attempt) {
  const notes = [], folder = join(home, "update", "attempts", attempt);
  let names = [];
  try { names = readdirSync(folder); } catch { /* nobody left one */ }
  for (const file of names) {
    const [, id] = file.match(NOTE_NAME) ?? [];
    if (!id) continue;
    try {
      const note = JSON.parse(readSmallFile(join(folder, file)));
      if (!isRecord(note) || note.id !== id || !Number.isSafeInteger(note.pid) || !Number.isSafeInteger(note.order)) continue;
      const { exit } = note;
      if (exit === undefined || isRecord(exit) && EXIT_KINDS.has(exit.kind) && typeof exit.at === "string") notes.push(note);
    } catch { /* it is being replaced, or damaged */ }
  }
  return notes;
}

/**
 * What the notes change in the journal, or undefined when it has everything. The caller holds the lock, and doing it
 * again changes nothing.
 * - The last proxy is the latest one of the last start that did not give way to another. When all of that start gave
 *   way, the start before it counts. A start that spawned nothing yet has none.
 * - Its exit is the last exit.
 * - A crash of any other proxy counts once, but says nothing about the one that came after it.
 */
export function settleNotes(record, notes) {
  const probation = record.probation ?? {}, { lastExit } = probation, starts = startIds(record);
  const proxies = new Map(notes.filter(({ start }) => starts.includes(start)).map(note => [note.id, note]));
  // What the journal has already, for a note that could not be written or whose start is no longer listed.
  if (probation.spawned && !proxies.has(probation.spawned.id)) proxies.set(probation.spawned.id, probation.spawned);
  if (lastExit && !proxies.get(lastExit.id)?.exit) {
    const { counted: _counted, kind, at, ...proxy } = lastExit;
    proxies.set(lastExit.id, { ...proxies.get(lastExit.id), ...proxy, exit: { kind, at } });
  }
  const ordered = [...proxies.values()].sort((left, right) => starts.indexOf(left.start) - starts.indexOf(right.start)
    || left.order - right.order || (left.id < right.id ? -1 : 1));
  const serves = ({ exit }) => exit?.kind !== "refused";
  const lastStart = starts.findLast(id => { const ofStart = ordered.filter(({ start }) => start === id); return ofStart.length === 0 || ofStart.some(serves); });
  const last = ordered.findLast(proxy => proxy.start === lastStart && serves(proxy));

  // An ID stays although its note is missing: one that could not be read for a moment comes back.
  const counted = new Set(probation.countedExits);
  // The controller counted it, or excused it as the end of a stop.
  const judged = id => lastExit?.id === id && (lastExit.counted === true || lastExit.kind !== proxies.get(id).exit.kind);
  let failures = 0;
  for (const { id, pid, startId, exit } of ordered) {
    if (id === last?.id || exit?.kind !== "error" || counted.has(id)) continue;
    counted.add(id);
    if (!judged(id) && !sameProcess(probation.leaving, { pid, startId })) failures += 1;
  }
  let exitOfLast;
  if (last?.exit) {
    const { exit, ownerScope: _scope, ...proxy } = last;
    exitOfLast = lastExit?.id === last.id ? lastExit : { ...proxy, ...exit,
      // It was not the last one before, and then a later one gave way to it.
      ...(!counted.has(last.id) ? {} : sameProcess(probation.leaving, last) ? { kind: "signal" } : { counted: true }) };
  }
  const { exit: _exit, ...spawned } = last ?? {};
  const crashes = (probation.crashes ?? 0) + failures;
  const next = { ...probation, ...(crashes > 0 ? { crashes } : {}), spawned: last ? spawned : undefined, lastExit: exitOfLast, countedExits: counted.size > 0 ? [...counted].slice(-COUNTED_EXITS_KEPT) : undefined };
  if (JSON.stringify(next) === JSON.stringify(probation)) return undefined;
  return { probation: JSON.parse(JSON.stringify(next)) };
}

/**
 * The tokens the proxy may have been started with. This environment is the updater's, which can differ from
 * the service's, and a token file can be left from before. The proxy says which one it uses.
 */
function adminTokens(home, env) {
  const tokens = [env.OPENCODEX_ADMIN_AUTH_TOKEN?.trim()];
  try {
    const token = readSmallFile(join(home, "admin-api-token"), 512)?.trim();
    if (token && ADMIN_TOKEN.test(token)) tokens.push(token);
  } catch { /* the other one is still there to try */ }
  return [...new Set(tokens.filter(Boolean))];
}

/**
 * Which process this home's runtime record names, and whether that process still runs.
 * "absent": no record. "unreadable": there is one, but it says nothing usable.
 */
export function readPresence(home, { holder = {}, readFile = readSmallFile } = {}) {
  let record;
  try {
    const text = readFile(join(home, "runtime-port.json"));
    if (text === undefined) return { kind: "absent" };
    record = JSON.parse(text);
  } catch { return { kind: "unreadable" }; }
  if (!isRecord(record) || !Number.isSafeInteger(record.pid) || record.pid <= 0
    || !Number.isInteger(record.port) || record.port <= 0 || record.port > 65535) return { kind: "unreadable" };
  const startId = typeof record.startTime === "string" ? record.startTime : null;
  const state = observeRecordedHolder({ pid: record.pid, startTime: startId ?? undefined, ownerScope: record.ownerScope }, holder);
  // Only Linux can read the identity here under Node. Elsewhere the record's own word is all there is.
  const observed = startIdentityOf(record.pid, holder) ?? null;
  return {
    kind: state === "gone" ? "gone" : "running", pid: record.pid, startId, identityMatches: observed === null || startId === null || observed === startId,
    identityProven: observed !== null && observed === startId,
    port: record.port, hostname: typeof record.hostname === "string" ? record.hostname : "", secret: record.attestationSecret,
  };
}

/** A listener bound to every address answers on loopback. The rule of isWildcardHostname (loopback-target.ts). */
function dialHost(hostname) {
  const host = hostname.trim().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
  if (host === "" || host === "*" || host === "0" || /^(0+\.){3}0+$/.test(host)) return "127.0.0.1";
  return host.includes(":") && /^[0:]+$/.test(host) ? "::1" : host;
}

/**
 * The addresses of this machine that the recorded host stands for. None when it names another machine, or no
 * longer resolves: a proxy bound to the address of a network that is gone cannot be asked from here.
 */
async function localAddresses(host, resolveName) {
  const own = new BlockList();
  own.addSubnet("127.0.0.0", 8, "ipv4");
  own.addAddress("::1", "ipv6");
  for (const { address, family } of Object.values(networkInterfaces()).flat()) own.addAddress(address.split("%")[0], family === "IPv6" ? "ipv6" : "ipv4");
  const ask = () => resolveName ? resolveName(host) : lookup(host, { all: true });
  let timer;
  const found = isIP(host) ? [{ address: host }] : await Promise.race([
    ask().catch(() => []),
    new Promise(resolve => { timer = setTimeout(() => resolve([]), REQUEST_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  return found.map(({ address }) => address).filter(address => own.check(address.split("%")[0], isIP(address) === 6 ? "ipv6" : "ipv4"));
}

/** Whether a header holds the digest that src/lib/local-management-attestation.ts makes, of the proof or of a token. */
function proofMatches(secret, challenge, pid, port, proof, token) {
  if (typeof secret !== "string" || !SECRET.test(secret) || typeof proof !== "string") return false;
  const payload = ["opencodex-local-management-v1", challenge, pid, port].join("\n");
  const expected = createHmac("sha256", secret).update(token === undefined ? payload : "admin-token\n" + payload + "\n" + token).digest();
  const actual = Buffer.from(proof, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * An agent that opens one socket and never another. The refusal goes through the callback: a socket that is
 * already dead would close, and the agent answers a close with another try for the same waiting request.
 */
function singleSocketAgent(host, port) {
  let opened = false;
  return Object.assign(new Agent({ keepAlive: true, maxSockets: 1 }), {
    createConnection(_options, done) {
      if (opened) return void done(new Error("the proven connection is closed"));
      opened = true;
      return connect({ host, port });
    },
  });
}

function send(agent, host, port, { method = "GET", path, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return new Promise(resolve => {
    let timer;
    const finish = result => { clearTimeout(timer); resolve(result); };
    const outgoing = httpRequest({ agent, host, port, method, path, headers: { ...headers, "content-length": "0" } }, response => {
      const chunks = [];
      let bytes = 0;
      response.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) outgoing.destroy(new Error("response is too large"));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* the status still counts */ }
        finish({ status: response.statusCode, headers: response.headers, body: isRecord(body) ? body : null });
      });
      response.on("error", () => finish(null));
    });
    outgoing.on("error", () => finish(null));
    timer = setTimeout(() => { outgoing.destroy(new Error("timeout")); finish(null); }, timeoutMs);
    outgoing.end();
  });
}

/**
 * Ask the proxy everything the verdict needs. A request that got no answer is null. "presence" is the
 * result of readPresence for this look.
 */
export async function sampleProxy(home, presence, { env = process.env, resolveName } = {}) {
  const sample = { presence, local: true, attested: false, health: null, management: null, selfCheck: null, ready: null, hasToken: false };
  if (presence.kind !== "running") return sample;
  const { port } = presence, addresses = await localAddresses(dialHost(presence.hostname), resolveName);
  sample.local = addresses.length > 0;
  let agent, host;
  try {
    const challenge = randomBytes(32).toString("base64url");
    // A name can stand for several addresses of this machine. The proxy listens on one of them, and somebody
    // else can have the same port on another, so an answer without the proof ends nothing.
    for (host of addresses) {
      agent?.destroy();
      agent = singleSocketAgent(host, port);
      const answer = await send(agent, host, port, { path: "/healthz", headers: { [CHALLENGE_HEADER]: challenge } });
      sample.attested = proofMatches(presence.secret, challenge, presence.pid, port, answer?.headers[PROOF_HEADER]);
      if (sample.attested || !sample.health) sample.health = answer;
      if (sample.attested) break;
    }
    if (!sample.attested) return sample;
    const inUse = sample.health.headers[ADMIN_TOKEN_HEADER];
    const token = adminTokens(home, env).find(candidate => proofMatches(presence.secret, challenge, presence.pid, port, inUse, candidate));
    sample.hasToken = token !== undefined;
    if (token !== undefined) {
      const headers = { "x-opencodex-api-key": token };
      sample.management = await send(agent, host, port, { path: "/api/system/health", headers });
      sample.selfCheck = await send(agent, host, port, { method: "POST", path: "/api/system/self-check", headers, timeoutMs: SELF_CHECK_TIMEOUT_MS });
    }
    sample.ready = await send(agent, host, port, { path: "/readyz" });
    return sample;
  } finally { agent?.destroy(); }
}
