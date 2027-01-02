import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { browserSecurityHeaders, isApiAuthRequired, jsonResponse, type RequestPolicyView } from "./auth-cors";
import type { GuiSessionBootstrap } from "./gui-session";
import type { ServerIngress } from "./index/serve-contract";
import { issueGuiSession, type ManagementAuthState } from "./management-auth";
import { handleRecoveryRequest, isRecoveryPath } from "./recovery-page";
import { packageVersion } from "../lib/package-version";
import { isStandaloneBinary, standaloneRoot } from "../lib/standalone";
import type { OcxConfig } from "../types";

const VERSION = packageVersion("0.0.0");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".ico": "image/x-icon",
};

/**
 * Matches Vite's content-hashed bundle filenames (e.g. `index-B5r7LNHN.js` or `style-D5SiRo8X.css`).
 * Unhashed static assets (e.g. `runtime-config.js` or unversioned icons) must not be cached immutably.
 */
const HASHED_ASSET_PATTERN = /-[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9]+$/;

/** `productName` in desktop/src-tauri/tauri.conf.json; Linux packages install resources under `lib/<productName>`. */
export const DESKTOP_PRODUCT_NAME = "OpenCodex";

/**
 * Where a compiled `ocx` looks for `gui/dist`, given the directory holding the executable.
 *
 * Beside the binary covers a release archive and the Windows desktop install. The desktop shell
 * ships `ocx` as a sidecar and its resources where Tauri's `resource_dir` puts them: `../Resources`
 * inside a macOS app bundle, `../lib/<productName>` for a Linux package (`/usr/bin`, `/usr/local/bin`,
 * an AppImage's `usr/bin`). The shell passes that directory as OPENCODEX_GUI_DIST only to the sidecar
 * it starts itself; `ocx ensure` from the Codex shim and the login service start the same binary
 * without the variable, so they find the dashboard here.
 */
export function standaloneGuiDistCandidates(executableDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const candidates = [join(executableDir, "gui", "dist")];
  if (platform === "darwin") candidates.push(join(executableDir, "..", "Resources", "gui", "dist"));
  if (platform === "linux") candidates.push(join(executableDir, "..", "lib", DESKTOP_PRODUCT_NAME, "gui", "dist"));
  return candidates;
}

/** Overrides for tests; production callers pass nothing and get this process's own layout. */
export interface GuiDistLookup {
  /** Directory holding a compiled `ocx`, or null when running from source. */
  standaloneDir?: string | null;
  platform?: NodeJS.Platform;
  /** Directory of this module; a source checkout's `gui/dist` is resolved from it. */
  moduleDir?: string;
}

/** Lookup only: checks for `index.html` and never creates, copies or builds anything. */
export function findGuiDist(lookup: GuiDistLookup = {}): string | null {
  const standaloneDir = lookup.standaloneDir === undefined
    ? (isStandaloneBinary() ? standaloneRoot() : null)
    : lookup.standaloneDir;
  const moduleDir = lookup.moduleDir ?? import.meta.dir;
  const candidates = [
    process.env.OPENCODEX_GUI_DIST,
    ...(standaloneDir === null ? [] : standaloneGuiDistCandidates(standaloneDir, lookup.platform)),
    join(moduleDir, "..", "..", "gui", "dist"),
    join(moduleDir, "..", "..", "..", "gui", "dist"),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const c of candidates) {
    if (existsSync(join(c, "index.html"))) return c;
  }
  return null;
}

export function resolveGuiFilePath(guiDist: string, pathname: string): string | null {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decodedPath.includes("\0")) return null;

  const relativePath = decodedPath === "/" || decodedPath === ""
    ? "index.html"
    : decodedPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const root = resolve(guiDist);
  const filePath = resolve(root, relativePath);
  const rel = relative(root, filePath);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return filePath;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** HTML-attribute escape for values interpolated into meta tags. */
function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Shared session meta-tag block, escaped for quoted attribute interpolation. */
function sessionBootstrapMeta(session: GuiSessionBootstrap): string {
  return [
    `<meta name="opencodex-session-token" content="${escapeHtmlAttribute(session.token)}">`,
    `<meta name="opencodex-session-csrf" content="${escapeHtmlAttribute(session.csrfToken)}">`,
    `<meta name="opencodex-session-origin" content="${escapeHtmlAttribute(session.browserOrigin)}">`,
    `<meta name="opencodex-session-server-origin" content="${escapeHtmlAttribute(session.serverOrigin)}">`,
  ].join("");
}

// Separate from the session block on purpose: the session exists only once a GUI session has been
// issued, but the role has to be known on the very first paint of a plain standalone install — which
// never issues one.
function runtimeRoleMeta(runtimeRole: string): string {
  return `<meta name="opencodex-runtime-role" content="${escapeHtmlAttribute(runtimeRole)}">`;
}

/**
 * Does this bind require a typed management credential?
 *
 * Emitted for the same reason as the role: so the dashboard can answer a question on first
 * paint without asking a remote-hub endpoint. It is NOT the same question as the role.
 * `standalone` + `hostname: "0.0.0.0"` is an operator who deliberately exposed the dashboard
 * and must type the admin token, while a `hub` on loopback still mints its own session — so
 * the role cannot stand in for this, and using it that way locked out exactly the operator
 * who is supposed to see the prompt.
 *
 * Non-secret: it restates the bind the operator chose, which `/healthz` and the dashboard
 * already reflect.
 */
