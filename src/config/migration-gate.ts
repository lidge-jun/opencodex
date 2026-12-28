/**
 * Whether one-time config migrations may be persisted.
 *
 * A migration rewrites the file for the build that runs it, so an update that may still be rolled
 * back must not persist one. The update journal registers its reader here. Until it exists, or when
 * a home has no journal, the state is `absent` and migrations run as they always have.
 */
export type UpdateJournalState = "absent" | "pending" | "committed";

let readUpdateJournalState: () => UpdateJournalState = () => "absent";

/** Register the journal's state reader. Returns a function that restores the previous reader. */
export function registerUpdateJournalStateReader(reader: () => UpdateJournalState): () => void {
  const previous = readUpdateJournalState;
  readUpdateJournalState = reader;
  return () => { readUpdateJournalState = previous; };
}

/** A journal that cannot be read may belong to an unfinished update, so it holds migrations back. */
export function oneTimeConfigMigrationsAllowed(): boolean {
  try { return readUpdateJournalState() !== "pending"; }
  catch { return false; }
}
