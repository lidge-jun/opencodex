import { useEffect, useRef, useState } from "react";
import { replaceHash } from "../hash-routing";
import {
  PROVIDERS_HASH,
  readProviderDeepLinkFocus,
  readProviderDeepLinkTab,
  readProviderSettingsTarget,
  type ProviderDeepLinkFocus,
  type ProviderDeepLinkTab,
} from "../protocol-deep-links";

interface ProviderSettingsFocus {
  /** Increases each time a deep link asks for `provider`'s settings. */
  token: number;
  provider: string | null;
  /** The Settings field the link asks to focus, if any. */
  field: ProviderDeepLinkFocus | null;
}

export function useProviderSettingsDeepLink(
  providerNames: readonly string[] | null,
  selected: string | null,
  select: (name: string) => void,
  onAccounts?: (name: string) => void,
): ProviderSettingsFocus {
  // `seq` makes a repeated hash event for the same name a new request.
  const [request, setRequest] = useState(() => ({
    name: readProviderSettingsTarget(),
    tab: readProviderDeepLinkTab(),
    field: readProviderDeepLinkFocus(),
    seq: 0,
  }));
  const [applied, setApplied] = useState<{
    seq: number; provider: string; tab: ProviderDeepLinkTab; field: ProviderDeepLinkFocus | null;
  } | null>(null);
  const previousSelectedRef = useRef<string | null>(selected);

  useEffect(() => {
    const sync = () => setRequest(current => ({
      name: readProviderSettingsTarget(),
      tab: readProviderDeepLinkTab(),
      field: readProviderDeepLinkFocus(),
      seq: current.seq + 1,
    }));
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  // A name that is not configured (yet) waits here until the provider list contains it.
  if (request.name && applied?.seq !== request.seq && providerNames?.includes(request.name)) {
    const openAccounts = request.tab === "accounts" ? onAccounts : undefined;
    setApplied({
      seq: request.seq,
      provider: request.name,
      tab: openAccounts ? "accounts" : "settings",
      field: openAccounts ? null : request.field,
    });
    if (openAccounts) openAccounts(request.name);
    else select(request.name);
  }

  useEffect(() => {
    const previous = previousSelectedRef.current;
    previousSelectedRef.current = selected;
    // Only a selection change can move away; a new request alone must not drop its own hash.
    if (previous === selected) return;
    const linked = readProviderSettingsTarget();
    if (!linked || applied?.seq !== request.seq || request.name !== linked) return;
    const movedAway = selected !== null ? selected !== linked : previous === linked;
    if (movedAway) replaceHash(PROVIDERS_HASH);
  }, [applied, request, selected]);

  return applied?.tab === "settings"
    ? { token: applied.seq + 1, provider: applied.provider, field: applied.field }
    : { token: 0, provider: null, field: null };
}
