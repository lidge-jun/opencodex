import { isConfigWriteRefusal } from "../../config/write-refusal";




import { assertPersistedConfigNotNewer, readConfigForAdmittedMutation, throwNewerVersionRefusal } from "../../config/persisted-mutation";

import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { ensureManagementClaudeIntercept, interceptStartRefusal, interceptStatus } from "./claude-intercept-routes";






















import {
  adoptPersistedClaudeCode,
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
  subagentDefaultSyncEffective,
  validateConfigCandidate,
} from "../../config";























import type { OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";







import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchInitializedModels as fetchAllModels, fetchGrokCandidateModels, buildClaudeDesktopState } from "./shared";

import { readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject, isJsonObject } from "./body";
import { managementInferencePort, type ManagementContext } from "./context";

import { dispatchManagementRoute } from "./route-dispatcher";
import { handleDesktopApplyRoute } from "./agent-desktop-apply-route";
import { handleDesktopStatusRoute } from "./agent-desktop-status-route";
import { GROK_APPLY_JOIN_MS, grokApplyEncoder, grokApplyFlight, grokApplyHighWaterBytes, grokApplyTestHooks, runGrokApplyFlight, injectionModelOptions, applyDesktopBestEffort, GrokApplyBusyError, injectionModelView } from "./agent-settings-routes-support";

async function handleAgentsettingsroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/claude-desktop" && req.method === "GET") {
    try {
      const state = await buildClaudeDesktopState(config);
      const runtimePort = managementInferencePort(ctx);
      return jsonResponse({ ...state, port: runtimePort });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  return null;
}

async function handleAgentsettingsroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/claude-desktop" && req.method === "PUT") {
    let body: { profile?: unknown; visibility?: unknown };
    try { body = await readManagementJsonObject(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    try {
      const { parseDesktopProfile, preserveDesktopAppliedState, reconcileDesktopProfile, sameProfileContent } = await import("../../claude/desktop-profile");
      const parsed = parseDesktopProfile(body.profile);
      const initial = loadConfig();
      const current = await buildClaudeDesktopState(initial);
      const { parseDesktopModelVisibility, desktopRouteVisible, readDesktopModelVisibility, sameDesktopModelVisibility } = await import("../../claude/desktop-model-visibility");
      const visibility = body.visibility === undefined || body.visibility === null ? body.visibility : parseDesktopModelVisibility(body.visibility);
      if (visibility && !current.models.some(model => model.available && desktopRouteVisible(visibility, model.route))) {
        throw new Error("Claude Desktop needs at least one visible available model");
      }
      const availableRoutes = new Set(current.models.filter(item => item.available).map(item => item.route));
      for (const route of Object.keys(parsed.assignments)) {
        if (!current.profile.assignments[route] && !availableRoutes.has(route)) {
          throw new Error(`현재 사용할 수 없는 모델은 추가할 수 없습니다: ${route}`);
        }
      }
      for (const model of current.models.filter(item => !item.available)) {
        const before = current.profile.assignments[model.route];
        const after = parsed.assignments[model.route];
        if (after !== undefined && JSON.stringify(before) !== JSON.stringify(after)) {
          throw new Error(`현재 사용할 수 없는 모델은 옮길 수 없습니다: ${model.route}`);
        }
      }
      for (const family of ["opus", "fable", "sonnet", "haiku"] as const) {
        const nextDefault = parsed.defaults[family];
        const target = nextDefault ? current.models.find(model => model.route === nextDefault) : undefined;
        if (target && !target.available && current.profile.defaults[family] !== nextDefault) {
          throw new Error(`현재 사용할 수 없는 모델은 기본값으로 지정할 수 없습니다: ${nextDefault}`);
        }
      }
      const editable = { version: 1 as const, assignments: parsed.assignments, defaults: parsed.defaults };
      const state = await buildClaudeDesktopState(initial, editable);
      const rebuilt = reconcileDesktopProfile(state.profile, state.models);
      const expectedProfile = initial.claudeCode?.desktopProfile;
      const outcome = await settleConfigRoot(configRoot(), () => {
        const outcome = mutatePersistedConfig<OcxConfig["claudeCode"] | null>(persisted => {
          const latest = persisted.claudeCode?.desktopProfile;
          if ((latest == null) !== (expectedProfile == null)
            || (latest && expectedProfile && !sameProfileContent(latest, expectedProfile))) {
            return { changed: false, value: null };
          }
          if (visibility !== undefined && !sameDesktopModelVisibility(
            readDesktopModelVisibility(persisted.claudeCode), readDesktopModelVisibility(initial.claudeCode),
          )) return { changed: false, value: null };
          persisted.claudeCode = {
            ...(persisted.claudeCode ?? {}),
            desktopProfile: preserveDesktopAppliedState(latest ?? current.profile, rebuilt),
          };
          if (visibility) persisted.claudeCode.desktopModelVisibility = visibility;
          else if (visibility === null) delete persisted.claudeCode.desktopModelVisibility;
          return { changed: true, value: structuredClone(persisted.claudeCode) };
        });
        if (outcome.status !== "unavailable" && outcome.value !== null) {
          adoptPersistedClaudeCode(config, outcome.value);
          // An unarmed live snapshot may prefer its old marker during reconciliation.
          // Pin the field this route just committed while leaving other live leaves intact.
          if (outcome.value?.desktopProfile) {
            config.claudeCode = {
              ...(config.claudeCode ?? {}),
              desktopProfile: structuredClone(outcome.value.desktopProfile),
            };
          }
          if (visibility !== undefined && config.claudeCode) {
            if (outcome.value?.desktopModelVisibility) config.claudeCode.desktopModelVisibility = structuredClone(outcome.value.desktopModelVisibility);
            else delete config.claudeCode.desktopModelVisibility;
          }
        }
        return outcome;
      });
      throwNewerVersionRefusal(outcome);
      if (outcome.status === "unavailable" && outcome.reason !== "conflict") {
        return jsonResponse({ error: "Claude Desktop profile could not be saved (config " + outcome.reason + ")" }, 500);
      }
      if (outcome.status === "unavailable" || outcome.value === null) {
        return jsonResponse({ error: "Claude Desktop profile changed during save" }, 409);
      }
      const saved = await buildClaudeDesktopState(config);
      const runtimePort = managementInferencePort(ctx);
      return jsonResponse({ ok: true, ...saved, port: runtimePort });
    } catch (error) {
      if (isConfigWriteRefusal(error)) throw error;
      if (error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  return null;
}

async function handleAgentsettingsroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  return handleDesktopApplyRoute(ctx);
}


async function handleAgentsettingsroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname === "/api/claude-desktop/status" && ctx.req.method === "GET") return handleDesktopStatusRoute(ctx);
  return null;
}

