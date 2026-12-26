/**
 * Abstract base class for OAuth flows with local callback servers.
 * Ported from jawcode packages/ai/src/utils/oauth/callback-server.ts.
 *
 * Change vs source: the success/error page is an inline HTML constant. opencodex's GUI polls
 * GET /api/oauth/status, so it does not need OAuth state injected into the callback page.
 *
 * Handles: port allocation (preferred → random/manual-only fallback), callback server, CSRF state,
 * manual-input race, 300s timeout. Providers implement generateAuthUrl() + exchangeToken().
 */
import { isAddrInUse } from "../server/ports";
import type { OAuthController, OAuthCredentials } from "./types";

const DEFAULT_TIMEOUT = 300_000;
const DEFAULT_HOSTNAME = "localhost";
const DEFAULT_BIND_HOSTNAME = "127.0.0.1";
const CALLBACK_PATH = "/callback";

const SUCCESS_HTML =
  "<!doctype html><html><head><meta charset='utf-8'><title>opencodex</title></head>" +
  "<body style='font-family:system-ui,sans-serif;text-align:center;padding:4rem;color:#111'>" +
  "<h2>&#9989; Login complete</h2><p>You can close this tab and return to opencodex.</p></body></html>";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );
}

function errorHtml(message: string): string {
  return (
    "<!doctype html><html><head><meta charset='utf-8'><title>opencodex</title></head>" +
    "<body style='font-family:system-ui,sans-serif;text-align:center;padding:4rem;color:#111'>" +
    `<h2>&#9888; Login failed</h2><p>${escapeHtml(message)}</p></body></html>`
  );
}

export type CallbackResult = { code: string; state: string };

/** Close every response so pooled sockets cannot send the next login to a retired flow. */
function closingResponse(body: string, status: number, contentType = "text/html"): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": contentType, "Connection": "close" },
  });
}

/**
 * The redirect URI advertised to providers must stay `localhost` (it is what the OAuth
 * apps have registered), but Windows commonly resolves `localhost` to `::1` first while
 * we historically bound IPv4-only — the browser then hits refusal/timeouts/wrong server.
 * When advertising `localhost` over an IPv4 loopback bind, also bind `::1` best-effort.
 */
export function loopbackBindHostnames(callbackHostname: string, bindHostname: string): string[] {
  if (callbackHostname.trim().toLowerCase() === "localhost" && bindHostname === "127.0.0.1") {
    return ["127.0.0.1", "::1"];
  }
  return [bindHostname];
}

export interface OAuthCallbackFlowOptions {
  preferredPort: number;
  callbackPath?: string;
  callbackHostname?: string;
  /** Local listener hostname; defaults to callbackHostname when omitted. */
  callbackBindHostname?: string;
  /** Exact redirect URI advertised to the provider; disables port fallback. */
  redirectUri?: string;
  /**
   * Code-display mode: the provider renders the authorization code for the user to paste, so
   * this process never receives a redirect and must NOT open a listener. Requires `redirectUri`
   * (the provider-hosted code page) and an `onManualCodeInput` channel — without one the flow
   * would wait for a callback that can never arrive.
   */
  skipCallbackServer?: boolean;
  /** Overrides the 300s wait for the code; code-display pastes are hand-typed and slower. */
  timeoutMs?: number;
}

type BunServer = ReturnType<typeof Bun.serve>;

export abstract class OAuthCallbackFlow {
  ctrl: OAuthController;
  preferredPort: number;
  callbackPath: string;
  callbackHostname: string;
  callbackBindHostname: string;
  redirectUri?: string;
  skipCallbackServer: boolean;
  timeoutMs: number;
  #callbackResolve?: (result: CallbackResult) => void;
  #callbackReject?: (error: string) => void;

  constructor(
    ctrl: OAuthController,
    preferredPortOrOptions: number | OAuthCallbackFlowOptions,
    callbackPath: string = CALLBACK_PATH,
  ) {
    this.ctrl = ctrl;
    this.skipCallbackServer = false;
    this.timeoutMs = DEFAULT_TIMEOUT;
    if (typeof preferredPortOrOptions === "number") {
      this.preferredPort = preferredPortOrOptions;
      this.callbackPath = callbackPath;
      this.callbackHostname = DEFAULT_HOSTNAME;
      this.callbackBindHostname = DEFAULT_BIND_HOSTNAME;
      return;
    }
    this.preferredPort = preferredPortOrOptions.preferredPort;
    this.callbackPath = preferredPortOrOptions.callbackPath ?? CALLBACK_PATH;
    this.callbackHostname = preferredPortOrOptions.callbackHostname ?? DEFAULT_HOSTNAME;
    this.callbackBindHostname = preferredPortOrOptions.callbackBindHostname ?? DEFAULT_BIND_HOSTNAME;
    this.redirectUri = preferredPortOrOptions.redirectUri;
    this.skipCallbackServer = preferredPortOrOptions.skipCallbackServer === true;
    this.timeoutMs = preferredPortOrOptions.timeoutMs ?? DEFAULT_TIMEOUT;
    if (this.skipCallbackServer && !this.redirectUri) {
      throw new Error("skipCallbackServer requires an explicit redirectUri");
    }
  }

