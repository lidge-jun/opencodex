/** The same while more late rows come after the last rename. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "restoring parts, a renamed file with late rows and a current file, with rows after the last rename",
]);
