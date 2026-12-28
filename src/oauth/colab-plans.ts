/** Display metadata only. A status read must not replace the file that authorizes a staged download. */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { getConfigDir } from "../config/config-dir";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import type { ProviderAccount } from "./types";

interface Observation {
  key: string;
  probe: string;
  plan?: "free" | "pro" | "pro_plus";
}
const limit = 256;
const location = () => join(getConfigDir(), "colab-plans.json");

function keyFor(id: string, login: string, registration: string): string {
  return createHash("sha256").update(JSON.stringify([id, login, registration])).digest("hex");
}

function read(): Observation[] {
  try {
    const path = location();
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 128 * 1024) return [];
    const rows: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(rows) || rows.length > limit) return [];
    return rows.flatMap(row => {
      if (!row || typeof row.key !== "string" || !/^[a-f0-9]{64}$/.test(row.key)
        || typeof row.probe !== "string" || !/^[a-f0-9-]{36}$/.test(row.probe)) return [];
      const { key, probe, plan } = row;
      return [{ key, probe, plan: plan === "free" || plan === "pro" || plan === "pro_plus" ? plan : undefined }];
    });
  } catch { return []; } // Missing, damaged or busy metadata cannot affect sign-in.
}

function change(update: (rows: Observation[]) => Observation[] | undefined): boolean {
  try {
    return withConfigMutationLockSync(() => {
      const next = update(read());
      if (next) atomicWriteFileNoFollow(location(), JSON.stringify(next));
      return Boolean(next);
    });
  } catch { return false; }
}

/** Reserve before network I/O. Only the latest reader of this login can update its label. */
export function startColabPlanRead(id: string, login: string | undefined, registration: string | undefined) {
  if (!login || !registration) return;
  const key = keyFor(id, login, registration);
  const probe = randomUUID();
  if (!change(rows => [
    { key, probe, plan: rows.find(row => row.key === key)?.plan },
    ...rows.filter(row => row.key !== key).slice(0, limit - 1),
  ])) return;
  return (plan: NonNullable<Observation["plan"]>) => change(rows => {
    const latest = rows.find(row => row.key === key);
    if (!latest || latest.probe !== probe || latest.plan === plan) return;
    latest.plan = plan;
    return rows;
  });
}

/** One cache snapshot for the whole roster. An explicit sign-in rotates the login key. */
export function colabPlanLabels() {
  const rows = new Map(read().map(row => [row.key, row.plan]));
  return (account: ProviderAccount) => account.loginId
    ? rows.get(keyFor(account.id, account.loginId, account.loginOnlyRegistrationId ?? account.loginId))
    : undefined;
}
