export interface UpdatePlanTokenInput {
  currentVersion: string;
  targetVersion: string | null;
  installer: string;
  cliRoot: string;
  servingRoot: string | null;
  runtimeOwner: string;
  runtime: { pid: number; port: number; hostname: string; command: readonly string[] } | null;
}
export declare function createUpdatePlanToken(input: UpdatePlanTokenInput): string;
/** What the identity probe of the child prints. Everything is checked before it is used. */
export interface ObservedPlanIdentity {
  kind: string;
  cliRoot?: string;
  servingRoot?: string | null;
  permits?: boolean;
  planToken?: string;
  runtimeOwner?: string;
  runtime?: NonNullable<UpdatePlanTokenInput["runtime"]> | null;
}
export declare function planAfterOwnRestart<Expected extends { cliRoot: string; servingRoot: string | null; runtimePid: number | null; planToken: string }>(
  expected: Expected, admitted: ObservedPlanIdentity | undefined, observed: ObservedPlanIdentity | undefined,
  plan: { currentVersion: string; targetVersion: string; installer: string;
    startedPid: number | null | undefined; parentPid: (pid: number) => number | null },
): Expected | undefined;
