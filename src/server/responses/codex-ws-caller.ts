import { createHmac, randomBytes } from "node:crypto";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import { connectionReplayScopeForThread, connectionReplayScopeOwnerKey } from "../../responses/state/connection-scope";
import type { OcxConfig } from "../../types";
import { resolveContextPrincipal } from "../auth-cors";
import type { HandleResponsesOptions } from "./core-options";
import { codexWsAdmittedCaller } from "./provider-fetch";
import { hasApiKeyHeader } from "./shadow-follow-conversation";

let processKey: Buffer | undefined;

function loopbackCallerDigest(parts: readonly string[]): string {
  processKey ??= randomBytes(32);
  return createHmac("sha256", processKey).update(JSON.stringify(parts)).digest("hex");
}

type CodexWsCallerOptions = Pick<
  HandleResponsesOptions,
  "admission" | "replayPrincipal" | "replayPrincipalRevoked" | "unrecognizedApiKeyHeader" | "callerDirectAuth" | "inboundTransport" | "replayScope"
>;

export function resolveCodexWsCaller(
  req: Request,
  config: OcxConfig,
  options: CodexWsCallerOptions,
): string | undefined {
  const admitted = codexWsAdmittedCaller(options.replayPrincipal, () => resolveContextPrincipal(req, config, options.admission));
  if (admitted) return admitted;
  if (options.admission?.kind !== "loopback" || !currentRequestIsLocal()) return undefined;
  if (options.replayPrincipalRevoked || options.unrecognizedApiKeyHeader || hasApiKeyHeader(req.headers)) return undefined;
  if (options.callerDirectAuth) {
    return `loopback-auth:${loopbackCallerDigest(["v1", options.callerDirectAuth.authorization, options.callerDirectAuth.chatgptAccountId ?? ""])}`;
  }
  if (options.inboundTransport === "websocket") {
    const ownThread = req.headers.get("thread-id")?.trim() || undefined;
    const ownerKey = connectionReplayScopeOwnerKey(connectionReplayScopeForThread(options.replayScope, ownThread));
    if (ownerKey) return `loopback-ws:${loopbackCallerDigest(["v1", ownerKey])}`;
  }
  return undefined;
}
