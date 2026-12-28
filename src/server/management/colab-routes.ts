/**
 * Management routes of the optional Google Colab feature. Signing in and out uses the shared
 * `/api/oauth/*` routes. Loaded on request only, so a user without Colab never runs `src/colab/`.
 *
 * The routes that start or use a runtime serve the agent tools of `ocx colab mcp`. That process
 * holds no Google credential. Every error here carries fixed text and a code.
 */
import { ColabRequestError, describeColabError } from "../../colab/errors";
import { colabPolicyRevision } from "../../colab/file-policy";
import { FILE_PART_MAX_BYTES, remotePath } from "../../colab/files";
import { ColabApiError, colabRegistrations, currentColabAccount } from "../../colab/google-api";
import { agentEnableUrl } from "../../colab/mcp-results";
import type { Job, JobView } from "../../colab/jobs";
import { DEFAULT_IDLE_MINUTES, MAX_IDLE_MINUTES, type HardwareWish } from "../../colab/runtimes";
import { colabService } from "../../colab/service";
import {
  ColabSettingsError, importColabClient, parseColabSettingsChange, readColabClient, readColabState, removeColabClient,
  summarizeColabClient, updateColabSettings,
} from "../../colab/state";
import { collectColabStatus } from "../../colab/status";
import { emailMaskingEnabled } from "../../lib/privacy";
import { getLoginStatus } from "../../oauth/index";
import { GOOGLE_COLAB_PROVIDER_ID } from "../../providers/login-only";
import { jsonResponse } from "../auth-cors";
import { DecompressedBodyTooLargeError, readBoundedRequestBodyBytes } from "../request-decompress";
import { isJsonObject, readManagementJsonBodyOr } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import type { ManagementContext } from "./context";

/** The browser step started with the stored client, so replacing it now would waste that sign-in. */
function signInRunningResponse(): Response | null {
  return getLoginStatus(GOOGLE_COLAB_PROVIDER_ID).status === "pending"
    ? jsonResponse({ error: "A Google Colab sign-in is running. Finish or cancel it first.", code: "sign_in_running" }, 409)
    : null;
}

/** `change` answers whether it changed anything. A refusal carries fixed text, never file content. */
function clientChangeResponse(change: () => boolean): Response {
  try {
    const changed = change();
    return jsonResponse({ ok: true, changed, client: summarizeColabClient(readColabClient()) });
  } catch (error) {
    if (error instanceof ColabSettingsError) return jsonResponse({ error: error.message, code: error.code }, error.httpStatus);
    throw error;
  }
}

/** Below the 255 s after which the listener closes a silent connection. */
const LONGEST_WAIT_MS = 240_000;
const DEFAULT_WAIT_MS = 45_000;
const LONGEST_JOB_MINUTES = 7 * 24 * 60;
/** A resource ID of Google: also what a session name has to look like. */
const RESOURCE_ID = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// --- Reading a request -------------------------------------------------------------------------

function invalid(message: string): never {
  throw new ColabRequestError("invalid_body", message);
}

/** The fields of a JSON body. Every reader below names the field it refuses, never its value. */
class Fields {
  constructor(readonly values: Record<string, unknown>) {}