function managementAuthRequiredMeta(required: boolean): string {
  return `<meta name="opencodex-management-auth-required" content="${required ? "1" : "0"}">`;
}
function htmlDocumentResponse(html: string): Response {
  return new Response(html, {
    headers: {
      "Content-Type": "text/html",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      ...browserSecurityHeaders(),
    },
  });
}

function htmlResponse(
  path: string,
  session?: GuiSessionBootstrap,
  runtimeRole?: string,
  managementAuthRequired?: boolean,
): Response {
  let html = readFileSync(path, "utf8");
  const bootstrap = [
    runtimeRole ? runtimeRoleMeta(runtimeRole) : "",
    managementAuthRequired === undefined ? "" : managementAuthRequiredMeta(managementAuthRequired),
    session ? sessionBootstrapMeta(session) : "",
  ].join("");
  if (bootstrap) {
    html = html.includes("</head>") ? html.replace("</head>", `${bootstrap}</head>`) : `${bootstrap}${html}`;
  }
  return htmlDocumentResponse(html);
}

/**
 * Minimal session-bootstrap document, independent of any packaged GUI build. The dev
 * GUI (Vite) proxies /opencodex-session to the backend with the original host so the
 * backend can mint an origin-bound loopback session even when gui/dist does not exist.
 */
export function serveSessionBootstrap(session: GuiSessionBootstrap): Response {
  const bootstrap = sessionBootstrapMeta(session);
  const html = `<!doctype html><html><head><meta charset="utf-8">${bootstrap}</head><body></body></html>`;
  return htmlDocumentResponse(html);
}

/** Serves a GUI static file from the distribution directory. */
export function serveGuiFile(
  pathname: string,
  guiDist = findGuiDist(),
  session?: GuiSessionBootstrap,
  runtimeRole?: string,
  managementAuthRequired?: boolean,
): Response | null {
  if (pathname === "/classic" || pathname.startsWith("/classic/")) {
    return new Response(null, {
      status: 302,
      headers: { Location: "/" },
    });
  }
  if (!guiDist) return null;
  const filePath = resolveGuiFilePath(guiDist, pathname);
  if (!filePath) return null;

  if (!isFile(filePath)) {
    if (!extname(pathname)) {
      const indexPath = join(guiDist, "index.html");
      if (isFile(indexPath)) {
        return htmlResponse(indexPath, session, runtimeRole, managementAuthRequired);
      }
    }
    return null;
  }

  const ext = extname(filePath);
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  if (ext === ".html") return htmlResponse(filePath, session, runtimeRole, managementAuthRequired);

  const root = resolve(guiDist);
  // "assets/" matches Vite's default assetsDir (gui/vite.config.ts).
  const rel = relative(root, filePath).replace(/\\/g, "/");
  const isHashedAsset = rel.startsWith("assets/") && HASHED_ASSET_PATTERN.test(basename(filePath));
  const cacheControl = isHashedAsset
    ? "public, max-age=31536000, immutable"
    : "no-cache";

  // Snapshot bytes before returning the response. Bun.file is lazy: if gui/dist is replaced
  // after Bun frames the response but before the stream finishes, its Content-Length can
  // describe the old file while the body comes from the new one (#2792).
  return new Response(readFileSync(filePath), {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ...browserSecurityHeaders(),
    },
  });
}

interface GuiOrRecoveryRequest {
  readonly req: Request;
  readonly url: URL;
  readonly ingress: ServerIngress;
  readonly config: OcxConfig;
  readonly policy: RequestPolicyView;
  readonly managementAuth: ManagementAuthState;
  readonly peerAddress?: string | null;
  readonly guiDist?: string | null;
}

export async function handleGuiOrRecoveryRequest(input: GuiOrRecoveryRequest): Promise<Response | null> {
  if (isRecoveryPath(input.url.pathname)) {
    return handleRecoveryRequest({
      req: input.req,
      url: input.url,
      ingress: input.ingress,
      config: input.config,
      managementAuth: input.managementAuth,
      peerAddress: input.peerAddress,
    });
  }
  const guiSessionCandidate = input.req.method === "GET"
    && (input.url.pathname === "/" || !input.url.pathname.includes("."))
    ? issueGuiSession(input.req, input.config, input.managementAuth, {
      trustedTailscaleIngress: input.ingress === "hub-management",
    })
    : null;
  const guiFile = serveGuiFile(
    input.url.pathname,
    input.guiDist,
    guiSessionCandidate ?? undefined,
    input.config.runtimeRole ?? "standalone",
    isApiAuthRequired(input.policy),
  );
  if (guiFile) return guiFile;
  if (input.url.pathname === "/" && input.req.method === "GET") {
    return jsonResponse(rootFallbackPayload());
  }
  return null;
}

export function rootFallbackPayload() {
  return {
    status: "ok",
    service: "opencodex",
    version: VERSION,
    dashboard: {
      available: false,
      reason: "GUI build not found. Run `bun run build:gui` from the opencodex repo, or use `ocx gui` from a packaged install.",
    },
    endpoints: {
      health: "/healthz",
      models: "/v1/models",
      responses: "/v1/responses",
      chatCompletions: "/v1/chat/completions",
      management: "/api/*",
    },
  };
}
