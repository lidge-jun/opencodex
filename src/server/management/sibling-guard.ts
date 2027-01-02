import { siblingOfLivePort } from "../../codex/sibling-start";
import { CODEX_RESTART_PATH } from "../../lib/codex-restart-contract";

/** Management mutations a sibling instance refuses (`src/codex/sibling-start.ts`). */
export const SIBLING_REFUSED_MANAGEMENT_PATHS: readonly { readonly path: string; readonly children: boolean }[] = [
  { path: "/api/sync", children: false },
  { path: "/api/client-integrations", children: true },
  { path: "/api/hub", children: true },
  { path: "/api/native-integrations", children: true },
  { path: "/api/gateway-clients", children: true },
  { path: "/api/claude-desktop", children: true },
  { path: "/api/codex/desktop-compatibility", children: true },
  { path: "/api/claude-code", children: true },
  { path: "/api/grok/apply", children: false },
  { path: "/api/grok/selection", children: false },
  { path: "/api/codex-prompt", children: true },
  { path: "/api/codex-agent-roles", children: true },
  { path: CODEX_RESTART_PATH, children: false },
  { path: "/api/link/join", children: false },
  { path: "/api/native-main-profiles", children: true },
  { path: "/api/codex-auth/main", children: true },
  { path: "/api/startup-action", children: false },
  { path: "/api/windows-tray", children: false },
  { path: "/api/update/run", children: false },
  { path: "/api/v2", children: false },
  { path: "/api/codex-auth/features", children: true },
  { path: "/api/storage/codex-logs", children: true },
  // Archived-session cleanup, its policy run and trash restore rewrite the shared CODEX_HOME.
  { path: "/api/storage/cleanup", children: false },
  { path: "/api/storage/cleanup-policy/run", children: false },
  { path: "/api/storage/trash/restore", children: false },
];

const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/** True when this process is a sibling and the request would mutate shared client state. */
export function siblingRefusesManagementRequest(method: string, pathname: string): boolean {
  if (siblingOfLivePort() === null || READ_METHODS.has(method.toUpperCase())) return false;
  return SIBLING_REFUSED_MANAGEMENT_PATHS.some(entry =>
    pathname === entry.path || (entry.children && pathname.startsWith(`${entry.path}/`)));
}
