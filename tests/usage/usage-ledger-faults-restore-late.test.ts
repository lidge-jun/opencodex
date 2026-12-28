/** Restoring while an old file has late rows, stopped at every file operation. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "restoring parts, a renamed file with late rows and a current file",
]);
