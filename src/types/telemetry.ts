export type OcxTelemetryDecision = "accepted" | "declined";

/** Anonymous product telemetry consent state. */
export interface OcxTelemetryConfig {
  decision?: OcxTelemetryDecision;
  decidedAt?: string;
  noticeShownAt?: string;
}
