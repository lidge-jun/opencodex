import { assertConfigWriteAllowed, withConfigRefusalBoundary } from "./management/config-refusal-boundary";
import { captureClientRefreshAfterSave } from "../codex/catalog-auto-refresh";
import { nativeContextLimits } from "../codex/catalog";
import { OAuthMutationBusyError } from "../oauth/store";
import type { OcxConfig } from "../types";
import { drainAndShutdown } from "./lifecycle";
import { resolveShutdownTimeoutMs } from "../lib/shutdown-budget";
import { NORMAL_EXIT_CODE, RESTART_EXIT_CODE } from "../update/stop-contract.mjs";
import { acquireExplicitShutdownIntent, noteExplicitShutdownRequested } from "./management/system-restart";
import { inheritTrustedHubManagementRequest, isAllowedManagementOrigin, jsonResponse } from "./auth-cors";

import type { ManagementApiDeps, ManagementContext, ManagementRequestIngress } from "./management/context";
import type { ManagementPrincipal, ManagementSessionControl } from "./management-auth";
export type { ManagementApiDeps } from "./management/context";
import { fetchAllModels } from "./management/model-discovery";
import { CatalogGatherBusyError } from "../codex/catalog/routed-gather";
import type { CatalogDisposition, ConvergeCodex } from "../codex/convergence-types";
import { normalizeCatalogDisposition } from "../codex/catalog-refresh-status";
import { managementBodyTooLargeResponse } from "./management/body";
import { applyRouteDeprecationHeaders } from "./management/route-deprecation";
import { SESSION_REMEMBER_PATH } from "./management/session-routes";
import { siblingRefusesManagementRequest } from "./management/sibling-guard";
import { siblingOfLivePort, siblingSkipMessage } from "../codex/sibling-start";
import { packageVersion } from "../lib/package-version";
import { isLocalAccountSwitchPath } from "../lib/local-account-switch-capability";
import { readVerifiedAccountSwitchBody } from "./local-account-switch-auth";
import { ConfigWritePublishedError } from "../config/persist-unlocked";
import { notifyLiveConfigObservers } from "../lib/state-store-registrations";
import { adoptPublishedWrite } from "../config/live-reconcile";

const MANAGEMENT_VERSION_FALLBACK = "0.0.0";
export const VERSION = packageVersion(MANAGEMENT_VERSION_FALLBACK);

const CONFIG_BOOKKEEPING_WARNING = "config_bookkeeping_failed" as const;

function publishedConfigWriteResponse(req: Request, config: OcxConfig, error: ConfigWritePublishedError): Response {
  adoptPublishedWrite(config, error);
  notifyLiveConfigObservers(config);
  return jsonResponse({
    ok: false,
    success: false,
    published: true,
    error: "Configuration was published, but post-publication bookkeeping failed",
    warning: CONFIG_BOOKKEEPING_WARNING,
    bookkeepingError: { code: CONFIG_BOOKKEEPING_WARNING },
  }, 500, req, config);
}

const managementConvergenceBindings = new WeakMap<object, Readonly<{
  factory: (config: Readonly<OcxConfig>) => ConvergeCodex;
  converge: ConvergeCodex;
}>>();

export function handleManagementAPI(...args: Parameters<typeof routeManagementRequest>): Promise<Response | null> {
  const [req, url, config, , principal] = args;
  return withConfigRefusalBoundary(req, config, principal, async () => {
    try {
      const response = await routeManagementRequest(...args);
      return response ? applyRouteDeprecationHeaders(req.method, url.pathname, response) : null;
    } catch (error) {
      if (error instanceof ConfigWritePublishedError) return publishedConfigWriteResponse(req, config, error);
      throw error;
    }
  });
}

