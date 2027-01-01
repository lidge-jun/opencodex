import { useEffect, useRef, useState } from "react";
import { pushHash } from "../hash-routing";
import {
  isProvidersHash,
  PROVIDERS_HASH,
  readProviderDeepLinkFocus,
  readProviderDeepLinkTab,
  readProviderSettingsTarget,
  type ProviderDeepLinkFocus,
  type ProviderDeepLinkTab,
  type ProviderLinkFocus,
} from "../protocol-deep-links";

export function useProviderSettingsDeepLink(
  providerNames: readonly string[] | null,
  selected: string | null,
  select: (name: string | null) => void,
  onAccounts?: (name: string) => void,
): ProviderLinkFocus {
  // `seq` makes a repeated hash event for the same name a new request.
  const [request, setRequest] = useState(() => ({
    name: readProviderSettingsTarget(),
    tab: readProviderDeepLinkTab(),
    field: readProviderDeepLinkFocus(),
    seq: 0,
  }));
  const [applied, setApplied] = useState<{
    seq: number; provider: string | null; tab: ProviderDeepLinkTab; field: ProviderDeepLinkFocus | null;
  } | null>(null);
  const previousSelectedRef = useRef<string | null>(selected);
  const [shown, setShown] = useState(selected);
  if (shown !== selected) {
    setShown(selected);
    // A link is spent once its provider is left, so choosing that provider again starts fresh.
    if (applied && applied.provider === shown) setApplied({ ...applied, provider: null });
  }

  useEffect(() => {
    const sync = () => {
      const name = readProviderSettingsTarget();
      if (name === null && isProvidersHash()) select(null);
      setRequest(current => ({
        name,
        tab: readProviderDeepLinkTab(),
        field: readProviderDeepLinkFocus(),
        seq: current.seq + 1,
      }));
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, [select]);

  // A name that is not configured (yet) waits here until the provider list contains it.
  if (request.name && applied?.seq !== request.seq && providerNames?.includes(request.name)) {
    const openAccounts = request.tab === "accounts" ? onAccounts : undefined;
    setApplied({
      seq: request.seq,
      provider: request.name,
      tab: request.tab === "accounts" && !openAccounts ? "settings" : request.tab,
      field: openAccounts ? null : request.field,
    });
    if (openAccounts) openAccounts(request.name);
    else select(request.name);
  }

  useEffect(() => {
    const previous = previousSelectedRef.current;
    previousSelectedRef.current = selected;
    if (previous !== null && selected === null && readProviderSettingsTarget()) pushHash(PROVIDERS_HASH);
  }, [selected]);

  return applied?.provider && applied.tab !== "accounts"
    ? { token: applied.seq + 1, provider: applied.provider, tab: applied.tab, field: applied.field }
    : { token: 0, provider: null, tab: "settings", field: null };
}
