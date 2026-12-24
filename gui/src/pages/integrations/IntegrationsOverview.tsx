import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDataSurface } from "../../data-surface";
import { DataSurfaceSkeleton } from "../../components/data-surface";
import { navigateHash } from "../../hash-routing";
import { useT } from "../../i18n/shared";
import { Notice, Switch, type NoticeTone } from "../../ui";
import ClientMark from "../../components/ClientMark";
import { useHelpToggle } from "../../components/v2-connect/help-toggle";
import { INTEGRATION_MARKS, markFor } from "../../components/integration-marks";
import IntegrationStateBadge from "./IntegrationStateBadge";
import ConsequenceDialog, { type ConsequenceCopy } from "./ConsequenceDialog";
import RestoreDialog from "./RestoreDialog";
import { RollbackHistory } from "./RollbackHistory";
import ConnectionsPanel from "./ConnectionsPanel";
import GatewayClientsOverview from "./GatewayClientsOverview";
import { describeRefusal } from "./refusal-copy";
import { previewRecoveryFor, type PreviewRecovery } from "./preview-recovery";
import { loadCursorIntegrationStatus } from "./cursor-api";
import {
  buildOverviewRows,
  countOverviewRows,
  type ApiKeyReadPhase,
  type ApiKeysOverviewRow,
  type OverviewRow,
} from "./overview-clients";
import {
  loadApiKeyCount,
  loadClaudeCodeStatus,
  loadClaudeDesktopStatus,
  loadCodexRoutingStatus,
  loadGrokFenceStatus,
  loadIntegrationJournal,
  loadIntegrationStates,
  previewIntegrationMutation,
  toggleIntegration,
  canDisableKiloWithCandidateIssue,
  bindingFor,
  deleteJournalEntry,
  IntegrationApiError,
  isMissingJournalEntry,
  type IntegrationJournalRow,
  type IntegrationStatus,
  type IntegrationMutationPlan,
  type IntegrationPlanOperation,
} from "./integration-api";
import type { LabeledIntegrationPlan } from "./IntegrationPlanDetails";
import {
  loadNativeIntegrations,
  NativeApiError,
  toggleNativeIntegration,
  type NativeStatus,
} from "./native-api";

const GROK_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.grok.title",
  changesKey: "integrations.dialog.grok.changes",
  breakageKey: "integrations.dialog.grok.breakage",
  undoKey: "integrations.dialog.grok.undo",
  confirmKey: "integrations.dialog.grok.confirm",
};

const CODEX_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.codex.title",
  changesKey: "integrations.dialog.codex.changes",
  breakageKey: "integrations.dialog.codex.breakage",
  undoKey: "integrations.dialog.codex.undo",
  sideEffectKey: "integrations.dialog.codex.sideEffect",
  confirmKey: "integrations.dialog.codex.confirm",
};

const DESKTOP_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.desktop.title",
  changesKey: "integrations.dialog.desktop.changes",
  breakageKey: "integrations.dialog.desktop.breakage",
  undoKey: "integrations.dialog.desktop.undo",
  sideEffectKey: "integrations.dialog.desktop.restart",
  confirmKey: "integrations.dialog.desktop.confirm",
};

const FILE_APPLY_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.apply.title",
  changesKey: "integrations.dialog.apply.changes",
  breakageKey: "integrations.dialog.apply.breakage",
  undoKey: "integrations.dialog.apply.undo",
  confirmKey: "integrations.dialog.apply.confirm",
};

const FILE_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.disable.title",
  changesKey: "integrations.dialog.disable.changes",
  breakageKey: "integrations.dialog.disable.breakage",
  undoKey: "integrations.dialog.disable.undo",
  confirmKey: "integrations.dialog.disable.confirm",
};

const BULK_DISABLE_COPY: ConsequenceCopy = {
  titleKey: "integrations.bulk.title",
  changesKey: "integrations.bulk.body",
  breakageKey: "integrations.bulk.breakage",
  undoKey: "integrations.bulk.undo",
  confirmKey: "integrations.bulk.confirm",
};

interface BulkDisableAction {
  clientId: IntegrationStatus["clientId"];
  label: string;
  /** Aggregate Aside mutations intentionally stay unbound; one fingerprint cannot describe every profile. */
  plan: IntegrationMutationPlan | null;
}

interface BulkDisableState {
  actions: BulkDisableAction[];
  loading: boolean;
  failure: string | null;
  recovery: PreviewRecovery | null;
  stale: boolean;
  failures: string[];
}

function labeledPlansFor(actions: readonly BulkDisableAction[]): LabeledIntegrationPlan[] {
  return actions.flatMap(item => item.plan
    ? [{ clientId: item.clientId, label: item.label, plan: item.plan }]
    : []);
}

function isApplied(status: IntegrationStatus): boolean {
  return status.state === "current" || status.state === "stale" || canDisableKiloWithCandidateIssue(status);
}

/**
 * One card, whether or not its client has a switch.
 *
 * The whole card navigates, but it is NOT a button or an anchor: it already
 * holds two controls, and nesting them inside one is invalid and takes the
 * switch off the keyboard. Instead the title is the real control and a
 * pseudo-element stretches it over the card, with the two action controls
 * lifted above it in the stacking order. That gives one tab stop named after
 * the client, leaves the switch and the settings button clickable on their
 * own, and needs no `stopPropagation` guessing about which control the user
 * meant. The badge is NOT lifted while it is a plain label — lifting it would
 * carve a dead zone into the middle of a clickable card. The one exception is
 * the "Update needed" pill, which becomes a real button (and lifts itself in CSS)
 * because re-applying a drifted client is exactly what that pill announces.
 */