  /** Build provider-specific authorization URL. */
  abstract generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }>;

  /** Exchange authorization code for OAuth tokens. */
  abstract exchangeToken(code: string, state: string, redirectUri: string): Promise<OAuthCredentials>;

  /** Generate CSRF state token. */
  generateState(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
  }

  /** Execute the OAuth login flow. */
  async login(): Promise<OAuthCredentials> {
    const state = this.generateState();
    const { servers, redirectUri } = await this.#startCallbackServer(state);
    try {
      const { url: authUrl, instructions } = await this.generateAuthUrl(state, redirectUri);
      this.ctrl.onAuth?.({ url: authUrl, instructions });
      this.ctrl.onProgress?.("Waiting for browser authentication...");
      const { code } = await this.#waitForCallback(state);
      this.ctrl.onProgress?.("Exchanging authorization code for tokens...");
      return await this.exchangeToken(code, state, redirectUri);
    } finally {
      for (const server of servers) server.stop();
    }
  }

  async #startCallbackServer(expectedState: string): Promise<{ servers: BunServer[]; redirectUri: string }> {
    if (this.skipCallbackServer) {
      // The paste channel is the ONLY way this flow can complete. Fail loudly here rather than
      // hanging until the timeout on a controller that can never deliver a code.
      if (!this.ctrl.onManualCodeInput) {
        throw new Error("Code-display login requires a manual code input channel");
      }
      return { servers: [], redirectUri: this.redirectUri! };
    }
    try {
      const servers = this.#createServers(this.preferredPort, expectedState);
      if (this.redirectUri) {
        return { servers, redirectUri: this.redirectUri };
      }
      const redirectUri = `http://${this.callbackHostname}:${this.preferredPort}${this.callbackPath}`;
      return { servers, redirectUri };
    } catch (error) {
      if (this.redirectUri) {
        // Fixed OAuth redirect URIs cannot move to a random port. Remote dashboards can
        // still complete the same state/PKCE flow by pasting the final redirect URL or
        // authorization code, so do not make a local listener a prerequisite for that path.
        if (this.ctrl.onManualCodeInput && isAddrInUse(error)) {
          return { servers: [], redirectUri: this.redirectUri };
        }
        throw new Error(
          `OAuth callback port ${this.preferredPort} unavailable; cannot fall back to a random port when redirectUri is set`,
        );
      }
      const servers = this.#createServers(0, expectedState);
      const actualPort = servers[0].port;
      const redirectUri = `http://${this.callbackHostname}:${actualPort}${this.callbackPath}`;
      this.ctrl.onProgress?.(`Preferred port ${this.preferredPort} unavailable, using port ${actualPort}`);
      return { servers, redirectUri };
    }
  }

  #createServers(port: number, expectedState: string): BunServer[] {
    const fetch = (req: Request) => this.#handleCallback(req, expectedState);
    const [primaryHost, ...extraHosts] = loopbackBindHostnames(this.callbackHostname, this.callbackBindHostname);
    const primary = Bun.serve({ hostname: primaryHost, port, reusePort: false, fetch });
    const servers = [primary];
    for (const host of extraHosts) {
      try {
        servers.push(Bun.serve({ hostname: host, port: primary.port, reusePort: false, fetch }));
      } catch (err) {
        // extraHosts is only non-empty when we advertise ambiguous `localhost`. A foreign
        // process HOLDING the IPv6 loopback port could then receive the browser's OAuth
        // callback (localhost may resolve to ::1 first) — treat the whole port as unusable
        // so the caller falls back to a fresh one. IPv6 merely unsupported/unavailable
        // (EAFNOSUPPORT etc.) keeps the IPv4-only degradation.
        if (isAddrInUse(err)) {
          for (const server of servers) server.stop(true);
          throw err;
        }
      }
    }
    return servers;
  }

  #handleCallback(req: Request, expectedState: string): Response {
    const url = new URL(req.url);
    if (url.pathname !== this.callbackPath) {
      return closingResponse("Not Found", 404, "text/plain");
    }

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") || "";
    const error = url.searchParams.get("error") || "";
    const errorDescription = url.searchParams.get("error_description") || error;

    let ok = false;
    let consumeFlow = false;
    let errMessage = "";
    const stateMatches = !expectedState || state === expectedState;
    if (error) {
      errMessage = `Authorization failed: ${errorDescription}`;
      consumeFlow = stateMatches;
    } else if (!code) {
      errMessage = "Missing authorization code";
    } else if (!stateMatches) {
      // Mostly an old tab. It may also be a forged answer, so it is refused and the sign-in under way goes on waiting.
      errMessage = "This page belongs to an earlier or a different sign-in, so it was not accepted. Use the newest sign-in window.";
    } else {
      ok = true;
      consumeFlow = true;
    }

    if (consumeFlow) {
      // Capture refs before they could be cleared, then resolve on the next microtask.
      const resolve = this.#callbackResolve;
      const reject = this.#callbackReject;
      queueMicrotask(() => {
        if (ok && code) {
          resolve?.({ code, state });
        } else {
          reject?.(errMessage || "Unknown error");
        }
      });
    }

    return closingResponse(ok ? SUCCESS_HTML : errorHtml(errMessage), ok ? 200 : consumeFlow ? 500 : 400);
  }

  #waitForCallback(expectedState: string): Promise<CallbackResult> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = this.ctrl.signal ? AbortSignal.any([this.ctrl.signal, timeoutSignal]) : timeoutSignal;

    const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
      this.#callbackResolve = resolve;
      this.#callbackReject = (e: string) => reject(new Error(e));

      signal.addEventListener("abort", () => {
        this.#callbackResolve = undefined;
        this.#callbackReject = undefined;
        reject(new Error(`OAuth callback cancelled: ${signal.reason}`));
      });
    });

    if (this.ctrl.onManualCodeInput) {
      const requestManualInput = this.ctrl.onManualCodeInput;
      const manualPromise = (async (): Promise<CallbackResult> => {
        while (true) {
          const result = await Promise.race([
            callbackPromise,
            requestManualInput(expectedState)
              .then((input): CallbackResult | null => {
                const parsed = parseCallbackInput(input);
                if (!parsed.code) return null;
                // Kind-aware state enforcement: url/query-shaped input is an authorization
                // RESPONSE and must carry a matching state — missing state is rejected, not
                // downgraded to raw. A raw paste with an explicit code#state suffix is
                // state-bearing too. Only a syntactically raw code WITHOUT a state suffix
                // (same PKCE session) is exempt, so the CLI/GUI paste fallback still works.
                if ((parsed.kind !== "raw" || parsed.state !== undefined) && expectedState && parsed.state !== expectedState) return null;
                return { code: parsed.code, state: parsed.state ?? expectedState };
              })
              .catch((): CallbackResult | null => null),
          ]);
          if (result) return result;
        }
      })();

      return Promise.race([callbackPromise, manualPromise]);
    }

    return callbackPromise;
  }
}

