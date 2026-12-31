/**
 * Google Colab on the Providers page: sign-in, accounts, plan, runtimes, agents and coding clients.
 * `GET /api/colab` drives it; that read asks Google, so it is repeated only while the card is open.
 */
import { useEffect, useRef, useState } from "react";
import { invalidateClientResource, setClientResourceData, useKeyedClientResource } from "../../client-resource";
import { useT } from "../../i18n/translation-context";
import { IconAlert, IconChevron, IconExternal, IconRefresh } from "../../icons";
import { formatProviderDisplayName } from "../../provider-icons";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import { ProviderIcon } from "../provider-workspace/ProviderRail";
import { ColabAdvanced, ColabAgentSwitch, ColabClients } from "./ColabAgents";
import { ColabAccounts, ColabSetup } from "./ColabSignIn";
import { ColabPlan, ColabRuntimes } from "./ColabUsage";
import { colabRequest, GOOGLE_COLAB_PROVIDER_ID, problemText, readColab, type ColabAccount, type ColabStatus } from "./colab-api";
import type { ColabNotify } from "./use-colab-sign-in-status";
import { useColabSignIn } from "./use-colab-sign-in";
import "./google-colab.css";

const ACCOUNTS_PATH = `/api/oauth/accounts?provider=${GOOGLE_COLAB_PROVIDER_ID}`;

function isActive(status: ColabStatus | undefined): boolean {
  return status !== undefined && (status.jobs.some(job => job.status === "in_progress")
    || [...status.runtimes, ...status.savedAccountRuntimes ?? []].some(runtime => runtime.state === "starting" || runtime.state === "stopping"));
}

