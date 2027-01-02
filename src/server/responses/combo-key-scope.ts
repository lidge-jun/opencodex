import type { OcxConfig } from "../../types";
import { intersectAdmissionModelScopes, resolveAdmissionModelScope } from "../admission-model-scope";
import type { HandleResponsesOptions } from "./core-options";

export function createComboKeyScope(config: OcxConfig, liveConfig: OcxConfig, options: Pick<HandleResponsesOptions, "admission" | "admissionScope">) {
  const admissionScope = options.admissionScope ?? resolveAdmissionModelScope(config, options.admission);
  const currentAdmissionScope = () => intersectAdmissionModelScopes(admissionScope, resolveAdmissionModelScope(liveConfig, options.admission));
  const admittedKeyId = options.admission?.kind === "configured" ? options.admission.keyId : undefined;
  const keyListed = (source: OcxConfig) => admittedKeyId !== undefined && (source.apiKeys ?? []).some(key => key.id === admittedKeyId);
  const keyListedAtAdmission = keyListed(config);
  return { admissionScope, currentAdmissionScope, keyRemoved: () => keyListedAtAdmission && !keyListed(liveConfig) };
}
