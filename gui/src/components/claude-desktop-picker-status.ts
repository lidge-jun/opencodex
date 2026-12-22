export type DesktopPickerReason =
  | "active"
  | "restart_required"
  | "unsupported_platform"
  | "not_first_party"
  | "integration_off"
  | "disabled"
  | "proxy_unavailable"
  | "mode_not_committed"
  | "trust_pending"
  | "trust_declined"
  | "profile_failed"
  | "ca_unverified";

const DESKTOP_PICKER_REASONS: readonly DesktopPickerReason[] = [
  "active",
  "restart_required",
  "unsupported_platform",
  "not_first_party",
  "integration_off",
  "disabled",
  "proxy_unavailable",
  "mode_not_committed",
  "trust_pending",
  "trust_declined",
  "profile_failed",
  "ca_unverified",
];

export type DesktopPickerTrust = "trusted" | "untrusted" | "unsupported" | "unknown";
export type DesktopPickerProfile = "absent" | "applied" | "not_selected" | "unsafe";

export interface DesktopPickerStatus {
  desired: boolean;
  supported: boolean;
  trust: DesktopPickerTrust;
  profile: DesktopPickerProfile;
  listenerReady: boolean;
  effective: boolean;
  reason: DesktopPickerReason;
  models: number;
  snapshotAt: number | null;
  lastBootstrapAt: number | null;
  hint?: string;
  residual?: string[];
}

export function isDesktopPickerStatus(value: unknown): value is DesktopPickerStatus {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.desired === "boolean"
    && typeof v.supported === "boolean"
    && ["trusted", "untrusted", "unsupported", "unknown"].includes(v.trust as string)
    && ["absent", "applied", "not_selected", "unsafe"].includes(v.profile as string)
    && typeof v.listenerReady === "boolean"
    && typeof v.effective === "boolean"
    && DESKTOP_PICKER_REASONS.includes(v.reason as DesktopPickerReason)
    && typeof v.models === "number" && Number.isFinite(v.models) && v.models >= 0
    && (v.snapshotAt === null || typeof v.snapshotAt === "number")
    && (v.lastBootstrapAt === null || typeof v.lastBootstrapAt === "number")
    && (v.hint === undefined || typeof v.hint === "string")
    && (v.residual === undefined || (Array.isArray(v.residual) && v.residual.every(item => typeof item === "string")));
}
