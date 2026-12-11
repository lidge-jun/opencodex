/**
 * ApiKeysWorkspace — rail + main for the API tab. Overview hosts the existing
 * endpoint/auth/generate/models/usage panels; selecting a key opens detail.
 */
import { useEffect, useMemo, useState } from "react";
import { IconChevron, IconTrash } from "../../icons";
import { SectionTabs } from "../section-tabs";
import { sectionAnchorId } from "../../section-anchors";
import { useT } from "../../i18n/shared";
import type { ExternalModelRow, GatewayInboundProtocol } from "../../api-access-models";
import {
  API_KEY_NAME_MAX_LENGTH,
  apiKeyAccessSignature,
  formatCreatedDate,
  type ApiAuthMatrixRow,
  type ApiEndpointInfo,
  type ApiKeyEntry,
  type ApiKeyPolicyPatch,
  type ApiKeyPolicySaveFailure,
  type ApiKeyPolicySaveResult,
  type ApiSurfacesInfo,
  type ModelTests,
  type RevealKeyResult,
} from "../../pages/api-keys-utils";
import {
  ApiKeysEndpointsPanel,
  ApiKeysManagePanel,
  ApiKeysModelsPanel,
  ApiKeysUsagePanel,
} from "../../pages/api-keys-panels";
import ClientConfigPanel from "./ClientConfigPanel";
import ApiKeysListPanel from "./ApiKeysListPanel";
import type { UsageReadMetadata } from "../../usage-summary-resource";
import { DictationPanel, LiveVoicePanel } from "./AudioApiPanel";
import { ProtocolPlanPanel } from "../protocols/ProtocolPlanPanel";
import ApiKeyUsageSection from "./ApiKeyUsageSection";
import ApiKeyBudgetsSection from "./ApiKeyBudgetsSection";
import ApiKeyAccessSection from "./ApiKeyAccessSection";
import ApiKeyExpiryRow from "./ApiKeyExpiryRow";
import ApiKeyPolicySaveError from "./ApiKeyPolicySaveError";
import ApiKeyStatusBadge from "./ApiKeyStatusBadge";

export interface ApiKeysWorkspaceProps {
  keys: ApiKeyEntry[];
  /** Management API origin the client-config panel fetches from. */
  apiBase: string;
  active?: boolean;
  onPairingStart?: () => void;
  /** Dataset-level. Absent means nothing is attributable yet — a different
   *  statement from a key whose counters read zero. */
  attributionSince?: string;
  historyTruncated?: boolean;
  usageMetadata?: UsageReadMetadata;
  authMatrix: ApiAuthMatrixRow[];
  keysLoading: boolean;
  keysLoadFailed: boolean;
  endpoints: ApiEndpointInfo;
  claudeCodeEnabled: boolean;
  /** Per-API state and source; absent from a server that predates surface settings. */
  surfaces?: ApiSurfacesInfo;
  /** Reload after the Messages toggle wrote a new setting. */
  onSurfacesChanged?: () => void;
  localeTag?: string;
  newName: string;
  creating: boolean;
  newKey: string | null;
  copied: boolean;
  rotationSecret?: { id: string; key: string; rotationId: string } | null;
  rotationCopied?: boolean;
  filteredModels: ExternalModelRow[];
  /** Unfiltered catalog for the path preview picker; the model search must not narrow it. */
  planModels?: ExternalModelRow[];
  modelsLoading: boolean;
  /** Quiet revalidation / retry over rows already on screen — not a skeleton. */
  modelsRefreshing?: boolean;
  modelsLoadFailed: boolean;
  modelCount: number;
  hasModelData: boolean;
  modelQuery: string;
  copiedModelId: string | null;
  modelTests: ModelTests;
  canTestModels: boolean;
  onNewNameChange: (value: string) => void;
  onCreate: () => void;
  onDismissNewKey: () => void;
  onCopyKey: () => void;
  onDelete: (id: string) => Promise<boolean>;
  /** Full key for a click-to-reveal in the key table; absent hides the control.
   *  The result discriminates a standing 403 refusal — the list answers it with
   *  the pairing surface, not a retry hint — from a transient failure. */
  onRevealKey?: (id: string) => Promise<RevealKeyResult>;
  /** Same result as a policy edit, so a refusal can say why the server turned the name down. */
  onRename: (id: string, name: string) => Promise<ApiKeyPolicySaveResult>;
  /** Scope, lifecycle and budget edits from the detail pane; absent renders them read-only. */
  onUpdatePolicy?: (id: string, patch: ApiKeyPolicyPatch) => Promise<ApiKeyPolicySaveResult>;
  /** Whether budget consumption covers the whole history; absent until a budget exists. */
  budgetHistory?: "complete" | "importing" | "incomplete";
  onRotationStart?: (id: string) => Promise<boolean>;
  onRotationCommit?: (id: string, rotationId: string) => Promise<boolean>;
  onRotationAbort?: (id: string, rotationId: string) => Promise<boolean>;
  onCopyRotationSecret?: () => void;
  onDismissRotationSecret?: () => void;
  onModelQueryChange: (value: string) => void;
  onCopyModelId: (modelId: string) => void;
  onTestModel: (model: ExternalModelRow, protocol: GatewayInboundProtocol) => void;
  onRetryModels: () => void;
  sourceLabel: (model: ExternalModelRow) => string;
  protocolLabel: (protocol: GatewayInboundProtocol) => string;
}

