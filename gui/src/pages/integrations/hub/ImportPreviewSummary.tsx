import { StatusPill } from "../../../components/shared/StatusPill";
import type { HubImportCollisionPolicy, HubLinkPreviewView } from "../../../hub-api";
import { useT } from "../../../i18n/translation-context";
import { Select } from "../../../ui";
import { formatDiffValue } from "./hub-target-state";

export default function ImportPreviewSummary({
  preview,
  policy,
  policyId,
  busy,
  onPolicyChange,
}: {
  readonly preview: HubLinkPreviewView;
  readonly policy: HubImportCollisionPolicy;
  readonly policyId: string;
  readonly busy: boolean;
  readonly onPolicyChange: (next: HubImportCollisionPolicy) => void;
}) {
  const t = useT();
  const policyOptions = [
    { value: "skip", label: t("clientHubImport.policySkip") },
    { value: "overwrite", label: t("clientHubImport.policyOverwrite") },
    { value: "error", label: t("clientHubImport.policyError") },
  ];

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-fg-muted">{t("clientHubImport.secretNotice")}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span>{t("clientHubImport.fingerprintLabel")}</span>
        <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
          {preview.previewFingerprint.slice(0, 16)}
        </code>
      </div>

      <section className="flex flex-col gap-2">
        <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("clientHubImport.itemsHeading", { count: String(preview.items.length) })}
        </h4>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {preview.items.map(item => (
            <li
              key={`${item.kind}:${item.name}`}
              className="flex flex-col gap-1.5 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-line"
            >
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] uppercase text-fg-muted">
                  {item.kind}
                </code>
                <strong className="text-[13px] font-semibold text-fg">{item.name}</strong>
              </div>
              {item.description && <p className="m-0 text-xs text-fg-muted">{item.description}</p>}
              {item.spec.command && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemCommandLabel")}</span>
                  <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {[item.spec.command, ...(item.spec.args ?? [])].join(" ")}
                  </code>
                </div>
              )}
              {item.spec.cwd && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemCwdLabel")}</span>
                  <code className="break-all font-mono text-[11px] text-fg-muted">{item.spec.cwd}</code>
                </div>
              )}
              {item.spec.url && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemUrlLabel")}</span>
                  <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {item.spec.url}
                  </code>
                </div>
              )}
              {item.spec.filename && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemFileLabel")}</span>
                  <code className="font-mono text-[11px] text-fg-muted">{item.spec.filename}</code>
                </div>
              )}
              {item.spec.content !== undefined && (
                <div className="flex flex-col gap-1 text-xs">
                  <span className="text-fg-subtle">{t("clientHubImport.contentLabel")}</span>
                  <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-raised p-2 font-mono text-[11px] text-fg ring-1 ring-inset ring-line">
                    <code>{item.spec.content}</code>
                  </pre>
                </div>
              )}
              {item.spec.env && item.spec.env.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemSecretEnvKeys")}</span>
                  {item.spec.env.map(keyName => (
                    <code key={`env:${keyName}`} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-inset ring-line">
                      {keyName}
                    </code>
                  ))}
                </div>
              )}
              {item.spec.headers && item.spec.headers.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemSecretHeaderKeys")}</span>
                  {item.spec.headers.map(keyName => (
                    <code key={`header:${keyName}`} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-inset ring-line">
                      {keyName}
                    </code>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      {preview.collisions.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-warning">
            {t("clientHubImport.collisionsHeading", { count: String(preview.collisions.length) })}
          </h4>
          <div className="flex flex-col gap-2">
            {preview.collisions.map(entry => (
              <div
                key={`${entry.kind}:${entry.name}`}
                className="flex flex-col gap-2 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-warning/30"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-[13px] font-semibold text-fg">{`${entry.kind}/${entry.name}`}</strong>
                  <StatusPill tone={entry.status === "collision" ? "warn" : "muted"}>
                    {t(entry.status === "collision" ? "clientHubImport.statusCollision" : "clientHubImport.statusIdentical")}
                  </StatusPill>
                </div>
                {entry.diff.length > 0 && (
                  <div className="tbl-wrap overflow-x-auto">
                    <table
                      className="tbl w-full text-xs"
                      aria-label={t("clientHubImport.diffTableLabel", { name: `${entry.kind}/${entry.name}` })}
                    >
                      <thead>
                        <tr>
                          <th scope="col">{t("clientHubImport.diffField")}</th>
                          <th scope="col">{t("clientHubImport.diffExisting")}</th>
                          <th scope="col">{t("clientHubImport.diffIncoming")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entry.diff.map(change => (
                          <tr key={change.field}>
                            <td><code className="font-mono">{change.field}</code></td>
                            <td><code className="break-all font-mono">{formatDiffValue(change.existing)}</code></td>
                            <td><code className="break-all font-mono">{formatDiffValue(change.incoming)}</code></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={policyId} className="field-label text-xs font-medium text-fg-muted">
              {t("clientHubImport.collisionPolicyLabel")}
            </label>
            <Select
              id={policyId}
              value={policy}
              options={policyOptions}
              onChange={val => onPolicyChange(val as HubImportCollisionPolicy)}
              fullWidth
              disabled={busy}
            />
          </div>
        </section>
      )}
    </div>
  );
}
