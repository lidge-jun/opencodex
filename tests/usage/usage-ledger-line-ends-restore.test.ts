/** What ledger files can end with, while restoring. See the helper. */
import { testLineEnds } from "../helpers/usage-ledger-line-ends";

testLineEnds("restoring", { windows: process.platform === "win32" });
