/** What ledger files can end with, while compressing with a size limit. See the helper. */
import { testLineEnds } from "../helpers/usage-ledger-line-ends";

testLineEnds("compressing with a size limit", { part: 2, parts: 4 });
