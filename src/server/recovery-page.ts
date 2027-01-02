import { randomBytes, timingSafeEqual } from "node:crypto";
import { getConfigPath } from "../config/paths";
import { configLoadFellBack } from "../config/rebase-provenance";
import { authorizationCredential } from "../lib/authorization-scheme";
import { hasDesktopForwardingHeaders } from "../lib/desktop-gui-origin";
import { packageVersion } from "../lib/package-version";
import { currentRequestIsLocal, hasProxyEvidence } from "../lib/request-peer-scope";
import type { OcxConfig } from "../types";
import { isApiAuthRequired, isLoopbackHostname } from "./auth-cors";
import { authorizeGuiSessionRequest, LOOPBACK_GUI_SESSION_TTL_MS, type GuiSessionRecord } from "./gui-session";
import type { ServerIngress } from "./index/serve-contract";
import type { ManagementAuthState } from "./management-auth";
import { acceptSystemRestart } from "./management/system-restart";
import {
  RECOVERY_CLI_COMMANDS, RECOVERY_COPY, RECOVERY_CSS, RECOVERY_ROLLBACK_SCOPE, resolveRecoveryLocale,
  type RecoveryCopy, type RecoveryLocale,
} from "./recovery-page-copy";

const VERSION = packageVersion("0.0.0");
const MAX_RECOVERY_BODY_BYTES = 16 * 1024;
const RECOVERY_SESSION_LIMIT = 64;
const RECOVERY_PATH = "/recovery";
const RECOVERY_UNLOCK_PATH = "/recovery/unlock";
const RECOVERY_PREVIEW_PATH = "/recovery/preview";
const RECOVERY_ACTION_PATH = "/recovery/action";

interface RecoveryRequestContext {
  readonly req: Request;
  readonly url: URL;
  readonly ingress: ServerIngress;
  readonly config: OcxConfig;
  readonly managementAuth: ManagementAuthState;
  readonly peerAddress?: string | null;
  readonly peerIsLocal?: boolean;
  readonly safeMode?: boolean;
  readonly version?: string;
  readonly requestRestart?: () => ReturnType<typeof acceptSystemRestart>;
}

interface RecoveryClientCredentials {
  readonly token: string;
  readonly csrfToken: string;
  readonly scope: "gui-session" | "recovery-only";
}

interface RecoveryOnlySession {
  readonly origin: string;
  readonly csrfToken: string;
  readonly expiresAt: number;
}

type RecoveryMutationGate =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly response: Response };

// Dedicated recovery-only sessions minted from admin-token never enter managementAuth.sessions,
// preventing remote replay on wildcard binds and privilege escalation to human-consent /api/* routes.
const recoveryOnlySessions = new WeakMap<ManagementAuthState, Map<string, RecoveryOnlySession>>();

function decodePathnameOnce(pathname: string): string | null {
  try { return decodeURIComponent(pathname); } catch { return null; }
}

function isDecodedRecoveryPath(decoded: string): boolean {
  return decoded === RECOVERY_PATH || decoded.startsWith(`${RECOVERY_PATH}/`);
}

export function isRecoveryPath(pathname: string): boolean {
  const decoded = decodePathnameOnce(pathname);
  return decoded !== null && isDecodedRecoveryPath(decoded);
}

function equalSecret(actual: string, expected: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(actual);
  const right = encoder.encode(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026").replaceAll("/", "\\u002f");
}

function recoveryHtmlHeaders(nonce: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache",
    "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", Vary: "Accept-Language",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  };
}

function recoveryJsonResponse(payload: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache",
      "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", ...extraHeaders,
    },
  });
}

function requestCredential(req: Request): string | null {
  return req.headers.get("x-opencodex-api-key")?.trim() || authorizationCredential(req.headers) || null;
}

