import { IconInfo } from "../icons";
import { useT } from "../i18n/translation-context";
import { navigateHash } from "../hash-routing";
import type { ProviderDiscoverySummary } from "../models-groups";
import { discoveryFailureLabel } from "./model-options";

export function EmptyProviderHint({
  liveModels,
  discovery,
  showFailureBadge = true,
}: {
  liveModels: boolean;
  discovery?: ProviderDiscoverySummary;
  showFailureBadge?: boolean;
}) {
  const t = useT();
  const failed = liveModels && discovery?.status === "failed" ? discovery : undefined;
  return (
    <div className="row muted text-label leading-body" role="status" style={{ alignItems: "flex-start", gap: 8, padding: "6px 0" }}>
      <IconInfo width={15} height={15} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
      <span>
        {failed && showFailureBadge && <><span className="badge badge-amber">{t("models.discoveryFailedBadge")}</span>{" "}</>}
        {failed
          ? `${discoveryFailureLabel(t, failed)} `
          : `${t(liveModels ? "models.emptyDiscovery" : "models.emptyDiscoveryDisabled")} `}
        <button type="button" className="link-btn" onClick={() => navigateHash("providers")}>
          {t("models.openProviderSettings")}
        </button>
      </span>
    </div>
  );
}

export function DiscoveryDependencyHint() {
  const t = useT();
  return (
    <div className="row muted text-label leading-body" role="status" style={{ alignItems: "flex-start", gap: 8, padding: "6px 0" }}>
      <IconInfo width={15} height={15} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
      <span>
        {`${t("models.discoveryFailedDependency", { control: t("pws.liveModels") })} `}
        <button type="button" className="link-btn" onClick={() => navigateHash("providers")}>
          {t("models.openProviderSettings")}
        </button>
      </span>
    </div>
  );
}

export function RetainedDiscoveryFailureHint({ discovery, retained }: {
  discovery?: Extract<ProviderDiscoverySummary, { status: "failed" }>;
  retained: number;
}) {
  const t = useT();
  if (!discovery || retained === 0) return null;
  return (
    <div className="row muted text-label leading-body" role="status" style={{ alignItems: "flex-start", gap: 8, padding: "0 14px 10px" }}>
      <IconInfo width={15} height={15} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
      <span>{discoveryFailureLabel(t, discovery)}</span>
    </div>
  );
}

export function ProviderBodyHints({ native, noFreeMatch }: { native: boolean; noFreeMatch: boolean }) {
  const t = useT();
  return (
    <>
      {native && <p className="muted text-label models-provider-hint">{t("models.nativeHint")}</p>}
      {noFreeMatch && <p className="muted text-label" role="status">{t("models.noFreeMatch")}</p>}
    </>
  );
}
