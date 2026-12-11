import { createHmac } from "node:crypto";
import { extractAccountIdClaims } from "../../oauth/chatgpt";
import { nativeUserIdClaims } from "../reserve-availability";

/** A local, versioned join key for two slots backed by the same upstream user. */
export function codexUpstreamAccountKey(
  adminToken: string | null,
  accountId: string | null | undefined,
  userId: string | null | undefined,
): string | undefined {
  if (!adminToken || !accountId || !userId || accountId.length > 512 || userId.length > 512) return undefined;
  return `uai1_${createHmac("sha256", adminToken)
    .update("opencodex-upstream-account-v1\0")
    .update(JSON.stringify([accountId, userId]))
    .digest("hex")}`;
}

/** The bearer sent upstream must identify both the requested workspace and its member. */
export function codexBearerAccountKey(adminToken: string | null, accountId: string, accessToken: string): string | undefined {
  const account = extractAccountIdClaims(accessToken);
  const user = nativeUserIdClaims(accessToken);
  if (account.conflict || account.accountId !== accountId || user.conflict) return undefined;
  return codexUpstreamAccountKey(adminToken, accountId, user.userId);
}
