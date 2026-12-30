import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "restoring parts, a renamed file with late rows and a current file",
]);
