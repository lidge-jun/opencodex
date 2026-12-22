/** Restoring, stopped at every file operation. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "restoring parts and a current file",
  "restoring while no usage.jsonl exists",
  "restoring while no usage.jsonl exists, with rows after the last rename",
]);
