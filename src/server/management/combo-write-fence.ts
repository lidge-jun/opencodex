import { randomUUID } from "node:crypto";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

/** Orders combo writes against the reload that verifies an unresolved one. */
let fence: string = randomUUID();

export function comboWriteFence(): string {
  return fence;
}

export function replaceComboWriteFence(): void {
  fence = randomUUID();
}

/** Call this in the same synchronous turn as the write, because a request can wait inside its handler. */
export function comboWriteExpired(url: URL): boolean {
  const sent = url.searchParams.get("fence");
  return sent !== null && sent !== fence;
}

export function comboWriteExpiredResponse(ctx: Pick<ManagementContext, "req" | "config">): Response {
  return jsonResponse({ error: "combos were verified after this write was sent", code: "combo_write_expired" }, 409, ctx.req, ctx.config);
}
