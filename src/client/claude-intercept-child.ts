import type { Server } from "bun";
import { observeClaudeDesktopMode } from "../claude/desktop-first-party";
import { firstPartyDesired } from "../claude/first-party-settings";
import {
  classifyInterceptClient,
  interceptRouteFor,
  isExplicitRoutedAliasModel,
  shouldRouteRemoteDesktopAsCli,
} from "../claude/intercept/client-class";
import type { startConnectProxy } from "../claude/intercept/connect-proxy";
import { normalizeBindingTarget, readInterceptBindings } from "../claude/intercept/model-bindings";
import { claudeInterceptConfigured, claudeInterceptEnabled, isLinkedChildConfig } from "../claude/intercept/port-policy";
import { startClaudeIntercept, type ClaudeInterceptHandle } from "../claude/intercept/runtime";
import type { OcxClaudeCodeConfig, OcxConfig } from "../types";
import { handleLinkIngress, type LinkIngress } from "./link-ingress";

export type ChildInterceptRoute =
  | { kind: "relay-native" }
  | { kind: "link"; rewrittenModel?: string };

/**
 * Decide whether a Claude Messages request on a Linked Child should traverse the Hub Link relay
 * or pass directly through to real `https://api.anthropic.com`.
 *
 * Security boundary: `link-relay.ts` strips every caller credential header (`authorization`,
 * `x-api-key`, etc.) before sending over the Link tunnel so the Child's own Anthropic credentials
 * never leave the machine. Native Claude models therefore MUST stay on `relay-native` with the
 * caller's subscription credential intact, while explicit routed aliases and mapped bindings
 * forward to the Home Hub over the authenticated Link tunnel.
 */
export function resolveChildInterceptRoute(
  model: unknown,
  cc?: OcxClaudeCodeConfig,
): ChildInterceptRoute {
  if (typeof model !== "string") return { kind: "relay-native" };
  const trimmed = model.trim();
  if (!trimmed) return { kind: "relay-native" };
  const stripped = trimmed.replace(/\[1m\]$/i, "");
  const dateStripped = stripped.replace(/-\d{8}$/, "");

  // 1) Intercept-scoped first-party bindings (`claudeCode.intercept.modelMap`).
  const bindings = readInterceptBindings(cc);
  const bound = bindings[stripped] ?? bindings[dateStripped];
  if (bound) {
    return { kind: "link", rewrittenModel: normalizeBindingTarget(bound) };
  }

  // 2) Global Claude modelMap (`claudeCode.modelMap`).
  const map = cc?.modelMap;
  if (map && typeof map === "object") {
    const mapped = map[stripped] ?? map[dateStripped];
    if (typeof mapped === "string" && mapped.trim().length > 0) {
      return { kind: "link", rewrittenModel: mapped.trim() };
    }
  }

  // 3) Explicit OpenCodex aliases (`ocx-claude-*`, Desktop 3P aliases, `provider/model`).
  if (isExplicitRoutedAliasModel(trimmed)) {
    return { kind: "link" };
  }

  // 4) Native Anthropic model: passthrough directly to api.anthropic.com.
  return { kind: "relay-native" };
}

async function maybeRewriteModelBody(req: Request, cc?: OcxClaudeCodeConfig): Promise<Request> {
  if (!cc?.intercept?.modelMap && !cc?.modelMap) return req;
  const raw = await req.text();
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return new Request(req.url, { method: req.method, headers: new Headers(req.headers), body: raw, signal: req.signal });
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return new Request(req.url, { method: req.method, headers: new Headers(req.headers), body: raw, signal: req.signal });
  }
  const decision = resolveChildInterceptRoute(parsed.model, cc);
  const body = decision.kind === "link" && decision.rewrittenModel
    ? JSON.stringify({ ...parsed, model: decision.rewrittenModel })
    : raw;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body, signal: req.signal });
}

export interface StartLinkedChildClaudeInterceptOptions {
  config: OcxConfig;
  publicPort: number;
  requestedPort?: number;
  linkIngress: LinkIngress;
  configDir?: string;
  maxRequestBodySize?: number;
  platform?: NodeJS.Platform;
  hostEnv?: Readonly<Record<string, string | undefined>>;
  startProxy?: typeof startConnectProxy;
  fetchImpl?: typeof fetch;
}

