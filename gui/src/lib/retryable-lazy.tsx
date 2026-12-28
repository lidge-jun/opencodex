import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { loadChunk } from "./chunk-recovery";

const failedRouteResetters = new Set<() => void>();

/**
 * Resets every `retryableLazy` route whose previous dynamic `import()` rejected so the next
 * render (for example after clicking Reload in `ErrorBoundary` or re-entering the route)
 * executes `import(...)` fresh instead of re-throwing React's cached rejected promise.
 */
export function resetFailedLazyRoutes(): void {
  for (const reset of failedRouteResetters) {
    reset();
  }
}

/**
 * Wraps `React.lazy` so a transient chunk-load failure can recover on reload or route re-entry.
 *
 * A rejected load marks the handle failed without replacing it mid-unwind (preventing an
 * infinite render-retry loop before `ErrorBoundary` catches); `resetFailedLazyRoutes()` swaps
 * in a fresh `React.lazy` wrapper when `ErrorBoundary` reloads or unmounts.
 */
export function retryableLazy<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  let rejected = false;
  const createInner = (): LazyExoticComponent<ComponentType<P>> =>
    lazy(() =>
      loadChunk(loader, "page").catch((error: unknown) => {
        rejected = true;
        throw error;
      }),
    );

  const slot: { current: LazyExoticComponent<ComponentType<P>> } = { current: createInner() };
  failedRouteResetters.add(() => {
    if (!rejected) return;
    rejected = false;
    slot.current = createInner();
  });

  function RetryableLazyRoute(props: P) {
    const Target = slot.current;
    return <Target {...props} />;
  }

  return RetryableLazyRoute;
}
