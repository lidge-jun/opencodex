import type { CodexCredits } from "../hooks/useCodexAccountPool";
import type { Locale, TFn } from "../i18n/translation-context";
import "../styles/codex-credits.css";

/** A remaining-credit status, with no denominator or utilisation percentage. */
export default function CodexCreditsRow({ credits, t, locale }: {
  credits?: CodexCredits;
  t: TFn;
  locale: Locale;
}) {
  const balance = credits?.balance !== undefined && /^\d+(\.\d+)?$/.test(credits.balance)
    ? Number(credits.balance) : undefined;
  const usableBalance = balance !== undefined && Number.isFinite(balance);
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const formattedBalance = usableBalance ? format.format(balance!) : "";
  const overage = credits?.overageLimitReached === true;
  const unlimited = credits?.unlimited === true;
  const value = overage
    ? `${formattedBalance ? `${formattedBalance} · ` : ""}${t("codexAuth.creditsOverage")}`
    : unlimited ? t("codexAuth.creditsUnlimited") : formattedBalance || t("codexAuth.creditBalanceUnknown");
  const range = (values?: [number, number]) => values
    ? values.map(n => format.format(n)).join("–") : "—";
  const title = credits && (credits.approxLocalMessages || credits.approxCloudMessages)
    ? t("codexAuth.creditsApprox", {
        local: range(credits.approxLocalMessages), cloud: range(credits.approxCloudMessages),
      }) : undefined;
  return (
    <div className="quota-row--codex-credits" title={title}>
      <span>{t("codexAuth.credits")}</span>
      <span className={`quota-val${overage ? " text-warning" : ""}`}>{value}</span>
    </div>
  );
}
