/**
 * Restore omo (Codex / LazyCodex) role models to a point in their change history: every role changed
 * since then goes back to what it held just before, in `$CODEX_HOME/agents/<role>.toml` and omo.jsonc.
 *
 * It plans with the same writers a save uses, so it keeps their checks, and it changes every file or
 * none. The caller confirms a plan by its fingerprint, and a plan that no longer matches is refused.
 * From the plan it applies to the history row it appends there is no await, so no other request of this
 * proxy can land in between; another program's edit is caught by comparing each file just before its
 * write, and a rollback leaves a file alone when it no longer holds what this restore wrote.
 */
import { readFileSync } from "node:fs";
import { omoJsoncPath, omoReasoningFor, planOmoRoles, type OmoRoleEdit, type OmoRoleEntry, type OmoRolesPlan } from "../../clients/omo-role-models";
import {
  AgentRoleModelError,
  listCodexAgentRoleModels,
  planCodexAgentRoleModel,
  readCodexAgentRoleEffort,
  roleFile,
  type AgentRoleModelErrorCode,
  type FileEdit,
} from "../../codex/agent-role-models";
import type { RoleChangesSince } from "../../codex/role-history-points";
import { recordRoleModelChanges, RoleHistoryTrimError, type RecordedRoleModelChange, type RoleSetting } from "../../codex/role-model-history";
import { atomicWriteFileNoFollowUnclaimed } from "../../config/atomic-write";
import { assertIntegrationWriteOwnership } from "../../integrations/config-io";
import { fingerprint } from "../../integrations/ownership";

export interface RoleRestoreRole {
  readonly role: string;
  readonly path: string;
  /** `missing`: the role file is gone, so there is nothing to put back. `blocked` stops the whole restore. */
  readonly status: "change" | "unchanged" | "missing" | "blocked";
  /** The role holds something other than opencodex last recorded there, and the restore replaces it. */
  readonly drift: boolean;
  readonly current: RoleSetting;
  readonly target: RoleSetting;
  /** Present when the restore changes the role's omo.jsonc entry. */
  readonly omo?: { readonly current: OmoRoleEntry; readonly target: OmoRoleEntry };
  /** Why the role is blocked. */
  readonly code?: AgentRoleModelErrorCode | "unreadable";
}

export interface RoleRestorePlan {
  readonly batch: string;
  readonly at: string;
  readonly canApply: boolean;
  readonly drift: boolean;
  readonly roles: readonly RoleRestoreRole[];
  /** Anything but `change` and `unchanged` means omo.jsonc cannot be edited and stays as it is. */
  readonly omoJsonc: { readonly path: string; readonly status: OmoRolesPlan["status"] | "unreadable" };
  readonly fingerprint: string;
}

export type RoleRestoreOutcome =
  | { readonly kind: "restored"; readonly plan: RoleRestorePlan; readonly batch: string | null }
  | { readonly kind: "stale" | "blocked"; readonly plan: RoleRestorePlan }
  | { readonly kind: "failed"; readonly rolledBack: boolean };

interface PreparedRestore {
  readonly plan: RoleRestorePlan;
  readonly files: readonly FileEdit[];
}

function sameSetting(a: RoleSetting, b: RoleSetting): boolean {
  return a.model === b.model && a.effort === b.effort;
}

/** What a save of this setting puts in omo.jsonc. */
function omoEntryOf({ model, effort }: RoleSetting): OmoRoleEntry {
  return { model, reasoning: effort === null ? null : omoReasoningFor(effort) };
}

function mirrorWrites(changes: readonly RecordedRoleModelChange[], key: keyof OmoRoleEntry) {
  return changes.filter(({ omoBefore, before, after }) =>
    omoBefore ? omoBefore[key] !== undefined : omoEntryOf(before)[key] !== omoEntryOf(after)[key]);
}

function lastMirrorValue(writes: readonly RecordedRoleModelChange[], key: keyof OmoRoleEntry) {
  const last = writes.at(-1);
  if (!last) return undefined;
  return last.omoAfter?.[key] !== undefined ? last.omoAfter[key] : omoEntryOf(last.after)[key];
}

/**
 * What one omo.jsonc key goes back to, or undefined to leave it alone. A row that recorded what it
 * replaced says exactly. An older row does not, so its key is put back only while it still holds the
 * value opencodex last wrote: anything else there is somebody else's, and nothing says what it was.
 */
function omoKeyTarget(changes: readonly RecordedRoleModelChange[], key: keyof OmoRoleEntry, held: OmoRoleEntry): string | null | undefined {
  const writes = mirrorWrites(changes, key);
  const first = writes[0];
  if (first === undefined) return undefined;
  if (first.omoBefore) return first.omoBefore[key];
  return held[key] === lastMirrorValue(writes, key) ? omoEntryOf(first.before)[key] : undefined;
}

