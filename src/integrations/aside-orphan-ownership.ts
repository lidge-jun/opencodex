/**
 * Stale Aside route ownership: an OpenCodex ownership record that names an Aside account the
 * account manifest no longer lists. Aside removes the account's models.json with the account, so
 * the record can outlive everything it owned. Such a record is retired only when its owned file
 * provably no longer exists inside the live Aside tree; anything less keeps the record and refuses.
 */
import { lstatSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { withConfigDirHardeningSettled } from "../config/paths";
import type { IntegrationStateStore } from "./store";

/** A refusal whose message is safe to show as the client outcome (no paths, no file contents). */
export class RouteIntentClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteIntentClientError";
  }
}

export const ASIDE_ROOT_MISSING_MESSAGE = "Aside is not installed here, but OpenCodex still records Aside route ownership; reinstall or remount Aside, then sync again";
export const ASIDE_ORPHAN_FILE_MESSAGE = "An Aside account removed from Aside still has an OpenCodex-managed model file; restore the account in Aside or delete its models.json, then sync again";
export const ASIDE_ORPHAN_UNSAFE_MESSAGE = "An Aside account removed from Aside could not be checked safely, so its OpenCodex route ownership was kept; check the folders under ~/.aside/u, then sync again";
export const ASIDE_ORPHAN_CHANGED_MESSAGE = "Aside account files changed while their OpenCodex route ownership was being reconciled; sync again";

type AsideRecord = NonNullable<ReturnType<IntegrationStateStore["readRecordsStrict"]>["aside"]>;

export interface AsideOrphanOwner {
  /** The guarded store that holds the record: the legacy root store or one profile store. */
  store: IntegrationStateStore;
  record: AsideRecord;
  /** The profile store's slot; null for the legacy root record, whose slot comes from its path. */
  profileId: number | null;
}

type Absence = "absent" | "present" | "unsafe";

function lstatKind(path: string): "dir" | "file" | "missing" | "other" {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return "other";
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "other";
  }
}

function canonicalSlot(root: string, owner: AsideOrphanOwner): number | null {
  const parts = relative(join(root, "u"), owner.record.configPath).split(sep);
  if (parts.length !== 2 || parts[1] !== "models.json" || !/^(0|[1-9][0-9]{0,8})$/.test(parts[0]!)) return null;
  const slot = Number(parts[0]);
  if (owner.profileId !== null && owner.profileId !== slot) return null;
  return owner.record.configPath === join(root, "u", String(slot), "models.json") ? slot : null;
}

/**
 * Whether the owned file is gone from the real Aside tree. Every directory from the root to the
 * account folder must be a real directory (never a link that could point at an unmounted volume),
 * the account folder may be missing, and the file itself must be missing.
 */
function ownedFileAbsence(root: string, owner: AsideOrphanOwner): Absence {
  const slot = canonicalSlot(root, owner);
  if (slot === null) return "unsafe";
  const users = join(root, "u");
  if (lstatKind(root) !== "dir" || lstatKind(users) !== "dir") return "unsafe";
  const account = join(users, String(slot));
  const accountKind = lstatKind(account);
  if (accountKind === "missing") return "absent";
  if (accountKind !== "dir") return "unsafe";
  try {
    if (realpathSync(account) !== join(realpathSync(users), String(slot))) return "unsafe";
  } catch {
    return "unsafe";
  }
  const file = lstatKind(owner.record.configPath);
  return file === "missing" ? "absent" : file === "file" ? "present" : "unsafe";
}

function sameRecord(current: AsideRecord | undefined, proved: AsideRecord): boolean {
  return current !== undefined && JSON.stringify(current) === JSON.stringify(proved);
}

/**
 * Retire each stale owner whose file is provably gone, or refuse without changing anything.
 * The drop runs in the same settled transaction the Aside writer uses (writer.ts settledTransaction).
 * It takes no writer lock, because the account directory that would hold one may be gone. Every condition
 * is checked again synchronously inside it, right before the record leaves records.json. The journal and snapshots stay.
 *
 * Cross-process exclusion comes from the caller: route intent runs Aside under withFileWrites, the
 * client lifecycle lock (src/client/route-intent-apply.ts, route-intent-disconnect.ts). Every other
 * OpenCodex Aside writer needs the account in the manifest, which the final check refuses to see change.
 */
export async function retireOrphanAsideOwners(input: {
  root: string;
  owners: readonly AsideOrphanOwner[];
  /** True while the manifest snapshot that made these owners stale is still the manifest on disk. */
  manifestUnchanged: () => boolean;
  /** Ownership/runtime fence, run inside the transaction before the final checks. */
  beforeCommit?: () => void;
}): Promise<void> {
  for (const owner of input.owners) {
    const absence = ownedFileAbsence(input.root, owner);
    if (absence === "present") throw new RouteIntentClientError(ASIDE_ORPHAN_FILE_MESSAGE);
    if (absence === "unsafe") throw new RouteIntentClientError(ASIDE_ORPHAN_UNSAFE_MESSAGE);
  }
  for (const owner of input.owners) {
    await withConfigDirHardeningSettled(owner.store.root, () => {
      input.beforeCommit?.();
      if (!input.manifestUnchanged() || ownedFileAbsence(input.root, owner) !== "absent"
        || !sameRecord(owner.store.readRecordsStrict().aside, owner.record)) {
        throw new RouteIntentClientError(ASIDE_ORPHAN_CHANGED_MESSAGE);
      }
      owner.store.dropRecord("aside");
    });
  }
}

