import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { codexBearerAccountKey } from "../codex/auth-api/account-identity";
import { configuredAdminToken } from "../lib/admin-secrets";
import type { OcxConfig } from "../types";
import {
  isAllowedRequestOrigin, linkAdmissionOptions, resolveDataPlaneAdmissionSecret, withCors,
  type DataPlaneAdmission, type DataPlaneAdmissionOptions, type RequestPolicyView,
} from "./auth-cors";

/** Least-privilege data-plane read of the upstream account behind a caller's last relayed Codex quota (#9414). */
// Core server code may not import link modules; src/link/routes.ts keeps the same literal for the relay.
export const HUB_UPSTREAM_ACCOUNT_PATH = "/v1/upstream-account";

/** Bound memory: one sample per admitted client key generation, oldest evicted first. */
const MAX_SAMPLES = 512;
const RESET_SECONDS = /^[0-9]{1,12}$/;

type UpstreamAccountSample = Readonly<{
  upstreamAccountKey: string;
  /** The admin token generation that keyed the sample; a rotated token retires it. */
  keyedBy: string;
  observedAt: number;
  resetAt: Readonly<{ primary?: number; secondary?: number }>;
}>;

/** Keyed by the caller's context principal: its configured key id together with the presented secret. */
const samples = new Map<string, UpstreamAccountSample>();
/** The newest external turn per principal that settled; an older turn can neither overwrite nor erase it. */
const settledTurns = new Map<string, number>();
/** Raised to an evicted mark, so evicting a principal can never let one of its older turns act again. */
let evictedTurnFloor = 0;
let turnSequence = 0;

type ServingAccount = { kind: string; chatgptAccountId?: string; accessToken?: string };
type ResetHeaders = Readonly<{ primary: string | null; secondary: string | null }>;
/** A Codex response one exchange of this external request delivered, with the account that served it. */
type Candidate = ResetHeaders & Readonly<{ key?: string; keyedBy?: string }>;
type SettlementScope = { candidates: Candidate[] };

/** Only an external Responses turn opens a scope; nested turns (combo, compact, bridges, JEV) only add candidates. */
const settlementScope = new AsyncLocalStorage<SettlementScope>();

function adminGeneration(token: string): string {
  return createHash("sha256").update("opencodex-upstream-account-sample-v1\0").update(token).digest("hex");
}

function principalOf(admission: DataPlaneAdmission | undefined): string | undefined {
  return admission?.kind === "configured" && admission.contextPrincipalId ? admission.contextPrincipalId : undefined;
}

function resetHeaders(headers: Headers): ResetHeaders {
  const read = (name: string) => headers.get(name)?.trim() ?? null;
  return { primary: read("x-codex-primary-reset-at"), secondary: read("x-codex-secondary-reset-at") };
}

function candidateOf(serving: ServingAccount, delivered: Response): Candidate {
  const adminToken = configuredAdminToken();
  const key = (serving.kind === "pool" || serving.kind === "main-pool") && serving.chatgptAccountId && serving.accessToken
    ? codexBearerAccountKey(adminToken, serving.chatgptAccountId, serving.accessToken) : undefined;
  return { ...resetHeaders(delivered.headers), ...(key && adminToken ? { key, keyedBy: adminGeneration(adminToken) } : {}) };
}

/**
 * Settle the caller's pair from the response the external caller is actually given. A failure withdraws it.
 * A success without reset headers keeps the pair an earlier delivered response established. A success whose
 * reset headers match exactly one identified delivered candidate of this request replaces the pair in one
 * write; unmatched, ambiguous, unidentified or malformed reset headers withdraw it.
 */
function settle(principal: string, candidates: readonly Candidate[], given: Response, now: number, turn = ++turnSequence): void {
  if ((settledTurns.get(principal) ?? evictedTurnFloor) > turn) return;
  settledTurns.delete(principal);
  settledTurns.set(principal, turn);
  if (settledTurns.size > MAX_SAMPLES) {
    const [evicted, evictedTurn] = settledTurns.entries().next().value!;
    settledTurns.delete(evicted);
    evictedTurnFloor = Math.max(evictedTurnFloor, evictedTurn);
  }
  if (!given.ok) { samples.delete(principal); return; }
  const shown = resetHeaders(given.headers);
  if (shown.primary === null && shown.secondary === null) return;
  const resetAt: { primary?: number; secondary?: number } = {};
  for (const window of ["primary", "secondary"] as const) {
    const value = shown[window];
    if (value === null) continue;
    if (!RESET_SECONDS.test(value)) { samples.delete(principal); return; }
    resetAt[window] = Number(value);
  }
  const matches = candidates.filter(candidate => candidate.primary === shown.primary && candidate.secondary === shown.secondary);
  const keys = new Set(matches.map(candidate => candidate.key));
  const match = matches[0];
  samples.delete(principal);
  if (keys.size !== 1 || !match?.key || !match.keyedBy) return;
  samples.set(principal, Object.freeze({
    upstreamAccountKey: match.key, keyedBy: match.keyedBy, observedAt: now, resetAt: Object.freeze(resetAt),
  }));
  if (samples.size > MAX_SAMPLES) samples.delete(samples.keys().next().value!);
}