function OverviewCard({
  row,
  pending,
  result,
  onOpen,
  onToggle,
  onOverwrite,
  onChooseProfile,
  onReapply,
}: {
  row: OverviewRow;
  pending: boolean;
  result: { tone: NoticeTone; text: string } | null;
  onOpen: (hash: string) => void;
  onToggle: (() => void) | null;
  /** Present only for a conflicted file client; null everywhere else. */
  onOverwrite: (() => void) | null;
  /** Aside only: one plan names one profile, so the aggregate card cannot replace. */
  onChooseProfile: (() => void) | null;
  /** Present only for an applied client whose file drifted: the "Update needed" pill re-applies it. */
  onReapply: ((fallbackFocus: () => HTMLElement | null) => void) | null;
}) {
  const t = useT();
  const detail = row.detail ?? (row.detailKey ? t(row.detailKey, row.detailVars ?? undefined) : null);
  const toggleBlocked = row.toggleBlocked !== null
    && (row.applied || row.toggleBlocked.reason === "orphaned_marker");
  const blockedText = toggleBlocked && row.toggleBlocked && (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex")
    ? describeRefusal(t, new NativeApiError(409, {
        error: "native integration change refused",
        code: "native_integration_refused",
        clientId: row.toggle,
        reason: row.toggleBlocked.reason,
        message: row.toggleBlocked.message,
      }), undefined, row.togglePath ?? undefined)
    : null;
  const toggleOn = row.toggleOn ?? row.applied;
  /*
   * A successful re-apply turns the pill back into a label, and removing the
   * focused button would drop a keyboard user on <body>. Hand focus to the
   * title (the card's stable control) — only if the pill was used and focus
   * has not gone anywhere else since.
   */
  const titleRef = useRef<HTMLButtonElement>(null);
  const reapplyActivated = useRef(false);
  const canReapplyNow = onReapply !== null;
  useLayoutEffect(() => {
    if (canReapplyNow || !reapplyActivated.current) return;
    reapplyActivated.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) titleRef.current?.focus();
  }, [canReapplyNow]);
  const activateReapply = onReapply
    ? () => { reapplyActivated.current = true; onReapply(() => titleRef.current); }
    : undefined;
  const removableKiloIssue = row.status !== null && canDisableKiloWithCandidateIssue(row.status);
  // One of three readings a glance needs: connected, not yet, needs attention.
  const tone = !row.installed && row.state !== "unknown" ? "idle"
    : row.state === "current" ? "on"
    : row.state === "stale" || row.state === "conflict" || row.state === "unsafe" ? "attention"
      : row.state === "absent" ? "off" : "idle";
  return (
    <li className="integration-card" data-client={row.id} data-tone={tone}>
      <div className="integration-card-head">
        {/*
          Before the title, not inside it: the title IS the card's one control
          and its accessible name, so a mark inside the button would be read as
          part of the client name. The mark is decorative and aria-hidden.
        */}
        <ClientMark src={markFor(row.id)} label={t(row.labelKey)} size={20} />
        <h4>
          <button type="button" ref={titleRef} className="integration-card-link" onClick={() => onOpen(row.hash)}>
            {t(row.labelKey)}
          </button>
        </h4>
        <IntegrationStateBadge
          state={row.state}
          installed={row.installed}
          onActivate={activateReapply}
          activateLabel={onReapply ? t("integrations.action.reapply") : undefined}
          busy={pending}
        />
      </div>
      {/*
        File clients show a config path in code type, because that is a string
        the user copies. The rest show a translated sentence, which must not
        pretend to be a path.
      */}
      {detail && (
        <p className={row.detail ? "integration-path" : "integration-meta"}>{detail}</p>
      )}
      {row.status?.reason === "candidate-conflict" && row.status.conflictPaths?.map(path => (
        <Notice key={path} tone="err">{t("integrations.status.candidateConflict", { path })}</Notice>
      ))}
      {result && <Notice tone={result.tone}>{result.text}</Notice>}
      <div className="integration-card-actions">
        {row.toggle && onToggle && (
          <div className="integration-toggle-control">
            <Switch
              on={toggleOn}
              onClick={onToggle}
              // Unknown is an unsettled native read; conflict/unsafe and an
              // advisory refusal must all be resolved before mutation.
              disabled={row.state === "unknown"
                || !row.installed
                || ((row.state === "conflict" || row.state === "unsafe") && !removableKiloIssue)
                || toggleBlocked
                || pending}
              label={toggleOn
                ? t("integrations.action.disable")
                : t("integrations.action.apply")}
            />
            {blockedText && <p className="integration-toggle-blocked">{blockedText}</p>}
          </div>
        )}
        <button type="button" className="btn btn-ghost" onClick={() => onOpen(row.hash)} tabIndex={-1}>
          {t("integrations.action.settings")}
        </button>
        {/*
          Only in conflict, and only for a file client. The switch beside it stays
          disabled -- this is not a second way to toggle, it is the way past a
          conflict the server permits replacing.
        */}
        {onOverwrite && (
          <button type="button" className="btn btn-danger" onClick={onOverwrite} disabled={pending}>
            {t("integrations.action.overwrite")}
          </button>
        )}
        {/*
          Aside has no aggregate writer: a fingerprint describes one profile's
          file, and the server refuses an unprofiled plan for exactly that
          reason. The card therefore sends the user to the per-profile surface
          instead of opening a dialog that could never load a plan.
        */}
        {onChooseProfile && (
          <button type="button" className="btn btn-ghost" onClick={onChooseProfile} disabled={pending}>
            {t("integrations.action.chooseProfile")}
          </button>
        )}
      </div>
    </li>
  );
}

