import type { CSSProperties, ReactNode } from "react";

function DataSurfaceSkeletonBlock({
  className,
  style,
}: {
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className={className ? `data-surface-skeleton__block ${className}` : "data-surface-skeleton__block"}
      style={style}
    />
  );
}

export function DataSurfaceSkeleton({
  label,
  rows = 3,
  className,
}: {
  label: string;
  rows?: number;
  className?: string;
}) {
  const count = Math.max(1, Math.floor(rows));
  return (
    <div
      className={className ? `data-surface-skeleton ${className}` : "data-surface-skeleton"}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-busy="true"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: count }, (_, index) => (
        <div className="data-surface-skeleton__row" key={index} aria-hidden="true">
          <DataSurfaceSkeletonBlock />
        </div>
      ))}
    </div>
  );
}

export function DataSurfaceStatus({
  children,
  busy = true,
  live = true,
  className,
}: {
  children: ReactNode;
  busy?: boolean;
  live?: boolean;
  className?: string;
}) {
  return (
    <div
      className={className ? `data-surface-status ${className}` : "data-surface-status"}
      role={live ? "status" : undefined}
      aria-live={live ? "polite" : undefined}
      aria-atomic={live ? "true" : undefined}
      aria-busy={busy || undefined}
    >
      {busy && <span className="spin" aria-hidden="true" />}
      <span>{children}</span>
    </div>
  );
}
