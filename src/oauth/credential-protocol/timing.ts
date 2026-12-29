/** Time limits of OCP1. A leaf, so that the Codex quota recovery can derive its own limits from them. */

/** The whole token request, retries after an explicit 429 included. */
export const CREDENTIAL_SEND_TIMEOUT_MS = 45_000;
/** How long a caller waits for its new credential to be stored. The save itself continues. */
export const CREDENTIAL_SAVE_WAIT_MS = 30_000;

export interface CredentialWaits {
  saveWaitMs: number;
  /** How long one request waits for a shared refresh. Longer than the send and the save together. */
  callerWaitMs: number;
}

const DEFAULT_WAITS: CredentialWaits = {
  saveWaitMs: CREDENTIAL_SAVE_WAIT_MS,
  callerWaitMs: CREDENTIAL_SEND_TIMEOUT_MS + CREDENTIAL_SAVE_WAIT_MS + 5_000,
};
let waits = DEFAULT_WAITS;

export function credentialWaits(): CredentialWaits {
  return waits;
}

export function setCredentialWaitsForTests(override: Partial<CredentialWaits> | null): void {
  waits = override ? { ...DEFAULT_WAITS, ...override } : DEFAULT_WAITS;
}

/** Whether the work ended in time. It goes on either way. */
export function finishedWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer));
}
