/** What the family commands share on the command line. */
import { resolve } from "node:path";
import { FamilyError } from "./lock";

export const repositoryRoot = (): string => resolve(import.meta.dir, "../..");

/** Prints an expected failure as one message. 2 means that the arguments were wrong. */
export async function runMain(usage: string, main: () => Promise<void>): Promise<void> {
  try { await main(); }
  catch (error) {
    const badArguments = error instanceof TypeError && String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
    if (!(error instanceof FamilyError) && !badArguments) throw error;
    console.error((error as Error).message);
    if (badArguments) console.error("usage: bun run " + usage);
    process.exitCode = badArguments ? 2 : 1;
  }
}
