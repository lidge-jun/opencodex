import { testEveryOperation } from "../helpers/usage-ledger-faults";

testEveryOperation(process.platform === "win32", [
  "compressing a plain ledger",
  "compressing it and deleting the plain file",
]);
