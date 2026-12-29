import { isIntegrationPreviewUnavailable } from "./integration-api";

export type PreviewRecovery = "catalog-unavailable";

export function previewRecoveryFor(error: unknown): PreviewRecovery | null {
  return isIntegrationPreviewUnavailable(error) ? "catalog-unavailable" : null;
}