  text(name: string, maxLength = Infinity): string | undefined {
    const value = this.values[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string" && value.trim() !== "" && value.length <= maxLength) return value;
    return invalid(`${name} must be a text${maxLength === Infinity ? "" : ` of at most ${maxLength} characters`} and not empty.`);
  }

  flag(name: string): boolean | undefined {
    const value = this.values[name];
    if (value === undefined || value === null) return undefined;
    return typeof value === "boolean" ? value : invalid(`${name} must be true or false.`);
  }

  integer(name: string, min: number, max: number): number | undefined {
    const value = this.values[name];
    if (value === undefined || value === null) return undefined;
    return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : invalid(`${name} must be a whole number from ${min} to ${max}.`);
  }

  /** A longer wait than possible is shortened, because the job goes on either way. */
  waitMs(): number {
    return Math.min(this.integer("waitMs", 0, Number.MAX_SAFE_INTEGER) ?? DEFAULT_WAIT_MS, LONGEST_WAIT_MS);
  }

  /** The ID of the calling program. */
  client(): string | undefined {
    return this.text("client", 128);
  }

  hardware(): HardwareWish {
    return { accelerator: this.text("accelerator", 64)?.trim(), highMemory: this.flag("highMemory") };
  }
}

async function readFields(req: Request): Promise<Fields> {
  const body = await readManagementJsonBodyOr(req, null);
  return new Fields(isJsonObject(body) ? body : invalid("The body must be a JSON object."));
}

function queryClient(url: URL): string | null {
  return new Fields({ client: url.searchParams.get("client") }).client() ?? null;
}

function queryInteger(url: URL, name: string, min: number, max: number): number {
  const text = url.searchParams.get(name) ?? "";
  const value = /^\d{1,15}$/.test(text) ? Number(text) : NaN;
  return value >= min && value <= max ? value : invalid(`${name} must be a whole number from ${min} to ${max}.`);
}

/** Signing in is the consent for agents, until the user turns their access off. */
function assertAgentAccess(): void {
  if (!readColabState().agentAccess) throw new ColabRequestError("agent_access_off");
}

// --- Answers -----------------------------------------------------------------------------------

/** A damaged settings file must neither expose output nor prevent an emergency cancellation. */
function canReadJob(): boolean {
  try {
    return readColabState().agentAccess;
  } catch (error) {
    if (error instanceof ColabSettingsError) return false;
    throw error;
  }
}

async function jobAnswer(job: Job, waitMs: number, caller: AbortSignal, allowed = true): Promise<JobView> {
  const { jobs } = colabService();
  await jobs.wait(job, waitMs, caller);
  // A long poll may outlive the permission that admitted it. Keep its job ID to prevent resubmission.
  return allowed && canReadJob() ? jobs.view(job) : jobs.receipt(job);
}

async function runJob(req: Request): Promise<JobView> {
  assertAgentAccess();
  const fields = await readFields(req);
  assertAgentAccess();
  const runtime = fields.text("runtime", 63);
  const session = fields.text("session", 63);
  if (session !== undefined && !RESOURCE_ID.test(session)) {
    invalid("session must be 1 to 63 lowercase letters, digits and hyphens, start with a letter and not end with a hyphen.");
  }
  const waitMs = fields.waitMs();
  const job = await colabService().jobs.run({
    code: fields.text("code") ?? invalid("code must be the Python source to run."),
    client: fields.client() ?? invalid("client must be an ID of the calling program."),
    runtime,
    session,
    ...fields.hardware(),
    idleMinutes: fields.integer("idleMinutes", 1, MAX_IDLE_MINUTES),
    releaseAfter: fields.flag("releaseAfter") ?? false,
    jobMinutes: fields.integer("jobMinutes", 1, LONGEST_JOB_MINUTES),
  });
  return jobAnswer(job, waitMs, req.signal);
}

async function startRuntime(req: Request): Promise<JobView> {
  assertAgentAccess();
  const fields = await readFields(req);
  assertAgentAccess();
  const waitMs = fields.waitMs();
  const job = await colabService().jobs.start({
    ...fields.hardware(), client: fields.client() ?? null, idleMinutes: fields.integer("idleMinutes", 1, MAX_IDLE_MINUTES) ?? DEFAULT_IDLE_MINUTES,
  });
  return jobAnswer(job, waitMs, req.signal);
}

async function followJob(req: Request, id: string): Promise<JobView> {
  const { jobs } = colabService();
  const allowed = canReadJob();
  const fields = await readFields(req);
  const action = fields.text("action", 16) ?? "wait";
  if (action !== "wait" && action !== "cancel") invalid("action must be wait or cancel.");
  // Stopping what runs stays possible when the user has turned access off.
  if (action === "wait") assertAgentAccess();
  const job = action === "wait" ? jobs.follow(id) : jobs.get(id);
  const waitMs = fields.waitMs();
  const readable = allowed && (action === "wait" || canReadJob());
  if (action === "cancel") jobs.cancel(job);
  return jobAnswer(job, waitMs, req.signal, readable);
}

async function uploadPart(req: Request, url: URL, id: string): Promise<Response> {
  assertAgentAccess();
  const path = remotePath(url.searchParams.get("path") ?? "");
  const part = queryInteger(url, "part", 1, 1_000_000);
  const last = queryInteger(url, "last", 0, 1) === 1;
  const upload = url.searchParams.get("upload");
  const client = queryClient(url);
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedRequestBodyBytes(req, FILE_PART_MAX_BYTES);
  } catch (error) {
    if (error instanceof DecompressedBodyTooLargeError) throw new ColabRequestError("file_too_large");
    throw error;
  }
  assertAgentAccess();
  const next = await colabService().files.upload(id, path, {
    part, last, bytes, upload, client, caller: req.signal, continuation: req.headers.get("x-ocx-colab-next"),
  });
  const response = jsonResponse({ ok: true, path, receivedBytes: bytes.byteLength });
  if (next) response.headers.set("x-ocx-colab-next", next);
  return response;
}

