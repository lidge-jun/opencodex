import type { CSSProperties } from "react";
import { useT } from "../../i18n/shared";
import { formatProviderDisplayName, providerIconPaint, providerIconSrc } from "../../provider-icons";
import { cn } from "@/lib/utils";

/**
 * Self-contained 3-paint provider logo mark (`mask`, `plate`, `dark-plate`, `image`, plus
 * monogram fallback). Styled with inline properties and base CSS tokens so it works in
 * both modern and older surfaces without cross-feature imports from ProviderRail.
 */
export function ProviderMark({
  provider,
  size = 16,
  tiled = false,
  className,
}: {
  provider: string;
  size?: number;
  /** When true, paints an opaque raised tile behind mask/image marks (for stacked icon clusters). */
  tiled?: boolean;
  className?: string;
}) {
  const src = providerIconSrc(provider);
  const paint = providerIconPaint(src);
  const inner = Math.max(10, size - (tiled ? 8 : 4));
  const background = paint === "plate"
    ? "#f4f4f4"
    : paint === "dark-plate"
      ? "#1c1c1c"
      : tiled
        ? "var(--raised, #ffffff)"
        : "transparent";
  const boxStyle: CSSProperties = {
    display: "inline-grid",
    placeItems: "center",
    width: size,
    height: size,
    flexShrink: 0,
    overflow: "hidden",
    borderRadius: size >= 24 ? 6 : Math.max(3, Math.round(size * 0.25)),
    background,
    ...(tiled ? { border: "1px solid var(--border-soft, var(--border))" } : {}),
    color: "currentColor",
  };

  if (src && paint === "mask") {
    return (
      <span aria-hidden="true" className={className} style={boxStyle}>
        <span
          style={{
            display: "block",
            width: inner,
            height: inner,
            backgroundColor: "currentColor",
            maskImage: `url(${src})`,
            WebkitMaskImage: `url(${src})`,
            maskPosition: "center",
            WebkitMaskPosition: "center",
            maskRepeat: "no-repeat",
            WebkitMaskRepeat: "no-repeat",
            maskSize: "contain",
            WebkitMaskSize: "contain",
          }}
        />
      </span>
    );
  }

  if (src) {
    return (
      <span aria-hidden="true" className={className} style={boxStyle}>
        <img
          src={src}
          alt=""
          style={{ display: "block", width: inner, height: inner, objectFit: "contain" }}
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={className}
      style={{
        ...boxStyle,
        background: "var(--surface-2, var(--raised, transparent))",
        border: "1px solid var(--border, currentColor)",
        fontSize: Math.max(9, Math.round(size * 0.55)),
        fontWeight: 600,
        lineHeight: 1,
        textTransform: "uppercase",
      }}
    >
      {provider.trim().slice(0, 1) || "?"}
    </span>
  );
}

/**
 * Unified provider badge combining the canonical brand mark and formatted provider name.
 * Compatible with the dashboard's legacy and modern styling surfaces.
 */
export function ProviderBadge({
  provider,
  label,
  size = 16,
  showName = true,
  className,
  markClassName,
  nameClassName,
}: {
  provider: string;
  /** Optional explicit text label (defaults to `formatProviderDisplayName(provider, t)`). */
  label?: string;
  size?: number;
  showName?: boolean;
  className?: string;
  markClassName?: string;
  nameClassName?: string;
}) {
  const t = useT();
  const displayName = label ?? formatProviderDisplayName(provider, t);
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1.5", className)}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}
    >
      <ProviderMark provider={provider} size={size} className={markClassName} />
      {showName && (
        <span
          className={cn("truncate", nameClassName)}
          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        >
          {displayName}
        </span>
      )}
    </span>
  );
}
