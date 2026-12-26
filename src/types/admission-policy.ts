import type { AdmissionModelScope } from "../server/admission-model-scope";
import type { DataPlaneAdmission } from "../server/auth-cors";
import type { OcxFallbackConfig } from "./fallback";

/** Credential-free, immutable decision inputs captured for an internal child. */
export interface CapturedAdmissionPolicy {
  readonly modelScope: AdmissionModelScope;
  readonly allowMeteredComboTargets: boolean;
  readonly meteredRequiresComboOptIn: boolean;
  readonly fallbackPolicies: readonly {
    readonly config: { readonly fallback?: OcxFallbackConfig };
    readonly deviceIds: readonly string[];
  }[];
  /**
   * The admission of the request that caused the internal child, as its usage rows record it.
   * The child's consumption is logged, and counted against a configured key's budgets, under
   * this instead of the listener or self-fetch credential that admitted the child. A key id,
   * never a secret.
   */
  readonly usageAttribution?: {
    readonly admissionKind: DataPlaneAdmission["kind"];
    readonly apiKeyId?: string;
  };
}
