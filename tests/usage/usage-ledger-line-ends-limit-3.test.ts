/** What ledger files can end with, while compressing with a size limit. See the helper. */
import { testLineEnds } from "../helpers/usage-ledger-line-ends";

testLineEnds(process.platform === "win32", "compressing with a size limit", 3, 4);
