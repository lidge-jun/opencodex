import { StatusPill } from "../../../components/shared/StatusPill";
import { Button } from "../../../components/ui-v2/button";
import type { HubItemView } from "../../../hub-api";
import { IconLink, IconTrash } from "../../../icons";
import { useT } from "../../../i18n/translation-context";
import { HubTargetStateBadge } from "./HubTargetStateBadge";

export default function HubItemCard({
  item,
  sharing,
  onPlanToggle,
  onShare,
  onDelete,
}: {
  readonly item: HubItemView;
  readonly sharing: boolean;
  readonly onPlanToggle: (item: HubItemView, desiredEnabled: boolean) => void;
  readonly onShare: (item: HubItemView) => void;
  readonly onDelete: (item: HubItemView) => void;
}) {
  const t = useT();
  const hasSecretKeys = item.secretEnvKeys.length > 0 || item.secretHeaderKeys.length > 0;
  const commandDisplay = item.spec.command
    ? [item.spec.command, ...(item.spec.args ?? [])].join(" ")
    : null;

  return (
    <article
      className="ui-v2 flex min-w-0 flex-col gap-3 rounded-[12px] bg-surface p-4 ring-1 ring-inset ring-line"
      data-hub-item-id={item.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="m-0 text-[14px] font-semibold text-fg">{item.name}</h4>
            <StatusPill tone={item.enabled ? "ok" : "muted"}>
              {t(item.enabled ? "clientHub.itemDesiredOn" : "clientHub.itemDesiredOff")}
            </StatusPill>
            <span className="text-xs text-fg-subtle">
              {t("clientHub.itemRevision", { rev: String(item.revision) })}
            </span>
          </div>
          {item.description && (
            <p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{item.description}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={item.enabled ? "outline" : "primary"}
            size="sm"
            onClick={() => onPlanToggle(item, !item.enabled)}
          >
            {t(item.enabled ? "clientHub.itemPlanDisable" : "clientHub.itemPlanEnable")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={sharing}
            aria-label={`${t("clientHub.itemCopyShare")} — ${item.name}`}
            onClick={() => onShare(item)}
          >
            <IconLink aria-hidden="true" />
            <span>{t("clientHub.itemCopyShare")}</span>
          </Button>
          <Button
            variant="danger"
            size="sm"
            aria-label={`${t("clientHub.itemDelete")} — ${item.name}`}
            onClick={() => onDelete(item)}
          >
            <IconTrash aria-hidden="true" />
            <span>{t("clientHub.itemDelete")}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-1.5 text-xs">
        {commandDisplay && (
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-fg-subtle">{t("clientHub.itemCommandLabel")}</span>
            <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg ring-1 ring-inset ring-line">
              {commandDisplay}
            </code>
          </div>
        )}
        {item.spec.cwd && (
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-fg-subtle">{t("clientHub.itemCwdLabel")}</span>
            <code className="break-all font-mono text-[11px] text-fg-muted">{item.spec.cwd}</code>
          </div>
        )}
        {item.spec.url && (
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-fg-subtle">{t("clientHub.itemUrlLabel")}</span>
            <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg ring-1 ring-inset ring-line">
              {item.spec.url}
            </code>
          </div>
        )}
        {item.spec.filename && (
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-fg-subtle">{t("clientHub.itemFileLabel")}</span>
            <code className="font-mono text-[11px] text-fg-muted">{item.spec.filename}</code>
          </div>
        )}
        {hasSecretKeys && (
          <div className="flex flex-col gap-1 rounded-[8px] bg-raised p-2.5 ring-1 ring-inset ring-line">
            {item.secretEnvKeys.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-fg-subtle">{t("clientHub.itemSecretEnvKeys")}</span>
                {item.secretEnvKeys.map(keyName => (
                  <code key={keyName} className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {keyName}
                  </code>
                ))}
              </div>
            )}
            {item.secretHeaderKeys.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-fg-subtle">{t("clientHub.itemSecretHeaderKeys")}</span>
                {item.secretHeaderKeys.map(keyName => (
                  <code key={keyName} className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {keyName}
                  </code>
                ))}
              </div>
            )}
            <span className="text-[11px] text-fg-subtle">{t("clientHub.itemSecretRedactedHint")}</span>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
        <span className="text-xs font-medium text-fg-muted">{t("clientHub.itemTargetsHeading")}</span>
        {item.targets.length === 0 ? (
          <p className="m-0 text-xs text-fg-subtle">{t("clientHub.itemNoTargets")}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {item.targets.map(target => (
              <li
                key={`${target.clientId}:${target.profileId}:${target.targetPath}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-raised px-2.5 py-1.5 text-xs ring-1 ring-inset ring-line"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <code className="font-mono font-medium text-fg">{`${target.clientId}/${target.profileId}`}</code>
                  <code className="break-all font-mono text-[11px] text-fg-subtle">{target.targetPath}</code>
                </div>
                <HubTargetStateBadge state={target.state} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}