/**
 * Start the local 1P Claude intercept pair on a Linked Child host (`runtimeRole === "client"`
 * with `client.transport === "link"`). Routed `/v1/messages` calls forward through `linkIngress`
 * to the Home Hub; native Claude subscription traffic relays directly to `api.anthropic.com`.
 */
export async function startLinkedChildClaudeIntercept(
  options: StartLinkedChildClaudeInterceptOptions,
): Promise<ClaudeInterceptHandle<unknown> | null> {
  if (!isLinkedChildConfig(options.config) || !claudeInterceptEnabled(options.config, options.publicPort)) return null;
  const explicitPort = typeof options.config.claudeCode?.intercept?.port === "number";
  if (options.requestedPort === 0 && !explicitPort) return null;

  const platform = options.platform ?? process.platform;
  const hostEnv = options.hostEnv ?? process.env;
  const observed = observeClaudeDesktopMode(options.config, {
    ...(options.configDir ? { opencodexConfigDir: options.configDir } : {}),
  });

  return startClaudeIntercept<unknown>({
    config: options.config,
    publicPort: options.publicPort,
    requestedPort: options.requestedPort,
    configDir: options.configDir,
    maxRequestBodySize: options.maxRequestBodySize,
    pickerPlatform: platform,
    hostEnv,
    startProxy: options.startProxy,
    fetchImpl: options.fetchImpl,
    routeRequest: async (req, peekModel) => {
      if (!claudeInterceptConfigured(options.config)) return "relay-native";
      const client = classifyInterceptClient(req.headers.get("user-agent"));
      const desired = firstPartyDesired(options.config, observed);
      const routeRemoteDesktopAsCli = shouldRouteRemoteDesktopAsCli(options.config, platform, hostEnv);
      const clientDecision = interceptRouteFor(client, desired, { routeRemoteDesktopAsCli });
      const eligible = clientDecision === "router" || (client === "desktop" && desired.cli);
      if (!eligible) return "relay-native";
      const model = await peekModel();
      const childRoute = resolveChildInterceptRoute(model, options.config.claudeCode);
      return childRoute.kind === "link" ? "router" : "relay-native";
    },
    dispatch: async (req: Request, server: Server<unknown>) => {
      const forwarded = await maybeRewriteModelBody(req, options.config.claudeCode);
      const handled = handleLinkIngress(forwarded, new URL(forwarded.url), options.linkIngress, server);
      if (!handled) {
        return Response.json({ error: "not_found", path: new URL(forwarded.url).pathname }, { status: 404 });
      }
      return handled;
    },
  });
}

export interface LinkedChildClaudeInterceptLifecycle {
  start(options: StartLinkedChildClaudeInterceptOptions): void;
  stop(): Promise<void>;
}

/**
 * Fire-and-forget lifecycle wrapper for `src/client/runtime.ts`. A bind failure degrades to a
 * warning and never blocks Child startup; `stop()` joins any in-flight bind before closing sockets.
 */
export function createLinkedChildClaudeInterceptLifecycle(): LinkedChildClaudeInterceptLifecycle {
  let handle: ClaudeInterceptHandle<unknown> | null = null;
  let inflight: Promise<void> | undefined;
  let stopped = false;

  return {
    start(options) {
      if (stopped) return;
      inflight = startLinkedChildClaudeIntercept(options)
        .then(async bound => {
          if (!bound) return;
          if (stopped) {
            await bound.stop();
            return;
          }
          handle = bound;
          console.log(`🔐 Linked Child Claude intercept proxy active on http://127.0.0.1:${bound.proxyPort} (routed → Home Hub, native → api.anthropic.com)`);
        })
        .catch(error => {
          console.warn(`⚠ Linked Child Claude intercept proxy could not start: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          inflight = undefined;
        });
    },
    async stop() {
      stopped = true;
      await inflight;
      const current = handle;
      handle = null;
      await current?.stop();
    },
  };
}
