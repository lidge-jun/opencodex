import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSshAlias, buildExecArgv, buildFingerprintArgv, buildProbeArgv, REMOTE_COMMAND_NOT_FOUND, remoteOcxArgv } from "../../link/ssh-argv";
import { resolveChildBinarySource } from "../../link/child-binary-source";
import { parseFingerprintLine } from "../../link/fingerprint";
import { confirmedLineTrust as confirmedLineTrustIn, type ConfirmedLineTrust } from "../../link/route-trust";
import { inspectRemoteChildRuntime } from "../../link/remote-plant";
import { requireRemotePlatform } from "../../link/remote-platform";
import { residualRecovery } from "../../link/residual-recovery";
import { boundHint, sshFailureHint, sshRunnerErrorHint, type SshRunResult } from "../../link/ssh-runner";
import { ManagementContext } from "./context";
import { readManagementJsonBodyOr } from "./body";
import { fail, exactBody, port, isRecord, runnerFor, knownHostsFile, putConfirmedKnownHost, type LinkRouteState } from "./link-route-state";
import { identityFileRefusal, routeFields, routeMismatch, routeOf, sameRouteRequest, splitRouteRequest } from "./link-route-request";

export const PROBE_TTL_MS = 5 * 60_000;
/** Leads the hint of a failed add whose Child was disconnected from the attempt (#9359): both sides hold no link now. */
export const CHILD_ROLLED_BACK_HINT = "Home undid this add and disconnected the Child. Restart the Child (see ocx status there), then add it again.";
const MIN_REMOTE_OCX = [2, 66, 0] as const;
const REMOTE_OCX_VERSION = /^opencodex (\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]{1,64})?(\+[0-9A-Za-z.-]{1,64})?(?=\s|$)/;

/**
 * What a refused apply that may have left the Child connected answers: the closed words a client maps to its own guidance
 * (residualKind: plant, only the managed binary's purge removes it, or enrollment; residualInstall for the latter, when the
 * apply knew it), the attempt's link id and the Child's platform when known, and a recovery line bound to that id
 * (src/link/residual-recovery.ts), which journalled replies share.
 */
export function liveResidual(kind: "plant" | "ephemeral" | "full", platform: "posix" | "windows" | undefined, linkId: string): { residualKind: "plant" | "enrollment"; residualInstall?: "ephemeral" | "full"; linkId: string; recovery: string; remotePlatform?: "posix" | "windows" } {
  return {
    residualKind: kind === "plant" ? "plant" : "enrollment",
    ...(kind === "plant" ? {} : { residualInstall: kind }),
    ...(platform ? { remotePlatform: platform } : {}),
    linkId,
    recovery: residualRecovery(kind, linkId, platform),
  };
}

/**
 * Same-alias operations refuse overlap rather than overwrite a confirmed generation. Keyed without case, as OpenSSH
 * matches known_hosts names and as the alias lock and the operation journal match aliases.
 */
export async function serialized(state: LinkRouteState, alias: string, action: () => Promise<Response>): Promise<Response> {
  const operations = state.operations ??= new Set();
  const key = alias.toLowerCase();
  if (operations.has(key)) return fail("link_operation_in_progress", "A link operation for this alias is already running.", 409);
  operations.add(key);
  try { return await action(); } finally { operations.delete(key); }
}

export function remoteFailure(result: SshRunResult, code: string, message: string): Response | null {
  if (result.code === REMOTE_COMMAND_NOT_FOUND) return fail("remote_ocx_missing", "ocx was not found on the remote host.", 502, sshFailureHint(result.stderr));
  return result.code === 0 ? null : fail(code, message, 502, sshFailureHint(result.stderr));
}

export function parseVersion(stdout: string): { version: string; parts: number[] } | null {
  const match = REMOTE_OCX_VERSION.exec(stdout.trim().split(/\r?\n/)[0] ?? "");
  return match ? { version: match.slice(1, 4).join(".") + (match[4] ?? "") + (match[5] ?? ""), parts: match.slice(1, 4).map(Number) } : null;
}