/** Note a Codex response an exchange delivered; it can name the caller's account only if the caller is given it. */
export function noteDeliveredCodexQuota(serving: ServingAccount, delivered: Response): void {
  const scope = settlementScope.getStore();
  if (!scope || !delivered.ok) return;
  const candidate = candidateOf(serving, delivered);
  if (candidate.primary !== null || candidate.secondary !== null) scope.candidates.push(candidate);
}

export interface ExternalResponsesTurn {
  /** Run the turn inside its scope; a throw withdraws the pair while the turn is still current. */
  run(turn: () => Promise<Response>): Promise<Response>;
  /** Settle from the response this caller is about to be given; a superseded turn changes nothing. */
  commit(given: Response): void;
}

/**
 * Open one external Responses turn for the caller. Its sequence is taken now, so a slower or superseded earlier
 * turn can never overwrite or erase what a newer turn settled. Nested turns get an inert handle.
 */
export function openExternalResponsesTurn(
  admission: DataPlaneAdmission | undefined, isCurrent: () => boolean = () => true,
): ExternalResponsesTurn {
  const principal = principalOf(admission);
  if (!principal || settlementScope.getStore()) return { run: turn => turn(), commit: () => {} };
  const scope: SettlementScope = { candidates: [] };
  const turn = ++turnSequence;
  return {
    async run(next) {
      try {
        return await settlementScope.run(scope, next);
      } catch (error) {
        if (isCurrent()) settle(principal, [], new Response(null, { status: 500 }), Date.now(), turn);
        throw error;
      }
    },
    commit(given) {
      if (isCurrent()) settle(principal, scope.candidates, given, Date.now(), turn);
    },
  };
}

/** Run one external HTTP Responses turn and settle the caller's pair from the response it returns. */
export async function settleExternalResponsesTurn(
  admission: DataPlaneAdmission | undefined, run: () => Promise<Response>,
): Promise<Response> {
  const turn = openExternalResponsesTurn(admission);
  const response = await turn.run(run);
  turn.commit(response);
  return response;
}

/** One delivered response given directly to the caller (a single-exchange turn). */
export function settleRelayedCodexQuota(
  admission: DataPlaneAdmission | undefined, serving: ServingAccount, delivered: Response, now = Date.now(),
): void {
  const principal = principalOf(admission);
  if (principal) settle(principal, delivered.ok ? [candidateOf(serving, delivered)] : [], delivered, now);
}

/** The caller's pair while every reset time it carries is still ahead and its admin token generation is current. */
export function currentUpstreamAccountSample(principal: string, now = Date.now()): UpstreamAccountSample | undefined {
  const sample = samples.get(principal);
  if (!sample) return undefined;
  const adminToken = configuredAdminToken();
  const resets = [sample.resetAt.primary, sample.resetAt.secondary].filter((value): value is number => value !== undefined);
  if (!adminToken || adminGeneration(adminToken) !== sample.keyedBy || resets.some(reset => reset * 1000 <= now)) {
    samples.delete(principal);
    return undefined;
  }
  return sample;
}

export function resetUpstreamAccountSamplesForTests(): void {
  samples.clear();
  settledTurns.clear();
  evictedTurnFloor = 0;
}

/** GET only for the caller's own configured client key, with no parameters; never an email, raw id or plan. */
export function handleHubUpstreamAccount(req: Request, config: OcxConfig, policy: RequestPolicyView): Response {
  const reply = (body: unknown, status = 200) => withCors(Response.json(body, {
    status, headers: { "cache-control": "no-store" },
  }), req, policy);
  const error = (code: string, message: string, status: number) => reply({ error: { code, message } }, status);
  const token = req.headers.get("x-opencodex-api-key") ?? "";
  const options: DataPlaneAdmissionOptions = linkAdmissionOptions(policy);
  const admission = resolveDataPlaneAdmissionSecret(token, config, "dedicated", options);
  const principal = principalOf(admission ?? undefined);
  if (!principal) return error("upstream_account_unauthorized", "A configured client data key is required", 401);
  if (!isAllowedRequestOrigin(req, policy)) return error("origin_rejected", "Cross-origin request blocked", 403);
  if (config.runtimeRole !== "hub") return error("upstream_account_not_a_hub", "The upstream account is served here only by a hub", 404);
  if (new URL(req.url).search) return error("upstream_account_query_invalid", "This read takes no parameters", 400);
  const sample = currentUpstreamAccountSample(principal);
  if (!sample) return error("upstream_account_unavailable", "No current Codex quota sample names its upstream account", 404);
  return reply({ upstreamAccountKey: sample.upstreamAccountKey, observedAt: sample.observedAt, resetAt: sample.resetAt });
}
