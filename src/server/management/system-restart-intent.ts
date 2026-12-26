/**
 * Vetoes for an automatic restart handoff.
 *
 * A pending stop or an accepted shutdown holds the handoff. system-restart.ts re-exports the public seams.
 */


let explicitShutdownRequested = false;
const pendingShutdownIntents = new Set<object>();
const shutdownIntentWaiters = new Set<() => void>();

function shutdownIntentChanged(): void {
  const waiters = [...shutdownIntentWaiters];
  shutdownIntentWaiters.clear();
  for (const resolve of waiters) resolve();
}

function nextShutdownIntentChange(): Promise<void> {
  return new Promise(resolve => { shutdownIntentWaiters.add(resolve); });
}

export function noteExplicitShutdownRequested(): void {
  explicitShutdownRequested = true;
  shutdownIntentChanged();
}

/** Veto automatic handoff while a stop is pending; release only this caller's intent. */
export function acquireExplicitShutdownIntent(): () => void {
  const intent = {};
  pendingShutdownIntents.add(intent);
  return () => { if (pendingShutdownIntents.delete(intent)) shutdownIntentChanged(); };
}

/** True while some stop is pending and no permanent shutdown has been accepted. */
export function automaticHandoffIsHeld(): boolean {
  return pendingShutdownIntents.size > 0 && !explicitShutdownRequested;
}

/** True when a permanent shutdown or any pending stop should refuse automatic handoff. */
export function automaticHandoffBlocked(): boolean {
  return explicitShutdownRequested || pendingShutdownIntents.size > 0;
}

export function waitForAutomaticHandoffClear(): Promise<void> {
  return nextShutdownIntentChange();
}

export function notifyShutdownIntentWaiters(): void {
  shutdownIntentChanged();
}

export function resetExplicitShutdownIntents(): void {
  explicitShutdownRequested = false;
  pendingShutdownIntents.clear();
  shutdownIntentChanged();
}
