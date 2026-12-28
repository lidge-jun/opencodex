import { readRuntimePort } from "../config/process-state";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { createLocalAttestationChallenge } from "../lib/local-management-attestation";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../lib/local-management-capability";
import { CAPABILITIES_PROOF_HEADER, capabilitiesProof, matchesCapabilitiesProof } from "../lib/runtime-capability-proof";
import { RuntimeCapabilityCache, type RuntimeCapabilities } from "../protocols/runtime-capabilities";
import { fetchBoundLocalManagementRead, type LocalManagementReadRequestDeps } from "./local-management-read-client";
import { proveLiveProxyOwnedByHome, type LiveProxy } from "./proxy-liveness";

/** A listener in transition can disappear between probes. Only the updater retries these misses. */
export class RuntimeDiscoveryUnavailable extends Error {
  constructor() { super("Cannot verify runtime capabilities while the proxy is changing. Retry after startup."); }
}

const refusal = () => new Error("Cannot verify the running proxy’s capabilities. Check the OpenCodex home and restart the intended proxy.");

/** Connection gate, separate from liveness. Incompatibility must never authorize another start. */
export async function discoverRuntimeCapabilities(
  live: LiveProxy, deps: LocalManagementReadRequestDeps = {},
  cache = new RuntimeCapabilityCache(),
): Promise<RuntimeCapabilities | null> {
  deps.signal?.throwIfAborted();
  const { pid, port, engine, version, buildSha } = live;
  const record = deps.readRuntime ? (pid === null ? null : deps.readRuntime(pid)) : readRuntimePort();
  // A changed or missing PID must not hide a modern record on this port and select legacy mode.
  if (record?.port === port && record.pid !== pid) throw new RuntimeDiscoveryUnavailable();
  if (record?.port === port && record.engine !== undefined && record.engine !== engine) throw refusal();
  const timeoutMs = deps.timeoutMs ?? 4_000;
  if (timeoutMs <= 0) throw refusal();
  // A machine listener serves its own protocol. A modern proxy record cannot switch roles on
  // the strength of public health alone.
  const machine = live.role === "client";
  if (machine && record?.engine && !record.servingGeneration) throw refusal();
  if (machine || (engine === undefined && live.bootId === undefined && buildSha === undefined && !record?.engine)) {
    cache.clear();
    // N-1 cannot admit a read on the new path. Use its existing proof when available.
    if (record?.attestationSecret && record.port === port) {
      const proof = await proveLiveProxyOwnedByHome(live, {
        readRuntimeFn: () => record, fetchFn: deps.fetchImpl, timeoutMs, signal: deps.signal,
      });
      if (proof === "indeterminate") throw new RuntimeDiscoveryUnavailable();
      if (proof !== "proven") throw refusal();
    }
    deps.signal?.throwIfAborted();
    return null;
  }
  if (!record || record.port !== port) throw new RuntimeDiscoveryUnavailable();
  if (!record.attestationSecret || !pid || !engine || !version) throw refusal();

  const nonce = createLocalAttestationChallenge();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = deps.signal ? AbortSignal.any([deps.signal, deadline]) : deadline;
  const result = await fetchBoundLocalManagementRead(
    { ...live, hostname: live.probeHostname ?? live.hostname, source: "runtime" },
    LOCAL_MANAGEMENT_READ_PATHS.systemCapabilities,
    { ...deps, timeoutMs, signal, readRuntime: () => record, createNonce: () => nonce, requireResponseProof: true },
  );
  if (result.kind !== "response") {
    deps.signal?.throwIfAborted();
    if (result.reason === "transport") throw new RuntimeDiscoveryUnavailable();
    throw refusal();
  }
  const { response } = result;
  const { bytes, oversized } = await readBoundedResponseBytes(response, { maxBytes: 256 * 1024, signal });
  const expected = capabilitiesProof(record.attestationSecret, nonce, pid, port, response.status, bytes);
  if (oversized || !matchesCapabilitiesProof(expected, response.headers.get(CAPABILITIES_PROOF_HEADER))) throw refusal();
  const text = response.status === 200 ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : "";
  return cache.readVerified(live, response.status, text);
}

export async function negotiateBeforeLaunch(live: LiveProxy): Promise<LiveProxy> {
  await discoverRuntimeCapabilities(live);
  return live;
}
