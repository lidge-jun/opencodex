import { BASE_AUTH, SUPPORTED_AUTH, UNSUPPORTED_REQUIRED } from "../link/relay-capabilities";

interface Entry {
  keyId: string;
  generation?: string;
  auth?: string[];
  refused: boolean;
}

/**
 * Take the previous observation out of circulation when a preflight starts. Only its
 * immediate successor may use it, and only after independently proving the same tunnel
 * generation. A failed preflight leaves no usable entry. Overlapping preflights start
 * conservatively at v2. Object identity also fences late completions after eviction.
 */
export function createLinkAuthNegotiation(supported: readonly string[] = SUPPORTED_AUTH) {
  const links = new Map<string, Entry>();
  return {
    refused(linkId: string, keyId: string): boolean {
      const entry = links.get(linkId);
      return entry?.keyId === keyId && entry.refused;
    },
    begin(linkId: string, keyId: string) {
      const previous = links.get(linkId);
      const current: Entry = { keyId, refused: previous?.keyId === keyId && previous.refused };
      links.delete(linkId);
      links.set(linkId, current);
      if (links.size > 256) links.delete(links.keys().next().value!);
      return (generation: string | undefined, caps: readonly string[] | null | typeof UNSUPPORTED_REQUIRED) => {
        if (links.get(linkId) !== current) return BASE_AUTH;
        current.refused = caps === UNSUPPORTED_REQUIRED;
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
