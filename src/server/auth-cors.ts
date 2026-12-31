/**
 * Stable server auth/CORS import surface. Implementations are split by trust boundary and
 * provider-config responsibility while existing callers keep this module path.
 */
export * from "./auth-cors-origin";
export * from "./auth-cors-admission";
export * from "./auth-cors-provider-validation";
export * from "./auth-cors-provider-editor";

import { setCorsOriginInOriginModule } from "./auth-cors-origin";
import {
  configuredAdminAuthToken,
  isManagementAdmissionSecret,
  requireApiAuth,
  requireResponsesApiAuth,
} from "./auth-cors-admission";
import type { ApiAuthDisposition, ApiAuthMatrixRow, DataPlaneAdmissionSource } from "./auth-cors-admission";
import { isLoopbackOriginValue, isLoopbackRequestHost, isSameOriginAsRequest } from "./auth-cors-origin";
import type { LinkIngressPolicy } from "./auth-cors-origin";
import { copyIfDefined, PROVIDER_EDITOR_DENIED_FIELDS, REDACTED_PROVIDER_FIELDS } from "./auth-cors-provider-editor";
import type { ProviderEditorConfigParseResult } from "./auth-cors-provider-editor";

export {
  configuredAdminAuthToken,
  isManagementAdmissionSecret,
  requireApiAuth,
  requireResponsesApiAuth,
  isLoopbackOriginValue,
  isLoopbackRequestHost,
  isSameOriginAsRequest,
  copyIfDefined,
  PROVIDER_EDITOR_DENIED_FIELDS,
  REDACTED_PROVIDER_FIELDS,
};
export type { ApiAuthDisposition, ApiAuthMatrixRow, DataPlaneAdmissionSource, LinkIngressPolicy, ProviderEditorConfigParseResult };

export function setCorsOrigin(port: number): void {
  setCorsOriginInOriginModule(port);
}
