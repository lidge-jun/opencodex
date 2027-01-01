import type { ExportModel } from "./contracts";
import { attachExportCandidates, proveExportSelector } from "./alias-selectors";
import { routedSlug } from "../../providers/slug-codec";
import type { OcxConfig } from "../../types";

/** Raw nested selectors for Pi, proven by the serving proxy. */
export function attachNestedSelectors(config: OcxConfig, input: readonly ExportModel[]): ExportModel[] {
  const candidateFor = (model: ExportModel) => {
    if (model.native || model.provider === "combo" || !model.provider || !model.id.includes("/")) return undefined;
    // Explicit aliases and other spellings are the operator's choice; only the encoded slug is replaced.
    if (model.namespaced !== routedSlug(model.provider, model.id)) return undefined;
    const candidate = `${model.provider}/${model.id}`;
    if (candidate === model.namespaced) return undefined;
    return proveExportSelector(config, model, candidate) ? candidate : undefined;
  };
  return attachExportCandidates(input, "nestedNamespaced", candidateFor);
}

/** Pi's spelling: the proven raw selector where the serving proxy attached one, else the canonical key. */
export function selectNestedSelectors(models: readonly ExportModel[]): ExportModel[] {
  return models.map(({ nestedNamespaced, ...model }) => nestedNamespaced === undefined
    ? model : { ...model, namespaced: nestedNamespaced });
}
