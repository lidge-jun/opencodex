import { readCredentialRecord } from "./wal";
import { isCredentialGrantRetired } from "./retired";

/** Used, being sent right now, or sent with an unknown outcome. If that cannot be found out, the answer is yes. */
export function mustNotSend(grant: string): boolean {
  try { return readCredentialRecord(grant).kind !== "absent" || isCredentialGrantRetired(grant); } catch { return true; }
}
