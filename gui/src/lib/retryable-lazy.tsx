import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { loadChunk } from "./chunk-recovery";

const failedRouteResetters = new Set<() => void>();

export function resetFailedLazyRoutes(): void {
  for (const reset of failedRouteResetters) {
    reset();
  }
}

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
