import { useCallback, useEffect, useRef, useState } from "react";
import { canDisconnectClient, fileClientState } from "../../../../src/integrations/client-contract";
import { useDataSurface } from "../../data-surface";
import { DataSurfaceSkeleton } from "../../components/data-surface";
import { InlineEmptyState, RetryNotice } from "../../components/shared/FeedbackBanner";
import { useT, type TKey } from "../../i18n/shared";
import { Notice, Switch } from "../../ui";
import type { AdvisorDto } from "../Advisor";
import type { AdvisorMcpClientStatusDto } from "../advisor/AdvisorClientMcpPanel";
import ClientMark from "../../components/ClientMark";
import { markFor } from "../../components/integration-marks";
import IntegrationStateBadge from "./IntegrationStateBadge";
import ConsequenceDialog, { type ConsequenceCopy } from "./ConsequenceDialog";
import RestoreDialog, { type RestorableOperation } from "./RestoreDialog";
import RaycastPlanNotice from "./RaycastPlanNotice";
import DroidReasoningDefaultsPanel from "./DroidReasoningDefaultsPanel";
import { RollbackHistory } from "./RollbackHistory";
import OmoHistory from "./OmoHistory";
import { describeRefusal } from "./refusal-copy";
import { previewRecoveryFor, type PreviewRecovery } from "./preview-recovery";
import {
  loadIntegrationJournal,
  loadIntegrationState,
  previewIntegrationMutation,
  toggleIntegration,
  recoverIntegration,
  bindingFor,
  IntegrationApiError,
  deleteJournalEntry,
  isMissingJournalEntry,
  type FileIntegrationClientId,
  type IntegrationJournalRow,
  type IntegrationRecoveryResult,
  type IntegrationStatus,
  type IntegrationMutationPlan,
  type IntegrationPlanOperation,
} from "./integration-api";

export type { FileIntegrationClientId };

/*
 * Copy for the overwrite dialog, selected on WHICH conflict it is.
 *
 * Same operation, materially different thing being lost: `unowned-key` means a
 * block we did not write is in the way, `foreign-edit` means the user's own
 * change inside our block is what gets discarded. One sentence covering both
 * would have to be vague about the only part that matters.
 */
function overwriteCopy(reason: string | undefined, path: string): ConsequenceCopy {
  return {
    titleKey: "integrations.dialog.overwrite.title",
    changesKey: reason === "foreign-edit"
      ? "integrations.dialog.overwrite.changesForeign"
      : "integrations.dialog.overwrite.changesUnowned",
    breakageKey: "integrations.dialog.overwrite.breakage",
    undoKey: "integrations.dialog.overwrite.undo",
    confirmKey: "integrations.dialog.overwrite.confirm",
    vars: { path },
  };
}

const APPLY_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.apply.title",
  changesKey: "integrations.dialog.apply.changes",
  breakageKey: "integrations.dialog.apply.breakage",
  undoKey: "integrations.dialog.apply.undo",
  confirmKey: "integrations.dialog.apply.confirm",
};

const DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.disable.title",
  changesKey: "integrations.dialog.disable.changes",
  breakageKey: "integrations.dialog.disable.breakage",
  undoKey: "integrations.dialog.disable.undo",
  confirmKey: "integrations.dialog.disable.confirm",
};