/**
 * Parse a redirect URL or code string to extract code and state.
 * `kind` records the syntactic shape so callers can enforce state on authorization
 * responses (url/query) while exempting raw in-session codes.
 */
export function parseCallbackInput(input: string): { kind: "url" | "query" | "raw"; code?: string; state?: string } {
  const value = input.trim();
  if (!value) return { kind: "raw" };

  try {
    const url = new URL(value);
    // Also read the fragment. No provider configured here returns one — every
    // OAuthCallbackFlow asks for response_type=code without response_mode, so
    // the parameters land in the query — but a full URL whose parameters sit in
    // the hash parses as a valid URL with no code, and reading only the query
    // rejects it as "no authorization code found in input". This is the one
    // place a fragment-returning provider would land, and the raw branch below
    // already understands `code#state`.
    //
    // The query wins as a WHOLE when it carries the response, and the two
    // fields are never mixed across collections. Reading `code` and `state`
    // independently would accept `?state=<expected>#code=<other>` — one
    // response assembled from two sources — which is exactly the confusion a
    // state check exists to prevent. An authorization response arrives in one
    // place; treat it that way.
    //
    // Only `code` and `state` are read — never a token. This repo does not
    // implement the implicit grant and a paste field must not become the place
    // it appears.
    const fragment = new URLSearchParams(url.hash.replace(/^#/, ""));
    const source = url.searchParams.has("code") ? url.searchParams : fragment;
    return {
      kind: "url",
      code: source.get("code") ?? undefined,
      state: source.get("state") ?? undefined,
    };
  } catch {
    // Not a URL - check for query string format
  }

  if (value.includes("code=")) {
    const params = new URLSearchParams(value.replace(/^[?#]/, ""));
    return {
      kind: "query",
      code: params.get("code") ?? undefined,
      state: params.get("state") ?? undefined,
    };
  }

  // Assume raw code, possibly with state after #
  const [code, state] = value.split("#", 2);
  return { kind: "raw", code, state };
}
