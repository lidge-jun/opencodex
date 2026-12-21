/**
 * ocx link issue --ephemeral and ocx link renew: SSH-free leased links (link.ephemeral/1, structure/remote-link.md,
 * "Ephemeral leases"). The issue answer carries the link key once, on stdout only; an error never echoes a body.
 */
import { isInstanceId, LEASE_TTL_MAX_SECONDS, LEASE_TTL_MIN_SECONDS, type LinkLeaseStatus } from "../link/ephemeral-lease";
import { isLinkPort } from "../link/ports";
import { assertSshAlias } from "../link/ssh-argv";
import type { LinkCliDeps } from "./link";
import { CliUsageError, rejectArgs, takeFlag, takeIntegerOption, takeJsonFlag, takeOption } from "./runtime-api";

type LinkRequest = <T>(path: string, init: RequestInit, deps: LinkCliDeps) => Promise<T>;

export const LINK_EPHEMERAL_USAGE = [
  "  ocx link issue --ephemeral --instance-id <id> --generation <n> --lease-ttl <seconds> --tunnel-port <port> [--authless] [--json]",
  "  ocx link renew --instance-id <id> --generation <n> --lease-ttl <seconds> [--json]",
];

const LINK_ID = /^lnk_[0-9a-f]{16}$/;
const API_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const DATA_KEY = /^ocx_data_[0-9a-f]{40}$/;

export interface EphemeralIssuePayload {
  linkId: string;
  apiKeyId: string;
  key: string;
  listenerPort: number;
  lease: LinkLeaseStatus;
  replacedLinkId: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function instanceIdOption(args: string[], usage: string): string {
  const instanceId = takeOption(args, "--instance-id");
  if (instanceId === undefined) throw new CliUsageError("--instance-id is required", usage);
  let valid = isInstanceId(instanceId);
  if (valid) { try { assertSshAlias(instanceId); } catch { valid = false; } }
  if (!valid) throw new CliUsageError("--instance-id must be 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit", usage);
  return instanceId;
}

function leaseOptions(args: string[], usage: string): { instanceId: string; generation: number; leaseTtlSeconds: number } {
  const instanceId = instanceIdOption(args, usage);
  const generation = takeIntegerOption(args, "--generation", { min: 1 });
  const leaseTtlSeconds = takeIntegerOption(args, "--lease-ttl", { min: LEASE_TTL_MIN_SECONDS, max: LEASE_TTL_MAX_SECONDS });
  if (generation === undefined) throw new CliUsageError("--generation is required", usage);
  if (leaseTtlSeconds === undefined) throw new CliUsageError("--lease-ttl is required", usage);
  return { instanceId, generation, leaseTtlSeconds };
}

/** The lease an answer reports, which must be the instance and generation this command asked for. */
function validLease(value: unknown, instanceId: string, generation: number): LinkLeaseStatus | null {
  if (!isRecord(value) || !exactKeys(value, ["instanceId", "generation", "expiresAt"])) return null;
  if (value.instanceId !== instanceId || value.generation !== generation
    || typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return null;
  return { instanceId, generation, expiresAt: value.expiresAt };
}

export function validateEphemeralIssue(value: unknown, instanceId: string, generation: number): EphemeralIssuePayload {
  // Never include the value in an error: it carries the one-time key.
  const invalid = () => new Error("invalid link API response: ephemeral issue");
  if (!isRecord(value) || !exactKeys(value, ["linkId", "apiKeyId", "key", "listenerPort", "lease", "replacedLinkId"])) throw invalid();
  const lease = validLease(value.lease, instanceId, generation);
  if (typeof value.linkId !== "string" || !LINK_ID.test(value.linkId) || typeof value.apiKeyId !== "string" || !API_KEY_ID.test(value.apiKeyId)
    || typeof value.key !== "string" || !DATA_KEY.test(value.key) || typeof value.listenerPort !== "number" || !Number.isInteger(value.listenerPort)
    || value.listenerPort < 1 || value.listenerPort > 65535 || !lease
    || (value.replacedLinkId !== null && (typeof value.replacedLinkId !== "string" || !LINK_ID.test(value.replacedLinkId)))) throw invalid();
  return { linkId: value.linkId, apiKeyId: value.apiKeyId, key: value.key, listenerPort: value.listenerPort, lease, replacedLinkId: value.replacedLinkId };
}

/** A status row's opt-in lease ({instanceId, generation, expiresAt}), checked as strictly as the rest of the row. */
export function validateLinkLease(value: unknown, index: number): LinkLeaseStatus {
  const lease = isRecord(value) && isInstanceId(value.instanceId) && typeof value.generation === "number" ? validLease(value, value.instanceId, value.generation) : null;
  if (!lease || !Number.isSafeInteger(lease.generation) || lease.generation < 1) throw new Error(`invalid link API response: link ${index} lease`);
  return lease;
}

export async function runEphemeralIssue(args: string[], deps: LinkCliDeps, linkRequest: LinkRequest, usage: string): Promise<void> {
  if (args.includes("--alias") || args.includes("--clients")) throw new CliUsageError("--ephemeral names its link by --instance-id and takes no --alias or --clients", usage);
  // Values first: an instance id spelled like a JSON flag ("json") must stay the id.
  const lease = leaseOptions(args, usage);
  const tunnelPort = takeIntegerOption(args, "--tunnel-port", { min: 1024 });
  // The new generation's own per-link Codex routing; a replacement never inherits the previous generation's.
  const authless = takeFlag(args, "--authless");
  takeJsonFlag(args);
  if (tunnelPort === undefined || !isLinkPort(tunnelPort)) throw new CliUsageError("--tunnel-port <port> is required", usage);
  rejectArgs(args, usage);
  const result = validateEphemeralIssue(await linkRequest<unknown>("/api/link/ephemeral", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...lease, tunnelPort, ...(authless ? { overrides: { codexDesktopAuthless: true } } : {}) }),
  }, deps), lease.instanceId, lease.generation);
  console.log(JSON.stringify(result));
}

export async function runLinkRenew(args: string[], deps: LinkCliDeps, linkRequest: LinkRequest, usage: string): Promise<void> {
  const lease = leaseOptions(args, usage);
  takeJsonFlag(args);
  rejectArgs(args, usage);
  const value = await linkRequest<unknown>("/api/link/ephemeral/renew", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(lease),
  }, deps);
  const renewed = isRecord(value) && exactKeys(value, ["linkId", "lease"]) && typeof value.linkId === "string" && LINK_ID.test(value.linkId)
    ? validLease(value.lease, lease.instanceId, lease.generation) : null;
  if (!renewed || !isRecord(value)) throw new Error("invalid link API response: renew");
  console.log(JSON.stringify({ linkId: value.linkId, lease: renewed }));
}
