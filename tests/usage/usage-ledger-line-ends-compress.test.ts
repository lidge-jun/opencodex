/** What ledger files can end with, while compressing. See the helper. */
import { testLineEnds } from "../helpers/usage-ledger-line-ends";

testLineEnds(process.platform === "win32", "compressing");
