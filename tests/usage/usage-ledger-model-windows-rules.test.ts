import { describe } from "bun:test";
import { testLedgerModel } from "../helpers/usage-ledger-model";

// Windows itself has them in the other file.
describe.skipIf(process.platform === "win32")("with the rules of Windows", () => {
  testLedgerModel({ windows: true, cases: 500, stride: 9973 });
});

