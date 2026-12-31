import { Suspense, type ReactNode } from "react";
import { useT } from "../../i18n/translation-context";
import { retryableLazy } from "../../lib/retryable-lazy";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { AccountLoginStatus } from "../provider-catalog/account-row-types";
import { GOOGLE_COLAB_PROVIDER_ID } from "./colab-api";
import { useColabSignInStatus, type ColabNotify } from "./use-colab-sign-in-status";

const GoogleColabCard = retryableLazy(() => import("./GoogleColabCard"));

interface ColabEntry {
  name: string;
  /** False with a proxy from before Google Colab. */
  available: boolean;
  status?: AccountLoginStatus;
  /** Present while an account is saved or the card is open. */
  workspace?: { item: WorkspaceItem; group: string; detail: ReactNode };
}

export function useColabEntry(
  apiBase: string,
  targetKey: string | undefined,
  selectedName: string | null,
  select: (name: string | null) => void,
  notify: ColabNotify,
): ColabEntry {
  const name = GOOGLE_COLAB_PROVIDER_ID;
  const open = selectedName === name;
  const onClose = () => select(null);
  const t = useT();
  const { data, unsupported, error, refreshing, refresh } = useColabSignInStatus(apiBase, targetKey);
  if (unsupported) return { name, available: false };
  const saved = data?.loggedIn === true || (data?.accounts?.length ?? 0) > 0;
  const needsReauth = saved && !data?.loggedIn;
  return {
    name, available: true,
    status: { loggedIn: saved, ...(data?.email ? { email: data.email } : {}), ...(needsReauth ? { needsReauth } : {}),
      ...(!data && error ? { error: t("colab.loadFailed") } : {}) },
    ...(saved || open ? {
      workspace: {
        group: t("colab.group"),
        item: {
          name, adapter: name, baseUrl: "",
          ...(saved ? { authMode: "oauth", activeNeedsReauth: needsReauth } : {}),
        },
        detail: !data ? (
          <div className="pws-detail">
            <button type="button" className="btn btn-ghost" onClick={onClose}>{t("pws.allProviders")}</button>
            {refreshing ? <p role="status">{t("common.loading")}</p> : (
              <div role="alert" className="colab-problem">
                <span>{t("colab.loadFailed")}</span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => refresh()}>{t("common.retry")}</button>
              </div>
            )}
          </div>
        ) : (
          <Suspense fallback={<p className="muted" role="status">{t("common.loading")}</p>}>
            <GoogleColabCard key={targetKey ?? apiBase} apiBase={apiBase} targetKey={targetKey} onClose={onClose} notify={notify} />
          </Suspense>
        ),
      },
    } : {}),
  };
}
