import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

/** The script of the aggregate `ci` job. ci.yml runs the file, and several tests execute parts of it. */
export const CI_AGGREGATE_STEP = "Assert every job this event requested succeeded";
export const CI_AGGREGATE_RUN = "bash scripts/ci/assert-requested-jobs.sh";
export const ciAggregateScript = (): string => readFileSync(repoPath("scripts", "ci", "assert-requested-jobs.sh"), "utf8");
