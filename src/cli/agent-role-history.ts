import { CliUsageError, printData, rejectArgs, runtimeRequest, RuntimeApiError, takeFlag, type RuntimeApiDeps } from "./runtime-api";
import type { RoleHistoryPoint } from "../codex/role-history-points";
import type { RoleSetting } from "../codex/role-model-history";
import type { RoleRestorePlan } from "../server/management/codex-role-restore";

const USAGE = `Usage:
  ocx agent roles history [--json]
  ocx agent roles history restore <batch> [--yes [--confirm-drift]] [--json]
  ocx agent roles history remove <batch> --yes [--json]`;
const HISTORY = "/api/codex-agent-roles/history";

function describe({ model, effort }: RoleSetting): string {
  return `${model ?? "(no model pin)"}${effort ? ` (${effort})` : ""}`;
}

function planLines(plan: RoleRestorePlan): string[] {
  return [
    ...plan.roles.flatMap(entry => {
      const notes = [entry.status, ...(entry.code ? [entry.code] : []), ...(entry.drift ? ["changed outside opencodex"] : [])];
      const line = `${entry.role}: ${describe(entry.current)} -> ${describe(entry.target)} [${notes.join(", ")}]`;
      if (!entry.omo) return [line];
      const { current, target } = entry.omo;
      return [line, `  omo.jsonc (${entry.role}): ${describe({ model: current.model, effort: current.reasoning })} -> ${describe({ model: target.model, effort: target.reasoning })}`];
    }),
    `omo.jsonc: ${plan.omoJsonc.status}`,
  ];
}

async function listPoints(wantsJson: boolean, deps: RuntimeApiDeps): Promise<void> {
  const result = await runtimeRequest<{ points: RoleHistoryPoint[]; historyUnavailable?: boolean }>(HISTORY, {}, deps);
  const lines = result.points.flatMap(point => [
    `${point.batch}  ${point.at}${point.incomplete ? "  (incomplete, cannot be restored)" : ""}`,
    ...point.changes.map(change => `  ${change.role}: ${describe(change.before)} -> ${describe(change.after)}`),
  ]);
  const empty = result.historyUnavailable ? "The change history could not be read." : "No restore points.";
  printData(result, wantsJson, lines.length > 0 ? lines : [empty]);
}

/** argv begins after `agent roles history`; `--json` is already taken. */
export async function roleHistory(argv: readonly string[], wantsJson: boolean, deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const confirmed = takeFlag(args, "--yes");
  const confirmDrift = takeFlag(args, "--confirm-drift");
  const [action = "list", batch, ...rest] = args;
  rejectArgs(rest, USAGE);
  if (action === "list") {
    if (batch !== undefined || confirmed || confirmDrift) throw new CliUsageError("listing restore points takes no other arguments", USAGE);
    await listPoints(wantsJson, deps);
    return;
  }
  if (action !== "restore" && action !== "remove") throw new CliUsageError(`unknown roles history action ${action}`, USAGE);
  if (!batch) throw new CliUsageError("a restore point is required", USAGE);
  if (action === "remove") {
    if (!confirmed || confirmDrift) throw new CliUsageError("Removal deletes a restore point; pass --yes, and nothing else, to confirm", USAGE);
    const receipt = await runtimeRequest(`${HISTORY}?batch=${encodeURIComponent(batch)}`, { method: "DELETE" }, deps);
    printData(receipt, wantsJson, [`Restore point ${batch} removed.`]);
    return;
  }
  const plan = await runtimeRequest<RoleRestorePlan>(`${HISTORY}/restore/preview`, { method: "POST", body: JSON.stringify({ batch }) }, deps);
  if (!confirmed) {
    printData(plan, wantsJson, [...planLines(plan), "Nothing was written. Add --yes to restore."]);
    return;
  }
  if (plan.drift && !confirmDrift) {
    throw new RuntimeApiError("A role was changed outside opencodex and this restore would replace that change. Review it without --yes, then add --confirm-drift. Nothing was written.", 409, plan);
  }
  const result = await runtimeRequest(`${HISTORY}/restore`, { method: "POST", body: JSON.stringify({ batch, planFingerprint: plan.fingerprint }) }, deps);
  printData(result, wantsJson, [...planLines(plan), `Restored to just before ${plan.at}.`]);
}