const SEMANTICS_KEY: Record<FileIntegrationClientId, TKey> = {
  opencode: "integrations.semantics.opencode",
  pi: "integrations.semantics.pi",
  "gentle-shell": "integrations.semantics.gentleShell",
  omp: "integrations.semantics.omp",
  hermes: "integrations.semantics.hermes",
  openclaw: "integrations.semantics.openclaw",
  kimi: "integrations.semantics.kimi",
  gajae: "integrations.semantics.gajae",
  dsh: "integrations.semantics.dsh",
  mcode: "integrations.semantics.mcode",
  zcode: "integrations.semantics.zcode",
  commandcode: "integrations.semantics.commandcode",
  prime: "integrations.semantics.prime",
  aside: "integrations.semantics.aside",
  raycast: "integrations.semantics.raycast",
  omo: "integrations.semantics.omo",
  cline: "integrations.semantics.cline",
  kilo: "integrations.semantics.kilo",
  droid: "integrations.semantics.droid",
  qoder: "integrations.semantics.qoder",
  "qoder-cn": "integrations.semantics.qoderCn",
  "workbuddy": "integrations.semantics.workbuddy",
  "workbuddy-ai": "integrations.semantics.workbuddyAi",
  t3code: "integrations.semantics.t3code",
  "github-copilot-app": "integrations.semantics.githubCopilotApp",
  "github-copilot": "integrations.semantics.githubCopilot",
  "gemini-cli": "integrations.semantics.geminiCli",
};

const TAB_LABEL_KEY: Record<FileIntegrationClientId, TKey> = {
  opencode: "integrations.tab.opencode",
  pi: "integrations.tab.pi",
  "gentle-shell": "integrations.tab.gentleShell",
  omp: "integrations.tab.omp",
  hermes: "integrations.tab.hermes",
  openclaw: "integrations.tab.openclaw",
  kimi: "integrations.tab.kimi",
  gajae: "integrations.tab.gajae",
  dsh: "integrations.tab.dsh",
  mcode: "integrations.tab.mcode",
  zcode: "integrations.tab.zcode",
  commandcode: "integrations.tab.commandcode",
  prime: "integrations.tab.prime",
  aside: "integrations.tab.aside",
  raycast: "integrations.tab.raycast",
  omo: "integrations.tab.omo",
  cline: "integrations.tab.cline",
  kilo: "integrations.tab.kilo",
  droid: "integrations.tab.droid",
  qoder: "integrations.tab.qoder",
  "qoder-cn": "integrations.tab.qoderCn",
  "workbuddy": "integrations.tab.workbuddy",
  "workbuddy-ai": "integrations.tab.workbuddyAi",
  t3code: "integrations.tab.t3code",
  "github-copilot-app": "integrations.tab.githubCopilotApp",
  "github-copilot": "integrations.tab.githubCopilot",
  "gemini-cli": "integrations.tab.geminiCli",
};

type FileIntegrationPageProps = {
  apiBase: string;
  client: FileIntegrationClientId;
  active?: boolean;
  profileId?: number;
  profileLabel?: string;
  /** A named Hermes profile (#7674); omitted for the default profile. */
  hermesProfile?: string;
  /** Called whenever this page re-reads its state, so a surrounding list can follow. */
  onRefresh?: () => void;
};

export default function FileIntegrationPage(props: FileIntegrationPageProps) {
  return <FileIntegrationControls key={JSON.stringify([props.apiBase, props.client, props.profileId, props.hermesProfile])} {...props} />;
}

