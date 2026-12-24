/**
 * The part of Google Colab that the Providers page always has: whether this proxy knows the sign-in,
 * its row in the list and in "Add provider", and the card itself, which loads when it is opened.
 *
 * Colab brings no models, so it has no provider row and `GET /api/oauth/providers` leaves it out.
 */
import { Suspense, type ReactNode } from "react";
import { useKeyedClientResource } from "../../client-resource";
import { useT } from "../../i18n/shared";
import { retryableLazy } from "../../lib/retryable-lazy";
import type { WorkspaceItem } from "../../provider-workspace/catalog";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import type { AccountLoginStatus } from "../provider-catalog/account-row-types";
import { GOOGLE_COLAB_PROVIDER_ID, readColab, type ColabSignInStatus } from "./colab-api";

const GoogleColabCard = retryableLazy(() => import("./GoogleColabCard"));

export type ColabNotify = (message: string, ok?: boolean) => void;

export interface ColabEntry {
  /** False with a proxy from before Google Colab. */
  available: boolean;
  status?: AccountLoginStatus;
  /** Present while an account is saved or the card is open. */
  workspace?: { item: WorkspaceItem; group: string; detail: ReactNode };
}

export function useColabSignInStatus(apiBase: string, targetKey?: string) {
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const key = `google-colab-sign-in:${targetKey ?? apiBase}`;
  const load = (signal: AbortSignal) => readColab<ColabSignInStatus>(capture, `/api/oauth/status?provider=${GOOGLE_COLAB_PROVIDER_ID}`, signal);
  const resource = useKeyedClientResource(key, [capture], load);
  const pending = resource.data?.status === "pending";
  // A second subscriber of the same key: it polls only while a browser sign-in runs.
  useKeyedClientResource(key, [capture], load, { enabled: pending, pollMs: 2_000, pauseWhenHidden: false });
  return { ...resource, key, capture };
}

export function useColabEntry({ apiBase, targetKey, open, onClose, notify }: {
  apiBase: string;
  targetKey?: string;
  open: boolean;
  onClose: () => void;
  notify: ColabNotify;
}): ColabEntry {
  const t = useT();
  const { data } = useColabSignInStatus(apiBase, targetKey);
  const available = typeof data?.loggedIn === "boolean";
  const saved = available && (data.loggedIn || (data.accounts?.length ?? 0) > 0);
  if (!available) return { available };
  const needsReauth = saved && !data.loggedIn;
  return {
    available,
    status: { loggedIn: saved, ...(data.email ? { email: data.email } : {}), ...(needsReauth ? { needsReauth } : {}) },
    ...(saved || open ? {
      workspace: {
        group: t("colab.group"),
        item: {
          name: GOOGLE_COLAB_PROVIDER_ID, adapter: GOOGLE_COLAB_PROVIDER_ID, baseUrl: "",
          ...(saved ? { authMode: "oauth", activeNeedsReauth: needsReauth } : {}),
        },
        detail: (
          <Suspense fallback={<p className="muted" role="status">{t("common.loading")}</p>}>
            <GoogleColabCard key={targetKey ?? apiBase} apiBase={apiBase} targetKey={targetKey} onClose={onClose} notify={notify} />
          </Suspense>
        ),
      },
    } : {}),
  };
}
