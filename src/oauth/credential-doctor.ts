/** What `ocx doctor` says about token exchanges (OCP1). Provider names and counts only, never a token or its hash. */
import { getConfigDir } from "../config";
import { runPassiveReadSync } from "../lib/passive-read";
import { checkCredentialRetiredList, credentialRetiredListPath, CREDENTIAL_RETIRED_FILENAME } from "./credential-protocol/retired";
import { readRefreshServerErrors } from "./credential-protocol/stats";
import { credentialRecordDirectory, listCredentialRecords, type CredentialRecord } from "./credential-protocol/wal";

export interface CredentialDoctorCheck {
  level: "OK" | "WARN" | "FAIL";
  message: string;
}

const providersOf = (records: readonly CredentialRecord[]): string =>
  [...new Set(records.flatMap(record => record.targets.length > 0 ? record.targets.map(target => target.provider) : [record.issuer]))].sort().join(", ");

/** Only looks: reading a record would otherwise repair the permissions of its file. */
export function collectCredentialExchangeChecks(home = getConfigDir()): CredentialDoctorCheck[] {
  return runPassiveReadSync(() => exchangeChecks(home));
}

function exchangeChecks(home: string): CredentialDoctorCheck[] {
  const checks: CredentialDoctorCheck[] = [];
  try {
    const listed = listCredentialRecords(home);
    const records = listed.flatMap(read => read.kind === "record" ? [read.record] : []);
    const rotated = records.filter(record => record.state === "rotated");
    const open = records.filter(record => record.state !== "rotated");
    const blocked = listed.length - records.length;
    if (rotated.length > 0) {
      checks.push({ level: "WARN", message: "login refresh: " + rotated.length + " new login" + (rotated.length === 1 ? " waits" : "s wait")
        + " to be saved (" + providersOf(rotated) + "). It is safe on disk and is saved at the next start or refresh." });
    }
    if (open.length > 0) {
      checks.push({ level: "WARN", message: "login refresh: the outcome of " + open.length + " refresh" + (open.length === 1 ? " is" : "es is")
        + " not known (" + providersOf(open) + "). The token is not sent again. Sign in again if the account asks for it." });
    }
    if (blocked > 0) {
      checks.push({ level: "FAIL", message: "login refresh: " + blocked + " recovery record" + (blocked === 1 ? "" : "s") + " in " + credentialRecordDirectory(home)
        + " cannot be read or " + (blocked === 1 ? "was" : "were") + " written by a newer version. The affected logins are not refreshed. Start the newest version you used, or keep the files and sign in again." });
    }
  } catch {
    checks.push({ level: "FAIL", message: "login refresh: the folder " + credentialRecordDirectory(home) + " cannot be read, so no login is refreshed." });
  }
  try { checkCredentialRetiredList(home); }
  catch {
    checks.push({ level: "FAIL", message: "login refresh: " + CREDENTIAL_RETIRED_FILENAME + " cannot be read, so no login is refreshed. Stop OpenCodex, move "
      + credentialRetiredListPath(home) + " to another folder and start again. Do not restore an older auth.json afterwards, because its tokens may be used up." });
  }
  for (const { provider, serverErrors, newLogins } of readRefreshServerErrors(home)) {
    checks.push({ level: "OK", message: "login refresh: " + provider + " answered " + serverErrors + " refresh" + (serverErrors === 1 ? "" : "es")
      + " with a server error (5xx) in the last 180 days, " + newLogins + " followed by a new login" });
  }
  return checks;
}
