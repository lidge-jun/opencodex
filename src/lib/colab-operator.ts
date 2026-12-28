/** Supplement an authenticated local CLI request. This never replaces management
 * authentication. Each grant covers a single method and target. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createLocalAttestationChallenge, isLocalAttestationSecret } from "./local-management-attestation";
import { LOCAL_MANAGEMENT_CAPABILITY_TTL_MS } from "./local-management-capability";

export const COLAB_OPERATOR_HEADER = "x-opencodex-colab-operator";
type Target = { attestationSecret: string; pid: number; port: number };

function permitted(method: string, path: string): boolean {
  return (method === "GET" && path === "/api/colab")
    || (method === "GET" && /^\/api\/oauth\/accounts\?provider=google-colab(?:&quota=1(?:&refresh=1)?)?$/.test(path))
    || (method === "GET" && path === "/api/oauth/status?provider=google-colab")
    || ((method === "PUT" || method === "DELETE") && path === "/api/colab/client")
    || (method === "POST" && path === "/api/oauth/logout?provider=google-colab")
    || (method === "DELETE" && /^\/api\/oauth\/accounts\?provider=google-colab&id=[a-zA-Z0-9._%-]{1,256}$/.test(path))
    || (method === "PUT" && path === "/api/colab/settings")
    || (method === "DELETE" && /^\/api\/colab\/runtimes\/[a-z0-9-]{1,63}$/.test(path));
}

function mac(target: Target, method: string, path: string, expiry: string, nonce: string): string {
  return createHmac("sha256", target.attestationSecret)
    .update(["ocx-colab-operator-v1", target.pid, target.port, method, path, expiry, nonce].join("\n")).digest("base64url");
}

export function colabOperatorHeaders(target: Target, method: string, path: string, now = Date.now()): HeadersInit {
  if (!permitted(method, path) || !isLocalAttestationSecret(target.attestationSecret)) return {};
  const nonce = createLocalAttestationChallenge();
  const expiry = String(now + LOCAL_MANAGEMENT_CAPABILITY_TTL_MS);
  return { [COLAB_OPERATOR_HEADER]: [expiry, nonce, mac(target, method, path, expiry, nonce)].join(".") };
}

const used = new Map<string, number>();

/** Only the management gate calls this, after verifying the admin token. */
export function admitColabOperator(req: Request, local: Target | undefined, now = Date.now()): boolean {
  const header = req.headers.get(COLAB_OPERATOR_HEADER);
  if (!header || !local || !isLocalAttestationSecret(local.attestationSecret) || req.headers.has("origin")) return false;
  const { pathname, search } = new URL(req.url);
  const path = pathname + search;
  if (!permitted(req.method, path)) return false;
  const [expiry, nonce, proof, extra] = header.split(".");
  if (extra !== undefined || !expiry || !/^[1-9]\d{0,15}$/.test(expiry)
    || !isLocalAttestationSecret(nonce) || !isLocalAttestationSecret(proof)) return false;
  const until = Number(expiry);
  if (until <= now || until > now + LOCAL_MANAGEMENT_CAPABILITY_TTL_MS) return false;
  const expected = mac(local, req.method, path, expiry, nonce);
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) return false;
  for (const [value, end] of used) if (end <= now) used.delete(value);
  if (used.size >= 256 || used.has(proof)) return false;
  used.set(proof, until);
  return true;
}
