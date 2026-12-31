import type { RouteSubjectV1 } from "../events/types";
import type { LabDestinationV1, LabRouteContext } from "../live/types";

interface SyntheticPatchOperationV1 {
  op: "replace";
  path: string;
  contentUtf8: string;
}

interface SyntheticPatchV1 {
  schemaVersion: 1;
  operations: SyntheticPatchOperationV1[];
}

/** Authoritative route execution input for trusted fabric patch producers. */
interface FabricPatchExecutorInput {
  routeContext: LabRouteContext;
  destination: LabDestinationV1;
  routeSubject: RouteSubjectV1;
  scratchRoot: string;
  reportActivity: () => void;
  signal: AbortSignal;
}

/** Opaque host-issued capability for exact-route fabric patch production. */
export interface TrustedFabricPatchExecutor {
  execute(input: FabricPatchExecutorInput): Promise<SyntheticPatchV1>;
  readonly executorModulePath: string;
}
