import { adoptPersistedClaudeCode, mutatePersistedConfig } from "../../config";
import { getConfigDir } from "../../config/paths";
import { assertPersistedConfigNotNewer, throwNewerVersionRefusal } from "../../config/persisted-mutation";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import {
  claudeInterceptProxyPort,
  ensureClaudeRemoteProxy,
  getClaudeInterceptState,
  getClaudeRemoteProxyPort,
} from "../../claude/intercept/runtime";
import {
  deprovisionRemoteHost,
  inspectRemoteHost,
  provisionRemoteHost,
  type RemoteInspectionResult,
} from "../../claude/remote-provision";
import {
  getClaudeRemoteTunnelSupervisor,
  isValidRemoteSshHost,
  type ClaudeRemoteTunnelStatus,
} from "../../claude/remote-tunnel";
import type { OcxClaudeRemoteHostConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";
import { interceptStartRefusal } from "./claude-intercept-routes";
import type { ManagementContext } from "./context";

const CLAUDE_REMOTE_PREFIX = "/api/claude-remote";

export interface ClaudeRemoteHostView {
  host: string;
  remotePort: number;
  enabled: boolean;
  provisionedAt: string | null;
  tunnel: ClaudeRemoteTunnelStatus;
  probe?: RemoteInspectionResult;
}

function defaultStoppedTunnel(host: string, remotePort: number, localProxyPort: number): ClaudeRemoteTunnelStatus {
  return {
    host,
    remotePort,
    localProxyPort,
    state: "stopped",
    pid: null,
    attempts: 0,
    lastConnectedAt: null,
    lastError: null,
    nextRetryAt: null,
  };
}

function configuredRemoteHosts(ctx: ManagementContext): OcxClaudeRemoteHostConfig[] {
  const raw = ctx.config.claudeCode?.remoteHosts;
  return Array.isArray(raw) ? raw : [];
}

function localInterceptPort(ctx: ManagementContext): number | null {
  return getClaudeInterceptState()?.proxyPort ?? claudeInterceptProxyPort(ctx.config, ctx.config.port ?? 10100);
}

function remoteProxyPort(): number {
  return getClaudeRemoteProxyPort() ?? 0;
}

function buildHostView(ctx: ManagementContext, entry: OcxClaudeRemoteHostConfig): ClaudeRemoteHostView {
  const localPort = remoteProxyPort();
  const supervisor = getClaudeRemoteTunnelSupervisor();
  const liveTunnel = supervisor?.hostStatus(entry.host) ?? defaultStoppedTunnel(entry.host, entry.remotePort, localPort);
  return {
    host: entry.host,
    remotePort: entry.remotePort,
    enabled: entry.enabled !== false,
    provisionedAt: entry.provisionedAt ?? null,
    tunnel: liveTunnel,
  };
}

export async function handleClaudeRemoteRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { pathname } = ctx.url;
  if (pathname !== CLAUDE_REMOTE_PREFIX && !pathname.startsWith(`${CLAUDE_REMOTE_PREFIX}/`)) {
    return null;
  }

  // GET /api/claude-remote — list configured remote hosts + live tunnel status.
  if (pathname === CLAUDE_REMOTE_PREFIX && ctx.req.method === "GET") {
    const hosts = configuredRemoteHosts(ctx).map(entry => buildHostView(ctx, entry));
    return jsonResponse({
      ok: true,
      interceptPort: localInterceptPort(ctx),
      interceptLive: getClaudeInterceptState() !== null,
      hosts,
    }, 200, ctx.req, ctx.config);
  }

  // GET /api/claude-remote/status — detailed status, with optional `?probe=1` & `?host=<alias>`.
  if (pathname === `${CLAUDE_REMOTE_PREFIX}/status` && ctx.req.method === "GET") {
    const filterHost = ctx.url.searchParams.get("host")?.trim() || null;
    if (filterHost !== null && !isValidRemoteSshHost(filterHost)) {
      return jsonResponse({ ok: false, error: "Invalid SSH host alias." }, 400, ctx.req, ctx.config);
    }
    const probe = ctx.url.searchParams.get("probe") === "1" || ctx.url.searchParams.get("probe") === "true";
    const entries = configuredRemoteHosts(ctx).filter(item => !filterHost || item.host === filterHost);
    if (filterHost && entries.length === 0) {
      return jsonResponse({ ok: false, error: `Remote host ${filterHost} is not configured.` }, 404, ctx.req, ctx.config);
    }
    const hosts: ClaudeRemoteHostView[] = [];
    for (const entry of entries) {
      const view = buildHostView(ctx, entry);
      if (probe) {
        view.probe = await inspectRemoteHost({
          host: entry.host,
          remotePort: entry.remotePort,
          configDir: getConfigDir(),
        });
      }
      hosts.push(view);
    }
    return jsonResponse({
      ok: true,
      interceptPort: localInterceptPort(ctx),
      interceptLive: getClaudeInterceptState() !== null,
      hosts,
    }, 200, ctx.req, ctx.config);
  }

  // POST /api/claude-remote — add & optionally provision a remote host, persist config, start reverse tunnel.
  if (pathname === CLAUDE_REMOTE_PREFIX && ctx.req.method === "POST") {
    const refusal = interceptStartRefusal(ctx);
    if (refusal) return refusal;
    const raw = await readManagementJsonBodyOr(ctx.req, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonResponse({ ok: false, error: "Request body must be a JSON object." }, 400, ctx.req, ctx.config);
    }
    const body = raw as { host?: unknown; remotePort?: unknown; provision?: unknown };
    if (!isValidRemoteSshHost(body.host)) {
      return jsonResponse({ ok: false, error: "host must be a valid SSH host alias without leading '-'." }, 400, ctx.req, ctx.config);
    }
    const remotePort = body.remotePort === undefined ? localInterceptPort(ctx) : body.remotePort;
    if (body.remotePort === undefined && remotePort === null) {
      return jsonResponse({ ok: false, error: "No local intercept port is available. Set claudeCode.intercept.port and restart OpenCodex." }, 400, ctx.req, ctx.config);
    }
    if (typeof remotePort !== "number" || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      return jsonResponse({ ok: false, error: "remotePort must be an integer between 1 and 65535." }, 400, ctx.req, ctx.config);
    }
    const shouldProvision = body.provision !== false;
    // The body and the proxy start above can take a while, and so can provisioning, so the save checks again.
    assertPersistedConfigNotNewer();
    const localPort = await (ctx.deps.ensureClaudeRemoteProxy ?? ensureClaudeRemoteProxy)().catch(() => null);
    if (localPort === null) {
      return jsonResponse({ ok: false, error: "Restricted remote Claude proxy is unavailable." }, 503, ctx.req, ctx.config);
    }
    let provisionResult: Awaited<ReturnType<typeof provisionRemoteHost>> | null = null;
    if (shouldProvision) {
      provisionResult = await (ctx.deps.provisionRemoteHost ?? provisionRemoteHost)({
        host: body.host,
        remotePort,
        configDir: getConfigDir(),
      });
      if (!provisionResult.ok) {
        const status = provisionResult.reason === "foreign_env" ? 409 : 422;
        return jsonResponse({ ok: false, reason: provisionResult.reason, error: provisionResult.message }, status, ctx.req, ctx.config);
      }
    }

    const nowIso = new Date().toISOString();
    const record: OcxClaudeRemoteHostConfig = {
      host: body.host,
      remotePort,
      enabled: true,
      ...(shouldProvision ? { provisionedAt: nowIso } : {}),
    };
    const outcome = mutatePersistedConfig(persisted => {
      const currentClaude = persisted.claudeCode ?? {};
      const existing = Array.isArray(currentClaude.remoteHosts) ? currentClaude.remoteHosts : [];
      const next = [...existing.filter(item => item.host !== body.host), record];
      persisted.claudeCode = { ...currentClaude, remoteHosts: next };
      return { changed: true, value: structuredClone(persisted.claudeCode) };
    });
    try { throwNewerVersionRefusal(outcome); }
    catch (error) {
      if (!shouldProvision || !isConfigWriteRefusal(error)) throw error;
      return jsonResponse({ ok: false, code: error.code, provisioned: true,
        error: `${error.message} The remote host ${body.host} was already set up, but it was not saved here and no new tunnel was started.` }, 409, ctx.req, ctx.config);
    }
    if (outcome.status === "unavailable") {
      return jsonResponse({ ok: false, error: "Could not persist remote host configuration." }, 500, ctx.req, ctx.config);
    }
    adoptPersistedClaudeCode(ctx.config, outcome.value);
    getClaudeRemoteTunnelSupervisor()?.syncHosts(configuredRemoteHosts(ctx), localPort);

    return jsonResponse({
      ok: true,
      host: buildHostView(ctx, record),
      provisioned: shouldProvision,
      ...(provisionResult?.ok ? { caPath: provisionResult.caPath, settingsPath: provisionResult.settingsPath } : {}),
    }, 200, ctx.req, ctx.config);
  }

  // DELETE /api/claude-remote/{host} — stop tunnel, remove from config, optionally deprovision remote host.
  if (pathname.startsWith(`${CLAUDE_REMOTE_PREFIX}/`) && ctx.req.method === "DELETE") {
    const refusal = interceptStartRefusal(ctx);
    if (refusal) return refusal;
    const encoded = pathname.slice(`${CLAUDE_REMOTE_PREFIX}/`.length);
    let host: string;
    try { host = decodeURIComponent(encoded); } catch {
      return jsonResponse({ ok: false, error: "Malformed remote host path." }, 400, ctx.req, ctx.config);
    }
    if (!isValidRemoteSshHost(host)) {
      return jsonResponse({ ok: false, error: "Invalid SSH host alias." }, 400, ctx.req, ctx.config);
    }
    const existing = configuredRemoteHosts(ctx).find(item => item.host === host);
    if (!existing) {
      return jsonResponse({ ok: false, error: `Remote host ${host} is not configured.` }, 404, ctx.req, ctx.config);
    }

    const deprovision = ctx.url.searchParams.get("deprovision") !== "0" && ctx.url.searchParams.get("deprovision") !== "false";
    const outcome = mutatePersistedConfig(persisted => {
      const currentClaude = persisted.claudeCode ?? {};
      const list = Array.isArray(currentClaude.remoteHosts) ? currentClaude.remoteHosts : [];
      const next = list.filter(item => item.host !== host);
      persisted.claudeCode = { ...currentClaude, remoteHosts: next };
      return { changed: true, value: structuredClone(persisted.claudeCode) };
    });
    throwNewerVersionRefusal(outcome);
    if (outcome.status === "unavailable") {
      return jsonResponse({ ok: false, error: "Could not persist remote host removal." }, 500, ctx.req, ctx.config);
    }
    adoptPersistedClaudeCode(ctx.config, outcome.value);
    const remaining = configuredRemoteHosts(ctx);
    const supervisor = getClaudeRemoteTunnelSupervisor();
    const restrictedPort = getClaudeRemoteProxyPort();
    if (restrictedPort !== null) supervisor?.syncHosts(remaining, restrictedPort);
    // No restricted listener is bound, so no running tunnel targets a port this process still
    // owns. Stop them all (an empty desired set launches nothing) rather than relaunching a
    // survivor toward another entry's or an unbound port; the next add or startup resyncs.
    else supervisor?.syncHosts([], 0);

    let deprovisioned: Awaited<ReturnType<typeof deprovisionRemoteHost>> | null = null;
    if (deprovision) {
      deprovisioned = await deprovisionRemoteHost({ host, configDir: getConfigDir() });
    }
    return jsonResponse({
      ok: true,
      host,
      removed: true,
      ...(deprovisioned ? { deprovision: deprovisioned } : {}),
    }, 200, ctx.req, ctx.config);
  }

  return null;
}
