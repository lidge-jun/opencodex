import { useState } from "react";
import { Button } from "@/components/ui-v2/button";
import { IconBoxes } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import { resolveCardState, type RuntimeSnapshot, type WasmSectionView } from "./runtime-types";

interface WasmCardProps {
  section: WasmSectionView | null;
  snapshot: RuntimeSnapshot | null;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  t: TFn;
}

export function WasmCard({ section, snapshot, loading, failed, onRetry, t }: WasmCardProps) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const unknown = t("engineV2.unknown");
  const allUnknown = section !== null
    && section.enabled === null
    && section.loaded === null
    && section.backend === "unknown"
    && section.abiVersion === null
    && section.manifestStatus === "unknown"
    && section.supportedResponsibilities === null;
  const state = resolveCardState({
    loading,
    failed,
    sectionStatus: section?.status ?? null,
    allUnknown,
  });

  const handleCopyDiagnostics = async () => {
    if (!snapshot) return;
    const payload = JSON.stringify({
      schema: snapshot.schema,
      scope: snapshot.scope,
      observedAt: snapshot.observedAt,
      wasm: snapshot.wasm,
      engine: {
        active: snapshot.engine.engine,
        version: snapshot.engine.version,
        buildSha: snapshot.engine.buildSha,
      },
    }, null, 2);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(payload);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };

  const boolLabel = (value: boolean | null) =>
    value === null ? unknown : value ? t("engineV2.yes") : t("engineV2.no");

  const shortHash = section?.manifestSha256 ? `${section.manifestSha256.slice(0, 16)}…` : null;
  const manifestBuild = section && (section.manifestBuildVersion || section.manifestBuildCommit)
    ? [section.manifestBuildVersion, section.manifestBuildCommit?.slice(0, 12)].filter(Boolean).join(" · ")
    : null;

  return (
    <EngineCardShell
      title={t("engineV2.wasmTitle")}
      description={t("engineV2.wasmDesc")}
      state={state}
      icon={<IconBoxes aria-hidden />}
      onRetry={onRetry}
      t={t}
      footer={
        <>
          <Button size="sm" variant="outline" disabled={!snapshot} onClick={() => { void handleCopyDiagnostics(); }}>
            {t("engineV2.copyDiagnostics")}
          </Button>
          {copyStatus !== "idle" && (
            <span className="text-[12px] text-fg-muted" role="status" aria-live="polite">
              {t(copyStatus === "copied" ? "engineV2.copySuccess" : "engineV2.copyFailed")}
            </span>
          )}
        </>
      }
    >
      {section && (
        <>
          <dl className="m-0 flex flex-col">
            <MetricRow
              label={t("engineV2.wasmBackend")}
              value={section.backend !== "unknown" ? <code>{section.backend}</code> : unknown}
            />
            <MetricRow
              label={t("engineV2.wasmAbi")}
              value={section.abiVersion !== null ? <code>{String(section.abiVersion)}</code> : unknown}
              mono={section.abiVersion !== null}
            />
            <MetricRow label={t("engineV2.wasmEnabled")} value={boolLabel(section.enabled)} />
            <MetricRow label={t("engineV2.wasmLoaded")} value={boolLabel(section.loaded)} />
            <MetricRow
              label={t("engineV2.wasmManifest")}
              value={section.manifestStatus !== "unknown" ? <code>{section.manifestStatus}</code> : unknown}
            />
            <MetricRow
              label={t("engineV2.wasmManifestBuild")}
              value={manifestBuild ? <code>{manifestBuild}</code> : unknown}
              title={section.manifestBuildCommit ?? undefined}
              mono={manifestBuild !== null}
            />
            <MetricRow
              label={t("engineV2.wasmHash")}
              value={shortHash ? <code>{shortHash}</code> : unknown}
              title={section.manifestSha256 ?? undefined}
              mono={shortHash !== null}
            />
            {section.fallbackReason && (
              <MetricRow
                label={t("engineV2.wasmFallbackReason")}
                value={section.fallbackReason !== "unknown" ? <code>{section.fallbackReason}</code> : unknown}
              />
            )}
            <MetricRow
              label={t("engineV2.wasmResponsibilities")}
              value={
                section.supportedResponsibilities && section.activeResponsibilities
                  ? t("engineV2.wasmResponsibilitiesCount", {
                    active: String(section.activeResponsibilities.length),
                    supported: String(section.supportedResponsibilities.length),
                  })
                  : unknown
              }
            />
          </dl>
          {section.supportedResponsibilities && section.supportedResponsibilities.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {section.supportedResponsibilities.map(item => (
                <code key={item} className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg-muted">{item}</code>
              ))}
            </div>
          )}
        </>
      )}
    </EngineCardShell>
  );
}
