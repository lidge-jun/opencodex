/**
 * `GET /v1/key/info`: the authenticated key's own policy, for whoever holds it.
 *
 * A holder can already discover its scope by being refused; this answers the same question up
 * front, plus how much of each budget is left and when it resets. It reads only the presenting
 * key's own record and never its id, its secret or another key's state.
 */
import { parseAuthorizationScheme } from "../../lib/authorization-scheme";
import type { OcxConfig } from "../../types";
import { isAllowedRequestOrigin, resolveDataPlaneAdmissionSecret, withCors, type RequestPolicyView } from "../auth-cors";
import { apiKeyPolicyView } from "./view";

export function handleApiKeyInfo(req: Request, config: OcxConfig, policy: RequestPolicyView): Response {
  const reply = (body: unknown, status = 200) => withCors(Response.json(body, {
    status, headers: { "cache-control": "no-store" },
  }), req, policy);
  const dedicated = req.headers.get("x-opencodex-api-key")?.trim();
  const authorization = parseAuthorizationScheme(req.headers.get("authorization"));
  const token = dedicated || (authorization.kind === "bearer" ? authorization.token : "");
  const admission = resolveDataPlaneAdmissionSecret(token, config, dedicated ? "dedicated" : "bearer", {
    linkIngress: policy.linkIngress?.allowedKeyIds,
  });
  if (admission?.kind !== "configured") {
    return reply({ error: { code: "key_info_unauthorized", message: "A configured API key is required" } }, 401);
  }
  if (!isAllowedRequestOrigin(req, policy)) {
    return reply({ error: { code: "origin_rejected", message: "Cross-origin request blocked" } }, 403);
  }
  const entry = (config.apiKeys ?? []).find(key => key.id === admission.keyId);
  if (!entry) return reply({ error: { code: "key_info_unauthorized", message: "A configured API key is required" } }, 401);
  return reply({ name: entry.name, createdAt: entry.createdAt, ...apiKeyPolicyView(entry) });
}

