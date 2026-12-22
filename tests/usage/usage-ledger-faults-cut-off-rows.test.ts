/** Files that end in a cut-off row, stopped at every file operation. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "restoring a cut-off row while usage.jsonl is empty",
  "restoring a cut-off row while no usage.jsonl exists",
  "moving late rows while usage.jsonl ends in a cut-off row",
]);