function prepareRoleRestore(codexHome: string, batch: string, since: RoleChangesSince): PreparedRestore {
  const changesByRole = new Map<string, RecordedRoleModelChange[]>();
  for (const change of since.changes) changesByRole.set(change.role, [...(changesByRole.get(change.role) ?? []), change]);
  const settings = new Map(listCodexAgentRoleModels(codexHome).map(({ role, model }): [string, RoleSetting] =>
    [role, { model, effort: readCodexAgentRoleEffort(role, codexHome) }]));

  const omoPath = omoJsoncPath();
  const omoEntries = new Map<string, { readonly current: OmoRoleEntry; readonly target: OmoRoleEntry }>();
  let omoPlan: OmoRolesPlan | { readonly status: "unreadable" };
  try {
    omoPlan = planOmoRoles([...changesByRole.keys()].filter(role => settings.has(role)), (role, held): OmoRoleEdit => {
      const changes = changesByRole.get(role)!;
      const edit = { model: omoKeyTarget(changes, "model", held), reasoning: omoKeyTarget(changes, "reasoning", held) };
      const target = {
        model: edit.model === undefined ? held.model : edit.model,
        reasoning: edit.reasoning === undefined ? held.reasoning : edit.reasoning,
      };
      if (target.model !== held.model || target.reasoning !== held.reasoning) omoEntries.set(role, { current: held, target });
      return edit;
    }, omoPath);
  } catch {
    // The plan reports it, and the role files are restored without it, as a save does.
    omoPlan = { status: "unreadable" };
  }

  const files: FileEdit[] = [];
  const roles = [...changesByRole].map(([role, changes]): RoleRestoreRole => {
    const target = changes[0]!.before;
    const last = changes.at(-1)!.after;
    const current = settings.get(role);
    const shown = { role, path: roleFile(role, codexHome), target };
    if (current === undefined) return { ...shown, status: "missing", drift: false, current: { model: null, effort: null } };
    const omo = omoPlan.status === "change" ? omoEntries.get(role) : undefined;
    const drift = !sameSetting(current, last)
      || (omo !== undefined && (["model", "reasoning"] as const).some(key => omo.current[key] !== omo.target[key] && omo.current[key] !== lastMirrorValue(mirrorWrites(changes, key), key)));
    const entry = { ...shown, drift, current, ...(omo ? { omo } : {}) };
    if (sameSetting(current, target)) return { ...entry, status: omo ? "change" : "unchanged" };
    try {
      files.push(planCodexAgentRoleModel(role, current.model === target.model ? undefined : target.model, codexHome,
        current.effort === target.effort ? undefined : target.effort));
      return { ...entry, status: "change" };
    } catch (error) {
      return { ...entry, status: "blocked", code: error instanceof AgentRoleModelError ? error.code : "unreadable" };
    }
  });
  if (omoPlan.status === "change") files.push(omoPlan);

  const view = {
    batch,
    at: since.at,
    canApply: roles.every(entry => entry.status !== "blocked"),
    drift: roles.some(entry => entry.drift),
    roles,
    omoJsonc: { path: omoPath, status: omoPlan.status },
  };
  return { plan: { ...view, fingerprint: fingerprint(JSON.stringify(view)) }, files };
}

export function planRoleRestore(codexHome: string, batch: string, since: RoleChangesSince): RoleRestorePlan {
  return prepareRoleRestore(codexHome, batch, since).plan;
}

function restoredRows(plan: RoleRestorePlan, batch: string): RecordedRoleModelChange[] {
  const at = new Date().toISOString();
  return plan.roles.filter(entry => entry.status === "change").map(({ role, current, target, omo }, index) => ({
    at,
    batch,
    n: index + 1,
    role,
    before: current,
    after: target,
    restores: plan.batch,
    ...(omo ? { omoAfter: omo.target } : {}),
    omoBefore: omo ? {
      ...(omo.current.model !== omo.target.model ? { model: omo.current.model } : {}),
      ...(omo.current.reasoning !== omo.target.reasoning ? { reasoning: omo.current.reasoning } : {}),
    } : {},
  }));
}

/** True when every file holds its earlier text again. */
function rollBack(files: readonly FileEdit[]): boolean {
  let complete = true;
  for (const { path, before, after } of [...files].reverse()) {
    try {
      const held = readFileSync(path, "utf8");
      if (held === after) atomicWriteFileNoFollowUnclaimed(path, before);
      else if (held !== before) complete = false;
    } catch (error) {
      console.error(`[codex-agent-roles] could not roll a restore back: ${String(error)}`);
      complete = false;
    }
  }
  return complete;
}

export function applyRoleRestore(codexHome: string, batch: string, since: RoleChangesSince, planFingerprint: string): RoleRestoreOutcome {
  const { plan, files } = prepareRoleRestore(codexHome, batch, since);
  if (plan.fingerprint !== planFingerprint) return { kind: "stale", plan };
  if (!plan.canApply) return { kind: "blocked", plan };
  if (files.length === 0) return { kind: "restored", plan, batch: null };
  const recorded = crypto.randomUUID();
  const started: FileEdit[] = [];
  try {
    for (const { path } of files) assertIntegrationWriteOwnership(path);
    for (const file of files) {
      if (readFileSync(file.path, "utf8") !== file.before) throw new Error("a file changed while it was being restored");
      started.push(file);
      atomicWriteFileNoFollowUnclaimed(file.path, file.after);
    }
    // An unrecorded restore could not be undone, so a failed append takes the files back with it.
    recordRoleModelChanges(codexHome, restoredRows(plan, recorded));
  } catch (error) {
    console.error(`[codex-agent-roles] restore: ${String(error)}`);
    if (!(error instanceof RoleHistoryTrimError)) return { kind: "failed", rolledBack: rollBack(started) };
  }
  return { kind: "restored", plan, batch: recorded };
}