function resolveLoopbackOrigin(ctx: RecoveryRequestContext): string | null {
  if (ctx.ingress !== "public") return null;
  if (!(ctx.peerIsLocal ?? currentRequestIsLocal())) return null;
  if (hasProxyEvidence(ctx.ingress, ctx.peerAddress ?? "127.0.0.1", ctx.config.dashboardTrustedProxy, ctx.req.headers)) return null;
  if (hasDesktopForwardingHeaders({ headers: ctx.req.headers })) return null;
  const rawHost = ctx.req.headers.get("Host");
  if (!rawHost || rawHost !== rawHost.trim() || /[\s/@?\\#]/.test(rawHost)) return null;
  if (ctx.url.protocol !== "http:" && ctx.url.protocol !== "https:") return null;
  try {
    const parsed = new URL(`${ctx.url.protocol}//${rawHost}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    if (!isLoopbackHostname(parsed.hostname) || parsed.origin !== ctx.url.origin) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isEligibleHumanLoopbackSession(session: GuiSessionRecord, loopbackOrigin: string, config: OcxConfig): boolean {
  if (session.persistentDigest !== undefined) return false;
  if (session.serverOrigin !== loopbackOrigin || session.browserOrigin !== loopbackOrigin) return false;
  if (session.issuance === "loopback") return !isApiAuthRequired(config) && config.runtimeRole !== "hub";
  return session.issuance === "pairing" && session.localPairing === true;
}

function findHumanLoopbackGuiSession(
  credential: string,
  auth: Extract<ManagementAuthState, { available: true }>,
  loopbackOrigin: string,
  config: OcxConfig,
  now: number,
): { readonly token: string; readonly session: GuiSessionRecord } | null {
  for (const [token, session] of auth.sessions) {
    if (!equalSecret(credential, token)) continue;
    if (session.expiresAt <= now) { auth.sessions.delete(token); return null; }
    return isEligibleHumanLoopbackSession(session, loopbackOrigin, config) ? { token, session } : null;
  }
  return null;
}

function mintRecoveryOnlySession(auth: ManagementAuthState, origin: string, now: number): RecoveryClientCredentials {
  let store = recoveryOnlySessions.get(auth);
  if (!store) { store = new Map(); recoveryOnlySessions.set(auth, store); }
  for (const [token, record] of store) { if (record.expiresAt <= now) store.delete(token); }
  while (store.size >= RECOVERY_SESSION_LIMIT) {
    const oldest = store.keys().next().value as string | undefined;
    if (!oldest) break;
    store.delete(oldest);
  }
  let token: string;
  do { token = `ocx_recovery_${randomBytes(32).toString("base64url")}`; } while (store.has(token));
  const csrfToken = randomBytes(32).toString("base64url");
  store.set(token, { origin, csrfToken, expiresAt: now + LOOPBACK_GUI_SESSION_TTL_MS });
  return { token, csrfToken, scope: "recovery-only" };
}

function findRecoveryOnlySession(credential: string, auth: ManagementAuthState, origin: string, now: number): RecoveryOnlySession | null {
  const store = recoveryOnlySessions.get(auth);
  if (!store) return null;
  for (const [token, record] of store) {
    if (!equalSecret(credential, token)) continue;
    if (record.expiresAt <= now) { store.delete(token); return null; }
    return record.origin === origin ? record : null;
  }
  return null;
}

function detectSafeMode(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (process.env.OCX_SAFE_MODE === "1") return true;
  try { return configLoadFellBack(getConfigPath()); } catch { return false; }
}

function authenticateRecoveryGet(ctx: RecoveryRequestContext, loopbackOrigin: string | null): RecoveryClientCredentials | null {
  if (!ctx.managementAuth.available || !loopbackOrigin) return null;
  const originHeader = ctx.req.headers.get("Origin");
  if (originHeader !== null && originHeader !== loopbackOrigin) return null;
  const credential = requestCredential(ctx.req);
  if (!credential) return null;
  const now = Date.now();
  if (equalSecret(credential, ctx.managementAuth.token)) {
    return mintRecoveryOnlySession(ctx.managementAuth, loopbackOrigin, now);
  }
  const guiSession = findHumanLoopbackGuiSession(credential, ctx.managementAuth, loopbackOrigin, ctx.config, now);
  if (!guiSession || !authorizeGuiSessionRequest(ctx.req, ctx.config, ctx.managementAuth, now).ok) return null;
  return { token: guiSession.token, csrfToken: guiSession.session.csrfToken, scope: "gui-session" };
}

function checkLoopbackOriginForPost(ctx: RecoveryRequestContext): { ok: true; origin: string; credential: string } | { ok: false; response: Response } {
  if (!ctx.managementAuth.available) {
    return { ok: false, response: recoveryJsonResponse({ error: "management API unavailable", code: "recovery_auth_unavailable" }, 503) };
  }
  const credential = requestCredential(ctx.req);
  if (!credential) {
    return { ok: false, response: recoveryJsonResponse({ error: "authentication required", code: "recovery_auth_required" }, 401) };
  }
  // Check loopback and origin before verifying credentials to avoid a remote validity oracle.
  const loopbackOrigin = resolveLoopbackOrigin(ctx);
  if (!loopbackOrigin) {
    return { ok: false, response: recoveryJsonResponse({ error: "recovery actions require same-machine loopback access", code: "recovery_loopback_required" }, 403) };
  }
  const origin = ctx.req.headers.get("Origin");
  const guiOrigin = ctx.req.headers.get("X-OpenCodex-GUI-Origin");
  if (!origin || origin !== loopbackOrigin || guiOrigin !== loopbackOrigin) {
    return { ok: false, response: recoveryJsonResponse({ error: "cross-origin recovery request rejected", code: "recovery_origin_rejected" }, 403) };
  }
  return { ok: true, origin: loopbackOrigin, credential };
}

function authorizeRecoveryMutation(ctx: RecoveryRequestContext): RecoveryMutationGate {
  const pre = checkLoopbackOriginForPost(ctx);
  if (!pre.ok) return pre;
  const auth = ctx.managementAuth as Extract<ManagementAuthState, { available: true }>;
  const now = Date.now();
  const csrf = ctx.req.headers.get("X-OpenCodex-CSRF-Token")?.trim();
  const recoverySession = findRecoveryOnlySession(pre.credential, auth, pre.origin, now);
  if (recoverySession) {
    if (!csrf || !equalSecret(csrf, recoverySession.csrfToken)) {
      return { ok: false, response: recoveryJsonResponse({ error: "valid recovery session CSRF token required", code: "recovery_csrf_required" }, 403) };
    }
    return { ok: true, origin: pre.origin };
  }
  const guiSession = findHumanLoopbackGuiSession(pre.credential, auth, pre.origin, ctx.config, now);
  if (guiSession) {
    const admission = authorizeGuiSessionRequest(ctx.req, ctx.config, auth, now);
    if (!admission.ok) {
      const code = admission.reason === "csrf" ? "recovery_csrf_required" : "recovery_origin_rejected";
      return { ok: false, response: recoveryJsonResponse({ error: "valid recovery session CSRF token required", code }, 403) };
    }
    return { ok: true, origin: pre.origin };
  }
  if (equalSecret(pre.credential, auth.token)) {
    return { ok: false, response: recoveryJsonResponse({ error: "valid recovery session CSRF token required", code: "recovery_csrf_required" }, 403) };
  }
  return { ok: false, response: recoveryJsonResponse({ error: "authentication required", code: "recovery_auth_required" }, 401) };
}

function buildRollbackPreviewPayload(version: string, safeMode: boolean, copy: RecoveryCopy) {
  return {
    ok: true, version, safeMode,
    rollback: {
      restorableStores: [...RECOVERY_ROLLBACK_SCOPE.restorableStores],
      excludedCredentials: [...RECOVERY_ROLLBACK_SCOPE.excludedCredentials],
      credentialsRolledBack: false, notice: copy.rollbackCredentialsWarning,
    },
    hooks: {
      clientJournal: "/api/client-integrations/journal", clientRestorePreview: "/api/client-integrations/restore/preview",
      clientRestore: "/api/client-integrations/restore", normalModeRestart: "/api/system/restart",
    },
  };
}

function recoveryClientScript(): string {
  return [
    "(function(){",
    "var meta=function(n){var e=document.querySelector('meta[name=\"'+n+'\"]');return e?e.getAttribute('content')||'':'';};",
    "var copyEl=document.getElementById('ocx-recovery-copy');",
    "var cfg=copyEl?JSON.parse(copyEl.textContent||'{}'):{};var copy=cfg.copy||{};",
    "var state={token:meta('opencodex-recovery-token'),csrf:meta('opencodex-recovery-csrf'),scope:meta('opencodex-recovery-scope')};",
    "var el=function(tag,text,attrs){var n=document.createElement(tag);if(text!==undefined)n.textContent=String(text);if(attrs)Object.keys(attrs).forEach(function(k){n.setAttribute(k,attrs[k]);});return n;};",
    "var out=function(){return document.getElementById('recovery-output');};",
    "var setStatus=function(msg){var o=out();if(o)o.textContent=String(msg||'');};",
    "var headers=function(write){var h={'Authorization':'Bearer '+state.token,'X-OpenCodex-GUI-Origin':window.location.origin};if(write){h['Content-Type']='application/json';h['X-OpenCodex-CSRF-Token']=state.csrf;}return h;};",
    "var renderList=function(node,items){if(!node)return;node.textContent='';(items||[]).forEach(function(item){var li=document.createElement('li');li.appendChild(el('code',item));node.appendChild(li);});};",
    "var callJson=function(path,method,body,customHeaders){setStatus(copy.statusLoading||'...');return fetch(path,{method:method,credentials:'same-origin',headers:customHeaders||headers(method!=='GET'),body:body===undefined?undefined:JSON.stringify(body)}).then(function(r){return r.text().then(function(t){var d=null;try{d=t?JSON.parse(t):null;}catch(_){d={raw:t};}if(!r.ok)throw new Error((d&&d.error)||copy.statusFailed||('HTTP '+r.status));return d;});});};",
    "var bindActions=function(){",
    "var confirmEl=document.getElementById('ocx-confirm'),opSelect=document.getElementById('ocx-restore-op');",
    "var previewList=document.getElementById('ocx-stores'),excludedList=document.getElementById('ocx-excluded');",
    "var btnPreview=document.getElementById('btn-preview'),btnLoad=document.getElementById('btn-load-clients');",
    "var btnRestorePreview=document.getElementById('btn-restore-preview'),btnRestore=document.getElementById('btn-restore'),btnRestart=document.getElementById('btn-restart');",
    "var syncConfirm=function(){var ok=!!(confirmEl&&confirmEl.checked);if(btnRestore)btnRestore.disabled=!ok||!(opSelect&&opSelect.value);if(btnRestart)btnRestart.disabled=!ok;};",
    "if(confirmEl)confirmEl.addEventListener('change',syncConfirm);if(opSelect)opSelect.addEventListener('change',syncConfirm);",
    "if(btnPreview)btnPreview.addEventListener('click',function(){callJson('/recovery/preview','POST',{}).then(function(d){if(d&&d.rollback){renderList(previewList,d.rollback.restorableStores);renderList(excludedList,d.rollback.excludedCredentials);setStatus(d.rollback.notice||'OK');}}).catch(function(e){setStatus(e.message);});});",
    "if(btnLoad)btnLoad.addEventListener('click',function(){callJson('/api/client-integrations/journal','GET').then(function(d){if(!opSelect)return;opSelect.textContent='';var ops=((d&&d.operations)||[]).filter(function(o){return o&&o.undoable;});if(!ops.length){setStatus(copy.noRestorableClients||'');syncConfirm();return;}ops.forEach(function(o){opSelect.appendChild(el('option',String(o.clientId||'')+' ('+String(o.kind||'')+' - '+String(o.at||'')+')',{value:String(o.opId||'')}));});setStatus(String(ops.length));syncConfirm();}).catch(function(e){setStatus(e.message);});});",
    "if(btnRestorePreview)btnRestorePreview.addEventListener('click',function(){var opId=opSelect&&opSelect.value;if(!opId){setStatus(copy.noRestorableClients||'');return;}callJson('/api/client-integrations/restore/preview','POST',{opId:opId}).then(function(d){setStatus(JSON.stringify({canApply:!!(d&&d.canApply),state:d&&d.state},null,2));}).catch(function(e){setStatus(e.message);});});",
    "if(btnRestore)btnRestore.addEventListener('click',function(){var opId=opSelect&&opSelect.value;if(!(confirmEl&&confirmEl.checked)||!opId){setStatus(copy.confirmRequired||'');return;}callJson('/api/client-integrations/restore','POST',{opId:opId}).then(function(){setStatus(copy.restoreCompleted||'OK');}).catch(function(e){setStatus(e.message);});});",
    "if(btnRestart)btnRestart.addEventListener('click',function(){if(!(confirmEl&&confirmEl.checked)){setStatus(copy.confirmRequired||'');return;}callJson('/recovery/action','POST',{action:'restart',confirmed:true,credentialsExcludedAcknowledged:true}).then(function(){setStatus(copy.restartAccepted||'OK');}).catch(function(e){setStatus(e.message);});});",
    "syncConfirm();};",
    "var mountActions=function(preview){var mount=document.getElementById('ocx-recovery-mount'),unlock=document.getElementById('ocx-unlock-section');if(!mount)return;mount.textContent='';if(unlock)unlock.remove();",
    "var sec=el('section',undefined,{'aria-labelledby':'actions-heading'});sec.appendChild(el('h2',copy.actionsHeading,{id:'actions-heading'}));",
    "sec.appendChild(el('h3',copy.rollbackHeading));sec.appendChild(el('p',copy.rollbackLead));sec.appendChild(el('div',copy.rollbackCredentialsWarning,{'class':'warn-box'}));",
    "var p1=el('p');p1.appendChild(el('strong',copy.rollbackStoresLabel));sec.appendChild(p1);var u1=el('ul',undefined,{id:'ocx-stores'});renderList(u1,(preview&&preview.rollback&&preview.rollback.restorableStores)||cfg.stores||[]);sec.appendChild(u1);",
    "var p2=el('p');p2.appendChild(el('strong',copy.rollbackExcludedLabel));sec.appendChild(p2);var u2=el('ul',undefined,{id:'ocx-excluded'});renderList(u2,(preview&&preview.rollback&&preview.rollback.excludedCredentials)||cfg.excluded||[]);sec.appendChild(u2);",
    "var lbl=el('label',undefined,{'class':'confirm'});lbl.appendChild(el('input',undefined,{type:'checkbox',id:'ocx-confirm'}));lbl.appendChild(el('span',copy.confirmLabel));sec.appendChild(lbl);",
    "var r1=el('div',undefined,{'class':'row'});r1.appendChild(el('button',copy.previewButton,{type:'button',id:'btn-preview'}));sec.appendChild(r1);",
    "sec.appendChild(el('h3',copy.clientRestoreHeading));",
    "if(state.scope==='gui-session'){sec.appendChild(el('p',copy.clientRestoreLead));var r2=el('div',undefined,{'class':'row'});r2.appendChild(el('button',copy.loadClientsButton,{type:'button',id:'btn-load-clients'}));r2.appendChild(el('select',undefined,{id:'ocx-restore-op','aria-label':copy.clientRestoreHeading||''}));r2.appendChild(el('button',copy.restorePreviewButton,{type:'button',id:'btn-restore-preview'}));r2.appendChild(el('button',copy.restoreApplyButton,{type:'button',id:'btn-restore',disabled:'disabled'}));sec.appendChild(r2);}else{sec.appendChild(el('p',copy.clientRestoreGuiSessionNotice));}",
    "sec.appendChild(el('h3',copy.restartHeading));sec.appendChild(el('p',copy.restartLead));var r3=el('div',undefined,{'class':'row'});r3.appendChild(el('button',copy.restartButton,{type:'button',id:'btn-restart',disabled:'disabled'}));sec.appendChild(r3);",
    "sec.appendChild(el('pre','',{id:'recovery-output','aria-live':'polite'}));mount.appendChild(sec);bindActions();};",
    "var btnUnlockSession=document.getElementById('btn-unlock-session'),btnUnlockToken=document.getElementById('btn-unlock-token'),tokenInput=document.getElementById('ocx-unlock-token');",
    "if(btnUnlockSession)btnUnlockSession.addEventListener('click',function(){setStatus(copy.statusLoading||'...');fetch('/opencodex-session',{method:'GET',credentials:'same-origin'}).then(function(r){if(!r.ok)throw new Error(copy.statusFailed||('HTTP '+r.status));return r.text();}).then(function(html){var doc=new DOMParser().parseFromString(html,'text/html');var q=function(n){var m=doc.querySelector('meta[name=\"'+n+'\"]');return m?m.getAttribute('content')||'':'';};var t=q('opencodex-session-token'),c=q('opencodex-session-csrf');if(!t||!c)throw new Error(copy.statusFailed||'Auth failed');state={token:t,csrf:c,scope:'gui-session'};return callJson('/recovery/preview','POST',{});}).then(function(preview){mountActions(preview);setStatus((preview&&preview.rollback&&preview.rollback.notice)||'OK');}).catch(function(e){state={token:'',csrf:'',scope:''};setStatus(e.message);});});",
    "if(btnUnlockToken)btnUnlockToken.addEventListener('click',function(){var raw=tokenInput?tokenInput.value.trim():'';if(tokenInput)tokenInput.value='';if(!raw){setStatus(copy.statusFailed||'Token required');return;}callJson('/recovery/unlock','POST',{},{'Authorization':'Bearer '+raw,'X-OpenCodex-GUI-Origin':window.location.origin,'Content-Type':'application/json'}).then(function(d){state={token:d.token,csrf:d.csrfToken,scope:d.scope};mountActions(d.preview);setStatus((d.preview&&d.preview.rollback&&d.preview.rollback.notice)||'OK');}).catch(function(e){setStatus(e.message);});});",
    "if(tokenInput)tokenInput.addEventListener('keydown',function(ev){if(ev.key==='Enter'&&btnUnlockToken){ev.preventDefault();btnUnlockToken.click();}});",
    "if(state.token&&state.csrf)bindActions();",
    "})();",
  ].join("");
}

function renderClientConfigScript(copy: RecoveryCopy, nonce: string): string {
  const payload = escapeJsonForScript({
    copy,
    stores: RECOVERY_ROLLBACK_SCOPE.restorableStores,
    excluded: RECOVERY_ROLLBACK_SCOPE.excludedCredentials,
  });
  return `<script type="application/json" id="ocx-recovery-copy" nonce="${escapeHtml(nonce)}">${payload}</script><script nonce="${escapeHtml(nonce)}">${recoveryClientScript()}</script>`;
}

function renderAuthenticatedSection(copy: RecoveryCopy, nonce: string, scope: RecoveryClientCredentials["scope"]): string {
  const storeItems = RECOVERY_ROLLBACK_SCOPE.restorableStores.map(item => `<li><code>${escapeHtml(item)}</code></li>`).join("");
  const excludedItems = RECOVERY_ROLLBACK_SCOPE.excludedCredentials.map(item => `<li><code>${escapeHtml(item)}</code></li>`).join("");
  const clientRestoreBlock = scope === "gui-session"
    ? [
      `<p>${escapeHtml(copy.clientRestoreLead)}</p><div class="row">`,
      `<button type="button" id="btn-load-clients">${escapeHtml(copy.loadClientsButton)}</button>`,
      `<select id="ocx-restore-op" aria-label="${escapeHtml(copy.clientRestoreHeading)}"></select>`,
      `<button type="button" id="btn-restore-preview">${escapeHtml(copy.restorePreviewButton)}</button>`,
      `<button type="button" id="btn-restore" disabled>${escapeHtml(copy.restoreApplyButton)}</button></div>`,
    ].join("")
    : `<p>${escapeHtml(copy.clientRestoreGuiSessionNotice)}</p>`;
  return [
    `<section aria-labelledby="actions-heading"><h2 id="actions-heading">${escapeHtml(copy.actionsHeading)}</h2>`,
    `<h3>${escapeHtml(copy.rollbackHeading)}</h3><p>${escapeHtml(copy.rollbackLead)}</p>`,
    `<div class="warn-box">${escapeHtml(copy.rollbackCredentialsWarning)}</div>`,
    `<p><strong>${escapeHtml(copy.rollbackStoresLabel)}</strong></p><ul id="ocx-stores">${storeItems}</ul>`,
    `<p><strong>${escapeHtml(copy.rollbackExcludedLabel)}</strong></p><ul id="ocx-excluded">${excludedItems}</ul>`,
    `<label class="confirm"><input type="checkbox" id="ocx-confirm"><span>${escapeHtml(copy.confirmLabel)}</span></label>`,
    `<div class="row"><button type="button" id="btn-preview">${escapeHtml(copy.previewButton)}</button></div>`,
    `<h3>${escapeHtml(copy.clientRestoreHeading)}</h3>`,
    clientRestoreBlock,
    `<h3>${escapeHtml(copy.restartHeading)}</h3><p>${escapeHtml(copy.restartLead)}</p>`,
    `<div class="row"><button type="button" id="btn-restart" disabled>${escapeHtml(copy.restartButton)}</button></div>`,
    `<pre id="recovery-output" aria-live="polite"></pre></section>`,
    renderClientConfigScript(copy, nonce),
  ].join("");
}

function renderLoopbackUnlockSection(copy: RecoveryCopy, nonce: string, allowLocalSessionBootstrap: boolean): string {
  const sessionButton = allowLocalSessionBootstrap
    ? `<div class="row"><button type="button" id="btn-unlock-session">${escapeHtml(copy.unlockSessionButton)}</button></div>`
    : "";
  return [
    `<section id="ocx-unlock-section" aria-labelledby="unlock-heading">`,
    `<h2 id="unlock-heading">${escapeHtml(copy.unlockHeading)}</h2><p>${escapeHtml(copy.unlockLead)}</p>`,
    sessionButton,
    `<div class="row"><label for="ocx-unlock-token">${escapeHtml(copy.unlockTokenLabel)}</label>`,
    `<input type="password" id="ocx-unlock-token" autocomplete="off">`,
    `<button type="button" id="btn-unlock-token">${escapeHtml(copy.unlockTokenButton)}</button></div>`,
    `<pre id="recovery-output" aria-live="polite"></pre></section>`,
    `<div id="ocx-recovery-mount"></div>`,
    renderClientConfigScript(copy, nonce),
  ].join("");
}

function renderRecoveryHtml(input: {
  readonly locale: RecoveryLocale;
  readonly version: string;
  readonly safeMode: boolean;
  readonly nonce: string;
  readonly credentials: RecoveryClientCredentials | null;
  readonly allowLoopbackUnlock: boolean;
  readonly allowLocalSessionBootstrap: boolean;
}): string {
  const copy = RECOVERY_COPY[input.locale];
  const modeClass = input.safeMode ? "badge badge-safe" : "badge badge-normal";
  const modeText = input.safeMode ? copy.modeSafe : copy.modeNormal;
  const authMeta = input.credentials
    ? `<meta name="opencodex-recovery-token" content="${escapeHtml(input.credentials.token)}"><meta name="opencodex-recovery-csrf" content="${escapeHtml(input.credentials.csrfToken)}"><meta name="opencodex-recovery-scope" content="${escapeHtml(input.credentials.scope)}">`
    : "";
  const actionsBody = input.credentials
    ? renderAuthenticatedSection(copy, input.nonce, input.credentials.scope)
    : input.allowLoopbackUnlock
      ? renderLoopbackUnlockSection(copy, input.nonce, input.allowLocalSessionBootstrap)
      : `<section><p>${escapeHtml(copy.authNotice)}</p></section>`;
  return [
    `<!doctype html><html lang="${escapeHtml(input.locale)}"><head>`,
    `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${escapeHtml(copy.title)}</title>${authMeta}`,
    `<style nonce="${escapeHtml(input.nonce)}">${RECOVERY_CSS}</style></head><body><main>`,
    `<header><h1>${escapeHtml(copy.heading)}</h1><p>${escapeHtml(copy.subtitle)}</p></header>`,
    `<section aria-labelledby="status-heading"><h2 id="status-heading">${escapeHtml(copy.statusHeading)}</h2>`,
    `<dl><dt>${escapeHtml(copy.versionLabel)}</dt><dd>${escapeHtml(input.version)}</dd>`,
    `<dt>${escapeHtml(copy.modeLabel)}</dt><dd><span class="${modeClass}">${escapeHtml(modeText)}</span></dd></dl></section>`,
    `<section aria-labelledby="cli-heading"><h2 id="cli-heading">${escapeHtml(copy.cliHeading)}</h2>`,
    `<p>${escapeHtml(copy.cliLead)}</p><pre><code>${escapeHtml(RECOVERY_CLI_COMMANDS.join("\n"))}</code></pre>`,
    `<noscript><p>${escapeHtml(copy.noJsNotice)}</p></noscript></section>`,
    actionsBody,
    "</main></body></html>",
  ].join("");
}

async function readBoundedRecoveryJson(req: Request): Promise<Record<string, unknown> | Response> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_RECOVERY_BODY_BYTES) {
    return recoveryJsonResponse({ error: "request body too large", code: "recovery_body_too_large" }, 413);
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const value = next.value;
      if (!value || value.byteLength === 0) continue;
      if ((total += value.byteLength) > MAX_RECOVERY_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return recoveryJsonResponse({ error: "request body too large", code: "recovery_body_too_large" }, 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (total === 0) return {};
  const buffer = new Uint8Array(total);
  for (let i = 0, off = 0; i < chunks.length; off += chunks[i++]!.byteLength) buffer.set(chunks[i]!, off);
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)); } catch {
    return recoveryJsonResponse({ error: "invalid JSON body", code: "recovery_invalid_json" }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return recoveryJsonResponse({ error: "JSON object body required", code: "recovery_invalid_body" }, 400);
  }
  return parsed as Record<string, unknown>;
}

async function handleRecoveryUnlock(
  ctx: RecoveryRequestContext,
  locale: RecoveryLocale,
  version: string,
  safeMode: boolean,
): Promise<Response> {
  const pre = checkLoopbackOriginForPost(ctx);
  if (!pre.ok) return pre.response;
  const body = await readBoundedRecoveryJson(ctx.req);
  if (body instanceof Response) return body;
  const auth = ctx.managementAuth as Extract<ManagementAuthState, { available: true }>;
  const now = Date.now();
  const preview = buildRollbackPreviewPayload(version, safeMode, RECOVERY_COPY[locale]);
  if (equalSecret(pre.credential, auth.token)) {
    const minted = mintRecoveryOnlySession(auth, pre.origin, now);
    return recoveryJsonResponse({ ok: true, ...minted, preview }, 200);
  }
  const guiSession = findHumanLoopbackGuiSession(pre.credential, auth, pre.origin, ctx.config, now);
  if (guiSession && authorizeGuiSessionRequest(ctx.req, ctx.config, auth, now).ok) {
    return recoveryJsonResponse({
      ok: true, token: guiSession.token, csrfToken: guiSession.session.csrfToken, scope: "gui-session", preview,
    }, 200);
  }
  return recoveryJsonResponse({ error: "authentication required", code: "recovery_auth_required" }, 401);
}

async function handleRecoveryPost(
  ctx: RecoveryRequestContext,
  endpoint: "preview" | "action",
  locale: RecoveryLocale,
  version: string,
  safeMode: boolean,
): Promise<Response> {
  const gate = authorizeRecoveryMutation(ctx);
  if (!gate.ok) return gate.response;
  const body = await readBoundedRecoveryJson(ctx.req);
  if (body instanceof Response) return body;
  if (endpoint === "preview") {
    return recoveryJsonResponse(buildRollbackPreviewPayload(version, safeMode, RECOVERY_COPY[locale]), 200);
  }
  if (body.confirmed !== true || body.credentialsExcludedAcknowledged !== true) {
    return recoveryJsonResponse({
      error: RECOVERY_COPY[locale].confirmRequired,
      code: "recovery_confirmation_required",
      credentialsRolledBack: false,
    }, 400);
  }
  if (body.action === "restart") {
    delete process.env.OCX_SAFE_MODE;
    const result = (ctx.requestRestart ?? acceptSystemRestart)();
    return recoveryJsonResponse({
      ok: true, action: "restart", accepted: result.accepted, alreadyDraining: result.alreadyDraining,
      activeTurnCount: result.activeTurnCount, drainTimeoutMs: result.drainTimeoutMs,
    }, 202);
  }
  return recoveryJsonResponse({ error: "unsupported recovery action", code: "recovery_unsupported_action" }, 400);
}

export function recoveryPreflightRefusal(): Response {
  return new Response(null, {
    status: 403,
    headers: {
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

export async function handleRecoveryRequest(ctx: RecoveryRequestContext): Promise<Response | null> {
  const decoded = decodePathnameOnce(ctx.url.pathname);
  if (decoded === null || !isDecodedRecoveryPath(decoded)) return null;
  // Resolve locale strictly from Accept-Language before touching any runtime state.
  const locale = resolveRecoveryLocale(ctx.req.headers.get("accept-language"));
  const version = ctx.version ?? VERSION;
  const safeMode = detectSafeMode(ctx.safeMode);
  if (decoded === RECOVERY_PATH || decoded === `${RECOVERY_PATH}/`) {
    if (ctx.req.method === "GET" || ctx.req.method === "HEAD") {
      const nonce = randomBytes(16).toString("base64");
      const loopbackOrigin = resolveLoopbackOrigin(ctx);
      const originHeader = ctx.req.headers.get("Origin");
      const sameOrigin = originHeader === null || originHeader === loopbackOrigin;
      const credentials = authenticateRecoveryGet(ctx, loopbackOrigin);
      const allowLoopbackUnlock = loopbackOrigin !== null && sameOrigin && ctx.managementAuth.available;
      const allowLocalSessionBootstrap = allowLoopbackUnlock && !isApiAuthRequired(ctx.config) && ctx.config.runtimeRole !== "hub";
      const html = renderRecoveryHtml({ locale, version, safeMode, nonce, credentials, allowLoopbackUnlock, allowLocalSessionBootstrap });
      return new Response(ctx.req.method === "HEAD" ? null : html, { status: 200, headers: recoveryHtmlHeaders(nonce) });
    }
    return recoveryJsonResponse({ error: "method not allowed", code: "method_not_allowed" }, 405, { Allow: "GET, HEAD" });
  }
  if (decoded === RECOVERY_UNLOCK_PATH) {
    return ctx.req.method === "POST"
      ? handleRecoveryUnlock(ctx, locale, version, safeMode)
      : recoveryJsonResponse({ error: "method not allowed", code: "method_not_allowed" }, 405, { Allow: "POST" });
  }
  if (decoded === RECOVERY_PREVIEW_PATH || decoded === RECOVERY_ACTION_PATH) {
    if (ctx.req.method === "POST") {
      return handleRecoveryPost(ctx, decoded === RECOVERY_PREVIEW_PATH ? "preview" : "action", locale, version, safeMode);
    }
    return recoveryJsonResponse({ error: "method not allowed", code: "method_not_allowed" }, 405, { Allow: "POST" });
  }
  return recoveryJsonResponse({ error: "not found", code: "not_found" }, 404);
}