async function routeManagementRequest(
  req: Request,
  url: URL,
  config: OcxConfig,
  deps: ManagementApiDeps = {},
  principal?: ManagementPrincipal,
  sessionControl?: ManagementSessionControl,
  requestIngress: ManagementRequestIngress = { trustedLoopback: false },
): Promise<Response | null> {
  if (!isAllowedManagementOrigin(req, config)) {
    // A proxied dashboard reaches Remember through this gate first; name the reason (#8338).
    const remember = url.pathname === SESSION_REMEMBER_PATH ? { code: "remember_requires_direct_origin" } : {};
    return jsonResponse({ error: "cross-origin request blocked", ...remember }, 403, req, config);
  }
  if (principal === "local-account-switch-capability") {
    if (req.method !== "PUT" || !isLocalAccountSwitchPath(url.pathname) || url.search !== "") {
      return jsonResponse({ error: "account switch capability scope mismatch" }, 403, req, config);
    }
    if (req.headers.has("content-encoding")) {
      return jsonResponse({ error: "content encoding is not supported" }, 415, req, config);
    }
    const verified = await readVerifiedAccountSwitchBody(req);
    if (verified.status !== 200) {
      return jsonResponse({ error: "account switch body rejected" }, verified.status, req, config);
    }
    const sourceReq = req;
    req = new Request(req.url, { method: req.method, headers: req.headers, body: Buffer.from(verified.body) });
    inheritTrustedHubManagementRequest(sourceReq, req);
  }
  // Management bodies are small JSON (provider names, key ids, settings). Reject oversized
  // payloads before any handler buffers them — the data plane has its own decompression cap.
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > 2 * 1024 * 1024) {
      return jsonResponse({ error: "request body too large" }, 413, req, config);
    }
  }
  const requestClientRefreshAfterSave = captureClientRefreshAfterSave();
  async function convergeCodexCatalog(): Promise<CatalogDisposition> {
    let convergenceInvoked = false;
    try {
      const factory = deps.createManagementConvergeCodex
        ?? (await import("../codex/management-convergence")).createManagementConvergeCodex;
      if (typeof factory !== "function") throw new TypeError("Catalog convergence factory is unavailable.");
      let binding = managementConvergenceBindings.get(config);
      if (!binding || binding.factory !== factory) {
        const created = factory(config);
        if (typeof created !== "function") throw new TypeError("Catalog convergence factory returned no function.");
        binding = { factory, converge: created };
        managementConvergenceBindings.set(config, binding);
      }
      const { createCatalogConvergeRequest } = await import("../codex/catalog-admission");
      convergenceInvoked = true;
      const { converge } = binding;
      const outcome = await converge(createCatalogConvergeRequest({ deadlineMs: 1_000 }));
      const catalogRefresh = outcome?.kind === "catalog-only"
        ? normalizeCatalogDisposition(outcome.catalogRefresh)
        : null;
      if (!catalogRefresh) {
        throw new TypeError("Catalog convergence returned an invalid outcome.");
      }
      return catalogRefresh;
    } catch (error) {
      const invalidRequest = error instanceof TypeError
        || error instanceof RangeError
        || error instanceof SyntaxError;
      return {
        status: "failed",
        reason: invalidRequest ? "request-invalid" : "internal",
        phase: convergenceInvoked ? "commit" : "gather",
        retryable: false,
        partialWrite: convergenceInvoked,
        cause: { kind: invalidRequest ? "invalid-request" : "unknown" },
      };
    } finally {
      requestClientRefreshAfterSave();
    }
  }

  async function syncClaudeAgentDefsBestEffort(): Promise<void> {
    try {
      const { injectClaudeAgentDefs } = await import("../claude/agents-inject");
      if (config.claudeCode?.enabled === false || config.claudeCode?.injectAgents === false) {
        injectClaudeAgentDefs(config, {}, deps.claudeAgentConfigDir);
        return;
      }
      try {
        const [models, { buildClaudeContextWindows }, { visibleNativeSlugs }] = await Promise.all([
          fetchAllModels(config),
          import("../claude/context-windows"),
          import("../codex/catalog"),
        ]);
        injectClaudeAgentDefs(
          config,
          buildClaudeContextWindows([...visibleNativeSlugs(config)], models, nativeContextLimits(config)),
          deps.claudeAgentConfigDir,
        );
      } catch {
        // Keep routes available through a provider-discovery blip. A later
        // launch-time sync restores any context markers missing from this pass.
        injectClaudeAgentDefs(config, {}, deps.claudeAgentConfigDir);
      }
    } catch { /* best-effort */ }
  }
  const ctx: ManagementContext = {
    req, url, config, deps, version: VERSION, principal, sessionControl,
    trustedLoopbackIngress: requestIngress.trustedLoopback,
    guiSessionIssuance: requestIngress.guiSessionIssuance ?? null,
    convergeCodexCatalog, syncClaudeAgentDefsBestEffort,
  };
  // Before any route module, including the link, native-main and codex-auth dispatch below.
  if (siblingRefusesManagementRequest(req.method, url.pathname)) {
    return jsonResponse({ error: siblingSkipMessage(), code: "sibling_instance" }, 409, req, config);
  }
  assertConfigWriteAllowed(req.method, url.pathname, principal);
  let routed: Response | null | undefined;
  try {
    const { dispatchManagementRequest } = await import("./management/dispatch");
    routed = await dispatchManagementRequest(ctx);
  } catch (error) {
    const tooLarge = managementBodyTooLargeResponse(error, req, config);
    if (tooLarge) return tooLarge;
    if (error instanceof OAuthMutationBusyError) {
      return new Response(JSON.stringify({ error: { type: "server_error", code: "oauth_mutation_busy", message: error.message } }), {
        status: 503,
        headers: { "content-type": "application/json", "Retry-After": "1" },
      });
    }
    if (!(error instanceof CatalogGatherBusyError)) throw error;
    return new Response(JSON.stringify({ error: { type: "server_error", code: "catalog_busy", message: error.message } }), {
      status: 503,
      headers: { "content-type": "application/json", "Retry-After": "1" },
    });
  }
  if (routed) return routed;

  if (url.pathname === "/api/stop" && req.method === "GET") {
    const response = jsonResponse((await import("./stop-teardown")).stopCapabilities(), 200, req, config);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (url.pathname === "/api/stop" && req.method === "POST") {
    const { installedServiceRespawnRisk, stopServiceIfInstalledDetailed, isServiceOwnershipError } = await import("../service");
    // `ocx stop` performs its own shared teardown AFTER verifying the scheduler did not
    // respawn the proxy (#3008). Without this the child restores native Codex and strips
    // the Grok fence here, so a survivor found moments later has already had the shared
    // config pulled out from under it — and the parent's `ownershipBlocked` guard can
    // only prevent a second, redundant teardown. A direct caller sends nothing and keeps
    // the self-contained behaviour.
    //
    // The query flag alone is not enough to hand over the obligation: any authenticated
    // caller could set it and simply exit, leaving client config pointed at a proxy that
    // no longer exists. Honour the deferral only when the caller left a pending-teardown
    // receipt on disk, which a later stop/update can find and finish.
    // Decide BEFORE touching the manager. Stopping the Task Scheduler task and then
    // refusing left the proxy running with its manager stopped — worse than either
    // outcome. This process cannot verify its own post-exit respawn window; only the
    // receipt-backed parent `ocx stop` can, which is what the deferral exists for.
    const { deferralMatchesReceipt } = await import("../config/pending-teardown");
    const { deferralHonored, desktopSupervisedStopRefusal, performStopTeardown, preflightStopTeardownOwnership } = await import("./stop-teardown");
    // The desktop app would start this proxy again within seconds; refuse before anything is
    // touched and point at its tray, whose Stop it honours (#3008 refuses an undone stop the same way).
    const desktopRefusal = desktopSupervisedStopRefusal(principal);
    if (desktopRefusal) return jsonResponse(desktopRefusal, 409, req, config);
    // Only a receipt for the port this listener is actually bound to defers its teardown (#8416);
    // before it serves there is no such port, and no receipt is honoured.
    const { boundServerPort } = await import("./lifecycle");
    const servedPort = boundServerPort();
    const ownsThisReceipt = (nonce: string | null) => deferralMatchesReceipt(nonce, servedPort);
    const holdsReceipt = deferralHonored(url, ownsThisReceipt);
    // A sibling never runs under a service manager, and the installed service is the live
    // owner's: asking the manager to stop from here would refuse, or boot the owner's job out.
    const sibling = siblingOfLivePort() !== null;
    const respawnRisk = holdsReceipt || sibling ? "none" : installedServiceRespawnRisk();
    if (respawnRisk === "respawnable") {
      return jsonResponse({
        success: false,
        code: "respawnable_service",
        message: "This proxy is managed by a Task Scheduler wrapper that can respawn it, so the stop must be run by `ocx stop`, which verifies the respawn window. Nothing was changed.",
      }, 409, req, config);
    }
    if (respawnRisk === "self-unload") {
      // This proxy IS the launchd/systemd job, so stopping the manager below would
      // terminate the handler before the shared teardown at the end of this route restores
      // the native Codex keys — the dashboard Stop button left `openai_base_url`,
      // `experimental_realtime_ws_base_url` and `model_catalog_json` pointed at a dead
      // proxy (#4023). Refuse before touching anything, like the Windows branch above.
      // `ocx stop` is safe because it runs outside this process and owns the teardown
      // through its receipt, which is why the receipt-backed caller never reaches here.
      return jsonResponse({
        success: false,
        code: "self_unload_service",
        message: "This proxy is running as the installed service, so stopping the manager from inside it would end this process before native Codex is restored. Run `ocx stop`, which stops the service from outside and completes the restore. Nothing was changed.",
      }, 409, req, config);
    }
    if (respawnRisk === "unknown") {
      // Do NOT send them to `ocx stop`: it maps the same unanswerable probe to a stop
      // failure, so that advice would be a loop. The scheduler query itself is what needs
      // fixing (#3008).
      return jsonResponse({
        success: false,
        code: "service_state_unknown",
        message: "The Windows Task Scheduler state could not be read, so this proxy cannot tell whether a wrapper would respawn it. Nothing was changed. Run `ocx service status` to see the query error, repair Task Scheduler access, then retry.",
      }, 409, req, config);
    }
    // Block automatic handoff while deciding, without committing a refused stop.
    const releaseStopIntent = acquireExplicitShutdownIntent();
    try {
      if (!holdsReceipt && !sibling) {
        const refusal = preflightStopTeardownOwnership();
        if (refusal) return jsonResponse(refusal, 409, req, config);
      }
      let serviceStop: import("../service").ServiceStopOutcome;
      try {
        // #7771: on Windows the route skips Part A for a receipt that records it, caps it at
        // 6 s for one that does not, and sweeps a deleted task's stray wrapper in 4 s.
        serviceStop = sibling ? "absent" : await (await import("./stop-service-route")).routeServiceStop(url, holdsReceipt);
      } catch (err) {
        if (isServiceOwnershipError(err)) {
          // The installed service belongs to another CODEX_HOME/OPENCODEX_HOME: it would respawn
          // this proxy immediately, and its shared config is not ours to tear down. Refuse the
          // stop instead of half-performing it. 409, not 500 — the request is well-formed.
          return jsonResponse({ success: false, message: err.message }, 409, req, config);
        }
        throw err;
      }
      if (serviceStop === "failed") {
        return jsonResponse({
          success: false,
          message: "The installed service manager did not stop; it may respawn the proxy. Shared client config was left alone. Run `ocx stop` from the home that owns the service.",
        }, 409, req, config);
      }
      if (serviceStop === "state-unknown") {
        return jsonResponse({
          success: false,
          code: "service_state_unknown",
          message: "The Windows service or process state could not be verified, so the stop could not be confirmed. Shared client config was left alone.",
        }, 409, req, config);
      }
      const teardown = await performStopTeardown(url, { ownsReceipt: ownsThisReceipt });
      if (teardown.sharedTeardown === "refused") return jsonResponse(teardown, 409, req, config);
      noteExplicitShutdownRequested(); // Accepted stops and signals remain irreversible.
      const shutdownBudgetMs = resolveShutdownTimeoutMs(config.shutdownTimeoutMs);
      setTimeout(() => {
        void drainAndShutdown(undefined, shutdownBudgetMs)
          .catch(() => { console.warn("[opencodex] shutdown drain failed"); return false; })
          .then(ok => { process.exit(ok && teardown.success ? NORMAL_EXIT_CODE : RESTART_EXIT_CODE); });
      }, 200);
      return jsonResponse({ ...teardown, shutdownBudgetMs });
    } finally { releaseStopIntent(); }
  }

  if (url.pathname.startsWith("/api/native-main-profiles")) {
    const { handleNativeProfileAPI } = await import("../codex/native-profile-api");
    return handleNativeProfileAPI(req, url, config, deps.nativeProfileApi);
  }

  if (url.pathname.startsWith("/api/codex-auth/")) {
    // Native-main device reauth (#3898): a dedicated namespace the generic
    // codex-auth dispatch must not swallow (it would 404 as an unknown pool
    // route). Same management origin/auth/session wrapping as every /api/*.
    if (url.pathname === "/api/codex-auth/main/reauth-device") {
      const { handleMainDeviceReauthAPI } = await import("../codex/main-device-reauth-api");
      return handleMainDeviceReauthAPI(req, url, config);
    }
    const { handleCodexAuthAPI } = await import("../codex/auth-api/routes");
    const { ConfigMutationLockError } = await import("../config");
    const { CodexCredentialRefreshLockTimeoutError } = await import("../codex/account-store");
    try {
      return await handleCodexAuthAPI(req, url, config, convergeCodexCatalog, principal, ctx.guiSessionIssuance, deps);
    } catch (error) {
      const tooLarge = managementBodyTooLargeResponse(error, req, config);
      if (tooLarge) return tooLarge;
      // Credential writers remap ConfigMutationLockError to CodexCredentialRefreshLockTimeoutError;
      // treat both as the same retryable busy response.
      if (error instanceof ConfigMutationLockError || error instanceof CodexCredentialRefreshLockTimeoutError) {
        return jsonResponse(
          { error: "Configuration is busy; retry shortly", code: "CONFIG_MUTATION_LOCK_UNAVAILABLE" },
          503,
          req,
          config,
        );
      }
      throw error;
    }
  }

  return null;
}


export { buildClaudeDesktopState } from "./management/claude-desktop-state";
export { fetchAllModels } from "./management/model-discovery";
