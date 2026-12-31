import type { ManagementContext } from "./context";

/** Remembered sessions derive from the admin token, so casual-path consent guards give them admin-token parity. */
export function hasHumanDashboardSession(ctx: Pick<ManagementContext, "principal" | "guiSessionIssuance">): boolean {
  return ctx.principal === "gui-session" && ctx.guiSessionIssuance !== "remembered-admin";
}

/** Colab account details and setup require a user session or an exact local CLI grant. */
export function hasColabOperator(ctx: Pick<ManagementContext, "principal" | "guiSessionIssuance">): boolean {
  return hasHumanDashboardSession(ctx) || ctx.principal === "local-colab-operator";
}
