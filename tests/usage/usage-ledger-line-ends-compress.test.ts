/** What ledger files can end with, while compressing. See the helper. */
import { testLineEnds } from "../helpers/usage-ledger-line-ends";

testLineEnds("compressing", { windows: process.platform === "win32" });
