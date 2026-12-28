import { BASE_AUTH, SUPPORTED_AUTH, UNSUPPORTED_REQUIRED } from "../link/relay-capabilities";

interface Entry {
  keyId: string;
  generation?: string;
  auth?: string[];
}

/**
 * Take the previous observation out of circulation when a preflight starts. Only its
 * immediate successor may use it, and only after independently proving the same tunnel
 * generation. A failed preflight leaves no usable entry. Overlapping preflights start
 * conservatively at v2. Object identity also fences late completions after eviction.
 */
export function createLinkAuthNegotiation(supported: readonly string[] = SUPPORTED_AUTH) {
  const links = new Map<string, Entry>();
  // An attempt can retire upgrade eligibility immediately. Only an authenticated
  // answer may change refusal status, ordered by preflight start for each pair.
  const answers = new Map<string, { sequence: number; refused: boolean }>();
  const identity = (linkId: string, keyId: string) => JSON.stringify([linkId, keyId]);
  let sequence = 0;
  return {
    refused(linkId: string, keyId: string): boolean {
      return answers.get(identity(linkId, keyId))?.refused === true;
    },
    begin(linkId: string, keyId: string) {
      const previous = links.get(linkId);
      const current: Entry = { keyId };
      const started = ++sequence;
      const pair = identity(linkId, keyId);
      links.delete(linkId);
      links.set(linkId, current);
      if (links.size > 256) links.delete(links.keys().next().value!);
      return (generation: string | undefined, caps: readonly string[] | null | typeof UNSUPPORTED_REQUIRED) => {
        if (caps !== null && started > (answers.get(pair)?.sequence ?? 0)) {
          answers.delete(pair);
          answers.set(pair, { sequence: started, refused: caps === UNSUPPORTED_REQUIRED });
          if (answers.size > 256) answers.delete(answers.keys().next().value!);
        }
        if (links.get(linkId) !== current) return BASE_AUTH;
        if (!generation || !caps || caps === UNSUPPORTED_REQUIRED) return BASE_AUTH;
        current.generation = generation;
        current.auth = supported.filter(id => caps.includes(id));
        if (previous?.keyId !== keyId || previous.generation !== generation) return BASE_AUTH;
        // Preference order is local. The v2 challenge itself is invariant.
        return current.auth.find(id => previous.auth?.includes(id)) ?? BASE_AUTH;
      };
    },
  };
}

export const linkAuthNegotiation = createLinkAuthNegotiation();
