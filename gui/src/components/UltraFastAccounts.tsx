import { useT } from "../i18n/translation-context";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";

export default function UltraFastAccounts({ ids, invalid, disabled, controller, onChange }: {
  ids: string[] | null;
  invalid: boolean;
  disabled: boolean;
  controller: CodexAccountPoolController;
  onChange: (ids: string[] | null) => void;
}) {
  const t = useT();
  const selected = ids !== null;
  // Entering Selected mode starts from every listed account, so dispatch is unchanged until the
  // operator unchecks one; an empty list would switch Pool Ultra Fast off in a single click.
  const listedIds = controller.accounts.map(account => (account.isMain ? "__main__" : account.id));
  const listedIdSet = new Set(listedIds);
  const selectedIdSet = new Set(ids ?? []);
  // An explicit edit keeps only accounts that still exist: the server rejects unknown ids, so a
  // removed account left in the list would make every later edit fail.
  const current = (ids ?? []).filter(id => controller.loadState !== "ready" || listedIdSet.has(id));
  return <section className="codex-ultrafast-accounts" aria-label={t("codexAuth.ultraFastAccounts")}>
    <strong>{t("codexAuth.ultraFastAccounts")}</strong>
    {invalid && <p className="codex-ultrafast-warning" role="alert">{t("codexAuth.ultraFastInvalid")}</p>}
    <div className="usage-segmented" role="group" aria-label={t("codexAuth.ultraFastAccounts")}>
      <button type="button" className={`usage-segmented-btn${!selected ? " active" : ""}`} aria-pressed={!selected} disabled={disabled} onClick={() => onChange(null)}>{t("codexAuth.ultraFastAll")}</button>
      <button type="button" className={`usage-segmented-btn${selected ? " active" : ""}`} aria-pressed={selected} disabled={disabled || (!selected && listedIds.length === 0)} onClick={() => { if (!selected) onChange(listedIds); }}>{t("codexAuth.ultraFastSelected")}</button>
    </div>
    {selected && <>
      {controller.loadState === "loading" && <p className="card-sub">{t("common.loading")}</p>}
      {(controller.loadState === "error" || controller.refreshFailed) && <p className="card-sub" role="alert">{t("codexAuth.ultraFastAccountsFailed")} <button type="button" className="link-btn" onClick={() => { void controller.load(false); }}>{t("common.retry")}</button></p>}
      {ids.length === 0 && <p className="card-sub">{t("codexAuth.ultraFastNone")}</p>}
      <div className="codex-ultrafast-list">
        {controller.accounts.map((account, index) => {
          const id = account.isMain ? "__main__" : account.id;
          const label = account.alias || account.email || t("pws.accountOrdinal", { count: String(index + 1) });
          return <label className="codex-ultrafast-account" key={id}>
            <input className="codex-ultrafast-checkbox" type="checkbox" checked={selectedIdSet.has(id)} disabled={disabled} onChange={event => onChange(event.target.checked ? [...current.filter(value => value !== id), id] : current.filter(value => value !== id))} />
            <span className="codex-ultrafast-account-copy"><span>{label}{account.plan ? ` · ${account.plan}` : ""}</span>
              <span className="card-sub">{account.ultraFast?.models !== undefined ? account.ultraFast.models.join(", ") || t("codexAuth.ultraFastNoModels") : t("codexAuth.ultraFastNotObserved")}</span></span>
          </label>;
        })}
      </div>
      <p className="card-sub">{t("codexAuth.ultraFastObservedHint")}</p>
    </>}
  </section>;
}