/** Orca shares the Codex route. Keep this link out of installation counts and bulk actions. */
function OrcaRouteCard({ onOpen }: { onOpen: (hash: string) => void }) {
  const t = useT();
  const open = () => onOpen("integrations/orca");
  return (
    <li className="integration-card" data-client="orca">
      <div className="integration-card-head">
        <ClientMark src={INTEGRATION_MARKS.orca} label={t("integrations.tab.orca")} size={20} />
        <h4>
          <button type="button" className="integration-card-link" onClick={open}>
            {t("integrations.tab.orca")}
          </button>
        </h4>
        <span className="badge badge-muted">{t("integrations.orca.shared")}</span>
      </div>
      <p className="integration-meta">{t("integrations.orca.detail")}</p>
      <div className="integration-card-actions">
        <button type="button" className="btn btn-ghost" onClick={open} tabIndex={-1}>
          {t("integrations.action.settings")}
        </button>
      </div>
    </li>
  );
}

/*
 * Apps that are not on this machine have nothing to switch on, so they fold away under
 * one disclosure instead of filling the page with "Not installed" cards. An unread
 * source (`unknown`) stays in the main grid: it may well be installed.
 */
function elsewhere(row: OverviewRow): boolean {
  return row.state !== "unknown"
    && (row.state === "not-installed" || !row.installed)
    && !(row.toggleOn ?? row.applied);
}

/*
 * "Update needed" with the switch ON is a drifted file the user already chose to
 * keep applied, so the pill can repeat the apply the switch would have made. Not
 * when the switch is off (stale there means cleanup is pending, and applying would
 * undo the user's choice), and never for Aside, whose apply is per profile.
 */
function canReapply(row: OverviewRow, desktopNativeOff: boolean): boolean {
  return row.state === "stale"
    && row.installed
    && row.toggle !== null
    && Boolean(row.toggleOn ?? row.applied)
    && !(row.toggle === "claude-desktop" && desktopNativeOff)
    && row.status?.clientId !== "aside";
}

