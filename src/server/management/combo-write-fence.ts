import { randomUUID } from "node:crypto";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";

/**
 * Orders combo writes against the reload that verifies an unresolved one.
 *
 * `GET /api/combos` reports the current fence, and the dashboard sends it with each combo write. The
 * verifying reload, `POST /api/combos/verify?fence=replace`, replaces it before it reads the file. A write
 * that was sent earlier and arrives, or gets as far as its commit, only after that reload is refused, so it
 * cannot undo a newer choice.
 * A write without a fence, such as one from the CLI, is not checked. A restarted proxy has a new fence.
 */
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
