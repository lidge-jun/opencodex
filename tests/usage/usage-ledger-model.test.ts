/** Several programs, pieces of rows, waits and faults in any order: see tests/helpers/usage-ledger-model.ts. */
import { testLedgerModel } from "../helpers/usage-ledger-model";

testLedgerModel({ windows: process.platform === "win32", cases: 500, stride: 1999 });

