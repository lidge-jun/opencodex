import { bootstrapApiSession, configureApiTargets, hasApiSession } from '../api';
import { apiBaseForPlane, discoverApiTargets, type ApiTargets } from '../api-targets';

export interface TrayTargetDeps {
  discover(initialBase: string, signal: AbortSignal): Promise<ApiTargets>;
  configure(targets: ApiTargets): void;
  hasSharedSession(): boolean;
  bootstrapShared(signal: AbortSignal): Promise<boolean>;
}

const DEFAULT_DEPS: TrayTargetDeps = {
  discover: discoverApiTargets,
  configure: configureApiTargets,
  hasSharedSession: () => hasApiSession('shared'),
  bootstrapShared: signal => bootstrapApiSession('shared', signal),
};

const cancelled = () => new DOMException('Tray target resolution cancelled', 'AbortError');

/** Resolves the base URL every tray request is sent to; rejects when discovery fails or is cancelled. */
export async function resolveTrayApiBase(
  signal: AbortSignal,
  initialBase: string = import.meta.env?.VITE_API_BASE || '',
  deps: TrayTargetDeps = DEFAULT_DEPS,
): Promise<string> {
  if (signal.aborted) throw cancelled();
  const targets = await deps.discover(initialBase, signal);
  if (signal.aborted) throw cancelled();
  deps.configure(targets);
  // A failed bootstrap is not fatal, exactly as in App: requests then meet the auth fetch's 401
  // recovery, and the popup reports what it cannot load.
  if (targets.connected && !deps.hasSharedSession()) await deps.bootstrapShared(signal);
  if (signal.aborted) throw cancelled();
  return apiBaseForPlane('shared', targets);
}
