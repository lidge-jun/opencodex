import { setPassiveRouteLinker } from "../server/passive-route-linker";
import { resolveProductionRouteSubject } from "../routing/compatibility/subject";

/** Install the Lab linker. Returns a detach function. */
export function registerLabPassiveRouteLinker(configDir?: string): () => void {
  return setPassiveRouteLinker((config, providerName, modelId, routed, inboundWire, effectiveAdapter) => {
    const subject = resolveProductionRouteSubject(
      config,
      providerName,
      modelId,
      routed,
      inboundWire,
      configDir,
      effectiveAdapter,
    );
    return subject ? subject.subjectId : null;
  });
}