function isOutdatedVersion(parts: readonly number[]): boolean {
  const cmp = parts.findIndex((part, i) => part !== MIN_REMOTE_OCX[i]);
  return cmp >= 0 && parts[cmp]! < MIN_REMOTE_OCX[cmp]!;
}

export async function probe(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const split = splitRouteRequest(await readManagementJsonBodyOr(ctx.req, null), ctx);
  if ("error" in split) return split.error;
  const keyRefusal = identityFileRefusal(split.route.explicitRoute);
  if (keyRefusal) return keyRefusal;
  const value = split.body, wanted = split.route, route = wanted.explicitRoute, bound = routeFields(wanted);
  const body = exactBody(value, ["alias"]) ?? exactBody(value, ["alias", "includeVersion"]) ?? exactBody(value, ["alias", "includeVersion", "allowMissing"]);
  if (!body || typeof body.alias !== "string"
    || (body.includeVersion !== undefined && body.includeVersion !== true)
    || (body.allowMissing !== undefined && (typeof body.allowMissing !== "boolean" || body.includeVersion !== true))) {
    return fail("invalid_body", "alias is required.", 400);
  }
  const alias = body.alias;
  try { assertSshAlias(alias); } catch { return fail("invalid_alias", "alias must be a valid SSH host alias.", 400); }
  const resolveBinary = ctx.deps.resolveChildBinarySource ?? resolveChildBinarySource;
  return serialized(state, alias, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-link-probe-"));
    const path = join(dir, "known_hosts");
    writeFileSync(path, "", { mode: 0o600 });
    const runner = runnerFor(ctx), now = ctx.deps.now ?? Date.now;
    try {
      const started = now();
      const result = await runner.run(buildProbeArgv({ alias, tempKnownHostsFile: path, route }), { timeoutMs: 30_000 });
      const latency = Math.max(0, now() - started);
      if (result.code !== 0 || result.stdout.trim() !== "ocx-link-probe") return fail("probe_failed", "SSH host probing failed.", 502, sshFailureHint(result.stderr));
      const fp = await runner.run(buildFingerprintArgv(path), { timeoutMs: 10_000 });
      if (fp.code !== 0) return fail("fingerprint_failed", "The SSH host fingerprint could not be read.", 502, sshFailureHint(fp.stderr));
      const parsed = parseFingerprintLine(fp.stdout.trim());
      const line = readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (!line) return fail("fingerprint_failed", "The SSH probe did not record a host key.", 502);
      const remotePlatform = await requireRemotePlatform(runner, alias, route, path);
      if (body.includeVersion === true && body.allowMissing === true) {
        const inspected = await inspectRemoteChildRuntime(runner, alias, route, path, remotePlatform);
        if (!inspected) return fail("version_probe_failed", "The remote OpenCodex runtime could not be inspected.", 502);
        if (inspected.runtimeKind === "missing") {
          const source = resolveBinary(inspected.targetTriple);
          state.pendingHosts.set(alias, { alias, fingerprint: parsed.fingerprint, keyType: parsed.keyType, knownHostLine: line, probedAt: now(), sshLatencyMs: latency, remotePlatform, runtimeKind: "missing", targetTriple: inspected.targetTriple, ...bound });
          state.confirmedHosts?.delete(alias);
          return Response.json({
            alias,
            fingerprint: parsed.fingerprint,
            keyType: parsed.keyType,
            ocxVersion: null,
            runtimeKind: "missing",
            targetTriple: inspected.targetTriple,
            plantable: source.ok,
            ...(source.ok ? { binarySizeBytes: source.artifact.sizeBytes } : { plantUnavailableReason: source.reason }),
          });
        }
        const parsedVersion = parseVersion(inspected.ocxVersionLine ?? "");
        if (!parsedVersion) return fail("remote_ocx_unrecognized", "The remote ocx did not report an OpenCodex version.", 502);
        state.pendingHosts.set(alias, { alias, fingerprint: parsed.fingerprint, keyType: parsed.keyType, knownHostLine: line, probedAt: now(), sshLatencyMs: latency, remotePlatform, runtimeKind: inspected.runtimeKind, targetTriple: inspected.targetTriple, ...bound });
        state.confirmedHosts?.delete(alias);
        return Response.json({
          alias,
          fingerprint: parsed.fingerprint,
          keyType: parsed.keyType,
          ocxVersion: parsedVersion.version,
          runtimeKind: inspected.runtimeKind,
          targetTriple: inspected.targetTriple,
          plantable: false,
        });
      }
      let ocxVersion: string | undefined;
      if (body.includeVersion === true) {
        const versionResult = await runner.run(buildExecArgv({ alias, argv: remoteOcxArgv(["--version"], remotePlatform), knownHostsFile: path, route }), { timeoutMs: 30_000 });
        const denied = remoteFailure(versionResult, "version_probe_failed", "The remote ocx version could not be read.");
        if (denied) return denied;
        const parsedVersion = parseVersion(versionResult.stdout);
        if (!parsedVersion) return fail("remote_ocx_unrecognized", "The remote ocx did not report an OpenCodex version.", 502);
        ocxVersion = parsedVersion.version;
      }
      state.pendingHosts.set(alias, { alias, fingerprint: parsed.fingerprint, keyType: parsed.keyType, knownHostLine: line, probedAt: now(), sshLatencyMs: latency, remotePlatform, ...bound });
      state.confirmedHosts?.delete(alias);
      return Response.json({ alias, fingerprint: parsed.fingerprint, keyType: parsed.keyType, ...(ocxVersion === undefined ? {} : { ocxVersion }) });
    } catch (error) { return fail("probe_failed", "SSH host probing failed.", 502, sshRunnerErrorHint(error)); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

export async function confirmHost(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const split = splitRouteRequest(await readManagementJsonBodyOr(ctx.req, null), ctx);
  if ("error" in split) return split.error;
  const keyRefusal = identityFileRefusal(split.route.explicitRoute);
  if (keyRefusal) return keyRefusal;
  const value = split.body, wanted = split.route;
  const body = exactBody(value, ["alias", "fingerprint"]) ?? exactBody(value, ["alias", "fingerprint", "allowMissing"]);
  if (!body || typeof body.alias !== "string" || typeof body.fingerprint !== "string" || (body.allowMissing !== undefined && typeof body.allowMissing !== "boolean")) {
    return fail("invalid_body", "alias and fingerprint are required.", 400);
  }
  const alias = body.alias;
  const resolveBinary = ctx.deps.resolveChildBinarySource ?? resolveChildBinarySource;
  return serialized(state, alias, async () => {
    const pending = state.pendingHosts.get(alias), now = ctx.deps.now ?? Date.now;
    if (!pending || now() - pending.probedAt > PROBE_TTL_MS) return fail("host_confirmation_expired", "The SSH host probe has expired.", 409);
    if (pending.fingerprint !== body.fingerprint) return fail("host_fingerprint_mismatch", "The confirmed fingerprint does not match the probe.", 409);
    if (!sameRouteRequest(routeOf(pending), wanted)) return routeMismatch();
    const route = pending.explicitRoute ?? null;
    const dir = mkdtempSync(join(tmpdir(), "ocx-link-confirm-")), path = join(dir, "known_hosts");
    writeFileSync(path, pending.knownHostLine + "\n", { mode: 0o600 });
    try {
      const started = now();
      const runner = runnerFor(ctx);
      const remotePlatform = pending.remotePlatform ?? await requireRemotePlatform(runner, alias, route, path);
      if (body.allowMissing === true) {
        const inspected = await inspectRemoteChildRuntime(runner, alias, route, path, remotePlatform);
        if (!inspected) return fail("version_probe_failed", "The remote ocx version could not be confirmed.", 502);
        if (inspected.runtimeKind === "missing") {
          const source = resolveBinary(inspected.targetTriple);
          if (state.pendingHosts.get(alias) !== pending || now() - pending.probedAt > PROBE_TTL_MS) return fail("host_confirmation_expired", "The SSH host probe changed or expired.", 409);
          if (!putConfirmedKnownHost(ctx, alias, pending.knownHostLine, pending.fingerprint)) return linkPinConflict();
          const confirmed = {
            ...pending,
            remotePlatform,
            sshLatencyMs: Math.max(pending.sshLatencyMs ?? 0, now() - started),
            ocxVersion: null,
            runtimeKind: "missing" as const,
            targetTriple: inspected.targetTriple,
            plantable: source.ok,
            ...(source.ok ? { binarySizeBytes: source.artifact.sizeBytes } : { plantUnavailableReason: source.reason }),
          };
          (state.confirmedHosts ??= new Map()).set(alias, confirmed);
          state.pendingHosts.delete(alias);
          return Response.json({
            alias,
            fingerprint: pending.fingerprint,
            ocxVersion: null,
            runtimeKind: "missing",
            targetTriple: inspected.targetTriple,
            plantable: source.ok,
            ...(source.ok ? { binarySizeBytes: source.artifact.sizeBytes } : { plantUnavailableReason: source.reason }),
          });
        }
        const version = parseVersion(inspected.ocxVersionLine ?? "");
        if (!version) return fail("remote_ocx_unrecognized", "The remote ocx did not report an OpenCodex version.", 502);
        if (isOutdatedVersion(version.parts)) return fail("remote_ocx_outdated", "The remote OpenCodex is older than 2.66.0.", 409, boundHint("opencodex " + version.version));
        if (state.pendingHosts.get(alias) !== pending || now() - pending.probedAt > PROBE_TTL_MS) return fail("host_confirmation_expired", "The SSH host probe changed or expired.", 409);
        if (!putConfirmedKnownHost(ctx, alias, pending.knownHostLine, pending.fingerprint)) return linkPinConflict();
        const confirmed = { ...pending, remotePlatform, sshLatencyMs: Math.max(pending.sshLatencyMs ?? 0, now() - started), ocxVersion: version.version, runtimeKind: inspected.runtimeKind, targetTriple: inspected.targetTriple, plantable: false };
        (state.confirmedHosts ??= new Map()).set(alias, confirmed);
        state.pendingHosts.delete(alias);
        return Response.json({
          alias,
          fingerprint: pending.fingerprint,
          ocxVersion: version.version,
          runtimeKind: inspected.runtimeKind,
          targetTriple: inspected.targetTriple,
          plantable: false,
        });
      }
      const result = await runner.run(buildExecArgv({ alias, argv: remoteOcxArgv(["--version"], remotePlatform), knownHostsFile: path, route }), { timeoutMs: 30_000 });
      const denied = remoteFailure(result, "version_probe_failed", "The remote ocx version could not be confirmed.");
      if (denied) return denied;
      const version = parseVersion(result.stdout);
      if (!version) return fail("remote_ocx_unrecognized", "The remote ocx did not report an OpenCodex version.", 502);
      if (isOutdatedVersion(version.parts)) return fail("remote_ocx_outdated", "The remote OpenCodex is older than 2.66.0.", 409, boundHint("opencodex " + version.version));
      if (state.pendingHosts.get(alias) !== pending || now() - pending.probedAt > PROBE_TTL_MS) return fail("host_confirmation_expired", "The SSH host probe changed or expired.", 409);
      if (!putConfirmedKnownHost(ctx, alias, pending.knownHostLine, pending.fingerprint)) return linkPinConflict();
      const confirmed = { ...pending, remotePlatform, sshLatencyMs: Math.max(pending.sshLatencyMs ?? 0, now() - started), ocxVersion: version.version };
      (state.confirmedHosts ??= new Map()).set(alias, confirmed);
      state.pendingHosts.delete(alias);
      return Response.json({ alias, fingerprint: pending.fingerprint, ocxVersion: version.version });
    } catch (error) { return fail("version_probe_failed", "The remote ocx version could not be confirmed.", 502, sshRunnerErrorHint(error)); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

export function confirmedLineTrust(path: string, alias: string, line: string): ConfirmedLineTrust {
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { return "key_changed"; }
  return confirmedLineTrustIn(text, alias, line);
}

function linkPinConflict(): Response {
  return fail("link_pin_conflict", "A Home-initiated link already pins another key for this alias; remove that link before trusting another key.", 409);
}


export function parsePort(stdout: string): number | null {
  try { const value: unknown = JSON.parse(stdout.trim()); return isRecord(value) && Object.keys(value).length === 1 && port(value.port) ? value.port : null; }
  catch { return null; }
}

