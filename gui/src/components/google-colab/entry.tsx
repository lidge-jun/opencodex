/**
 * The part of Google Colab that the Providers page always has: whether this proxy knows the sign-in,
 * its row in the list and in "Add provider", and the card itself, which loads when it is opened.
 *
 * Colab brings no models, so it has no provider row and `GET /api/oauth/providers` leaves it out.
 */
import { Suspense, type ReactNode } from "react";
import { useT } from "../../i18n/shared";
import { retryableLazy } from "../../lib/retryable-lazy";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import type { AccountLoginStatus } from "../provider-catalog/account-row-types";
import { GOOGLE_COLAB_PROVIDER_ID } from "./colab-api";
import { useColabSignInStatus, type ColabNotify } from "./use-colab-sign-in-status";

const GoogleColabCard = retryableLazy(() => import("./GoogleColabCard"));

export interface ColabEntry {
  /** False with a proxy from before Google Colab. */
  available: boolean;
  status?: AccountLoginStatus;
  /** Present while an account is saved or the card is open. */
  workspace?: { item: WorkspaceItem; group: string; detail: ReactNode };
}

export function useColabEntry({ apiBase, targetKey, open, onClose, notify }: {
  apiBase: string;
  targetKey?: string;
  open: boolean;
  onClose: () => void;
  notify: ColabNotify;
}): ColabEntry {
  const t = useT();
  const { data, unsupported, error, refreshing, refresh } = useColabSignInStatus(apiBase, targetKey);
  if (unsupported) return { available: false };
  const saved = data?.loggedIn === true || (data?.accounts?.length ?? 0) > 0;
  const needsReauth = saved && !data?.loggedIn;
  return {
    available: true,
    status: { loggedIn: saved, ...(data?.email ? { email: data.email } : {}), ...(needsReauth ? { needsReauth } : {}),
      ...(!data && error ? { error: t("colab.loadFailed") } : {}) },
    ...(saved || open ? {
      workspace: {
        group: t("colab.group"),
        item: {
          name: GOOGLE_COLAB_PROVIDER_ID, adapter: GOOGLE_COLAB_PROVIDER_ID, baseUrl: "",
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
