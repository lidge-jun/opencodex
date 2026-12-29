import type { ActivationRecord } from "./activation-journal.mjs";
import type { ProbationPresence, ProbationSample } from "./boot-probation-probe.mjs";

export interface NewVersionCheck { result: "healthy" | "unhealthy" | "unjudgeable" | "not_judged"; reasons: string[] }
export declare function checkNewVersion(options: {
  home: string;
  record: ActivationRecord;
  presence?: (home: string) => ProbationPresence;
  sample?: (home: string, presence: ProbationPresence) => Promise<ProbationSample>;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}): Promise<NewVersionCheck>;
export declare function awaitVerdict(options: {
  home: string;
  packageDir: string;
  attempt: string;
  /** In wall clock milliseconds. */
  deadline: number;
  wall?: () => number;
  delay?: (ms: number) => Promise<void>;
  look?: (options: { home: string; record: ActivationRecord }) => Promise<NewVersionCheck>;
}): Promise<"confirmed" | "failed" | "not_judged" | "unverified">;