export default function IntegrationsOverview({
  apiBase,
  active = true,
  onOpen = navigateHash,
}: {
  apiBase: string;
  active?: boolean;
  onOpen?: (hash: string) => void;
}) {
  const t = useT();
  const help = useHelpToggle(t("integrations.catalog.title"));
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkResult, setBulkResult] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [restoring, setRestoring] = useState<IntegrationJournalRow | null>(null);
  /* The row awaiting delete confirmation. */
  const [deleting, setDeleting] = useState<IntegrationJournalRow | null>(null);
  const [cardResults, setCardResults] = useState<Partial<Record<OverviewRow["id"], { tone: NoticeTone; text: string }>>>({});
  const [pendingToggle, setPendingToggle] = useState<OverviewRow | null>(null);
  const [plannedCard, setPlannedCard] = useState<{
    row: OverviewRow;
    operation: Exclude<IntegrationPlanOperation, "restore">;
    plan: IntegrationMutationPlan | null;
    loading: boolean;
    failure: string | null;
    recovery: PreviewRecovery | null;
    fallbackFocus?: () => HTMLElement | null;
  } | null>(null);
  const [bulkPlans, setBulkPlans] = useState<BulkDisableState | null>(null);
  const cardPreviewAbortRef = useRef<AbortController | null>(null);
  const cardPreviewGenerationRef = useRef(0);
  const bulkPreviewAbortRef = useRef<AbortController | null>(null);
  const bulkPreviewGenerationRef = useRef(0);
  const restoreFocusRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (pendingToggle !== null) return;
    const trigger = restoreFocusRef.current;
    if (!trigger) return;
    restoreFocusRef.current = null;
    if (trigger.isConnected) trigger.focus();
  }, [pendingToggle]);

  useEffect(() => () => {
    cardPreviewGenerationRef.current += 1;
    bulkPreviewGenerationRef.current += 1;
    cardPreviewAbortRef.current?.abort();
    bulkPreviewAbortRef.current?.abort();
  }, []);

  const fetchStates = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationStates(apiBase, signal)).clients,
    [apiBase],
  );
  const fetchHistory = useCallback(
    async (signal: AbortSignal) => (await loadIntegrationJournal(apiBase, undefined, signal)).operations,
    [apiBase],
  );
  /*
   * The five surfaces that are not file clients. Each is read ONCE per visit
   * and on an explicit refresh — deliberately no `pollMs`: `/api/claude-code`
   * answers ~36 KB to give up two booleans and `/api/keys` measured 466 ms, so
   * a timer would spend that repeatedly to learn nothing new. `enabled: active`
   * keeps all five quiet while the panel is mounted but hidden.
   */
  const fetchCodex = useCallback(
    (signal: AbortSignal) => loadCodexRoutingStatus(apiBase, signal),
    [apiBase],
  );
  const fetchKeyCount = useCallback(
    (signal: AbortSignal) => loadApiKeyCount(apiBase, signal),
    [apiBase],
  );
  const fetchClaude = useCallback(
    (signal: AbortSignal) => loadClaudeCodeStatus(apiBase, signal),
    [apiBase],
  );
  const fetchClaudeDesktop = useCallback(
    (signal: AbortSignal) => loadClaudeDesktopStatus(apiBase, signal),
    [apiBase],
  );
  const fetchGrok = useCallback(
    (signal: AbortSignal) => loadGrokFenceStatus(apiBase, signal),
    [apiBase],
  );
  const fetchCursor = useCallback(
    (signal: AbortSignal) => loadCursorIntegrationStatus(apiBase, signal),
    [apiBase],
  );
  const fetchNative = useCallback(
    async (signal: AbortSignal) => (await loadNativeIntegrations(apiBase, signal))?.clients ?? null,
    [apiBase],
  );

  const statesResource = useDataSurface<IntegrationStatus[]>(
    `integration-states:${apiBase}`,
    [apiBase],
    fetchStates,
    { isEmpty: rows => rows.length === 0, enabled: active, sessionCacheKey: `ocx.integrations.states.v1:${apiBase}` },
  );
  const historyResource = useDataSurface<IntegrationJournalRow[]>(
    `integration-journal-all:${apiBase}`,
    [apiBase],
    fetchHistory,
    { isEmpty: rows => rows.length === 0, enabled: active, sessionCacheKey: `ocx.integrations.journal.v1:${apiBase}` },
  );
  const codexResource = useDataSurface(
    `integration-codex:${apiBase}`,
    [apiBase],
    fetchCodex,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.codex.v1:${apiBase}` },
  );
  const keysResource = useDataSurface(
    `integration-keys:${apiBase}`,
    [apiBase],
    fetchKeyCount,
    // The loader now throws instead of resolving null, so null is not a value
    // it can produce. Leaving the old predicate would outlive its contract.
    { isEmpty: () => false, enabled: active, sessionCacheKey: `ocx.integrations.keys.v1:${apiBase}` },
  );
  const claudeResource = useDataSurface(
    `integration-claude:${apiBase}`,
    [apiBase],
    fetchClaude,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.claude.v1:${apiBase}` },
  );
  const claudeDesktopResource = useDataSurface(
    `integration-claude-desktop:${apiBase}`,
    [apiBase],
    fetchClaudeDesktop,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.claude-desktop.v1:${apiBase}` },
  );
  const grokResource = useDataSurface(
    `integration-grok:${apiBase}`,
    [apiBase],
    fetchGrok,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.grok.v1:${apiBase}` },
  );
  const cursorResource = useDataSurface(
    `integration-cursor:${apiBase}`,
    [apiBase],
    fetchCursor,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.cursor.v1:${apiBase}` },
  );
  const nativeResource = useDataSurface<NativeStatus[] | null>(
    `integration-native:${apiBase}`,
    [apiBase],
    fetchNative,
    { isEmpty: value => value === null, enabled: active, sessionCacheKey: `ocx.integrations.native.v1:${apiBase}` },
  );

  const clients = statesResource.state.data ?? [];
  const history = historyResource.state.data ?? [];
  const appliedClients = clients.filter(isApplied);
  const installedFileClients = clients.filter(client => client.installed);
  /*
   * "Settled" is what separates a client the server omitted from one whose
   * list has not answered yet. `undefined` covers both pre-response and cold
   * failures, while a stale-with-error state still holds real rows.
   */
  const clientsSettled = statesResource.state.data !== undefined;
  const native = nativeResource.state.data ?? null;
  const desktopNativeOff = native?.some(status => status.clientId === "claude-desktop" && status.desiredEnabled === false) ?? false;
  // `readOptional` returns null for a failed probe. Only an actual array is a
  // settled contract; an empty array is meaningful and removes both switches.
  const nativeSettled = native !== null;
  /*
   * The three phases the keys row distinguishes, read off the resource rather
   * than guessed from a null — the same idiom as clientsSettled above. A failed
   * read must never reach the count branch: `failed-with-stale` still carries
   * the previous number, and rendering it would report a stale credential
   * inventory as current.
   */
  const keyPhase: ApiKeyReadPhase =
    keysResource.state.kind === "cold" || keysResource.state.kind === "retrying-cold"
      ? "checking"
      : keysResource.state.kind === "failed-cold" || keysResource.state.kind === "failed-with-stale"
        ? "unavailable"
        : "settled";
  const { keysRow, rows } = buildOverviewRows({
    clients,
    clientsSettled,
    codex: codexResource.state.data ?? null,
    keyCount: keysResource.state.data ?? null,
    keyPhase,
    claude: claudeResource.state.data ?? null,
    claudeDesktop: claudeDesktopResource.state.data ?? null,
    grok: grokResource.state.data ?? null,
    cursor: cursorResource.state.data ?? null,
    native,
    nativeSettled,
  });
  const counts = countOverviewRows(rows);

  /*
   * `refresh()` on the resource layer is deliberately fire-and-forget: it
   * kicks a fetch and stores the error rather than throwing. Awaiting it
   * resolves immediately, so it can only ever repaint the UI — it can never
   * tell a caller whether the new state actually arrived.
   */
  const refresh = () => {
    statesResource.refresh();
    historyResource.refresh();
    codexResource.refresh();
    keysResource.refresh();
    claudeResource.refresh();
    claudeDesktopResource.refresh();
    grokResource.refresh();
    nativeResource.refresh();
  };

  /*
   * There is deliberately no bulk route. Disabling sequences the same
   * single-client PUT the card uses, so every client gets its own snapshot and
   * its own journal row, and one refusal cannot silently swallow the rest.
   */
  const requestDisableAll = async (
    /** Recovery replaces the failed plan set it is retrying; the first request never does. */
    replacing = false,
  ) => {
    if (bulkPending || (bulkPlans && !replacing) || appliedClients.length === 0) return;
    const controller = new AbortController();
    const generation = bulkPreviewGenerationRef.current + 1;
    bulkPreviewGenerationRef.current = generation;
    bulkPreviewAbortRef.current?.abort();
    bulkPreviewAbortRef.current = controller;
    setBulkPlans({ actions: [], loading: true, failure: null, recovery: null, stale: false, failures: [] });
    try {
      const actions = await Promise.all(appliedClients.map(async client => {
        const row = rows.find(candidate => candidate.status?.clientId === client.clientId);
        if (client.clientId === "aside") {
          return { clientId: client.clientId, label: row ? t(row.labelKey) : client.clientId, plan: null };
        }
        const plan = await previewIntegrationMutation(apiBase, client.clientId, "disable", controller.signal);
        return { clientId: client.clientId, label: row ? t(row.labelKey) : client.clientId, plan };
      }));
      if (controller.signal.aborted || generation !== bulkPreviewGenerationRef.current) return;
      bulkPreviewAbortRef.current = null;
      setBulkPlans({ actions, loading: false, failure: null, recovery: null, stale: false, failures: [] });
    } catch (error) {
      if (controller.signal.aborted || generation !== bulkPreviewGenerationRef.current) return;
      bulkPreviewAbortRef.current = null;
      const recovery = previewRecoveryFor(error);
      setBulkPlans({
        actions: [], loading: false, recovery, stale: false, failures: [],
        failure: recovery === null ? t("integrations.preview.failed") : null,
      });
    }
  };

  const recoverBulkPlans = async () => {
    // Close and any newer bulk preview move the generation; a stale recovery must not revive it.
    const generation = bulkPreviewGenerationRef.current;
    try {
      await loadIntegrationStates(apiBase);
    } catch {
      // Fall through: the next preview answers again, and its refusal is the
      // message the user can act on.
    }
    if (generation !== bulkPreviewGenerationRef.current) return;
    refresh();
    await requestDisableAll(true);
  };

  const closeBulkPlans = () => {
    bulkPreviewGenerationRef.current += 1;
    bulkPreviewAbortRef.current?.abort();
    bulkPreviewAbortRef.current = null;
    setBulkPlans(null);
  };

  const disableAll = async (state: BulkDisableState) => {
    if (bulkPending || state.actions.length === 0) return;
    setBulkPending(true);
    setBulkResult(null);
    const failed = [...state.failures];
    const staleActions: BulkDisableAction[] = [];
    /*
     * Sequential ON PURPOSE — do not convert this to `Promise.all`.
     *
     * The server's single-flight guard is keyed per client, so it does not
     * serialize across different ones, and `writeRecord`/`deleteRecord`
     * read-modify-write a SHARED records.json with no lock. Firing six
     * disables together interleaves those writes and drops an ownership
     * record, which loses the proof that a block is ours — the next disable
     * then refuses as `unowned-key` and the block is stranded in the user's
     * config with nothing claiming it.
     *
     * Six loopback requests are cheap; a lost ownership record is not.
     */
    // Bulk disable remains file-clients-only; Grok must keep its consequence gate.
    for (const item of state.actions) {
      if (item.plan && !item.plan.canApply) {
        failed.push(`${item.clientId}: ${t("integrations.plan.refused")}`);
        continue;
      }
      try {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- serial on purpose; see the block comment above
        await toggleIntegration(apiBase, item.clientId, {
          enabled: false,
          ...(item.plan ? { binding: bindingFor(item.plan) } : {}),
        });
      } catch (error) {
        if (item.plan && error instanceof IntegrationApiError && error.stalePlan) {
          staleActions.push({ ...item, plan: error.stalePlan });
          continue;
        }
        // Report which clients survived rather than a single opaque failure:
        // a partial result the user cannot see is worse than none.
        // `describeRefusal` keeps the snapshot path and the residual warning,
        // which a bare message would drop for exactly the clients that need
        // manual recovery.
        failed.push(`${item.clientId}: ${describeRefusal(t, error)}`);
      }
    }
    if (staleActions.length > 0) {
      refresh();
      setBulkPending(false);
      setBulkPlans({ actions: staleActions, loading: false, failure: null, recovery: null, stale: true, failures: failed });
      setBulkResult(failed.length === 0
        ? null
        : { tone: "err", text: t("integrations.bulk.partial", { clients: failed.join("; ") }) });
      return;
    }
    /*
     * Confirm the outcome against the server before claiming it.
     *
     * Announcing success while the cards still read "applied" tells the user
     * two contradictory things at once, and the resource `refresh()` above
     * cannot be awaited for the answer. So re-read the states directly: this
     * one IS awaitable, and it also catches a client the server declined to
     * change without raising an error we would have seen.
     */
    let unsettled = false;
    try {
      const confirmed = await loadIntegrationStates(apiBase);
      unsettled = confirmed.clients.some(isApplied);
    } catch {
      failed.push(t("integrations.error.stale"));
    }
    if (unsettled && failed.length === 0) failed.push(t("integrations.error.stale"));
    refresh();
    setBulkPending(false);
    setBulkPlans(null);
    setBulkResult(failed.length === 0
      ? { tone: "ok", text: t("integrations.bulk.success") }
      : { tone: "err", text: t("integrations.bulk.partial", { clients: failed.join("; ") }) });
  };

  const lastChange = history[0]?.at;

  /*
   * The card carries its own switch. Sending the user to a sub-page to flip
   * one client turns the overview into a directory of links, and the summary
   * counts right above it exist precisely so a user can act on what they see.
   */
  const [cardPending, setCardPending] = useState<OverviewRow["id"] | null>(null);

  const refreshNativeDetails = () => {
    nativeResource.refresh();
    codexResource.refresh();
    claudeResource.refresh();
    // Desktop's badge reads its own route; without this a re-apply left "Update needed" on screen.
    claudeDesktopResource.refresh();
    grokResource.refresh();
  };

  const setCardResult = (id: OverviewRow["id"], result: { tone: NoticeTone; text: string } | null) => {
    setCardResults(current => {
      const next = { ...current };
      if (result) next[id] = result;
      else delete next[id];
      return next;
    });
  };

  const toggleCard = async (
    row: OverviewRow,
    next: boolean,
    plan?: IntegrationMutationPlan,
    /** Re-applying a drifted client: the card says so on success instead of only flipping its badge. */
    reapply = false,
  ) => {
    if (cardPending) return;
    if (!row.toggle) return;
    setCardPending(row.id);
    setCardResult(row.id, null);
    try {
      if (row.status) {
        if (!plan && row.status.clientId !== "aside") return;
        await toggleIntegration(apiBase, row.status.clientId, {
          enabled: next,
          ...(plan ? {
            overwriteConflict: plan.operation === "overwrite",
            binding: bindingFor(plan),
          } : {}),
        });
        refresh();
      } else if (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex" || row.toggle === "claude-desktop") {
        const result = await toggleNativeIntegration(apiBase, row.toggle, next);
        if (result.reason === "non_loopback_removed") {
          setCardResult(row.id, {
            tone: "ok",
            text: t(result.changed
              ? "integrations.native.msg.nonLoopbackRemoved"
              : "integrations.native.msg.nonLoopbackRemovedNoop"),
          });
        } else if (result.reason === "non_loopback_superseded") {
          setCardResult(row.id, { tone: "ok", text: t("integrations.native.msg.nonLoopbackSuperseded") });
        } else if (reapply && result.reason === "apply_incomplete") {
          setCardResult(row.id, { tone: "err", text: t("integrations.reapply.incomplete", { client: t(row.labelKey) }) });
        } else if (reapply && (result.reason === "first_party_mode_unsaved" || result.reason === "gateway_state_unsaved")) {
          setCardResult(row.id, { tone: "warn", text: t("integrations.reapply.stateUnsaved", { client: t(row.labelKey) }) });
        } else if (reapply) {
          setCardResult(row.id, { tone: "ok", text: t("integrations.reapply.done", { client: t(row.labelKey) }) });
        }
        refreshNativeDetails();
      }
    } catch (error) {
      if (row.status && error instanceof IntegrationApiError && error.stalePlan) throw error;
      setCardResult(row.id, {
        tone: "err",
        text: describeRefusal(t, error, undefined, row.togglePath ?? undefined),
      });
      if (row.toggle === "claude" || row.toggle === "grok" || row.toggle === "codex" || row.toggle === "claude-desktop") refreshNativeDetails();
      if (row.status) {
        throw new Error(describeRefusal(t, error, undefined, row.togglePath ?? undefined), { cause: error });
      }
    } finally {
      setCardPending(null);
    }
  };

  const requestFilePlan = async (
    row: OverviewRow,
    operation: Exclude<IntegrationPlanOperation, "restore">,
    /** Recovery replaces the failed plan it is retrying; the first request never does. */
    replacing = false,
    fallbackFocus?: () => HTMLElement | null,
  ) => {
    if (!row.status || (plannedCard && !replacing)) return;
    const controller = new AbortController();
    const generation = cardPreviewGenerationRef.current + 1;
    cardPreviewGenerationRef.current = generation;
    cardPreviewAbortRef.current?.abort();
    cardPreviewAbortRef.current = controller;
    setPlannedCard({ row, operation, plan: null, loading: true, failure: null, recovery: null, fallbackFocus });
    try {
      const plan = await previewIntegrationMutation(apiBase, row.status.clientId, operation, controller.signal);
      if (controller.signal.aborted || generation !== cardPreviewGenerationRef.current) return;
      cardPreviewAbortRef.current = null;
      setPlannedCard({ row, operation, plan, loading: false, failure: null, recovery: null, fallbackFocus });
    } catch (error) {
      if (controller.signal.aborted || generation !== cardPreviewGenerationRef.current) return;
      cardPreviewAbortRef.current = null;
      /*
       * No retained roster is NOT a dead end. Closing the dialog, as this used
       * to, looked like the button did nothing; keep the dialog and offer the
       * one read that makes the next preview answerable.
       */
      const recovery = previewRecoveryFor(error);
      setPlannedCard({
        row, operation, plan: null, loading: false, recovery,
        failure: recovery === null ? t("integrations.preview.failed") : null,
        fallbackFocus,
      });
    }
  };

  /*
   * Read the collection again, then re-ask for the plan.
   *
   * The collection read is an ordinary authoritative load and is what retains
   * the export roster the preview reads. Waiting for it — rather than the
   * fire-and-forget refresh() — is the whole recovery; nothing here writes a
   * client file, and the preview stays side-effect free.
   */
  const recoverPlannedCard = async () => {
    const planned = plannedCard;
    if (!planned) return;
    // Close and any newer preview move the generation; a stale recovery must not revive it.
    const generation = cardPreviewGenerationRef.current;
    try {
      await loadIntegrationStates(apiBase);
    } catch {
      // The preview will answer (or refuse) again; a second error banner here
      // would only obscure the one the user can act on.
    }
    if (generation !== cardPreviewGenerationRef.current) return;
    refresh();
    await requestFilePlan(planned.row, planned.operation, true, planned.fallbackFocus);
  };

  const closePlannedCard = () => {
    cardPreviewGenerationRef.current += 1;
    cardPreviewAbortRef.current?.abort();
    cardPreviewAbortRef.current = null;
    setPlannedCard(null);
  };

  const requestToggle = (row: OverviewRow, next: boolean) => {
    if (row.status && row.status.clientId !== "aside") {
      void requestFilePlan(row, next ? "apply" : "disable");
      return;
    }
    if (row.status?.clientId === "aside") {
      // Aggregate Aside mutations have no confirmation dialog to consume a rejection.
      // toggleCard already stores the visible refusal and clears cardPending in finally.
      void toggleCard(row, next).catch(() => {});
      return;
    }
    if (next || row.id === "claude" || row.toggle === null) {
      void toggleCard(row, next);
      return;
    }
    // Codex, Grok, and Desktop disables edit another program's file.
    const activeElement = document.activeElement;
    restoreFocusRef.current = activeElement?.tagName === "BUTTON"
      ? activeElement as HTMLButtonElement
      : null;
    setPendingToggle(row);
  };

  /*
   * Replace a conflicted block, after the dialog. File clients only: the native
   * surfaces have their own ownership model and no writer path that takes this
   * flag, which is why `row.status` gates the button that opens the dialog.
   *
   * Errors propagate so the dialog can show them while the user still has cancel.
   */
  const reapplyCard = (row: OverviewRow, fallbackFocus?: () => HTMLElement | null) => {
    // File clients keep their consequence dialog; native clients re-run the same PUT the switch sends.
    if (row.status) void requestFilePlan(row, "apply", false, fallbackFocus);
    else void toggleCard(row, true, undefined, true);
  };
  const presentRows = rows.filter(row => !elsewhere(row));
  const elsewhereRows = rows.filter(elsewhere);
  const renderCard = (row: OverviewRow) => (
    <OverviewCard
      key={row.id}
      row={row}
      pending={cardPending !== null}
      result={cardResults[row.id] ?? null}
      onOpen={onOpen}
      onToggle={row.toggle ? () => requestToggle(row, !(row.toggleOn ?? row.applied)) : null}
      onOverwrite={row.status !== null && row.status.clientId !== "aside" && row.status.state === "conflict" && row.status.reason !== "candidate-conflict" && row.installed
        ? () => void requestFilePlan(row, "overwrite")
        : null}
      onChooseProfile={row.status?.clientId === "aside" && row.status.state === "conflict" && row.status.reason !== "candidate-conflict" && row.installed
        ? () => onOpen(row.hash)
        : null}
      onReapply={canReapply(row, desktopNativeOff) ? fallbackFocus => reapplyCard(row, fallbackFocus) : null}
    />
  );

  return (
    <section className="integrations-overview">
      <div className="integration-summary">
        <div className="integration-summary-cell">
          <span className="integration-summary-label">{t("integrations.summary.detected")}</span>
          <strong>{counts.detected}</strong>
        </div>
        <div className="integration-summary-cell" data-tone={counts.applied > 0 ? "ok" : undefined}>
          <span className="integration-summary-label">{t("integrations.summary.applied")}</span>
          <strong>{counts.applied}</strong>
        </div>
        <div className="integration-summary-cell" data-tone={counts.stale > 0 ? "warn" : undefined}>
          <span className="integration-summary-label">{t("integrations.summary.stale")}</span>
          <strong>{counts.stale}</strong>
        </div>
        {/*
          Only shown when something could not be read. A permanent cell reading
          zero is noise; a cell that appears is a signal — and without it, six
          applied out of eleven and six out of nine look identical.
        */}
        {counts.unknown > 0 && (
          <div className="integration-summary-cell">
            <span className="integration-summary-label">{t("integrations.state.unknown")}</span>
            <strong>{counts.unknown}</strong>
          </div>
        )}
        <div className="integration-summary-cell">
          <span className="integration-summary-label">{t("integrations.summary.lastChange")}</span>
          <strong className="integration-summary-when">{lastChange ? new Date(lastChange).toLocaleString() : t("integrations.status.unknown")}</strong>
        </div>
      </div>

      {/*
        Below the aggregate, above the client catalog. The summary is the
        page-level total; this is one credential surface with one action.
        Putting it above the summary would promote one surface over the
        aggregate, and merging it into the strip would make "Manage keys" read
        as a bulk control beside "Disable all".
      */}
      {/*
        The outline used to go h2 (page) straight to h4 (card), so every card
        title was an orphan level and the rollback section sat at the same depth
        as the things it is not part of. This h3 owns the catalog; rollback
        below is its sibling.
      */}
      <div className="connect-catalog-head">
        <h3>{t("integrations.catalog.title")}</h3>
        {help.button}
        <button
          type="button"
          className="btn btn-ghost btn-sm connect-disable-all"
          onClick={() => void requestDisableAll()}
          disabled={bulkPending || Boolean(bulkPlans) || appliedClients.length === 0}
        >
          {t("integrations.summary.disableAll")}
        </button>
      </div>
      {help.panel(<p>{t("integrations.onboarding")}</p>, "connect-help-panel")}
      <ApiKeysRow row={keysRow} />

      {statesResource.state.kind === "failed-cold" && (
        <Notice tone="err">{t("integrations.error.load")}</Notice>
      )}
      {/*
        A refresh that failed while older values are still on screen is a
        different sentence: the numbers below are real but may be behind.
      */}
      {statesResource.state.kind === "failed-with-stale" && (
        <Notice tone="err">{t("integrations.error.stale")}</Notice>
      )}
      {bulkResult && <Notice tone={bulkResult.tone}>{bulkResult.text}</Notice>}

      {/*
        The grid used to disappear entirely when no FILE client was installed,
        which now means hiding Codex, API keys, Claude and Grok because the
        user has not installed OpenCode. The "nothing detected" panel is about
        the file clients specifically, so it sits BELOW the grid and says so
        instead of replacing everything.
      */}
      {rows.length === 0 ? (
        statesResource.state.kind === "failed-cold" ? null : (
          <p className="page-sub">{t("common.loading")}</p>
        )
      ) : (
        <>
          {presentRows.length > 0 && (
            <ul className="integration-cards">
              {presentRows.flatMap(row => row.id === "codex"
                ? [renderCard(row), <OrcaRouteCard key="orca" onOpen={onOpen} />]
                : [renderCard(row)])}
            </ul>
          )}
          {elsewhereRows.length > 0 && (
            <details className="connect-elsewhere">
              <summary>
                <span className="connect-elsewhere-title">{t("connectV2.elsewhereTitle", { count: String(elsewhereRows.length) })}</span>
                <span className="connect-elsewhere-hint">{t("connectV2.elsewhereHint")}</span>
              </summary>
              <ul className="integration-cards integration-cards--elsewhere">{elsewhereRows.map(renderCard)}</ul>
            </details>
          )}
        </>
      )}
      {clientsSettled && installedFileClients.length === 0 && (
        <div className="integration-empty">
          <h4>{t("integrations.empty.title")}</h4>
          <p>{t("integrations.empty.body")}</p>
        </div>
      )}

      <GatewayClientsOverview apiBase={apiBase} active={active} />

      {/* Read-only: where Codex and Claude go now, who owns their files, what switching back changes. */}
      <ConnectionsPanel apiBase={apiBase} active={active} />

      <h3>{t("integrations.rollback.title")}</h3>
      {/*
        The newest operation stays visible and the rest collapse. This page
        already carries a summary, an API row and the file-client cards, so fifty
        bordered rows below them buried the one control a user wants after a
        mistake. The older rows are kept rather than dropped: this is the only
        place showing one chronology ACROSS clients, since each client tab reads
        its own filtered journal.

        Cold, failed and empty also used to look identical here, because
        `data ?? []` collapses all three.
      */}
      {historyResource.state.showSkeleton ? (
        <DataSurfaceSkeleton label={t("integrations.rollback.title")} rows={2} />
      ) : historyResource.state.kind === "failed-cold" ? (
        <Notice tone="err">
          {t("integrations.rollback.failed")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void historyResource.refresh()}>
            {t("common.retry")}
          </button>
        </Notice>
      ) : history.length === 0 ? (
        <div className="integration-empty">
          <p>{t("integrations.rollback.empty")}</p>
          <p className="page-sub">{t("integrations.rollback.emptyBody")}</p>
        </div>
      ) : (
        <RollbackHistory rows={history} showClient onRestore={setRestoring} onDelete={setDeleting} />
      )}

      {restoring && (
        <RestoreDialog
          apiBase={apiBase}
          row={restoring}
          onClose={() => setRestoring(null)}
          onRestored={refresh}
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
              await deleteJournalEntry(apiBase, deleting.opId, undefined, deleting.clientId === "aside" ? deleting.profileId : undefined);
            } catch (error) {
              // Another tab may have completed the same idempotent user action.
              // Close the stale dialog and refresh instead of offering a retry
              // that can only repeat the same 404.
              if (isMissingJournalEntry(error)) {
                setDeleting(null);
                await historyResource.refresh();
                return;
              }
              /*
               * Rethrown as a localized message because ConsequenceDialog renders
               * `error.message` verbatim. The 409 and 404 here carry a `code` and
               * no `reason`, so without this the server English reaches every
               * locale. The dialog stays open and re-enables its confirm button,
               * which makes the same press the retry.
               */
              throw new Error(describeRefusal(t, error), { cause: error });
            }
            setDeleting(null);
            await historyResource.refresh();
          }}
        />
      )}
      {pendingToggle && (
        <ConsequenceDialog
          copy={{
            ...(pendingToggle.toggle === "claude-desktop"
              ? DESKTOP_DISABLE_COPY
              : pendingToggle.id === "codex"
                ? CODEX_DISABLE_COPY
                : GROK_DISABLE_COPY),
            vars: { path: pendingToggle.togglePath ?? "" },
          }}
          onClose={() => setPendingToggle(null)}
          onConfirm={async () => {
            await toggleCard(pendingToggle, false);
            setPendingToggle(null);
          }}
        />
      )}
      {plannedCard && plannedCard.row.status && (
        <ConsequenceDialog
          copy={plannedCard.operation === "overwrite" ? {
            titleKey: "integrations.dialog.overwrite.title",
            changesKey: plannedCard.row.status.reason === "foreign-edit"
              ? "integrations.dialog.overwrite.changesForeign"
              : "integrations.dialog.overwrite.changesUnowned",
            breakageKey: "integrations.dialog.overwrite.breakage",
            undoKey: "integrations.dialog.overwrite.undo",
            confirmKey: "integrations.dialog.overwrite.confirm",
            vars: { path: plannedCard.row.status.configPath },
          } : plannedCard.operation === "disable" ? FILE_DISABLE_COPY : FILE_APPLY_COPY}
          plan={plannedCard.plan}
          planLoading={plannedCard.loading}
          planFailure={plannedCard.failure}
          previewRecovery={plannedCard.recovery}
          onPreviewRecovery={recoverPlannedCard}
          fallbackFocus={plannedCard.fallbackFocus}
          onClose={closePlannedCard}
          onConfirm={async plan => {
            if (!plan) return;
            await toggleCard(plannedCard.row, plan.operation !== "disable", plan);
            setPlannedCard(null);
          }}
        />
      )}
      {bulkPlans && (
        <ConsequenceDialog
          copy={BULK_DISABLE_COPY}
          plans={labeledPlansFor(bulkPlans.actions)}
          hasUnboundAction={bulkPlans.actions.some(item => item.plan === null)}
          planStale={bulkPlans.stale}
          planLoading={bulkPlans.loading}
          planFailure={bulkPlans.failure}
          previewRecovery={bulkPlans.recovery}
          onPreviewRecovery={recoverBulkPlans}
          onClose={closeBulkPlans}
          onConfirm={async () => { await disableAll(bulkPlans); }}
        />
      )}
    </section>
  );
}
/**
 * Credentials are one explicit action, not a clickable client card.
 *
 * No `IntegrationStateBadge`: it renders `current` as "Applied" and `absent` as
 * "Not applied" in all six locales, which is the one thing a credential row
 * must not claim — issuing a key does not apply an integration. The detail line
 * IS the state, and `data-key-state` is what keeps the four states testable and
 * stylable without borrowing client vocabulary.
 *
 * The card overlay is also deliberately absent. It exists because a card holds
 * a switch as well as a title; this row has no nested-control problem to solve,
 * so one plain button is the whole keyboard path.
 */
function ApiKeysRow({ row }: { row: ApiKeysOverviewRow }) {
  const t = useT();
  const detail = row.detailKey ? t(row.detailKey, row.detailVars ?? undefined) : null;
  return (
    <div className="integration-api-keys-row" data-client="keys" data-key-state={row.state}>
      <div className="integration-api-keys-copy">
        <h4>{t(row.labelKey)}</h4>
        {detail && <p className="integration-meta">{detail}</p>}
      </div>
      <button type="button" className="btn btn-ghost" onClick={() => navigateHash(row.hash)}>
        {t("integrations.action.manageKeys")}
      </button>
    </div>
  );
}
