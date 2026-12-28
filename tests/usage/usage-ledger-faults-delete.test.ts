/** Deleting a compressed plain file, stopped at every file operation. See the helper for what is stopped, and how. */
import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "deleting a plain file that got late rows",
  "compressing it and deleting the plain file, with rows after the last rename",
]);
