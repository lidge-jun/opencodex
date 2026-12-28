/** Compressing, stopped at every file operation. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "compressing a plain ledger",
  "compressing it and deleting the plain file",
]);