export default function ApiKeysWorkspace({
  keys,
  apiBase,
  active = true,
  onPairingStart,
  attributionSince,
  historyTruncated,
  usageMetadata,
  authMatrix,
  keysLoading,
  keysLoadFailed,
  endpoints,
  claudeCodeEnabled,
  surfaces,
  onSurfacesChanged,
  localeTag,
  newName,
  creating,
  newKey,
  copied,
  rotationSecret = null,
  rotationCopied = false,
  filteredModels,
  planModels,
  modelsLoading,
  modelsRefreshing = false,
  modelsLoadFailed,
  modelCount,
  hasModelData,
  modelQuery,
  copiedModelId,
  modelTests,
  canTestModels,
  onNewNameChange,
  onCreate,
  onDismissNewKey,
  onCopyKey,
  onDelete,
  onRevealKey,
  onRename,
  onUpdatePolicy,
  budgetHistory,
  onRotationStart,
  onRotationCommit,
  onRotationAbort,
  onCopyRotationSecret,
  onDismissRotationSecret,
  onModelQueryChange,
  onCopyModelId,
  onTestModel,
  onRetryModels,
  sourceLabel,
  protocolLabel,
}: ApiKeysWorkspaceProps) {
  const t = useT();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Armed after a short delay so a double-click / retained focus cannot confirm immediately. */
  const [confirmArmed, setConfirmArmed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamePending, setRenamePending] = useState(false);
  /** Scoped to the open editor: a page-level banner outlives the key it is about
   *  and can end up attached to whichever key the user selects next. */
  const [renameFailure, setRenameFailure] = useState<ApiKeyPolicySaveFailure | null>(null);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [rotationPending, setRotationPending] = useState(false);
  const [rotationFailed, setRotationFailed] = useState(false);
  const [statusPending, setStatusPending] = useState(false);
  const [statusFailure, setStatusFailure] = useState<ApiKeyPolicySaveFailure | null>(null);
  /** Budget, access and expiry saves still awaiting the server; each section tracks its own. */
  const [policySavesInFlight, setPolicySavesInFlight] = useState(0);
  const [rotationCopyFailed, setRotationCopyFailed] = useState(false);
  // Fallback "copied" badge for when the host shows the one-time secret without
  // wiring onCopyRotationSecret — records the copied rotation's id so a fresh
  // secret does not inherit the badge.
  const [rotationCopyFallbackId, setRotationCopyFallbackId] = useState<string | null>(null);

  const selected = selectedId ? (keys.find(k => k.id === selectedId) ?? null) : null;
  const selectedRotationId = selected
    ? (rotationSecret?.id === selected.id ? rotationSecret.rotationId : selected.pendingRotation?.id)
    : undefined;
  // A pending rotation keeps the section up no matter which handlers are wired:
  // the pending/expiry notice is status, not an action, and hiding it would
  // leave the user unable to tell a rotation is in flight — or strand a
  // revealed one-time secret. Only an idle key still needs a callable start.
  // Buttons inside keep their own per-handler gating.
  const rotationEnabled = selectedRotationId !== undefined || Boolean(onRotationStart);
  const mutationPending = deleting || renamePending || rotationPending || statusPending || policySavesInFlight > 0;

  /** The sections' save path: leaving the key mid-save would hide the outcome of the edit. */
  const updatePolicy = onUpdatePolicy && (async (id: string, patch: ApiKeyPolicyPatch) => {
    setPolicySavesInFlight(count => count + 1);
    try {
      return await onUpdatePolicy(id, patch);
    } finally {
      setPolicySavesInFlight(count => count - 1);
    }
  });

  /** Suspend or re-admit the key. Pessimistic, like rename: the badge moves after the server agrees. */
  const toggleDisabled = async () => {
    if (!selected || !onUpdatePolicy || statusPending) return;
    setStatusPending(true);
    setStatusFailure(null);
    try {
      const result = await onUpdatePolicy(selected.id, { disabled: selected.disabled !== true });
      if (!result.ok) setStatusFailure(result);
    } finally {
      setStatusPending(false);
    }
  };

  // When the host did not wire a copy handler, the one-time secret still needs
  // a way off the screen — a disabled button would strand it. Falls back to a
  // direct clipboard write; the secret is shown once, so a failed write must
  // say so instead of leaving the button to imply it copied.
  const copyRotationSecretFallback = () => {
    const secret = rotationSecret;
    if (!secret) return;
    const write = navigator.clipboard?.writeText?.(secret.key);
    if (!write) {
      setRotationCopyFailed(true);
      return;
    }
    void write.then(() => {
      setRotationCopyFailed(false);
      setRotationCopyFallbackId(secret.rotationId);
      window.setTimeout(() => setRotationCopyFallbackId(null), 2000);
    }).catch(() => {
      setRotationCopyFailed(true);
    });
  };

  const runRotation = async (operation: "start" | "commit" | "abort") => {
    if (!selected || rotationPending) return;
    setRotationPending(true);
    setRotationFailed(false);
    try {
      const rotationId = selectedRotationId;
      const ok = operation === "start"
        ? (await onRotationStart?.(selected.id)) ?? false
        : rotationId
          ? (await (operation === "commit" ? onRotationCommit : onRotationAbort)?.(selected.id, rotationId)) ?? false
          : false;
      if (!ok) setRotationFailed(true);
    } finally {
      setRotationPending(false);
    }
  };

  /** The strip's items. Counts sit in `meta` so the strip reports scale, not just names. */
  const sectionTabs = useMemo(() => [
    { id: "keys", label: t("api.section.keys"), meta: keysLoading ? undefined : String(keys.length) },
    { id: "connect", label: t("api.section.connect") },
    { id: "endpoints", label: t("api.section.endpoints") },
    { id: "plan", label: t("api.section.plan") },
    { id: "dictation", label: t("audio.dictation") },
    { id: "live-voice", label: t("audio.liveVoice") },
    { id: "models", label: t("api.section.models"), meta: String(modelCount) },
    { id: "examples", label: t("api.section.examples") },
  ], [t, keys.length, keysLoading, modelCount]);

  const clearDeleteConfirm = () => {
    setConfirmDelete(false);
    setConfirmArmed(false);
  };

  const showOverview = () => {
    setSelectedId(null);
    clearDeleteConfirm();
    setRenaming(false);
    setRenameFailure(null);
    setDeleteFailed(false);
    setStatusFailure(null);
  };

  useEffect(() => {
    // Every path that closes confirmation goes through clearDeleteConfirm(), which
    // already resets confirmArmed, so resetting again here was a redundant cascade.
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmArmed(true), 300);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const handleRequestDelete = () => {
    if (!selected) return;
    setConfirmDelete(true);
  };

  const handleConfirmDelete = async () => {
    if (!selected || !confirmArmed || deleting) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      // Navigate only on a real deletion. Clearing the selection first meant a
      // failure surfaced as a page-level banner detached from the key it was
      // about, with the pane already gone.
      if (await onDelete(selected.id)) {
        clearDeleteConfirm();
        setSelectedId(null);
      } else {
        setDeleteFailed(true);
      }
    } finally {
      setDeleting(false);
    }
  };

  const startRename = () => {
    if (!selected) return;
    setRenameDraft(selected.name);
    setRenameFailure(null);
    setRenaming(true);
  };

  const submitRename = async () => {
    if (!selected || renamePending) return;
    const next = renameDraft.trim();
    if (!next || next === selected.name) {
      setRenaming(false);
      return;
    }
    setRenamePending(true);
    setRenameFailure(null);
    try {
      // Pessimistic: a failure keeps the form and the draft, because retyping a
      // name the user already typed is the rudest possible recovery.
      const result = await onRename(selected.id, next);
      if (result.ok) setRenaming(false);
      else setRenameFailure(result);
    } finally {
      setRenamePending(false);
    }
  };

  return (
    <div className="apikeys-workspace-shell">
      {/* No side rail. Sections stay in the document and a pinned strip scrolls to
          one, the pattern Usage / Logs / Subagents already use. A rail plus a
          content pane was a second vertical band competing for the same width,
          and at 1280px it cost the content column 252px it could not spare. */}
      {!selected && <SectionTabs scope="api" items={sectionTabs} ariaLabel={t("api.workspace.sections")} mobileReadingLine={108} />}
      <div className="apikeys-workspace-root">
        <section className="apikeys-workspace-main" aria-label={t("api.workspace.details")}>
          {selected ? (
            <div className="awi-detail">
              <div className="awi-detail-toolbar">
                <button type="button" className="awi-back" onClick={showOverview} disabled={mutationPending}>
                  <IconChevron className="awi-back-chevron" aria-hidden="true" />
                  {t("modal.back")}
                </button>
              </div>
              <div className="awi-detail-body">
                <div className="awi-detail-head">
                  <div className="akp-title-row">
                    <h2 className="awi-detail-title">{selected.name}</h2>
                    <ApiKeyStatusBadge status={selected.status} />
                  </div>
                  <span className="awi-detail-actions">
                    {confirmDelete ? (
                      <>
                        <button
                          key="confirm-delete"
                          type="button"
                          className="btn btn-danger btn-sm awi-confirm-delete"
                          onClick={() => { void handleConfirmDelete(); }}
                          disabled={!confirmArmed || deleting}
                        >
                          <IconTrash /> {deleting ? t("api.key.deleting") : t("api.confirm")}
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={clearDeleteConfirm} disabled={deleting}>
                          {t("common.cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          key="rename"
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={startRename}
                          disabled={renaming}
                        >
                          {t("api.key.rename")}
                        </button>
                        {onUpdatePolicy && (
                          <button
                            key="toggle-disabled"
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => { void toggleDisabled(); }}
                            disabled={statusPending}
                          >
                            {selected.disabled ? t("apiKeyPolicy.enable") : t("apiKeyPolicy.disable")}
                          </button>
                        )}
                        <button
                          key="request-delete"
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={handleRequestDelete}
                          aria-label={t("api.deleteAria")}
                        >
                          <IconTrash /> {t("api.workspace.deleteKey")}
                        </button>
                      </>
                    )}
                  </span>
                </div>
                {confirmDelete && (
                  <p className="muted awi-delete-hint">{t("api.workspace.deleteConfirm")}</p>
                )}
                {deleteFailed && (
                  <p className="awi-delete-error" role="alert">{t("api.deleteFailed")}</p>
                )}
                {renaming && (
                  <div className="awi-rename">
                    <label className="awi-rename-label" htmlFor="awi-key-name">{t("api.key.name")}</label>
                    <input
                      id="awi-key-name"
                      className="input"
                      type="text"
                      value={renameDraft}
                      maxLength={API_KEY_NAME_MAX_LENGTH}
                      disabled={renamePending}
                      onChange={event => setRenameDraft(event.target.value)}
                      onKeyDown={event => {
                        // Enter still saves, without relying on implicit form
                        // submission (which browsers and test DOMs disagree on).
                        if (event.key === "Enter") { event.preventDefault(); void submitRename(); }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => { void submitRename(); }}
                      disabled={renamePending}
                    >
                      {renamePending ? t("api.key.renaming") : t("api.key.saveName")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setRenaming(false)}
                      disabled={renamePending}
                    >
                      {t("common.cancel")}
                    </button>
                    {renameFailure?.kind === "failed" && (
                      <p className="awi-rename-error" role="alert">{t("api.key.renameFailed")}</p>
                    )}
                    {renameFailure?.kind === "rejected" && <ApiKeyPolicySaveError failure={renameFailure} />}
                  </div>
                )}
                {statusFailure && <ApiKeyPolicySaveError failure={statusFailure} />}
                <ApiKeyUsageSection
                  key={selected.id}
                  apiBase={apiBase}
                  keyId={selected.id}
                  localeTag={localeTag}
                  attributionMetadata={usageMetadata}
                >
                  <div className="akp-attribution" aria-live="polite">
                    <h4 className="akp-subtitle">{t("api.attribution.title")}</h4>
                    {/* Branch on the DATASET field, not on `usage`: a key with zero
                        requests under a live dataset really was used zero times,
                        which is not the same as having nothing to attribute. */}
                    {!attributionSince ? (
                      <p className="muted">{t("api.attribution.unavailableDetail")}</p>
                    ) : selected.usage.ambiguous ? (
                      <p className="muted">{t("api.attribution.ambiguous")}</p>
                    ) : (
                      <dl className="awi-kv">
                        <div className="awi-kv-row">
                          <dt>{t("api.attribution.requests7d")}</dt>
                          <dd>{selected.usage.requests7d.toLocaleString(localeTag)}</dd>
                        </div>
                        <div className="awi-kv-row">
                          <dt>{historyTruncated || usageMetadata?.usageIncomplete ? t("api.attribution.totalRequestsAvailable") : t("api.attribution.totalRequests")}</dt>
                          <dd>{selected.usage.totalRequests.toLocaleString(localeTag)}</dd>
                        </div>
                        <div className="awi-kv-row">
                          <dt>{t("api.attribution.lastUsed")}</dt>
                          <dd>{selected.usage.lastUsedAt
                            ? formatCreatedDate(selected.usage.lastUsedAt, localeTag)
                            : t(usageMetadata?.usageIncomplete ? "api.attribution.noRecordedUse" : "api.attribution.neverUsed")}</dd>
                        </div>
                        <div className="awi-kv-row">
                          <dt>{historyTruncated || usageMetadata?.usageIncomplete ? t("api.attribution.sinceAvailable") : t("api.attribution.since")}</dt>
                          <dd>{formatCreatedDate(attributionSince, localeTag)}</dd>
                        </div>
                      </dl>
                    )}
                  </div>
                </ApiKeyUsageSection>
                <ApiKeyBudgetsSection
                  entry={selected}
                  models={planModels ?? filteredModels}
                  localeTag={localeTag}
                  budgetHistory={budgetHistory}
                  onUpdatePolicy={updatePolicy}
                />
                <ApiKeyAccessSection
                  key={apiKeyAccessSignature(selected)}
                  entry={selected}
                  models={planModels ?? filteredModels}
                  onUpdatePolicy={updatePolicy}
                />
                <div className="awi-section">
                  <h3 className="awi-section-title">{t("api.workspace.keyDetails")}</h3>
                  <dl className="awi-kv">
                    <div className="awi-kv-row">
                      <dt>{t("api.workspace.keyPrefix")}</dt>
                      <dd><code>{selected.prefix}</code></dd>
                    </div>
                    <div className="awi-kv-row">
                      <dt>{t("api.colCreated")}</dt>
                      <dd>{formatCreatedDate(selected.createdAt, localeTag)}</dd>
                    </div>
                    <ApiKeyExpiryRow key={selected.id} entry={selected} localeTag={localeTag} onUpdatePolicy={updatePolicy} />
                  </dl>
                </div>
                {rotationEnabled && <div className="awi-section" aria-live="polite">
                  <h3 className="awi-section-title">{t("api.rotation.title")}</h3>
                  {selectedRotationId ? (
                    <>
                      <p className="muted">{t("api.rotation.pending")}</p>
                      {selected.pendingRotation && (
                        <p className="muted">{t("api.rotation.expires")} {formatCreatedDate(selected.pendingRotation.expiresAt, localeTag)}</p>
                      )}
                      {rotationSecret?.id === selected.id && (
                        <div className="api-key-reveal" role="status">
                          <p>{t("api.rotation.secretOnce")}</p>
                          <code>{rotationSecret.key}</code>
                          <span>
                            <button type="button" className="btn btn-sm" onClick={onCopyRotationSecret ?? copyRotationSecretFallback}>
                              {(rotationCopied || rotationCopyFallbackId === rotationSecret.rotationId) ? t("api.copied") : t("api.copy")}
                            </button>
                            {onDismissRotationSecret && (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissRotationSecret}>{t("common.close")}</button>
                            )}
                          </span>
                          {rotationCopyFailed && <p className="awi-delete-error" role="alert">{t("api.key.copyFailed")}</p>}
                        </div>
                      )}
                      {(onRotationCommit || onRotationAbort) && (
                        <div className="awi-detail-actions">
                          {onRotationCommit && (
                            <button type="button" className="btn btn-sm" disabled={rotationPending} onClick={() => { void runRotation("commit"); }}>
                              {t("api.rotation.commit")}
                            </button>
                          )}
                          {onRotationAbort && (
                            <button type="button" className="btn btn-ghost btn-sm" disabled={rotationPending} onClick={() => { void runRotation("abort"); }}>
                              {t("api.rotation.abort")}
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="muted">{t("api.rotation.description")}</p>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={rotationPending} onClick={() => { void runRotation("start"); }}>
                        {rotationPending ? t("api.rotation.starting") : t("api.rotation.start")}
                      </button>
                    </>
                  )}
                  {rotationFailed && <p className="awi-delete-error" role="alert">{t("api.rotation.failed")}</p>}
                </div>}
              </div>
            </div>
          ) : (
            <div className="awi-overview">
              {/* One column, in reading order: identity (generate a key) →
                  transport (where to point a client) → reference (what the
                  endpoints accept) → inventory (what to call) → examples. Each
                  step is a precondition of the next, and the pinned strip above
                  scrolls to one instead of swapping the page. */}
              <div className="awi-overview-section">
                <div id={sectionAnchorId("api", "keys")} className="awi-section-anchor">
                  <ApiKeysManagePanel
                    keys={keys}
                    keysLoading={keysLoading}
                    keysLoadFailed={keysLoadFailed}
                    newName={newName}
                    creating={creating}
                    newKey={newKey}
                    copied={copied}
                    confirmDelete={null}
                    localeTag={localeTag}
                    showKeyList={false}
                    onNewNameChange={onNewNameChange}
                    onCreate={onCreate}
                    onDismissNewKey={onDismissNewKey}
                    onCopyKey={onCopyKey}
                    onConfirmDelete={() => {}}
                    onCancelDelete={() => {}}
                    onDelete={() => {}}
                  />
                  {/* The rail used to own key navigation. With it gone the list is a
                      table in its own section, which is also where a comparative
                      surface belongs: requests and last-used sort, a rail does not. */}
                  <ApiKeysListPanel
                    keys={keys}
                    keysLoading={keysLoading}
                    keysLoadFailed={keysLoadFailed}
                    attributionSince={attributionSince}
                    usageMetadata={usageMetadata}
                    localeTag={localeTag}
                    apiBase={apiBase}
                    active={active}
                    onPairingStart={onPairingStart}
                    busy={mutationPending}
                    onDelete={onDelete}
                    onReveal={onRevealKey}
                    onSelect={id => {
                      setSelectedId(id);
                      clearDeleteConfirm();
                      setRenaming(false);
                      setRenameFailure(null);
                      setDeleteFailed(false);
                    }}
                  />
                </div>
                {/* Transport before reference: "where do I point a client" is the
                    question a reader has before "what headers does it accept". */}
                <div id={sectionAnchorId("api", "connect")} className="awi-section-anchor">
                  <ClientConfigPanel apiBase={apiBase} baseUrl={endpoints.baseUrl} hasKeys={keys.length > 0} />
                </div>
                <div id={sectionAnchorId("api", "endpoints")} className="awi-section-anchor">
                  <ApiKeysEndpointsPanel
                    endpoints={endpoints}
                    claudeCodeEnabled={claudeCodeEnabled}
                    authMatrix={authMatrix}
                    surfaces={surfaces}
                    apiBase={apiBase}
                    onSurfacesChanged={onSurfacesChanged}
                  />
                </div>
                {/* Reference, then prediction: which path a request would take through the
                    endpoints above. Asked of the server on demand; it sends nothing upstream. */}
                <div id={sectionAnchorId("api", "plan")} className="awi-section-anchor">
                  <ProtocolPlanPanel key={apiBase} apiBase={apiBase} models={planModels ?? filteredModels} protocolLabel={protocolLabel} />
                </div>
                <div id={sectionAnchorId("api", "dictation")} className="awi-section-anchor">
                  {active && <DictationPanel key={`${apiBase}:${JSON.stringify(endpoints.audio)}`} audio={endpoints.audio} />}
                </div>
                <div id={sectionAnchorId("api", "live-voice")} className="awi-section-anchor">
                  {active && <LiveVoicePanel key={`${apiBase}:${JSON.stringify(endpoints.audio)}`} audio={endpoints.audio} />}
                </div>
                <div id={sectionAnchorId("api", "models")} className="awi-section-anchor">
                <ApiKeysModelsPanel
                  filteredModels={filteredModels}
                  modelsLoading={modelsLoading}
                  modelsRefreshing={modelsRefreshing}
                  modelsLoadFailed={modelsLoadFailed}
                  modelCount={modelCount}
                  hasModelData={hasModelData}
                  modelQuery={modelQuery}
                  copiedModelId={copiedModelId}
                  modelTests={modelTests}
                  claudeCodeEnabled={claudeCodeEnabled}
                  onModelQueryChange={onModelQueryChange}
                  onCopyModelId={onCopyModelId}
                  onTestModel={onTestModel}
                  onRetryModels={onRetryModels}
                  canTestModels={canTestModels}
                  sourceLabel={sourceLabel}
                  protocolLabel={protocolLabel}
                />
                </div>
                <div id={sectionAnchorId("api", "examples")} className="awi-section-anchor">
                  <ApiKeysUsagePanel
                    endpoints={endpoints}
                    claudeCodeEnabled={claudeCodeEnabled}
                    geminiEnabled={surfaces?.gemini?.enabled === true}
                  />
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
