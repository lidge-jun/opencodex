export type UpdateJournalState = "absent" | "pending" | "committed";

let readUpdateJournalState: () => UpdateJournalState = () => "absent";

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