/** A progress response contains JSON whitespace followed by one final boolean. It never carries file bytes. */
function verificationResponse(req: Request, check: (signal: AbortSignal, progress: () => void) => Promise<void>): Response {
  const cancelled = new AbortController();
  const signal = AbortSignal.any([req.signal, cancelled.signal]);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let last = -Infinity;
      const progress = (): void => {
        signal.throwIfAborted();
        const now = performance.now();
        if (now - last < 15_000) return;
        assertAgentAccess();
        last = now;
        controller.enqueue(Uint8Array.of(32));
      };
      const finish = (ok: boolean): void => {
        if (cancelled.signal.aborted) return;
        controller.enqueue(new TextEncoder().encode(ok && !signal.aborted && canReadJob() ? "true" : "false"));
        controller.close();
      };
      void check(signal, progress).then(() => finish(true), () => finish(false));
    },
    cancel() { cancelled.abort(); },
  });
  return new Response(body, { headers: {
    "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "x-ocx-colab-verified": "v1",
  } });
}

async function downloadPart(req: Request, url: URL, id: string): Promise<Response> {
  assertAgentAccess();
  const path = remotePath(url.searchParams.get("path") ?? "");
  const offset = queryInteger(url, "offset", 0, Number.MAX_SAFE_INTEGER);
  const client = queryClient(url);
  const ticket = req.headers.get("x-ocx-colab-next");
  const mode = url.searchParams.get("verification");
  const { files } = colabService();
  if (mode === "check") return verificationResponse(req, files.verification(id, path, offset, client, ticket));
  const { bytes, fileSize, continuation, verification, publication } = await files.download(
    id, path, offset, queryInteger(url, "length", 1, FILE_PART_MAX_BYTES), client, ticket,
    { deferVerification: mode === "defer", caller: req.signal },
  );
  assertAgentAccess();
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    status: verification ? 202 : 200,
    headers: {
      "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      ...(fileSize === null ? {} : { "x-colab-file-size": String(fileSize) }),
      ...(continuation ? { "x-ocx-colab-next": continuation } : {}),
      ...(verification ? { "x-ocx-colab-verify": verification } : {}),
      ...(publication ? { "x-ocx-colab-publish": publication } : {}),
    },
  });
}

function operatorRequired(): Response {
  return jsonResponse({ code: "operator_required", error: "Use the Google Colab dashboard or your own local OpenCodex terminal for this action." }, 403);
}

function changeSettings(change: unknown, ctx: ManagementContext): Response {
  const parsed = parseColabSettingsChange(change)
    ?? invalid("The body may have agentAccess (true or false) and limits with maxRuntimes and maxRuntimeMinutes, each a whole number from 1 or null for none.");
  // The local grant means exactly "resume". Limits always require the dashboard.
  // An admin token alone can still pause work, even while machines are running.
  if (!hasHumanDashboardSession(ctx)) {
    const toggle = ctx.principal === "local-colab-operator" ? true : ctx.principal === "admin-token" || ctx.principal === "gui-session" ? false : null;
    if (parsed.agentAccess !== toggle || Object.keys(parsed.limits ?? {}).length) return operatorRequired();
  }
  return jsonResponse({ ok: true, ...updateColabSettings(parsed) });
}

/** Answer a failure of the feature with its code. Anything else is a defect and goes to the common handler. */
async function answered(work: () => Promise<Response | JobView>): Promise<Response> {
  try {
    const answer = await work();
    return answer instanceof Response ? answer : jsonResponse(answer);
  } catch (error) {
    const known = describeColabError(error);
    if (!known) throw error;
    const { code, message, enableUrl } = known.failure;
    return jsonResponse({ error: message, code, ...(enableUrl ? { enableUrl } : {}) }, known.httpStatus);
  }
}

