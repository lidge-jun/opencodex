import type { OcxConfig } from "../../types";
import type { CapturedAdmissionPolicy } from "../../types/admission-policy";
import { ADVISOR_INTERNAL_CAPABILITY_HEADER } from "../../lib/local-internal-call-capability";
import { resolveAdmissionModelScope } from "../admission-model-scope";
import {
  ADVISOR_ADMISSION_POLICY_HEADER,
  readAdvisorAdmissionPolicy,
  readInternalCallRegistration,
  SIDECAR_ADMISSION_POLICY_HEADER,
  SIDECAR_INTERNAL_CAPABILITY_HEADER,
} from "../advisor-admission-scope";
import type { DataPlaneAdmission } from "../auth-cors";
import { captureAdmissionPolicy } from "../capture-admission-policy";

export function captureChatListenerAdmissionPolicy(
  req: Request,
  config: OcxConfig,
  admission: DataPlaneAdmission,
): CapturedAdmissionPolicy {
  const callerPolicy = readAdvisorAdmissionPolicy(
    req.headers.get(ADVISOR_ADMISSION_POLICY_HEADER),
    req.headers.get(ADVISOR_INTERNAL_CAPABILITY_HEADER),
  ) ?? readInternalCallRegistration(
    req.headers.get(SIDECAR_ADMISSION_POLICY_HEADER),
    req.headers.get(SIDECAR_INTERNAL_CAPABILITY_HEADER),
  )?.policy;
  if (!callerPolicy) return captureAdmissionPolicy(config, admission);
  // An unscoped key resolves to undefined, which would select the budgeted default scope;
  // the empty scope is the unrestricted value captureAdmissionPolicy stores for it.
  const modelScope = resolveAdmissionModelScope(config, admission, { budgets: false }) ?? { providers: [], models: [] };
  return captureAdmissionPolicy(config, admission, modelScope);
}
