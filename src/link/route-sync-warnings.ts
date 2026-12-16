/**
 * Which route outcomes fail a connected sync and which are optional-client warnings.
 *
 * A Child's sync exists to apply the Home catalog and the Home's Codex settings. A route warning on
 * another client (Aside, Claude Desktop, ...) is reported, never turned into a failed sync. The
 * pinned sync tells the Home about such warnings with one exact stderr line; an older Home ignores
 * it (it reads only its selection markers) and an older Child never prints it.
 *
 * Pure: type-only imports, so src/link/sync-fanout-classify.ts can use the constants.
 */
import type { RouteClientId, RouteClientOutcome } from "./route-intent";

/** Clients whose route failure still fails the sync. */
export const CORE_ROUTE_CLIENTS: readonly RouteClientId[] = ["codex"];
/** Printed alone on stderr by a pinned sync whose only route problems are optional clients. */
export const OPTIONAL_CLIENT_WARNINGS_MARKER = "ocx-fanout:optional-client-warnings";
/** The synced row's reason on the Home (ocx.sync.fanout/1 and ocx.link.child-job/1). */
export const OPTIONAL_CLIENT_WARNINGS_REASON = "optional-client-warnings";
/** Under the job document's 256-character limit; never names the alias. */
export const OPTIONAL_CLIENT_WARNINGS_HINT = "The catalog and Codex settings synced, but optional clients on this Child reported route warnings; check them with ocx route to status.";

type Row = Pick<RouteClientOutcome, "client" | "outcome" | "message">;

/** Rows needing attention, split into core failures and optional-client warnings. */
export function splitRouteSyncOutcomes<T extends Row>(rows: readonly T[]): { core: T[]; optional: T[] } {
  const attention = rows.filter(row => row.outcome !== "current" && row.outcome !== "not_installed");
  return {
    core: attention.filter(row => CORE_ROUTE_CLIENTS.includes(row.client)),
    optional: attention.filter(row => !CORE_ROUTE_CLIENTS.includes(row.client)),
  };
}