export async function handleColabRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;

  if (url.pathname === "/api/colab" && req.method === "GET") {
    // A local file operation needs only the current decision. Do not contact Google,
    // collect job output or trigger background runtime cleanup for this check.
    if (url.searchParams.get("accessOnly") === "1") return answered(async () => {
      const publish = url.searchParams.get("publish") === "1";
      // Read before the decision. A later settings replacement must invalidate this grant.
      const revision = publish ? colabPolicyRevision() : undefined;
      assertAgentAccess();
      if (currentColabAccount() === null) throw new ColabApiError("not_signed_in");
      if (publish && !revision) throw new ColabSettingsError("settings_unreadable");
      if (!publish) return jsonResponse({ agentAccess: true });
      const receipt = req.headers.get("x-ocx-colab-publish");
      if (receipt !== null) colabService().files.assertPublication(receipt, queryClient(url));
      const response = jsonResponse({ agentAccess: true, revision, bound: receipt !== null });
      response.headers.set("Cache-Control", "no-store");
      return response;
    });
    const operator = hasHumanDashboardSession(ctx) || ctx.principal === "local-colab-operator";
    if (!operator && !canReadJob()) return jsonResponse({ agentAccess: false });
    const before = operator ? null : colabRegistrations();
    const status = await collectColabStatus({ maskEmails: emailMaskingEnabled(config), signal: req.signal });
    // After a new sign-in this is where runtimes left over from the time before are noticed.
    colabService().runtimes.lookIfAny();
    if (!before) return jsonResponse(status);
    if (status.agentAccess !== true || !canReadJob()) return jsonResponse({ agentAccess: false });
    const now = colabRegistrations();
    if (now.account !== before.account || now.loginId !== before.loginId
      || (now.account && now.saved.get(now.account) !== before.saved.get(now.account))) {
      return answered(async () => { throw new ColabApiError("account_changed"); });
    }
    // Keep the requesting MCP client's job correlation without projecting account labels or failures.
    const active = now.account !== null && status.signIn.state === "signed_in";
    return jsonResponse({
      agentAccess: true,
      client: { source: status.client.source, projectNumber: null },
      signIn: { state: status.signIn.state, email: null },
      limits: status.limits,
      plan: active ? status.plan : null,
      runtimeSpecs: active ? status.runtimeSpecs : null,
      runtimes: active ? status.runtimes : [],
      jobs: active ? status.jobs.map(({ jobId, kind, status, elapsedMs, phase, runtime, client, session }) =>
        ({ jobId, kind, status, elapsedMs, phase, runtime, client, session })) : [],
      otherRuntimes: active ? status.otherRuntimes : null,
      problem: status.problem ? { code: status.problem.code, message: status.problem.message, enableUrl: agentEnableUrl(status.problem.enableUrl) } : null,
    });
  }

  if (url.pathname === "/api/colab/settings" && req.method === "PUT") {
    return answered(async () => changeSettings(await readManagementJsonBodyOr(req, null), ctx));
  }

  if (url.pathname === "/api/colab/run" && req.method === "POST") {
    return answered(() => runJob(req));
  }

  if (url.pathname === "/api/colab/runtimes" && req.method === "POST") {
    return answered(() => startRuntime(req));
  }

  const [, agent, runtimeId, files] = /^\/api\/colab\/(agent\/)?runtimes\/([a-z0-9-]{1,63})(\/files)?$/.exec(url.pathname) ?? [];
  if (runtimeId && !files && req.method === "DELETE") {
    if (!agent && !hasHumanDashboardSession(ctx) && ctx.principal !== "local-colab-operator") return operatorRequired();
    return answered(async () => {
      await colabService().runtimes.stop(runtimeId, agent ? "active" : "saved");
      return jsonResponse({ ok: true, stopped: true });
    });
  }
  if (agent) return null;
  if (runtimeId && files && req.method === "PUT") return answered(() => uploadPart(req, url, runtimeId));
  if (runtimeId && files && req.method === "GET") return answered(() => downloadPart(req, url, runtimeId));

  const jobId = /^\/api\/colab\/jobs\/([0-9a-f-]{1,64})$/.exec(url.pathname)?.[1];
  if (jobId && req.method === "POST") return answered(() => followJob(req, jobId));

  if (url.pathname === "/api/colab/client" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, null);
    if (!isJsonObject(body) || typeof body.clientFile !== "string") {
      return jsonResponse({ error: "clientFile must be the text of the client file downloaded from Google Cloud", code: "invalid_body" }, 400);
    }
    const text = body.clientFile;
    return signInRunningResponse() ?? clientChangeResponse(() => importColabClient(text));
  }

  if (url.pathname === "/api/colab/client" && req.method === "DELETE") {
    return signInRunningResponse() ?? clientChangeResponse(removeColabClient);
  }

  return null;
}