export default function GoogleColabCard({ apiBase, targetKey, onClose, notify }: {
  apiBase: string;
  targetKey?: string;
  onClose: () => void;
  notify: ColabNotify;
}) {
  const t = useT();
  const capture = useRenderTargetCapture(apiBase, targetKey);
  const target = targetKey ?? apiBase;
  const statusKey = `google-colab:${target}`;
  const accountsKey = `google-colab-accounts:${target}`;
  const loadStatus = (signal: AbortSignal) => readColab<ColabStatus>(capture, "/api/colab", signal);
  const { data: status, loading, refreshing, lastAttemptOk } = useKeyedClientResource(statusKey, [capture], loadStatus, { pollMs: 30_000, staleAfterMs: 0 });
  // A second subscriber of the same key: it polls faster while something is starting, running or stopping.
  useKeyedClientResource(statusKey, [capture], loadStatus, { enabled: isActive(status), pollMs: 8_000 });
  // A manual read also returns the new account for the removal notice. A later
  // read (including a poll) or leaving the card supersedes that snapshot.
  const accountsGeneration = useRef(0);
  useEffect(() => () => { accountsGeneration.current++; }, [capture]);
  const accountsResource = useKeyedClientResource(accountsKey, [capture], signal => {
    accountsGeneration.current++;
    return readColab<{ accounts: ColabAccount[] }>(capture, ACCOUNTS_PATH, signal);
  }, { pollMs: 30_000, staleAfterMs: 0 });
  const accounts = accountsResource.data?.accounts;

  /** Read again after a change. Answers the accounts, which name the one in use now. */
  const reload = async (): Promise<ColabAccount[] | undefined> => {
    invalidateClientResource(`google-colab-sign-in:${target}`);
    invalidateClientResource(statusKey);
    const generation = ++accountsGeneration.current;
    const answer = await colabRequest<{ accounts: ColabAccount[] }>(capture, ACCOUNTS_PATH);
    if (generation !== accountsGeneration.current) return undefined;
    if (!answer.ok) { invalidateClientResource(accountsKey); return undefined; }
    setClientResourceData(accountsKey, answer.data);
    return answer.data.accounts;
  };
  // After a switch the last status is still about the other account. It is not shown until the next one arrives.
  const [outdated, setOutdated] = useState<ColabStatus>();
  const latest = useRef(status);
  useEffect(() => { latest.current = status; });
  const accountChanged = () => { setOutdated(latest.current); return reload(); };
  const current = status === outdated ? undefined : status;
  const signIn = useColabSignIn({ apiBase, targetKey, notify, onSettled: () => { void accountChanged(); } });
  const update = (change: Partial<ColabStatus>) => {
    if (!latest.current) return;
    const next = { ...latest.current, ...change };
    setClientResourceData(statusKey, next);
    // Publishing ended the read that was to bring the status of the new account.
    if (latest.current === outdated) { setOutdated(next); invalidateClientResource(statusKey); }
  };

  const signedIn = (accounts?.length ?? 0) > 0;
  // An unreadable settings file also answers "none", but importing a file does not repair it.
  const needsClient = status?.client.source === "none" && status.agentAccess !== null && !signedIn;
  const problem = current?.problem ?? null;

  return (
    <div className="pws-detail colab-card">
      <div className="pws-detail-head">
        <button type="button" className="pws-detail-back-link" onClick={onClose}>
          <IconChevron className="pws-detail-back-chevron" aria-hidden="true" />
          {t("pws.allProviders")}
        </button>
      </div>
      <div className="pws-detail-head-main">
        <ProviderIcon name={GOOGLE_COLAB_PROVIDER_ID} cls="pws-detail-icon" />
        <div className="pws-detail-title-wrap">
          <h2 className="pws-detail-title">{formatProviderDisplayName(GOOGLE_COLAB_PROVIDER_ID, t)}</h2>
          <p className="colab-note">{t("colab.intro")}</p>
        </div>
        <div className="pws-detail-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={loading || refreshing} onClick={() => { invalidateClientResource(`google-colab-clients:${target}`); void reload(); }}>
            <IconRefresh width={14} height={14} aria-hidden="true" /> {t("startup.refresh")}
          </button>
        </div>
      </div>

      {status && !current && refreshing && <p className="sr-only" role="status">{t("common.loading")}</p>}
      {!status && loading && <p className="muted" role="status">{t("common.loading")}</p>}
      {!current && !loading && !refreshing && !lastAttemptOk && <p className="pwi-auth-state pwi-auth-state--error" role="alert">{t("colab.loadFailed")}</p>}
      {current?.cleanupIncomplete && (
        <div className="pws-auth-summary--warn colab-problem" role="alert">
          <IconAlert width={16} height={16} aria-hidden="true" />
          <span>{t(current.localCleanupOnly ? "colab.runtimes.localCleanup" : "colab.runtimes.cleanupIncomplete")}</span>
        </div>
      )}
      {problem && (
        <div className="pws-auth-summary--warn colab-problem" role="alert">
          <IconAlert width={16} height={16} aria-hidden="true" />
          <span>{problemText(t, problem)}</span>
          {problem.enableUrl && (
            <a className="btn btn-primary btn-sm" href={problem.enableUrl} target="_blank" rel="noopener noreferrer">
              <IconExternal width={13} height={13} aria-hidden="true" /> {t("colab.enableApi")}
            </a>
          )}
        </div>
      )}

      {status && (needsClient
        ? <ColabSetup capture={capture} notify={notify} onImported={() => { void accountChanged(); }} />
        : (
          <ColabAccounts capture={capture} client={status.client.source} accounts={accounts} signIn={signIn} notify={notify} onChanged={accountChanged}
            loadFailed={!accounts && !accountsResource.loading && !accountsResource.lastAttemptOk} />
        ))}
      {current && signedIn && <ColabPlan status={current} />}
      {current && (signedIn || current.runtimes.length > 0) && <ColabRuntimes capture={capture} status={current} notify={notify} onChanged={() => { invalidateClientResource(statusKey); }} />}
      {status && signedIn && status.agentAccess !== null && (
        <ColabAgentSwitch capture={capture} notify={notify} on={status.agentAccess} onSaved={agentAccess => update({ agentAccess })} />
      )}
      {status && <ColabClients capture={capture} notify={notify} targetKey={target} always={signedIn} />}
      {status && signedIn && <ColabAdvanced capture={capture} notify={notify} limits={status.limits} onSaved={limits => update({ limits })} />}
    </div>
  );
}