async function handleAgentsettingsroutesRoute4(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/claude-desktop/first-party-bindings" && req.method === "PUT") {
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    try {
      const { applyInterceptBindingPatch, parseInterceptBindingPatch, readInterceptBindings } = await import("../../claude/intercept/model-bindings");
      const patch = parseInterceptBindingPatch(body);
      if ("error" in patch) return jsonResponse({ error: patch.error }, 400);
      // Same route vocabulary the Desktop profile and the dashboard use, native routes included.
      const state = await buildClaudeDesktopState(config);
      const availableRoutes = new Set(state.models.filter(model => model.available).map(model => model.route));
      let rejection: string | null = null;
      const outcome = await settleConfigRoot(configRoot(), () => {
        const outcome = mutatePersistedConfig<OcxConfig["claudeCode"]>(persisted => {
        const current = readInterceptBindings(persisted.claudeCode);
        const next = applyInterceptBindingPatch(current, patch, availableRoutes);
        if (!next.ok) {
          rejection = next.error;
          return { changed: false, value: persisted.claudeCode };
        }
        if (!next.changed) return { changed: false, value: structuredClone(persisted.claudeCode) };
        const claudeCode = { ...(persisted.claudeCode ?? {}) };
        const intercept = { ...(claudeCode.intercept ?? {}) };
        if (Object.keys(next.bindings).length > 0) intercept.modelMap = next.bindings;
        else delete intercept.modelMap;
        if (Object.keys(intercept).length > 0) claudeCode.intercept = intercept;
        else delete claudeCode.intercept;
        persisted.claudeCode = claudeCode;
        return { changed: true, value: structuredClone(persisted.claudeCode) };
      });
        if (!rejection && outcome.status !== "unavailable") {
      adoptPersistedClaudeCode(config, outcome.value);
      // Pin the committed leaf: an unarmed live snapshot may otherwise keep its old intercept block.
      const committedIntercept = outcome.value?.intercept;
      const liveClaudeCode = { ...(config.claudeCode ?? {}) };
      if (committedIntercept) liveClaudeCode.intercept = structuredClone(committedIntercept);
      else delete liveClaudeCode.intercept;
      config.claudeCode = liveClaudeCode;
        }
        return outcome;
      });
      if (rejection) return jsonResponse({ error: rejection }, 400);
      throwNewerVersionRefusal(outcome);
      if (outcome.status === "unavailable") {
        return jsonResponse({ error: `First-party bindings could not be saved (config ${outcome.reason})` }, outcome.reason === "conflict" ? 409 : 500);
      }
      return jsonResponse({ ok: true, modelBindings: readInterceptBindings(config.claudeCode) });
    } catch (error) {
      if (isConfigWriteRefusal(error)) throw error;
      if (error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  }
  return null;
}

const routes = [handleAgentsettingsroutesRoute0, handleAgentsettingsroutesRoute1, handleAgentsettingsroutesRoute2, handleAgentsettingsroutesRoute3, handleAgentsettingsroutesRoute4] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "GET", path: "/api/claude-desktop", handle: (_ctx, _match) => routes[0](ctx) },
    { method: "PUT", path: "/api/claude-desktop", handle: (_ctx, _match) => routes[1](ctx) },
    { method: "POST", path: "/api/claude-desktop/apply", handle: (_ctx, _match) => routes[2](ctx) },
    { method: "GET", path: "/api/claude-desktop/status", handle: (_ctx, _match) => routes[3](ctx) },
    { method: "PUT", path: "/api/claude-desktop/first-party-bindings", handle: (_ctx, _match) => routes[4](ctx) },
  ]);
}