function FileIntegrationControls({
  apiBase,
  client,
  active = true,
  profileId,
  profileLabel,
  hermesProfile,
  onRefresh,
}: FileIntegrationPageProps) {
  const t = useT();
  const scopeKey = profileId !== undefined ? `${client}:${profileId}`
    : hermesProfile !== undefined ? `${client}/${hermesProfile}` : client;
  const [pending, setPending] = useState(false);
  const [droidReasoningDraft, setDroidReasoningDraft] = useState<{
    scopeKey: string;
    values: Record<string, string>;
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const isAdvisorMcpCapable = client === "workbuddy" || client === "workbuddy-ai"
    || client === "qoder" || client === "qoder-cn" || client === "commandcode"
    || client === "cline" || client === "opencode";
  const fetchAdvisorMcp = useCallback(async (signal: AbortSignal): Promise<AdvisorDto | null> => {
    try {
      const res = await fetch(`${apiBase}/api/advisor/settings`, { signal });
      if (!res.ok) return null;
      return (await res.json()) as AdvisorDto;
    } catch {
      // Optional advisory hint: never break integration controls when offline or unmocked.
      return null;
    }
  }, [apiBase]);
  const advisorMcpResource = useDataSurface<AdvisorDto | null>(
    `integration-advisor-mcp:${apiBase}:${client}`,
    [apiBase, client],
    fetchAdvisorMcp,
    {
      isEmpty: data => data === null,
      enabled: active && isAdvisorMcpCapable,
    },
  );
  const advisorDto = active && isAdvisorMcpCapable ? advisorMcpResource.state.data ?? null : null;
  const visibleAdvisorMcpInfo: {
    client: FileIntegrationClientId;
    enabled: boolean;
    runnable: boolean;
    autoMountMcp: boolean;
    mcpClients?: readonly string[] | null;
    entry?: AdvisorMcpClientStatusDto;
  } | null = advisorDto
    ? {
        client,
        enabled: advisorDto.settings.enabled,
        runnable: advisorDto.runnable,
        autoMountMcp: advisorDto.settings.autoMountMcp ?? false,
        mcpClients: advisorDto.settings.mcpClients,
        entry: advisorDto.mcpClients?.find(item => item.clientId === client),
      }
    : null;
  const [restoring, setRestoring] = useState<RestorableOperation | null>(null);
  /* The row awaiting delete confirmation. */
  const [deleting, setDeleting] = useState<IntegrationJournalRow | null>(null);
  const [plannedMutation, setPlannedMutation] = useState<{
    operation: Exclude<IntegrationPlanOperation, "restore">;
    plan: IntegrationMutationPlan | null;
    loading: boolean;
    failure: string | null;
    recovery: PreviewRecovery | null;
    droidReasoningDefaults?: Record<string, string>;
  } | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewGenerationRef = useRef(0);
  const recoveryAbortRef = useRef<AbortController | null>(null);

  // A visited tab stays mounted. Leaving it, like unmounting, drops what is still loading, so nothing opens over another
  // page or after the user came back. An already loaded confirmation is modal and cannot be left this way.
  useEffect(() => {
    if (!active) return undefined;
    return () => {
      previewGenerationRef.current += 1;
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      setPlannedMutation(current => current?.loading ? null : current);
      // The server finishes a recovery it has begun. Only the wait ends here, or one without an answer would lock the page.
      if (recoveryAbortRef.current) {
        recoveryAbortRef.current.abort();
        recoveryAbortRef.current = null;
        setPending(false);
      }
    };
  }, [active]);

  const fetchState = useCallback(
    (signal: AbortSignal) => loadIntegrationState(apiBase, client, signal, profileId, hermesProfile),
    [apiBase, client, profileId, hermesProfile],
  );
  const fetchHistory = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationJournal(apiBase, client, signal, profileId, hermesProfile)).operations,
    [apiBase, client, profileId, hermesProfile],
  );

  const stateResource = useDataSurface<IntegrationStatus>(
    `integration-state:${apiBase}:${scopeKey}`,
    [apiBase, client, profileId, hermesProfile],
    fetchState,
    {
      isEmpty: () => false,
      enabled: active,
      sessionCacheKey: `ocx.integrations.state.v1:${apiBase}:${scopeKey}`,
    },
  );
  const historyResource = useDataSurface<IntegrationJournalRow[]>(
    `integration-journal:${apiBase}:${scopeKey}`,
    [apiBase, client, profileId, hermesProfile],
    fetchHistory,
    {
      isEmpty: rows => rows.length === 0,
      enabled: active,
      sessionCacheKey: `ocx.integrations.client-journal.v1:${apiBase}:${scopeKey}`,
    },
  );

  const candidate = stateResource.state.data ?? null;
  const status = candidate && (profileId === undefined
    || (candidate.profileId === profileId && typeof candidate.enabled === "boolean"))
    && candidate.hermesProfile === hermesProfile ? candidate : null;
  const history = historyResource.state.data ?? [];

  const refresh = () => {
    void stateResource.refresh();
    void historyResource.refresh();
    onRefresh?.();
  };

  const resetDroidDraft = () => {
    setDroidReasoningDraft(null);
    refresh();
  };

  const requestMutation = async (
    operation: Exclude<IntegrationPlanOperation, "restore">,
    reasoningDefaults = client === "droid" && operation !== "disable"
      ? (droidReasoningDraft?.scopeKey === scopeKey
        ? droidReasoningDraft.values
        : undefined)
      : undefined,
    /** Recovery replaces the failed plan it is retrying; the first request never does. */
    replacing = false,
  ) => {
    if (!status || pending || (plannedMutation && !replacing)) return;
    const defaultsSnapshot = reasoningDefaults === undefined ? undefined : { ...reasoningDefaults };
    const controller = new AbortController();
    const generation = previewGenerationRef.current + 1;
    previewGenerationRef.current = generation;
    previewAbortRef.current?.abort();
    previewAbortRef.current = controller;
    setPlannedMutation({ operation, plan: null, loading: true, failure: null, recovery: null });
    try {
      const plan = await previewIntegrationMutation(apiBase, client, operation, controller.signal, profileId, defaultsSnapshot, hermesProfile);
      if (controller.signal.aborted || generation !== previewGenerationRef.current) return;
      previewAbortRef.current = null;
      setPlannedMutation({ operation, plan, loading: false, failure: null, recovery: null, droidReasoningDefaults: defaultsSnapshot });
    } catch (error) {
      if (controller.signal.aborted || generation !== previewGenerationRef.current) return;
      previewAbortRef.current = null;
      // A missing retained roster is recoverable from this dialog. Closing it,
      // as this used to, left the user with a button that appeared to do
      // nothing at all; the preview itself never gathers models.
      const recovery = previewRecoveryFor(error);
      setPlannedMutation({
        operation, plan: null, loading: false, recovery,
        failure: recovery === null ? t("integrations.preview.failed") : null,
      });
    }
  };

  /*
   * Retry after an interrupted change.
   *
   * The server settles it first. Until then a preview describes half-changed files, and Cline's is refused outright.
   * When the operation never took effect, its ordinary dialog opens, so the user confirms it against the settled file.
   */
  const recoverInterrupted = async () => {
    if (pending) return;
    // Leaving the page or its tab moves the generation, and the answer must not open a dialog for it afterwards.
    const generation = previewGenerationRef.current;
    const controller = new AbortController();
    recoveryAbortRef.current = controller;
    setPending(true);
    setFailure(null);
    let resume: IntegrationRecoveryResult["resume"];
    try {
      ({ resume } = await recoverIntegration(apiBase, client, { profileId, hermesProfile, signal: controller.signal }));
    } catch (error) {
      if (!controller.signal.aborted) setFailure(describeRefusal(t, error));
    } finally {
      // After leaving, "pending" can already belong to a newer action.
      if (!controller.signal.aborted) {
        recoveryAbortRef.current = null;
        setPending(false);
      }
      refresh();
    }
    if (!resume || generation !== previewGenerationRef.current) return;
    if (resume.operation !== "restore") await requestMutation(resume.operation);
    else if (resume.opId) setRestoring({ opId: resume.opId, clientId: client });
  };

  /*
   * Re-read this surface's own data, then ask for the plan again.
   *
   * The state resource refreshes through the ordinary profile/client read, and the
   * server's integration reads are the loads that retain an export roster. No new
   * endpoint and no write: the preview stays a read, and the retry only repeats
   * the question now that an answer exists.
   */
  const recoverPlannedMutation = async () => {
    const pendingOperation = plannedMutation;
    if (!pendingOperation) return;
    // Close and any newer preview move the generation; a stale recovery must not revive it.
    const generation = previewGenerationRef.current;
    const defaults = pendingOperation.droidReasoningDefaults;
    /*
     * This read IS the recovery: the server retains its export roster from an
     * ordinary integration load, so waiting for this one is what makes the
     * next preview answerable. The resource refresh below only repaints the
     * surface with the same data; it cannot be awaited for the answer.
     */
    try {
      await loadIntegrationState(apiBase, client, undefined, profileId, hermesProfile);
    } catch {
      // A failed read is not a plan; fall through and let the preview say so
      // again rather than reporting a second, unrelated error.
    }
    if (generation !== previewGenerationRef.current) return;
    refresh();
    await requestMutation(pendingOperation.operation, defaults, true);
  };

  const closePlannedMutation = () => {
    previewGenerationRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setPlannedMutation(null);
  };

  const mutate = async (plan: IntegrationMutationPlan) => {
    if (!status || pending) return;
    setPending(true);
    setFailure(null);
    try {
      await toggleIntegration(apiBase, client, {
        enabled: plan.operation !== "disable",
        overwriteConflict: plan.operation === "overwrite",
        profileId,
        hermesProfile,
        binding: bindingFor(plan),
        ...(plan.operation !== "disable" && plannedMutation?.droidReasoningDefaults !== undefined
          ? { droidReasoningDefaults: plannedMutation.droidReasoningDefaults }
          : {}),
      });
      setPlannedMutation(null);
      if (client === "droid") setDroidReasoningDraft(null);
      if (isAdvisorMcpCapable) void advisorMcpResource.refresh();
    } catch (error) {
      refresh();
      if (error instanceof IntegrationApiError && error.stalePlan) throw error;
      throw new Error(describeRefusal(t, error), { cause: error });
    } finally {
      refresh();
      setPending(false);
    }
  };

  /*
   * The one way past a conflict. Separate from `mutate` because it must not be
   * reachable from the switch: the switch is locked in this state precisely
   * because we cannot know what the user wants kept, and the whole point of the
   * escape hatch is that they say so.
   *
   * Errors are NOT swallowed here -- they propagate so ConsequenceDialog can
   * render them inside the dialog, where the user still has the cancel button.
   */
  /*
   * The switch means exactly what its label says.
   *
   * `stale` also means our block is in the file, so the switch reads applied —
   * but it once sent `enabled: true` for that state, which asked the server to
   * REFRESH while the control was labelled Disable. Turning a switch off has
   * to remove the block; updating a stale block is a separate action with its
   * own button below.
   */
  const toggle = () => void requestMutation(enabled ? "disable" : "apply");

  if (!status) {
    return (
      <section className="integration-client-page">
        {stateResource.state.showError
          ? (
            <RetryNotice
              message={t("integrations.error.load")}
              onRetry={refresh}
              retryDisabled={stateResource.state.refreshing}
            />
          )
          : <p className="page-sub">{t("common.loading")}</p>}
      </section>
    );
  }

  const canDisconnect = canDisconnectClient(status);
  const unifiedState = fileClientState(status);
  const applied = unifiedState === "on" || unifiedState === "modified" || canDisconnect;
  const enabled = profileId !== undefined ? status.enabled === true : applied;
  const profileUnavailable = profileId !== undefined && (stateResource.state.showError || stateResource.state.refreshing);
  // A profile may stop future sync even when its file cannot be changed; the
  // writer still refuses unsafe deletion and reports the actual state separately.
  const locked = (!status.installed || unifiedState === "recovering"
    || ((unifiedState === "conflict" || unifiedState === "unavailable") && !canDisconnect))
    && !(profileId !== undefined && enabled && unifiedState !== "recovering");

  return (
    <section className="integration-client-page">
      <div className="integration-client-head">
        <ClientMark src={markFor(client)} label={t(TAB_LABEL_KEY[client])} size={24} />
        <h3>{profileLabel ?? t(TAB_LABEL_KEY[client])}</h3>
        <IntegrationStateBadge
          state={unifiedState}
          installed={status.installed}
          id={`integration-state-${client}${profileId === undefined ? "" : `-${profileId}`}${hermesProfile === undefined ? "" : `-${hermesProfile}`}`}
        />
        <Switch
          on={enabled}
          onClick={toggle}
          disabled={locked || pending || profileUnavailable}
          label={enabled ? t("integrations.action.disable") : t("integrations.action.apply")}
        />
        {unifiedState === "recovering" && (
          <button type="button" className="btn btn-ghost" onClick={() => void recoverInterrupted()} disabled={pending || profileUnavailable}>
            {t("common.retry")}
          </button>
        )}
      </div>

      {profileId !== undefined && stateResource.state.showError && (
        <RetryNotice
          message={t("integrations.aside.loadError")}
          onRetry={refresh}
          retryDisabled={pending || stateResource.state.refreshing}
        />
      )}
      {/*
        Updating a stale block is its own action. Folding it into the switch
        made "off" mean "refresh", which is the opposite of what the control
        said it would do.
      */}
      {unifiedState === "modified" && enabled && (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => void requestMutation("apply")}
          disabled={pending}
        >
          {t("integrations.action.refresh")}
        </button>
      )}

      {client === "droid" && status.droidReasoning && (
        <DroidReasoningDefaultsPanel
          reasoning={status.droidReasoning}
          defaults={droidReasoningDraft?.scopeKey === scopeKey
            ? droidReasoningDraft.values
            : status.droidReasoning.defaults}
          disabled={pending || plannedMutation !== null || unifiedState === "recovering"}
          onChange={values => setDroidReasoningDraft({ scopeKey, values })}
          onReview={() => void requestMutation("apply")}
        />
      )}

      {/*
        Conflict used to be a dead end: the switch locks, the page explains why,
        and the only way forward was to open the file and edit it by hand -- which
        is the thing a user came to a dashboard to avoid. The switch stays locked
        and this is the way past an overwriteable conflict, behind a dialog
        that names the file and says what is lost.
      */}
      {status.installed && unifiedState === "conflict" && status.reason !== "candidate-conflict" && (
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => void requestMutation("overwrite")}
          disabled={pending}
        >
          {t("integrations.action.overwrite")}
        </button>
      )}

      <p className="page-sub">{t(SEMANTICS_KEY[client])}</p>
      <p className="integration-path">{status.configPath}</p>
      {visibleAdvisorMcpInfo?.enabled && (() => {
        const entry = visibleAdvisorMcpInfo.entry;
        const path = entry?.configPath ?? "";
        const manualList = Array.isArray(visibleAdvisorMcpInfo.mcpClients) ? visibleAdvisorMcpInfo.mcpClients : null;
        const note = entry ? t(`advisor.mcp.note.${entry.clientId}` as TKey) : "";
        if (entry?.mounted) {
          return (
            <Notice tone={entry.trustStatus === "action_required" ? "warn" : "ok"}>
              {t("advisor.mcp.routeNoticeMounted", { path })}{note ? ` ${note}` : ""}
            </Notice>
          );
        }
        if (manualList && !manualList.includes(client)) {
          return <Notice tone="warn">{t("advisor.mcp.routeNoticeManual")}</Notice>;
        }
        if (visibleAdvisorMcpInfo.runnable && visibleAdvisorMcpInfo.autoMountMcp
          && (entry?.defaultAutoMount !== false || manualList?.includes(client))) {
          return (
            <Notice tone="warn">
              {t("advisor.mcp.routeNoticeWillMount", { path })}
            </Notice>
          );
        }
        return null;
      })()}
      {status.reason === "candidate-conflict" && status.conflictPaths?.map(path => (
        <Notice key={path} tone="err">{t("integrations.status.candidateConflict", { path })}</Notice>
      ))}
      {/* Only the raycast envelope carries this; the guard is the field, not the id. */}
      {status.raycast && <RaycastPlanNotice install={status.raycast} />}
      {/*
        A file the client no longer opens. The badge above stays truthful about
        the file -- our block really is where we put it -- so this is the only
        place that can say the client has stopped reading it.
      */}
      {status.supersededBy && (
        <Notice tone="err">
          {status.supersededReason === "missing-store" && status.missingStoreDocument !== undefined
            ? t("integrations.status.missingStore", { path: status.supersededBy, document: status.missingStoreDocument })
            : t("integrations.status.supersededStore", { path: status.supersededBy })}
        </Notice>
      )}

      {status.appliedAt && (
        <p className="integration-meta">
          {t("integrations.status.appliedAt")}: {new Date(status.appliedAt).toLocaleString()}
        </p>
      )}
      {status.retentionDegraded && (
        <Notice tone="err">{t("integrations.retention.degraded")}</Notice>
      )}
      {failure && <Notice tone="err">{failure}</Notice>}

      <h4>{t("integrations.rollback.title")}</h4>
      {/*
        Cold, failed and empty used to render identically, because `data ?? []`
        collapses all three into an empty array and the empty state followed. A
        user whose journal request failed was told they had no history.
      */}
      {client === "omo" ? (
        <OmoHistory apiBase={apiBase} active={active} rows={history} onDelete={setDeleting} refresh={refresh}
          loading={historyResource.state.showSkeleton} failed={Boolean(historyResource.state.error)} />
      ) : historyResource.state.showSkeleton ? (
        <DataSurfaceSkeleton label={t("integrations.rollback.title")} rows={2} />
      ) : historyResource.state.kind === "failed-cold" ? (
        <RetryNotice
          message={t("integrations.rollback.failed")}
          onRetry={() => void historyResource.refresh()}
        />
      ) : history.length === 0 ? (
        <InlineEmptyState variant="legacy-sub">{t("integrations.rollback.empty")}</InlineEmptyState>
      ) : (
        <RollbackHistory rows={history} onRestore={setRestoring} onDelete={setDeleting} />
      )}

      {restoring && (
        <RestoreDialog
          apiBase={apiBase}
          row={restoring}
          profileId={profileId}
          hermesProfile={hermesProfile}
          onClose={() => setRestoring(null)}
          onRestored={() => { if (client === "droid") resetDroidDraft(); else refresh(); }}
          onReconcile={refresh}
        />
      )}
      {deleting && (
        <ConsequenceDialog
          copy={{
            titleKey: "integrations.dialog.deleteEntry.title",
            changesKey: "integrations.dialog.deleteEntry.changes",
            breakageKey: "integrations.dialog.deleteEntry.breakage",
            undoKey: "integrations.dialog.deleteEntry.undo",
            confirmKey: "integrations.dialog.deleteEntry.confirm",
            vars: { path: deleting.configPath },
          }}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await deleteJournalEntry(apiBase, deleting.opId, undefined, profileId, hermesProfile);
            } catch (error) {
              // The requested end state is already true when another tab
              // removed this row. Reconcile the view instead of keeping a
              // confirmation open whose only possible result is another 404.
              if (isMissingJournalEntry(error)) {
                setDeleting(null);
                await historyResource.refresh();
                return;
              }
              // Localized before it reaches the dialog, which renders
              // `error.message` as-is; see the twin block in IntegrationsOverview.
              throw new Error(describeRefusal(t, error), { cause: error });
            }
            setDeleting(null);
            await historyResource.refresh();
          }}
        />
      )}
      {plannedMutation && (
        <ConsequenceDialog
          copy={plannedMutation.operation === "overwrite"
            ? overwriteCopy(status.reason, status.configPath)
            : plannedMutation.operation === "disable" ? DISABLE_COPY : APPLY_COPY}
          plan={plannedMutation.plan}
          planLoading={plannedMutation.loading}
          planFailure={plannedMutation.failure}
          previewRecovery={plannedMutation.recovery}
          onPreviewRecovery={recoverPlannedMutation}
          missingStorePath={status.supersededReason === "missing-store" ? status.supersededBy : undefined}
          onClose={closePlannedMutation}
          onConfirm={async plan => { if (plan) await mutate(plan); }}
        />
      )}
    </section>
  );
}
