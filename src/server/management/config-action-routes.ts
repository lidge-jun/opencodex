





























import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";












































import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";


import { getCachedStartupHealth, getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { runWindowsTrayAction } from "../windows-tray-control";
import { runStartupInstallAction, type StartupInstallAction } from "../startup-action-control";



import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";

import { dispatchManagementRoute } from "./route-dispatcher";
import { quotaAutoRefreshSettings, shadowCallSettingsResponse, clientProjectionConfig, recoverySnapshots, recoverySnapshot, syncEnabledClientIntegrations } from "./config-routes-support";

async function handleConfigroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/startup-action" && req.method === "POST") {
    let body: { action?: unknown; repair?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install-service", "install-shim"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install-service or install-shim" }, 400);
    }
    if (body.repair !== undefined && typeof body.repair !== "boolean") {
      return jsonResponse({ error: "repair must be a boolean when provided" }, 400);
    }
    try {
      const action = body.action as StartupInstallAction;
      const repair = body.repair === true;
      const result = await (deps.runStartupInstallAction ?? runStartupInstallAction)(action, { repair });
      invalidateStartupHealthCache();
      return jsonResponse({ ok: true, action, repair, message: result.message });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  return null;
}

async function handleConfigroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/windows-tray" && req.method === "POST") {
    let body: { action?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install", "start", "stop", "uninstall"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install, start, stop, or uninstall" }, 400);
    }
    if (process.platform !== "win32") return jsonResponse({ error: "Windows tray is only supported on Windows" }, 400);
    try {
      const status = await runWindowsTrayAction(body.action as "install" | "start" | "stop" | "uninstall");
      return jsonResponse({ ok: true, status });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  return null;
}

async function handleConfigroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/sync" && req.method === "POST") {
    const { syncModelsToCodex } = await import("../../codex/sync");
    const { attachStaleAppServerHint } = await import("../../codex/app-server-processes");
    const [{ readRuntimePort }, { loadConfig }] = await Promise.all([
      import("../../config/process-state"),
      import("../../config"),
    ]);
    // Never use the server-captured startup object for a durable integration
    // decision. A toggle may have persisted while this process was gathering.
    const runtime = readRuntimePort(process.pid);
    const stillPending = (await import("../catalog-download")).watchOfferSync(ctx.config);
    const config = loadConfig();
    const result = await syncModelsToCodex(runtime?.port, config, null, undefined, { explicitConnect: true });
    // A sync used to stop here, so a Grok fence or a Desktop profile kept whatever
    // context windows it was written with while the Codex catalog moved on. The
    // startup path already fans out to every enabled client; this is the same fan-out
    // for the on-demand command. Codex goes first because the others read its catalog.
    const integrations = result.status === "refused"
      ? []
      : await syncEnabledClientIntegrations(runtime?.port, config, deps);
    const status = result.status === "refused" ? 409 : (result.status === "skipped" || result.ok ? 200 : 500);
    return jsonResponse({
      ...attachStaleAppServerHint(result),
      ...(result.ok && result.status === "applied" && result.refreshOutcome === "committed"
        ? { catalogRefreshPending: stillPending(result.catalogPath) } : {}),
      ...(integrations.length > 0 ? { integrations } : {}),
      ...(result.ok ? {} : { error: result.message }),
    }, status);
  }
  return null;
}

async function handleConfigroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/update/run" && req.method === "POST") {
    const { normalizeUpdateChannel, startUpdateJob, UpdateJobError, spawnGuiUpdateWorker } = await import("../../update/job");
    let body: { tag?: unknown; restart?: unknown };
    try { body = await readManagementJsonObject(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.tag !== undefined && body.tag !== "latest" && body.tag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    if (body.restart !== undefined && typeof body.restart !== "boolean") {
      return jsonResponse({ error: "restart boolean is required" }, 400);
    }
    try {
      const channel = normalizeUpdateChannel(body.tag as string | undefined);
      const { packageRefresh } = await import("../../update/refresh-scheduler");
      const checked = await (deps.checkPackageUpdate ?? packageRefresh.check)(channel);
      // Resolve the systemd-scope launcher before spawning: the first request
      // would otherwise run up to four sequential five-second probes inside
      // spawnSync on the shared event loop.
      const { resolveSystemdRunAsync, dashboardRestartRefusal } = await import("../../update/worker-launch");
      const systemdRun = process.platform === "linux" && process.env.INVOCATION_ID
        ? await resolveSystemdRunAsync()
        : undefined;
      const restart = body.restart !== false;
      if (checked.canUpdate) {
        const { TASK } = await import("../../service/state");
        const refusal = (deps.dashboardRestartRefusal ?? dashboardRestartRefusal)({ systemdRun, unitName: TASK });
        if (refusal) return jsonResponse({ error: refusal, code: "update_restart_unsupervised" }, 409);
      }
      return jsonResponse({ ok: true, job: startUpdateJob(channel, restart, {
        checkForUpdateFn: () => checked,
        spawnWorkerFn: (jobId, runChannel, runRestart) =>
          spawnGuiUpdateWorker(jobId, runChannel, runRestart, { resolveSystemdRun: () => systemdRun }),
      }) });
    } catch (err) {
      if (err instanceof UpdateJobError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status);
      }
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }
  return null;
}

const routes = [handleConfigroutesRoute0, handleConfigroutesRoute1, handleConfigroutesRoute2, handleConfigroutesRoute3] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/startup-action|\/api\/windows-tray|\/api\/sync|\/api\/update\/run)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^(?:\/api\/startup-action|\/api\/windows-tray|\/api\/sync|\/api\/update\/run)$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^(?:\/api\/startup-action|\/api\/windows-tray|\/api\/sync|\/api\/update\/run)$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^(?:\/api\/startup-action|\/api\/windows-tray|\/api\/sync|\/api\/update\/run)$/, handle: (_ctx, _match) => routes[3](ctx) },
  ]);
}
