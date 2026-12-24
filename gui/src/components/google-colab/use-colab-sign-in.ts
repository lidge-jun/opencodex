/**
 * The browser sign-in, over the shared `/api/oauth/*` routes. Its state is the proxy's own, so a
 * sign-in goes on when the user leaves the page and shows up again when they return. The proxy ends
 * one that nobody finishes.
 */
import { useEffect, useRef, useState } from "react";
import { invalidateClientResource, setClientResourceData } from "../../client-resource";
import { useT } from "../../i18n/shared";
import { parseBrowserLaunch, type BrowserLaunch } from "../../oauth-browser-launch";
import { afterOAuthCancellation, cancelOAuthLogin } from "../../oauth-cancellation-barrier";
import { openBrowserRequestField } from "../../oauth-open-browser-pref";
import type { LoginHintData, LoginHintPaste } from "../login-url-block";
import { colabRequest, GOOGLE_COLAB_PROVIDER_ID, problemText, type ColabAccount, type ColabSignInStatus } from "./colab-api";
import { useColabSignInStatus, type ColabNotify } from "./use-colab-sign-in-status";

const NAME = "Google Colab";

export interface ColabSignIn {
  /** Undefined until the proxy answered. */
  waiting: boolean | undefined;
  starting: boolean;
  hint: LoginHintData | null;
  paste: LoginHintPaste;
  /** With an account: sign in to that saved one again. Without: the first one or one more. */
  start: (accountId?: string) => Promise<void>;
  cancel: () => Promise<void>;
}

export function useColabSignIn({ apiBase, targetKey, notify, onSettled }: {
  apiBase: string;
  targetKey?: string;
  notify: ColabNotify;
  onSettled: () => void;
}): ColabSignIn {
  const t = useT();
  const { data, key, capture } = useColabSignInStatus(apiBase, targetKey);
  const [starting, setStarting] = useState(false);
  const [launch, setLaunch] = useState<BrowserLaunch>();
  const [code, setCode] = useState("");
  const [codeState, setCodeState] = useState({ busy: false, message: "", ok: true });
  const waiting = data ? data.status === "pending" : undefined;
  const signInGeneration = useRef(0);

  const finished = (before: ReadonlySet<string>, result: ColabSignInStatus) => {
    signInGeneration.current++;
    setLaunch(undefined);
    setCode("");
    setCodeState({ busy: false, message: "", ok: true });
    onSettled();
    if (result.status === "complete") {
      const added = result.accounts?.find(account => !before.has(account.id));
      if (before.size > 0 && !added) notify(t("colab.signIn.renewed"));
      else if (added && !added.active) notify(t("colab.signIn.added", { email: added.alias ?? added.email ?? NAME }));
      else notify(t("colab.signIn.done"));
    } else if (result.status === "error") {
      // The user knows about their own cancel. The same code without that text means that the time ran out.
      if (/cancel/i.test(result.error ?? "")) return;
      notify(result.errorCode === "no_pending_login" ? t("prov.loginTimeout", { provider: NAME }) : t("prov.loginError", { provider: NAME, error: result.error ?? "" }), false);
    } else notify(t("colab.signIn.interrupted"), false);
  };
  const finishedRef = useRef(finished);
  useEffect(() => { finishedRef.current = finished; });

  // The accounts saved while the sign-in ran tell whether it brought another one.
  const running = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!data) return;
    if (data.status === "pending") {
      running.current = new Set((data.accounts ?? []).map((account: ColabAccount) => account.id));
      return;
    }
    const before = running.current;
    running.current = null;
    if (before) finishedRef.current(before, data);
  }, [data]);

  const start = async (accountId?: string) => {
    if (starting || waiting) return;
    signInGeneration.current++;
    setStarting(true);
    const saved = (data?.accounts?.length ?? 0) > 0;
    const answer = await afterOAuthCancellation(capture, GOOGLE_COLAB_PROVIDER_ID, () =>
      colabRequest<{ url?: string; instructions?: string; browserLaunch?: unknown }>(capture, "/api/oauth/login", "POST", {
        provider: GOOGLE_COLAB_PROVIDER_ID,
        ...openBrowserRequestField(),
        ...(saved ? { addAccount: true } : {}),
        ...(accountId ? { accountId, reauth: true } : {}),
      }));
    setStarting(false);
    if (!answer.ok) {
      notify(problemText(t, answer), false);
      invalidateClientResource(key);
      return;
    }
    const { url, instructions, browserLaunch } = answer.data;
    setLaunch(parseBrowserLaunch(browserLaunch));
    setClientResourceData<ColabSignInStatus>(key, {
      loggedIn: data?.loggedIn ?? false, ...data, error: undefined, status: "pending", hint: { url, instructions },
    });
  };

  const cancel = async () => {
    await cancelOAuthLogin(capture, GOOGLE_COLAB_PROVIDER_ID);
    invalidateClientResource(key);
  };

  const submitCode = async () => {
    const input = code.trim();
    if (!waiting || !input || codeState.busy) return;
    const generation = signInGeneration.current;
    setCodeState({ busy: true, message: "", ok: true });
    const answer = await colabRequest(capture, "/api/oauth/login/code", "POST", { provider: GOOGLE_COLAB_PROVIDER_ID, input });
    if (generation !== signInGeneration.current) return;
    if (answer.ok) setCode("");
    setCodeState({
      busy: false, ok: answer.ok,
      message: answer.ok ? t("prov.pasteOk") : t("prov.pasteFail", { error: problemText(t, answer) }),
    });
  };

  return {
    waiting,
    starting,
    hint: waiting ? { url: data?.hint?.url, instructions: data?.hint?.instructions, browserLaunch: launch } : null,
    paste: { value: code, ...codeState, onChange: setCode, onSubmit: () => { void submitCode(); } },
    start,
    cancel,
  };
}
